import { tr, language } from "../../shared/i18n";
import { invoke } from "./lib/ipc";
import { ColumnMenu } from "./components/AdapterSettings";
import { canTransferFrom, latestOnly, adapterColor, providerStyle, adapterInfo, adapters, publishAdapters, type Adapter } from "./lib/board";
import { DiagnosticCopy, FailureDetail, operationFailure } from "./components/HarnessDiagnostic";
import { PermissionContext, useDesktopPermission } from "./hooks/useDesktopPermission";
import { PermissionGuide } from "./components/PermissionGuide";
import { listen } from "@tauri-apps/api/event";
import { useComposer, type NoticeTone } from "./hooks/useComposer";
import { BoardPanel } from "./components/BoardPanel";
import { Composer } from "./components/Composer";
import { SettingsDialog } from "./components/SettingsDialog";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useEffectEvent } from "react";
import { BatonBridge, type BatonOrigin, type TransferBridge } from "./components/BatonBridge";
import { DraftPicker } from "./components/DraftPicker";
import { BatonRail } from "./components/BatonRail";
import { ArchiveDialog, type ArchiveTarget } from "./components/ArchiveDialog";
import { CancellationContext, TransferActions } from "./components/TransferActions";
import { TransferHistory } from "./components/TransferHistory";
import { ObservationCache, useObservationCache } from "./hooks/useObservation";
import { revealStreamRow, SplitBoard } from "./components/SplitBoard";
import { groupedItems, matches, moveDestination, moveItem, type Entry } from "./lib/grouped";
import { SessionColumn, ProviderHeading } from "./components/SessionColumn";
import { useInventory } from "./hooks/useInventory";
import { apiKeyStatus, bindSlot, copyText, dismissDiagnostic, currentWindowIntent, hideBoard, leaveBoard, openLocalPass, openSession, shortcutSettings, type ShortcutSettings, type WindowIntent, type BoardFocusResult } from "./lib/backend";
import { progressGroups, cardUpdatedAt, updateHeadings, directPartnerKeys, nextStatusDeadline, adjacentMember, boardLayout, sortModes, type SortMode, type PinPlacement, availableMembers, describe, filtered, move, providers, resolve, sessionKey, type BatonGroup, type Inventory, type Member, type PendingSlot, type Provider, type Session, type Selection } from "./lib/board";
import { archiveUnknown, hasConfirmedColumn, boardRouteOptions, columnTopSlots, cycleRoutes, describeLostRoute, moveTransferTarget, optionDisplayLabel, preserveTransferEndpoints, providerCycleRoutes, sourceShortLabel, stepRoute } from "./lib/transfer";
import type { RouteOption } from "../../shared/transfer-types";

type SnackItem = { id: number; message: string; tone: NoticeTone };
type PassIntent = Extract<WindowIntent, { mode: "pass" | "pass-error" }>;

export function App() {
  const inventoryRef = useRef<Inventory | null>(null);
  const latestWindowRevision = useRef(0);
  const snackSeq = useRef(0);
  const [snacks, setSnacks] = useState<SnackItem[]>([]);
  const pushSnack = useCallback((message: string, tone: NoticeTone = "info") => {
    const id = ++snackSeq.current;
    setSnacks(prev => [...prev.slice(-2), { id, message, tone }]);
    window.setTimeout(() => {
      setSnacks(prev => prev.filter(item => item.id !== id));
    }, 3600);
  }, []);

  const [refresh, setRefresh] = useState(0);
  const [loadedCatalog, setCatalog] = useState<Adapter[]>();
  const catalog = loadedCatalog ?? adapters;
  const request = useRef(0);
  const [saving, setSaving] = useState(false);
  const [settingsError, setSettingsError] = useState("");
  async function configure(next?: Adapter[], initial = false, reveal?: Member) {
    if (saving) return;
    if (!initial && composer.view && (!next || next.some(a => a.id === composer.view?.provider && a.state === "disabled"))) {
      if (!await composer.close()) {
        setSettingsError(tr("転送フォームを保存して閉じてから、もう一度お試しください。"));
        return;
      }
    }
    const serial = ++request.current;
    setSaving(true);
    setSettingsError("");
    try {
      const rows = await invoke<Adapter[]>("adapter_settings", {
        scan: !initial, rows: next?.map(({ id, state }) => ({id, state})),
      });
      if (serial !== request.current) return;
      publishAdapters(rows);
      if (reveal) remember(reveal);
      setCatalog(rows);
      setHoveredCard(undefined);
      setHoveredOption(undefined);
      setFallback(null);
      setBinding(null);
      setRefresh(n => n + 1);
    } catch (e) {
      if (serial === request.current) setSettingsError(String(e));
    } finally { if (serial === request.current) setSaving(false); }
  }

  useEffect(() => { void configure(undefined, true); }, []);
  const access = useDesktopPermission(() => setRefresh(n => n + 1), pushSnack);
  const composer = useComposer({
    access,
    getWindowRevision: () => latestWindowRevision.current,
    getInventory: () => inventoryRef.current,
    onNotify: pushSnack,
  });
  const opening = useRef(false);
  const archiving = useRef(false);
  const restoringCount = useRef(0);
  const { inventory, error, canArchive, completedRevision, removeArchived, acknowledge } = useInventory(
    composer.view?.key, refresh, loadedCatalog !== undefined,
    () => opening.current || archiving.current || restoringCount.current > 0 || composer.isPasting(),
  );
  inventoryRef.current = inventory;
  const controls = {
    rows: catalog.map(a => ({ ...a, diagnostics: a.state === "visible"
      ? inventory?.[a.id]?.diagnostics ?? a.diagnostics : a.diagnostics })),
    busy: saving, error: settingsError, apply: configure,
  };
  const reconcileInventory = useEffectEvent(composer.reconcileInventory);
  useEffect(() => { reconcileInventory(); }, [inventory, completedRevision, composer.view?.key, composer.view?.source?.readAt, composer.view?.busy, composer.view?.recovery]);
  const transferSource = composer.view?.source;
  const transferOptions = useMemo(() => transferSource ? boardRouteOptions(transferSource, inventory) : [],
    [transferSource, inventory, catalog]);
  const activeProvider = composer.view?.draft.provider;
  const selectedRouteValue = activeProvider && composer.view?.draft.routes[activeProvider];
  const selectedOption = transferOptions.find(option => option.value === selectedRouteValue);
  const activeRoute = selectedOption?.checkingWorkspace && !composer.view?.explicitTarget ? undefined : selectedOption;

  const [hoveredCard, setHoveredCard] = useState<Selection>();
  const [hoveredOption, setHoveredOption] = useState<RouteOption>();
  const [mouseMovedInView, setMouseMovedInView] = useState<number>();
  const transferKey = composer.view?.key;
  const hoverPending = transferKey !== undefined && mouseMovedInView !== transferKey;
  const [actionOnly, setActionOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [order, setOrder] = useState<SortMode>(() => {
    const saved = sortModes.find(mode => mode === localStorage.getItem("board-sort-mode"));
    if (saved) return saved;
    return "split";
  });
  const [pinFirst, setPinFirst] = useState(() => localStorage.getItem("board-pin-first") !== "false");
  const [placement, setPlacement] = useState<PinPlacement>(() =>
    localStorage.getItem("board-pin-placement") === "within" ? "within" : "top");
  const [history, setHistory] = useState<{ id: string; title: string } | null>(null);
  const [archive, setArchive] = useState<ArchiveTarget | null>(null);
  const [binding, setBinding] = useState<{ group: BatonGroup; slot: PendingSlot; confirm: boolean; busy: boolean; error: string } | null>(null);
  const [fallback, setFallback] = useState<{ target: Selection; next: Selection } | null>(null);
  const [preference, remember] = useState<{provider: Provider; id: string} | null>(null);
  const preferred = useMemo(() => {
    const column = preference ? providers.indexOf(preference.provider) : -1;
    return preference && column >= 0 ? { column, id: preference.id } : null;
  }, [preference, catalog]);
  function setPreferred(item: Selection | null, cycling = false) {
    if (!cycling) setCycleOrigin(null);
    remember(item ? {provider: providers[item.column], id: item.id} : null);
  }
  const [boardFocus, setBoardFocus] = useState<{ target: Member & { sideTabKey?: string }; openedAtMs: number; revision?: number } | null>(null);
  const lastBoardInteraction = useRef(0);
  const pendingFocus = useRef<{ revision: number; openedAtMs: number } | null>(null);
  const earlyFocus = useRef<BoardFocusResult | null>(null);
  function cancelBoardFocus() {
    earlyFocus.current = null;
    pendingFocus.current = null;
    lastBoardInteraction.current = Date.now();
    setBoardFocus(null);
  }
  const [actionError, setActionError] = useState("");
  useEffect(() => {
    const listener = listen<string>("baton-operation-error", event => setActionError(event.payload));
    return () => { void listener.then(unlisten => unlisten()); };
  }, []);
  const [checkingSource, setCheckingSource] = useState(false);
  const [shortcuts, setShortcuts] = useState<ShortcutSettings>();
  const [jevStatus, setJevStatus] = useState<"off" | "available" | "error">("off");
  const [jevRetry, setJevRetry] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => {
    setJevStatus("off");
    if (settingsOpen) return;
    let active = true;
    apiKeyStatus("jev").then(status => {
      if (active) setJevStatus(!status.enabled ? "off" : status.environment || status.stored ? "available" : status.storedError ? "error" : "off");
    }, () => { if (active) setJevStatus("error"); });
    return () => { active = false; };
  }, [settingsOpen, jevRetry]);
  const observation = jevStatus !== "available" || settingsOpen || completedRevision === undefined ? "off"
    : history || archive || binding || checkingSource ? "paused" : "active";
  const [launch, setLaunch] = useState<{ provider: string; session: Session; error?: string } | null>(null);
  const [copyStatus, setCopyStatus] = useState("");
  async function openRow(column: number, session: Session) {
    const item = adapterInfo(providers[column]);
    if (!item?.capabilities.includes("open_session")) {
      pushSnack(tr("このハーネスは会話を開く操作に対応していません。"));
      return;
    }
    if (!item.openRequiresAccessibility) {
      access.show(null);
      return launchRow(column, session);
    }
    access.requirePermission({
      reason: providers[column] + tr(" でこの会話を開くには、画面操作を許可してください。"),
      resume: () => {
        const current = providers.indexOf(item.id);
        if (current >= 0) void launchRow(current, session);
      },
      alternative: item.reconcileArchives ? {
        label: tr("会話 ID をコピー"),
        run: () => void copyText(session.id).then(() => pushSnack(tr("会話 ID をコピーしました。")), e => pushSnack(String(e))),
      } : undefined,
    });
  }
  const loadFailed = composer.view?.source && !composer.view.hydrated && !!composer.view.error;
  const composerFailure = composer.view?.error && !loadFailed && operationFailure(composer.view.error);
  const launchFailure = launch?.error && operationFailure(launch.error);
  async function launchRow(column: number, session: Session) {
    if (opening.current) return;
    const provider = providers[column];
    const ticket = access.generation.current;
    opening.current = true;
    setPreferred({ column, id: session.id });
    setCopyStatus("");
    setLaunch({ provider, session });
    try {
      const verified = await openSession(provider, session.id, session.title ?? "");
      if (verified) acknowledge(provider, session);
      setLaunch(null);
    } catch (cause) {
      access.report(cause, ticket);
      setLaunch({ provider, session, error: String(cause) });
    } finally {
      opening.current = false;
    }
  }
  const boardWrap = useRef<HTMLDivElement>(null);
  const board = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const help = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLElement>(null);
  const composerNoteRef = useRef<HTMLTextAreaElement>(null);
  const scopeRef = useRef<HTMLButtonElement>(null);
  const groups = useMemo(() => progressGroups(inventory), [inventory]);
  const [picker, setPicker] = useState<{id: string; tokens?: string[]}>();
  function openDrafts(id: string, tokens?: string[]) { setPicker({id, tokens}); }
  const draftGroup = groups.find(g => g.id === picker?.id && g.unconfirmed?.length);
  const drafts = draftGroup?.unconfirmed?.filter(d => !picker?.tokens || picker.tokens.includes(d.token));
  useEffect(() => {
    if (!drafts?.length || transferKey !== undefined) setPicker(undefined);
  }, [drafts?.length, transferKey]);
  const [clockTick, setClockTick] = useState(0);
  const statusTime = useMemo(() => Date.now(), [inventory, clockTick]);
  useEffect(() => {
    const midnight = new Date(statusTime).setHours(24, 0, 0, 0);
    const next = Math.min(midnight, nextStatusDeadline(inventory, statusTime));
    if (Number.isFinite(next)) {
      const timer = window.setTimeout(() => setClockTick(tick => tick + 1), Math.min(2_147_483_647, Math.max(0, next - Date.now())));
      return () => window.clearTimeout(timer);
    }
  }, [inventory, statusTime]);

  useLayoutEffect(() => {
    setHoveredOption(undefined);
    setMouseMovedInView(undefined);
    setPicking(false);
    setDetailsOpen(false);
  }, [transferKey]);

  const grouped = order === "split";
  const bySession = useMemo(() => {
    const index = providers.map(() => new Map<string, BatonGroup>());
    for (const group of groups) for (const member of group.members) {
      if (!group.edges || member.memberId === group.id) index[providers.indexOf(member.provider)]?.set(member.id, group);
    }
    return index;
  }, [groups, catalog]);
  const searchResults = useMemo(() => filtered(inventory, query, statusTime), [inventory, query, statusTime, catalog]);
  const actionKeys = useMemo(() => {
    const keys = new Set<string>();
    searchResults.forEach((list, column) => {
      for (const session of list) {
        const state = describe(session, statusTime);
        if (state.approvalPending || state.replyPending) keys.add(sessionKey(providers[column], session.id));
      }
    });
    return keys;
  }, [searchResults, statusTime]);
  const filteringActions = actionOnly && !composer.view && !binding;
  const filtering = !!query.trim() || filteringActions;
  const filteredVisible = useMemo(() => filteringActions
    ? searchResults.map((list, column) => list.filter(s => actionKeys.has(sessionKey(providers[column], s.id))))
    : searchResults, [searchResults, filteringActions, actionKeys]);
  const visible = useMemo(() => {
    if (!query.trim()) return filteredVisible;
    const src = composer.view?.source;
    const extraSources = composer.view?.draft.sources;
    const results = !src ? filteredVisible : preserveTransferEndpoints(
      inventory,
      filteredVisible,
      { provider: src.provider, id: src.id },
      activeRoute ? { provider: activeRoute.provider, sessionId: activeRoute.sessionId } : undefined,
      extraSources,
    );
    return results;
  }, [composer.view?.source, composer.view?.draft.sources, activeRoute, inventory, filteredVisible, grouped, query, bySession]);

  const visibleKeys = useMemo(() => {
    const keys = new Set<string>();
    visible.forEach((list, col) => {
      for (const s of list) keys.add(sessionKey(providers[col], s.id));
    });
    return keys;
  }, [visible]);

  const transferOptionMaps = useMemo(() => {
    const maps = providers.map(() => new Map<string, RouteOption>());
    if (!composer.view?.source) return maps;
    for (const option of transferOptions) {
      if (option.sessionId && option.kind !== "return") {
        const col = providers.indexOf(option.provider);
        if (col >= 0 && !maps[col].has(option.sessionId)) maps[col].set(option.sessionId, option);
      }
    }
    return maps;
  }, [composer.view?.source, transferOptions]);

  const topSlotsByCol = useMemo(() => {
    if (!composer.view?.source) return providers.map(() => [] as RouteOption[]);
    return providers.map(p => columnTopSlots(transferOptions, p));
  }, [composer.view?.source, transferOptions]);

  const { rows, headings } = useMemo(() => filteringActions && order === "workspace"
    ? boardLayout(searchResults, order, pinFirst, placement, actionKeys)
    : boardLayout(visible, order, pinFirst, placement),
    [visible, order, pinFirst, placement, filteringActions, searchResults, actionKeys]);
  const [folded,setFolded] = useState(() => localStorage.getItem("fold-handed-off") === "true");
  const canFold = !filtering && !binding;
  const allItems = useMemo(() => {
    // Keep the graph independent of sidebar filters, including search and folding.
    const allItems = grouped ? groupedItems(filtered(inventory, ""), bySession, transferOptionMaps, pinFirst, transferSource) : [];
    for (const item of allItems) {
      const e = item.latest;
      const pr = providers[e.column];
      const status = describe(e.session, statusTime);
      const member = item.group?.members.find(m => m.provider === pr && m.id === e.id);
      item.quiet = member?.progress?.state === "handed_off" &&
        ["idle","unknown"].includes(status.tone) && !status.alsoUnread && !item.group?.hasUnconfirmed;
    }
    return allItems;
  }, [inventory, grouped, bySession, transferOptionMaps, pinFirst, transferSource, statusTime]);
  const [items, quietCount] = useMemo(() => {
    if (filtering) return [allItems.filter(item => visibleKeys.has(item.key)), 0] as const;
    if (!canFold) return [allItems, 0] as const;
    const quiet = allItems.filter(item => item.quiet);
    if (!folded) return [allItems, quiet.length] as const;
    const shown = allItems.filter(item => !item.quiet);
    // Keep all existing rows in place and expose folded candidates after them.
    if (composer.view) shown.push(...quiet);
    return [shown, quiet.length] as const;
  }, [allItems, visibleKeys, filtering, canFold, folded, !!composer.view]);
  const slots = topSlotsByCol.flat();

  function moveSelection(from: Selection, key: string) {
    return grouped ? moveItem(items, from, key) : move(rows, from, key);
  }
  const preferredColumn = preferred && inventory?.[providers[preferred.column]];
  const targetGone = fallback && preferred?.column === fallback.target.column && preferred.id === fallback.target.id
    && preferredColumn && !preferredColumn.error
    && !preferredColumn.sessions.some(s => s.id === preferred.id);
  const candidate = targetGone ? fallback.next : preferred;
  const selected = useMemo(() => {
    if (!grouped) return resolve(rows, candidate);
    return candidate && items.some(item => item.members.some(m => matches(m, candidate)))
      ? candidate : items[0]?.latest ?? null;
  }, [grouped, items, rows, candidate]);
  const rowIndex = selected ? rows[selected.column].findIndex(s => s?.id === selected.id) : -1;
  const session = selected && rows[selected.column][rowIndex];
  const selectedProvider = selected && providers[selected.column];
  const state = session && describe(session, statusTime);

  const source = composer.view?.source;
  useEffect(() => {
    if (source && providers.includes(source.provider)) setPreferred({ column: providers.indexOf(source.provider), id: source.id });
  }, [source?.provider, source?.id]);
  const group = selected && bySession[selected.column].get(selected.id);
  const archiveColumn = archive && inventory?.[archive.provider];
  const liveTarget = archive && archiveColumn && !archiveColumn.error ? {
    ...archive,
    session: archiveColumn.sessions.find(s => s.id === archive.session.id) ?? archive.session,
    group: inventory?.baton?.error ? archive.group : bySession[providers.indexOf(archive.provider)]?.get(archive.session.id),
    apiUnavailable: !!archiveUnknown(archive.provider, inventory),
  } : archive;
  function beginArchive() {
    if (!selected || !session || !selectedProvider || !canArchive(selectedProvider, session.id)
      || !adapterInfo(selectedProvider)?.capabilities.includes("archive") || opening.current) return;
    const down = moveSelection(selected, "ArrowDown");
    setFallback({ target: selected, next: down === selected ? moveSelection(selected, "ArrowUp") : down });
    setArchive({ provider: selectedProvider, session, group: group ?? undefined,
      apiUnavailable: !!archiveUnknown(selectedProvider, inventory) });
  }
  function finishArchive(result: "archived" | "alreadyArchived" | "opened") {
    if (!archive) return;
    if (result !== "opened") {
      removeArchived(archive.provider, archive.session.id);
      pushSnack(archive.provider + "「" + (archive.session.title || tr("（無題）")) + "」" +
        (result === "alreadyArchived" ? tr("はすでにアーカイブ済みでした。") : tr("をアーカイブしました。")), "info");
    }
    setArchive(null);
  }
  // Keep the starting session stable, but resolve its connections from the live inventory.
  const [cycleOrigin, setCycleOrigin] = useState<Member | null>(null);
  const originColumn = cycleOrigin ? providers.indexOf(cycleOrigin.provider) : -1;
  const originItem = grouped && cycleOrigin
    ? allItems.find(item => item.latest.column === originColumn && item.latest.id === cycleOrigin.id)
    : undefined;
  const originGroup = grouped ? originItem?.group : cycleOrigin && bySession[originColumn]?.get(cycleOrigin.id);
  const cycling = originGroup?.members.some(m => m.provider === selectedProvider && m.id === selected?.id);
  const cycleGroup = cycling ? originGroup : group;
  const partners = cycleGroup && inventory ? availableMembers(cycleGroup, inventory) : [];
  const partnerIndex = partners.findIndex(m => selected && m.provider === providers[selected.column] && m.id === selected.id);
  const nextPartner = adjacentMember(partners, partnerIndex, 1);
  const railTargets = JSON.stringify(partners.map(({ provider, id }) => [provider, id]));
  const jumpPending = useRef(false);
  function changeOrder(value: SortMode) {
    setHoveredCard(undefined);
    setHoveredOption(undefined);
    if (selected) setPreferred(selected);
    setOrder(value);
    localStorage.setItem("board-sort-mode", value);
  }
  function togglePins() {
    setPinFirst(!pinFirst);
    localStorage.setItem("board-pin-first", String(!pinFirst));
  }
  useLayoutEffect(() => {
    setDetailsOpen(false);
  }, [selected?.column, selected?.id, binding, history, archive, order]);
  function cycleTo(member: Member) {
    if (!cycling) setCycleOrigin(partners[partnerIndex] ?? null);
    jump(member, true);
  }
  function jumpAction(step: 1 | -1) {
    const entries = grouped ? items.map(item => item.latest)
      : rows.flatMap((list, column) => list.flatMap(s => s ? [{ column, id: s.id }] : []));
    const current = entries.findIndex(e => e.column === selected?.column && e.id === selected.id);
    const start = current < 0 && step < 0 ? 0 : current;
    for (let i = 1; i <= entries.length; i++) {
      const { column, id } = entries[(start + step * i + entries.length) % entries.length];
      const provider = providers[column];
      if (actionKeys.has(sessionKey(provider, id))) {
        jump({ provider, id });
        requestAnimationFrame(focusList);
        return;
      }
    }
    pushSnack(tr("表示中の会話に承認待ち・返答待ちはありません。"));
  }
  function jump(member: Member, cycling = false) {
    setDetailsOpen(false);
    const column = providers.indexOf(member.provider);
    if (column < 0) return;
    jumpPending.current = true;
    if (grouped && folded && allItems.some(item => item.quiet && item.latest.column === column && item.latest.id === member.id)) {
      setFolded(false);
    }
    if (!visible[column].some(s => s.id === member.id)) { setQuery(""); setActionOnly(false); }
    setPreferred({ column, id: member.id }, cycling);
  }
  const [cursorValue, setCursorValue] = useState<string>();
  const cursor = picking ? transferOptions.find(o => o.value === cursorValue) : undefined;
  const sources = composer.view?.draft.sources ?? [];
  const isSourceOption = (o: RouteOption) => sources.some(s => s.provider===o.provider && s.sessionId===o.sessionId);
  const initialTarget = useRef<Member | null>(null);
  useEffect(() => {
    if (!composer.view) initialTarget.current = null;
    const member = initialTarget.current;
    if (!member || !composer.view?.hydrated) return;
    initialTarget.current = null;
    const option = transferOptions.find(o => o.provider===member.provider && o.sessionId===member.id);
    if (option) composer.chooseOption(option);
    else composer.edit({provider:""},true);
  }, [transferKey, composer.view?.hydrated, transferOptions]);
  function toggleSource(o?: RouteOption) {
    const v = composer.view;
    if (!v?.source || !v.hydrated || v.busy || v.recovery) return;
    if (!o?.sessionId || !canTransferFrom(o.provider)) {
      pushSnack(tr("この候補は送信元に追加できません")); return;
    }
    const list = sources.length ? [...sources] : [{provider:v.source.provider, sessionId:v.source.id, scope:"since" as const}];
    const index = list.findIndex(s => s.provider === o.provider && s.sessionId === o.sessionId);
    if (!index) {pushSnack(tr("起点の送信元は外せません"));return;}
    if (index>0) list.splice(index,1);
    else list.push({provider:o.provider,sessionId:o.sessionId,scope:latestOnly(o.provider)?"latest":"since"});
    const clear = activeRoute?.value === o.value;
    const routes = {...v.draft.routes};
    if (clear) {delete routes[o.provider]; pushSnack(tr("送信元に追加したため、宛先を未選択にしました"));}
    composer.edit({sources:list, ...(clear ? {routes,provider:""} : {})}, clear);
  }
  function pickTarget(option = activeRoute) {
    setCursorValue(option?.value);
    setPicking(true);
    board.current?.focus({ preventScroll: true });
  }
  const returnFocus = useRef<"scope" | "note" | null>(null);
  useLayoutEffect(() => {
    if (picking || !returnFocus.current) return;
    const control = returnFocus.current === "scope" ? scopeRef : composerNoteRef;
    returnFocus.current = null;
    control.current?.focus({ preventScroll: !grouped });
  }, [picking]);
  function focusComposerNote() {
    if (picking) {
      returnFocus.current = "note";
      setPicking(false);
    } else composerNoteRef.current?.focus({ preventScroll: !grouped });
  }
  const deferredPass = useRef<PassIntent | null>(null);
  function openSource(provider: Provider, id: string, target: Member | null = null) {
    setCycleOrigin(null);
    const item = adapterInfo(provider);
    if (!item || item.state === "disabled" || !canTransferFrom(provider)) {
      setActionError(tr("このハーネスは転送元にできません。"));
      return;
    }
    initialTarget.current = target;
    composer.open(provider, id);
  }
  function passSelected() {
    if (!selected) return;
    if (checkingSource) {
      void openLocalPass().catch(cause => setActionError(String(cause)));
    } else {
      openSource(providers[selected.column], selected.id);
    }
  }
  const showPass = useEffectEvent((pass: PassIntent) => {
    setHistory(null);
    setBinding(null);
    if (pass.mode === "pass-error") {
      if (pass.error.includes("permission_denied")) access.show({ reason: tr("前面の会話を確認する権限がありません。") });
      if (pass.provider && operationFailure(pass.error).diagnostic) {
        setActionError("");
        composer.open(pass.provider, "", pass.error);
        return;
      }
      composer.returnToBoard();
      setActionError(pass.error);
      return;
    }
    setActionError("");
    setQuery("");
    openSource(pass.provider, pass.id);
  });
  useEffect(() => {
    const pass = deferredPass.current;
    if (!archive && !settingsOpen && pass) {
      deferredPass.current = null;
      showPass(pass);
    }
  }, [archive, settingsOpen]);
  const applyBoardFocus = useEffectEvent((result: BoardFocusResult) => {
    if (result.forRevision > latestWindowRevision.current) {
      if (!earlyFocus.current || result.forRevision > earlyFocus.current.forRevision) earlyFocus.current = result;
      return;
    }
    const pending = pendingFocus.current;
    if (!pending || pending.revision !== result.forRevision) return;
    pendingFocus.current = null;
    if (pending.openedAtMs <= lastBoardInteraction.current || composer.view || archive || history || settingsOpen) return;
    if (result.error) setActionError(result.error);
    if (result.target) setBoardFocus({ target: result.target, openedAtMs: pending.openedAtMs });
  });
  const applyWindowIntent = useEffectEvent((intent: WindowIntent | null) => {
    if (!intent || intent.revision < latestWindowRevision.current) return;
    if (intent.revision === latestWindowRevision.current) {
      if (intent.mode === "board" && !intent.pending) {
        applyBoardFocus({ forRevision: intent.revision, target: intent.target, error: intent.error });
      }
      return;
    }
    pendingFocus.current = null;
    latestWindowRevision.current = intent.revision;
    // Reopening the visible board from System Settings keeps the user's pending action.
    if (intent.mode === "board" && !intent.target && !intent.pending && access.guide) return;
    access.show(null);
    if (intent.mode === "permission") {
      setCheckingSource(false);
      deferredPass.current = null;
      access.show({ reason: tr("前面の会話を操作するには、アクセシビリティの許可が必要です。"), shortcut: true });
      return;
    }
    const transferring = composer.view || composer.waiting || checkingSource || deferredPass.current;
    setCheckingSource(intent.mode === "pass-pending");
    if (intent.mode === "local-pass") {
      if (archive || settingsOpen || history || composer.waiting) return;
      if (composer.view && !composer.view.recovery && !composer.view.error) {
        focusComposerNote();
      } else if (selected) {
        cancelBoardFocus();
        setActionError("");
        openSource(providers[selected.column], selected.id);
      } else {
        setActionError(tr("対象アプリを前面にするか、一覧から送信元を選んでください。"));
      }
      return;
    }
    deferredPass.current = null;
    setHoveredCard(undefined);
    setHoveredOption(undefined);
    if (intent.mode === "pass-pending") {
      cancelBoardFocus();
      composer.cancelOpen();
      return;
    }
    if (intent.mode === "pass" || intent.mode === "pass-error") {
      cancelBoardFocus();
      if (archive || settingsOpen) deferredPass.current = intent;
      else showPass(intent);
      return;
    }
    composer.returnToBoard();
    if (intent.mode === "board") {
      setActionError(intent.openedAtMs > lastBoardInteraction.current ? intent.error ?? "" : "");
      if (intent.pending && intent.openedAtMs > lastBoardInteraction.current) {
        pendingFocus.current = { revision: intent.revision, openedAtMs: intent.openedAtMs };
      }
    }
    setBoardFocus(intent.mode === "board" && intent.target && intent.openedAtMs > lastBoardInteraction.current
      ? { target: intent.target, openedAtMs: intent.openedAtMs }
      : null);
    if (earlyFocus.current && earlyFocus.current.forRevision <= intent.revision) {
      applyBoardFocus(earlyFocus.current);
      earlyFocus.current = null;
    }
    if (intent.mode === "toggle" && !transferring) {
      void hideBoard(intent.revision).catch(cause => setActionError(String(cause)));
    } else if (intent.mode !== "hidden") {
      requestAnimationFrame(() => {
        if (intent.revision === latestWindowRevision.current &&
            (intent.mode !== "board" || intent.openedAtMs > lastBoardInteraction.current)) restoreListFocus();
      });
    }
  });
  const handleWindowBlur = useEffectEvent(() => {
    cancelBoardFocus();
    // The desktop transfer intentionally focuses the recipient before reporting its result.
    if (access.guide || composer.isPasting() || restoringCount.current > 0) return;
    if (composer.view || composer.waiting || checkingSource || deferredPass.current) {
      void leaveBoard(latestWindowRevision.current).catch(cause => setActionError(String(cause)));
    }
  });
  useEffect(() => {
    let active = true;
    const blur = () => handleWindowBlur();
    window.addEventListener("blur", blur);
    // Install the completion listener first. The snapshot also contains the final target
    // if capture or matching finished before both subscriptions became active.
    const ready = (async () => {
      const offFocus = await listen<BoardFocusResult>("baton-board-focus", ({ payload }) => {
        if (active) applyBoardFocus(payload);
      });
      try {
        const offIntent = await listen<WindowIntent>("baton-window-intent", ({ payload }) => {
          if (active) applyWindowIntent(payload);
        });
        return () => { offIntent(); offFocus(); };
      } catch (error) {
        offFocus();
        throw error;
      }
    })();
    void ready.then(async () => {
      if (!active) return;
      const intent = await currentWindowIntent();
      if (active) applyWindowIntent(intent);
    }).catch(cause => { if (active) setActionError(String(cause)); });
    return () => {
      active = false;
      window.removeEventListener("blur", blur);
      void ready.then(off => off()).catch(() => {});
    };
  }, []);
  function focusList() {
    restoreListFocus(true);
  }
  function restoreListFocus(reveal = false) {
    if (document.querySelector("dialog[open], .composer")) return;
    const card = board.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    (card ?? board.current)?.focus({ preventScroll: true });
    // SplitBoard handles scrolling on selection changes and inventory updates.
    if (card?.classList.contains("stream-row")) {
      if (reveal) revealStreamRow(card);
      return;
    }
    (card?.closest(".group-item") ?? card)?.scrollIntoView({ block: "nearest" });
  }
  useEffect(() => {
    void shortcutSettings().then(setShortcuts).catch(cause => setActionError(String(cause)));
    const restore = () => restoreListFocus();
    restore();
    window.addEventListener("focus", restore);
    return () => window.removeEventListener("focus", restore);
  }, []);
  const composing = !!composer.view;
  useLayoutEffect(() => {
    // Until the initial snapshot arrives, let the cursor follow the newest visible
    // group. Navigation and foreground intents still set a preference immediately.
    const provisional = grouped && !preference && completedRevision === undefined;
    if (!provisional && selected !== preferred && (!preferred || preferredColumn)) setPreferred(selected);
    if (document.querySelector(".column-popup")) return;
    if (composing || !document.hasFocus() || document.activeElement === search.current || document.querySelector("dialog[open]")) return;
    if (!jumpPending.current && (rail.current?.contains(document.activeElement) || document.activeElement?.matches("[data-flow]"))) return;
    const cursor = board.current?.querySelector('[aria-pressed="true"]');
    // Background activity may reorder the column while the user reads another card.
    if (order !== "updated" || jumpPending.current || cursor !== document.activeElement) restoreListFocus();
    if (jumpPending.current && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      cursor?.animate(
        [{ outline: "3px solid var(--cursor-ink)", outlineOffset: "5px" }, { outlineOffset: "10px", outlineColor: "transparent" }],
        360,
      );
    }
    jumpPending.current = false;
  }, [selected, preferred, rowIndex, order, pinFirst, placement, composing, archive, group?.id, railTargets, completedRevision]);
  useLayoutEffect(() => {
    if (!boardFocus || composing || archive || history || settingsOpen) return;
    const { target, revision, openedAtMs } = boardFocus;
    const column = providers.indexOf(target.provider);
    if (column < 0) {
      setBoardFocus(null);
      return;
    }
    const foreground = inventory?.[target.provider]?.sessions.find(s => s.id === target.id);
    if (foreground) {
      const viewed = foreground.sideSessions?.filter(side => target.sideTabKey && side.sideTabKey === target.sideTabKey);
      if (target.sideTabKey && !viewed?.length && revision === undefined) {
        setBoardFocus({ target, openedAtMs, revision: refresh + 1 });
        setRefresh(refresh + 1);
        return;
      }
      if (target.sideTabKey && !viewed?.length && revision !== undefined &&
          (completedRevision === undefined || completedRevision < revision)) return;
      if (viewed?.length === 1) acknowledge(target.provider, { ...foreground, sideSessions: viewed }, openedAtMs);
      if (!visible[column].some(s => s.id === target.id)) { setQuery(""); setActionOnly(false); }
      if (document.activeElement === search.current) search.current?.blur();
      setHoveredCard(undefined);
      setFallback(null);
      if (grouped && selected?.column === column && selected.id === target.id) focusList();
      setPreferred({ column, id: target.id });
      setBoardFocus(null);
    } else if (revision === undefined) {
      // The source may have opened a new session since the last inventory fetch.
      setBoardFocus({ target, openedAtMs, revision: refresh + 1 });
      setRefresh(refresh + 1);
    } else if (completedRevision !== undefined && completedRevision >= revision) {
      setBoardFocus(null);
    }
  }, [boardFocus, composing, archive, history, settingsOpen, inventory, visible, completedRevision, refresh]);

  const visibleOptions = useMemo(() => {
    const ids = visible.map(column => new Set(column.map(s => s.id)));
    return transferOptions.filter(o => !o.sessionId || (ids[providers.indexOf(o.provider)]?.has(o.sessionId) ?? o.kind === "linked"));
  }, [visible, transferOptions]);
  const destinations = visibleOptions.filter(o => !isSourceOption(o));
  const columnCycles = new Map(providers.map(provider => {
    const routes = providerCycleRoutes(destinations, provider);
    return [provider, {routes, next: stepRoute(routes, activeRoute, 1)}];
  }));
  function chooseDestination(option: RouteOption) {
    composer.chooseOption(option);
    if (!grouped) return;
    const row = board.current?.querySelector<HTMLElement>(`.stream-row[data-route-value="${CSS.escape(option.value)}"]`);
    if (row) revealStreamRow(row);
  }
  const cycleTransferTarget = (kind: "linked" | "new", direction: 1 | -1) => {
    const list = cycleRoutes(destinations, kind);
    const next = stepRoute(list, activeRoute, direction);
    if (next) { chooseDestination(next); setCursorValue(next.value); }
  };
  const cycleColumnTarget = (provider: Provider) => {
    const next = columnCycles.get(provider)?.next;
    if (next) { chooseDestination(next); setCursorValue(next.value); }
  };

  async function confirmBind(target: Session) {
    if (!binding || binding.busy) return;
    setBinding(prev => prev ? { ...prev, busy: true, error: "" } : null);
    try {
      const result = await bindSlot(binding.group.id, binding.slot.memberId, target.id, binding.confirm);
      const label = binding.slot.shortLabel;
      const col = providers.indexOf(binding.slot.provider);
      setBinding(null);
      setPreferred({ column: col, id: target.id });
      pushSnack(result.message ?? tr("{0} を「{1}」に紐付けました", label, target.title || tr("（無題）")), "success");
    } catch (cause) {
      setBinding(prev => prev ? { ...prev, busy: false, error: String(cause) } : null);
    }
  }

  const bindCandidates = useMemo(() => {
    if (!binding) return new Set<string>();
    const col = providers.indexOf(binding.slot.provider);
    if (col < 0) return new Set<string>();
    return new Set(rows[col].filter((s): s is Session => !!s && bySession[col].get(s.id)?.id !== binding.group.id).map(s => s.id));
  }, [binding, rows, bySession]);
  const bindingSlotId = binding?.slot.memberId;
  const bindCandidateCount = bindCandidates.size;
  useEffect(() => {
    if (composer.view) setBinding(null);
  }, [composer.view]);
  useEffect(() => {
    if (!bindingSlotId || !bindCandidateCount) return;
    requestAnimationFrame(() => {
      if (board.current?.querySelector("[data-bind-candidate=true]:focus")) return;
      const first = board.current?.querySelector<HTMLButtonElement>("[data-bind-candidate=true]:enabled");
      first?.focus({ preventScroll: true });
    });
  }, [bindingSlotId, bindCandidateCount]);

  const navigate = useEffectEvent((e: KeyboardEvent) => {
    setHoveredCard(undefined);
    if (grouped) setHoveredOption(undefined);
    if (document.querySelector(".column-popup") || access.guide || document.querySelector("dialog.draft-picker[open]") || settingsOpen || e.isComposing || e.keyCode === 229) return;
    if (help.current?.matches(":popover-open")) {
      if (e.key === "Escape") return;
      help.current.hidePopover();
    }
    if (document.querySelector("dialog.offlist-dialog[open]")) return;
    const modified = e.metaKey || e.ctrlKey || e.altKey;
    const command = e.metaKey && !e.ctrlKey && !e.altKey;
    const commandOnly = command && !e.shiftKey;
    const key = e.key.toLowerCase();
    if (commandOnly && key === ",") {
      e.preventDefault();
      if (shortcuts && !archive && !history) setSettingsOpen(true);
      return;
    }
    if (composer.view) {
      const inSearch = e.target === search.current;
      const inBoard = e.target instanceof Element && board.current?.contains(e.target) && !e.target.closest(".composer");
      const canSwitch = !composer.view.recovery && !composer.view.busy && !!composer.view.source;

      if (commandOnly && key === "f") {
        search.current?.focus();
        search.current?.select();
      } else if (commandOnly && e.key === "Enter") {
        if (inBoard && picking && canSwitch) toggleSource(cursor);
        else if (e.target instanceof Element && e.target.closest(".composer")?.querySelector(".paste:enabled")) composer.paste();
      } else if (command && (key === "l" || key === "n") && canSwitch) {
        cycleTransferTarget(key === "l" ? "linked" : "new", e.shiftKey ? -1 : 1);
      } else if (commandOnly && /^[1-9]$/.test(key) && Number(key) <= providers.length && canSwitch) {
        cycleColumnTarget(providers[Number(key) - 1]);
      } else if (modified) {
        return;
      } else if (inSearch) {
        if (e.key === "ArrowDown" || e.key === "Enter" || e.key==="Tab") {
          if (query.trim() && canSwitch) {
            const searchMatches = filteredVisible.map(column => new Set(column.map(card => card.id)));
            let firstMatch = grouped ? items.flatMap(item => [item.latest, ...item.members])
              .find(m => m.option && searchMatches[m.column].has(m.id))?.option : undefined;
            const rowCount = Math.max(...rows.map(column => column.length));
            for (let row = 0; row < rowCount && !firstMatch; row++) {
              for (let col = 0; col < rows.length; col++) {
                const card = rows[col][row];
                if (!card || !searchMatches[col].has(card.id)) continue;
                firstMatch = transferOptionMaps[col].get(card.id);
                if (firstMatch) break;
              }
            }
            if (!firstMatch) {
              e.preventDefault();
              pushSnack(tr("該当する宛先なし"));
              return;
            }
            pickTarget(firstMatch);
            e.preventDefault(); return;
          }
          pickTarget();
        } else if (e.key === "Escape") {
          if (query) setQuery("");
          else if (composer.view.recovery) void composer.close();
          else focusComposerNote();
        } else return;
      } else if (inBoard) {
        if (e.key === "/") {
          search.current?.focus();
          search.current?.select();
        } else if ((key === "l" || key === "n") && canSwitch) {
          cycleTransferTarget(key === "l" ? "linked" : "new", e.shiftKey ? -1 : 1);
        } else if (/^[1-9]$/.test(key) && Number(key) <= providers.length && canSwitch) {
          cycleColumnTarget(providers[Number(key) - 1]);
        } else if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(e.key) && canSwitch) {
          const next = grouped ? moveDestination(items, slots, cursor, e.key) : moveTransferTarget(
            transferOptions,
            rows,
            cursor,
            composer.view.provider,
            e.key as "ArrowDown" | "ArrowUp" | "ArrowLeft" | "ArrowRight",
          );
          if (next) setCursorValue(next.value);
        } else if (e.key === "Tab" && e.target === board.current && !e.shiftKey && canSwitch) {
          if (picking) {
            returnFocus.current = "scope";
            setPicking(false);
          } else scopeRef.current?.focus();
        } else if (e.key === "Enter" && e.target === board.current) {
          if (cursor) choose(cursor);
        } else if (e.key === "Escape") {
          if (query) setQuery("");
          else if (composer.view.recovery) void composer.close();
          else focusComposerNote();
        } else return;
      } else if (e.key === "Tab" && !e.shiftKey && e.target === composerNoteRef.current && canSwitch) {
        pickTarget();
      } else if (e.key === "Escape") {
        void composer.close();
      } else return;
      e.preventDefault();
      return;
    }
    if (binding) {
      if (e.key === "Escape" && !binding.busy) {
        setBinding(null);
        e.preventDefault();
      } else if (!binding.busy && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        const candidates = [...(board.current?.querySelectorAll<HTMLButtonElement>("[data-bind-candidate=true]:enabled") ?? [])];
        if (candidates.length) {
          const index = candidates.indexOf(document.activeElement as HTMLButtonElement);
          const next = index === -1
            ? (e.key === "ArrowDown" ? 0 : candidates.length - 1)
            : (index + (e.key === "ArrowDown" ? 1 : -1) + candidates.length) % candidates.length;
          candidates[next].focus();
          e.preventDefault();
        }
      }
      return;
    }
    if (archive || history || e.target instanceof HTMLSelectElement) return;
    const editing = e.target === search.current;
    const graphButton = e.target instanceof HTMLElement && e.target.dataset.flow;
    if (grouped && !editing && !modified && !detailsOpen) {
      const side = e.key==="ArrowLeft" ? "left" : e.key==="ArrowRight" ? "right" : null;
      if (graphButton && e.key==="Escape") {
        focusList(); e.preventDefault(); return;
      }
      if (side && graphButton && graphButton !== "center" && side !== graphButton) {
        const center = board.current?.querySelector<HTMLButtonElement>('[data-flow="center"]');
        if (center) center.focus();
        else focusList();
        e.preventDefault(); return;
      }
      if (key==="i") {
        board.current?.querySelector<HTMLButtonElement>(".inspector-head button")?.focus();
        e.preventDefault();return;
      }
      if (graphButton && key==="p" && (e.target as HTMLElement).ariaPressed !== "true") {
        (e.target as HTMLElement).parentElement?.querySelector<HTMLButtonElement>(".flow-send")?.click();
        e.preventDefault(); return;
      }
      if (side || (graphButton && ["ArrowUp","ArrowDown"].includes(e.key))) {
        const buttons = Array.from(board.current?.querySelectorAll<HTMLButtonElement>('[data-flow="'+(side||graphButton)+'"]:enabled') ?? []);
        const index = buttons.findIndex(b => b === e.target);
        buttons[Math.max(0,index+(e.key==="ArrowUp"?-1:1))]?.focus();
        e.preventDefault();return;
      }
    }
    if (detailsOpen && e.key === "Escape") {
      setDetailsOpen(false);
      focusList();
    } else if (!modified && !editing && selected && key === "i") {
      if (!e.repeat) {
        setDetailsOpen(!detailsOpen);
        if (detailsOpen) focusList();
      }
    } else if ((commandOnly && (key === "f" || key === "k")) || (!modified && !editing && key === "/")) {
      search.current?.focus();
      search.current?.select();
    } else if (modified) return;
    else if (((nextPartner && key === "l") || ((nextPartner || (grouped && group)) && e.key === "F6"))
        && e.target instanceof Node && (board.current?.contains(e.target) || (e.key !== "F6" && rail.current?.contains(e.target)))) {
      if (e.key === "F6") {
        if (e.shiftKey) search.current?.focus();
        else {
          setDetailsOpen(true);
          requestAnimationFrame(() => (rail.current?.querySelector<HTMLButtonElement>("button:enabled") ?? rail.current)?.focus());
        }
      } else {
        const partner = e.shiftKey ? adjacentMember(partners, partnerIndex, -1) : nextPartner;
        if (!partner) return;
        cycleTo(partner);
      }
    } else if (e.key === "Escape") {
      if (query) {
        setQuery("");
        if (!editing && order === "updated") requestAnimationFrame(focusList);
      } else if (filteringActions) {
        setActionOnly(false);
        requestAnimationFrame(focusList);
      } else if (editing) focusList();
      else void hideBoard().then(() => setActionError(""), cause => setActionError(tr("ウィンドウを隠せませんでした。") + String(cause)));
    } else if (editing && ["ArrowDown", "Enter"].includes(e.key)) {
      if (!grouped && selected && e.key === "ArrowDown") {
        search.current?.blur();
        setPreferred(moveSelection(selected, e.key));
      } else focusList();
    } else if (!editing && key === "n") {
      if (!e.repeat) jumpAction(e.shiftKey ? -1 : 1);
    } else if (!editing && e.key.toLowerCase() === "v") {
      if (!e.repeat) changeOrder(sortModes[(sortModes.indexOf(order) + (e.shiftKey ? sortModes.length - 1 : 1)) % sortModes.length]);
    } else if (!editing && e.key.toLowerCase() === "s") {
      if (!e.repeat) {
        togglePins();
        if (order === "updated") requestAnimationFrame(focusList);
      }
    } else if (!editing && e.key.toLowerCase() === "p" && selected) {
      if (!e.repeat) passSelected();
    } else if (!editing && !e.repeat && e.key.toLowerCase() === "a" && selectedProvider && adapterInfo(selectedProvider)?.capabilities.includes("archive")) {
      beginArchive();
    } else if (!editing && e.key.toLowerCase() === "h" && group) {
      setHistory(group);
    } else if (!editing && selected && ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(e.key)) {
      const next = moveSelection(selected, e.key);
      if (next !== selected && rail.current?.contains(document.activeElement)) jumpPending.current = true;
      setPreferred(next);
    } else return;
    e.preventDefault();
  });
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => navigate(event);
    document.addEventListener("keydown", cancelBoardFocus, true);
    document.addEventListener("keydown", keydown);
    return () => {
      document.removeEventListener("keydown", cancelBoardFocus, true);
      document.removeEventListener("keydown", keydown);
    };
  }, []);

  // Build per-column transfer helpers
  const memberLabelsByCol = useMemo(() => {
    const maps = providers.map(() => new Map<string, string>());
    const participants = composer.view?.source?.participants ?? [];
    if (participants.length) {
      for (const provider of providers) {
        const same = participants.filter(p => p.provider === provider);
        if (same.length < 2) continue;
        const col = providers.indexOf(provider);
        for (const p of same) {
          if (p.sessionId) maps[col].set(p.sessionId, p.shortLabel);
        }
      }
    }
    return maps;
  }, [composer.view?.source?.participants, catalog]);

  const hoveredGroup = hoveredCard && rows[hoveredCard.column]?.some(s => s?.id === hoveredCard.id)
    ? bySession[hoveredCard.column].get(hoveredCard.id)
    : undefined;
  const activeGroup = composer.view ? undefined : (hoveredGroup ?? group);
  const activeCard = hoveredGroup ? hoveredCard : selected;
  const activeOrigin: BatonOrigin | undefined = activeGroup && activeCard
    ? { groupId: activeGroup.id, column: activeCard.column, id: activeCard.id, edges: activeGroup.edges }
    : undefined;
  const activeDirectPartners = useMemo(
    () => (activeGroup && activeCard ? directPartnerKeys(activeGroup, providers[activeCard.column], activeCard.id) : null),
    [activeGroup, activeCard],
  );
  const composerGroup = useMemo(
    () => (composer.view?.source?.pairId ? groups.find(g => g.id === composer.view?.source?.pairId) : undefined),
    [composer.view?.source?.pairId, groups],
  );

  const transferBridge: TransferBridge | undefined = composer.view?.source
    ? {
        source: {
          provider: composer.view.source.provider,
          id: composer.view.source.id,
          memberId: composer.view.source.sourceMemberId,
        },
        target: activeRoute
          ? {
              provider: activeRoute.provider,
              value: activeRoute.value,
              sessionId: activeRoute.sessionId,
              memberId: activeRoute.memberId,
              dashed: activeRoute.kind === "new" || !!activeRoute.pending,
            }
          : undefined,
        hover: hoveredOption
          ? {
              provider: hoveredOption.provider,
              value: hoveredOption.value,
              sessionId: hoveredOption.sessionId,
              memberId: hoveredOption.memberId,
            }
          : undefined,
        lost: !!composer.view.lostTarget && !activeRoute,
        edges: composerGroup?.edges,
      }
    : undefined;

  useLayoutEffect(() => {
    if (!grouped && cursor) board.current?.querySelector<HTMLElement>('[data-picker-cursor=true]')?.scrollIntoView({block:"nearest",inline:"nearest"});
  }, [grouped,cursor?.value]);
  useLayoutEffect(() => {
    if (grouped) return;
    const col = activeRoute && providers.indexOf(activeRoute.provider);
    if (col != null && col >= 0) board.current?.children[col]?.scrollIntoView({inline: "nearest", block: "nearest"});
  }, [activeRoute?.value, catalog]);

  const dateHeadings = useMemo(() => order === "updated"
    ? rows.map(column => updateHeadings(column, statusTime, pinFirst)) : [],
    [order, rows, statusTime, pinFirst]);
  const bridgeLayoutKey = useMemo(
    () => [
      providers.join(","),
      JSON.stringify(composer.view?.draft.sources),
      order,
      pinFirst,
      placement,
      query,
      composing ? "transfer" : "browse",
      activeRoute?.value ?? "",
      JSON.stringify(dateHeadings),
      rows.map(col => col.map(s => s?.id ?? "").join(",")).join("|"),
    ].join("::"),
    [order, pinFirst, placement, query, composing, activeRoute?.value, rows, dateHeadings, composer.view?.draft.sources],
  );

  const srcShort = composer.view ? sourceShortLabel(composer.view.source, composer.view.provider) : "";
  const srcAnchorLabel = composer.view?.source
    ? tr("送信元 · {0} · {1}", srcShort, composer.view.source.title || tr("（無題）"))
    : undefined;
  const sourceGroupNumber = groups.find(g => g.id === composer.view?.source?.pairId)?.number;
  const targetDisplay = activeRoute ? optionDisplayLabel(activeRoute, inventory, sourceGroupNumber) : undefined;
  let unavailableTargetLabel: string | undefined;
  if (!activeRoute && activeProvider && selectedRouteValue && !composer.view?.lostTarget && !hasConfirmedColumn(activeProvider, inventory)) {
    const target = adapterInfo(activeProvider);
    unavailableTargetLabel = !target || target.state === "disabled" ? tr("宛先のハーネスが無効または未導入です")
      : target.state === "hidden" ? tr("宛先の列を表示してください")
      : error || inventory?.[activeProvider]?.error || archiveUnknown(activeProvider, inventory)
      ? tr("{0} の宛先を確認できません。再取得後に送信できます", activeProvider)
      : tr("{0} の宛先を確認中…", activeProvider);
  }
  const checkingTarget = !!composer.view && !composer.view.error && (!composer.view.hydrated || selectedOption?.checkingWorkspace);
  const targetAnchorLabel = targetDisplay ? tr("送信先 · {0}", targetDisplay) : undefined;
  const lost = !activeRoute && !composer.view?.recovery ? composer.view?.lostTarget : undefined;
  const lostNewFallback = lost
    ? transferOptions.find(o => o.kind === "new" && !o.checkingWorkspace && o.provider === lost.provider)
    : undefined;

  function headingProps(provider: Provider, columnIndex: number): React.ComponentProps<typeof ProviderHeading> {
    return {
      provider, columnIndex, statusTime, data: inventory?.[provider], count: visible[columnIndex].length,
      searching: filtering, transferMode: composing && !grouped,
      transferDisabled: !transferSource || !!composer.view?.busy || !!composer.view?.recovery,
      onCycleColumn: columnCycles.get(provider)?.routes.length ? () => {
        cycleColumnTarget(provider);
        focusComposerNote();
      } : undefined,
      onDismissDiagnostic: report => void dismissDiagnostic(provider, report).then(
        ({ dismissed }) => {
          if (!dismissed) pushSnack(tr("診断が更新されたため、新しい警告を残しました。"));
          setRefresh(n => n + 1);
        },
        () => pushSnack(tr("診断を確認済みにできませんでした。")),
      ),
    };
  }
  const detailsButton = <button className="details-toggle" title={tr("詳細と連携操作（I）")} aria-label={tr("詳細と連携操作")} aria-expanded={detailsOpen}
    onClick={() => setDetailsOpen(!detailsOpen)}>•••</button>;
  const actions = !composer.view && !binding && selected && session ? <div className="card-actions">
    <button title={tr("開く（Enter）")} onClick={() => void openRow(selected.column, session)}>{tr("開く")}</button>
    <button title={tr("Baton を渡す（P）")} aria-label={tr("Baton を渡す")} disabled={!canTransferFrom(providers[selected.column])}
      onClick={passSelected}>⚡P</button>
    {detailsButton}
  </div> : undefined;
  const inline = grouped && providers.length > 0;
  const selectingTarget = picking && !composer.view?.recovery;
  const form = composer.view && <Composer key={composer.view.key} model={composer} route={activeRoute}
    inventory={inventory} options={transferOptions}
    pendingCount={composerGroup?.unconfirmed?.length ?? 0}
    openPending={async () => {
      if (composerGroup && await composer.close()) openDrafts(composerGroup.id);
    }}
    targetLabel={targetDisplay ?? (lost ? (inline ? describeLostRoute(lost.route, lost.provider)+tr(" · 宛先を再選択してください") : tr("宛先を再選択してください")) : unavailableTargetLabel ? (inline ? unavailableTargetLabel : activeProvider + tr(" · 未確認"))
      : loadFailed ? tr("未確認") : checkingTarget ? tr("確認中…") : undefined)}
    lostNewFallback={lostNewFallback} pickTarget={pickTarget} noteRef={composerNoteRef} scopeRef={scopeRef}/>;
  function choose(option: RouteOption) {
    if (isSourceOption(option)) {pushSnack(tr("送信元に選択中です。先に送信元から外してください"));return;}
    chooseDestination(option);
    focusComposerNote();
  }
  function canBind(entry: Entry) {
    return !!binding && !binding.busy && binding.slot.provider === providers[entry.column] && bindCandidates.has(entry.id);
  }
  const originId = activeOrigin ? providers[activeOrigin.column] : composer.view?.source?.provider;
  const columnKeys = providers.length > 1 ? "1〜" + Math.min(providers.length, 9) : "1";
  const refreshError = [
    error && tr("一覧を更新できませんでした。") + error,
    inventory?.baton?.error && tr("連携記録を読み込めませんでした（{0}）", inventory.baton.error),
  ].filter(Boolean).join(" ");
  return <PermissionContext.Provider value={access}><CancellationContext.Provider value={{
    protectedOwners: composer.protectedOwners,
    completed(message, edit) {
      pushSnack(message);
      setRefresh(n => n + 1);
      if (edit) {
        setHistory(null);
        setPicker(undefined);
        openSource(edit.provider, edit.id);
      }
    }
  }}><main data-transfer-mode={composer.view ? "true" : undefined} data-hover-pending={hoverPending || undefined}
    onMouseMoveCapture={hoverPending ? event => {
      if (!event.movementX && !event.movementY) return;
      setMouseMovedInView(transferKey);
      const button = (event.target as Element).closest<HTMLButtonElement>("button[data-route-value]:enabled");
      setHoveredOption(transferOptions.find(option => option.value === button?.dataset.routeValue));
    } : undefined}
    onPointerDownCapture={event => {
      cancelBoardFocus();
      if (!(event.target as Element).closest(".board-panel, .details-toggle")) setDetailsOpen(false);
    }}>
    <header>
      <label className="search"><span aria-hidden="true">⌕</span>
        <input ref={search} onFocus={() => { setDetailsOpen(false); if (composer.view?.source && !composer.view.recovery) setPicking(true); }} value={query} onChange={e => { cancelBoardFocus(); setQuery(e.target.value); }} aria-label={tr("セッションを検索")}
          placeholder={checkingSource || refreshError ? tr("検索") : composer.view ? tr("転送中もセッションを検索（⌘F / ボードから /）") : tr("セッションを検索（タイトル・プロジェクト・状態）")} autoComplete="off"/>
        {checkingSource ? <small className="board-status" role="status">{tr("送信元の会話を確認中…")}</small>
          : refreshError ? <small className="board-status" role="alert" aria-label={refreshError} title={refreshError}>
            {error ? tr("一覧の更新に失敗") : tr("連携の更新に失敗")}
          </small>
          : <kbd>{composer.view ? "⌘F" : "/"}</kbd>}
      </label>
      {!composer.view && !binding && <button aria-pressed={actionOnly} disabled={!actionOnly && !actionKeys.size}
        title={tr("承認待ち・返答待ちに絞り込み（次へ N ／ 前へ ⇧N）")}
        onClick={() => { setActionOnly(!actionOnly); requestAnimationFrame(focusList); }}>{tr("要対応")} {actionKeys.size}</button>}
      <div className="sort-modes" role="group" aria-label={tr("セッションの並び順")}>
        {sortModes.map((mode, i) => <button key={mode} aria-pressed={order === mode}
          onClick={() => { changeOrder(mode); if (!composer.view) requestAnimationFrame(focusList); }}>{[tr("最終更新順"), tr("ワークスペースで横揃え"), tr("連携と進捗")][i]}</button>)}
      </div>
      <button aria-pressed={pinFirst} title={tr("ピン優先（S）")} onClick={() => { togglePins(); if (!composer.view) requestAnimationFrame(focusList); }}>{tr("ピン優先")}</button>
      <ColumnMenu controls={controls} settings={() => setSettingsOpen(true)}/>
      <button disabled={!shortcuts} aria-keyshortcuts="Meta+," title={tr("設定（⌘,）")} onClick={() => setSettingsOpen(true)}>{tr("設定")}</button>
      <button popoverTarget="board-help" aria-label={tr("操作ガイド")}>?</button>
    </header>
    {access.status?.trusted === false && catalog.some(a => a.foregroundRequiresAccessibility && a.state !== "disabled") && <div className="transfer-banner warning-banner">
      <span>{tr("アクセシビリティが未許可です。未読表示や会話を開く操作、自動貼り付けに制限があります。")}</span>
      <button onClick={() => access.show({ reason: tr("未読の読み取り、会話を開く操作、自動貼り付けに使用します。") })}>{tr("設定手順を開く")}</button>
    </div>}
    {order === "workspace" && pinFirst && <div className="pin-placement" role="group" aria-label={tr("ピンの配置")}>
      <span>{tr("ピンの配置")}</span>
      {(["top", "within"] as const).map(value => <button key={value} aria-pressed={placement === value}
        onClick={() => { setPlacement(value); localStorage.setItem("board-pin-placement", value); if (!composer.view) requestAnimationFrame(focusList); }}>
        {value === "top" ? tr("最上段にまとめる") : tr("ワークスペース内で優先")}
      </button>)}
    </div>}
    {composer.view && !inline && (
      <div className="transfer-ribbon" role="region" aria-label={tr("転送モード")}>
        <span className="transfer-ribbon-pill">{tr("⚡ Baton を渡す")}</span>
        <strong style={providerStyle(composer.view.provider)} title={composer.view.source?.title}>
          {srcShort}{composer.view.source ? ` · ${composer.view.source.title || tr("（無題）")}` : ""}
        </strong>
        <span className="transfer-ribbon-arrow" aria-hidden="true">→</span>
        {lost ? <strong role="alert" className="missing-label" title={describeLostRoute(lost.route, lost.provider)}>
          {tr("元の送信先が見つかりません（")}{describeLostRoute(lost.route, lost.provider)}）
        </strong> : <strong className={activeRoute ? "target-label" : checkingTarget || unavailableTargetLabel ? "checking-label" : "missing-label"} style={activeRoute && providerStyle(activeRoute.provider)} title={targetDisplay}>
          {targetDisplay ?? unavailableTargetLabel ?? (loadFailed ? tr("宛先未確認") : checkingTarget ? tr("宛先を確認中…")
            : composer.view.source ? tr("送信先を選んでください") : composer.view.error ? tr("送信元未取得") : tr("取得中…"))}
        </strong>}
        <div className="transfer-ribbon-actions">
          {composer.view.source && !composer.view.recovery && (
            <>
              <button disabled={composer.view.busy} onClick={picking ? focusComposerNote : () => pickTarget()}>
                {picking ? tr("入力に戻る ↵") : tr("宛先を選ぶ ⇥")}
              </button>
              {(["linked", "new"] as const).map(kind => <button key={kind} type="button"
                disabled={composer.view?.busy || !visibleOptions.some(option => option.kind === kind)}
                onClick={() => { cycleTransferTarget(kind, 1); focusComposerNote(); }}>
                {kind === "linked" ? tr("連携先") : tr("新規")} <kbd>{kind === "linked" ? "⌘L" : "⌘N"}</kbd>
              </button>)}
            </>
          )}
          <button
            type="button"
            disabled={composer.view.busy}
            onClick={() => void composer.close()}
          >{tr("閉じる")} <kbd>Esc</kbd></button>
        </div>
      </div>
    )}
    {binding && (
      <div className="transfer-ribbon bind-ribbon" role="region" aria-label={tr("紐付け先を選択")}>
        <span className="transfer-ribbon-pill">{tr("🔗 紐付け先を選択")}</span>
        <strong className={binding.slot.provider}>{binding.slot.shortLabel}</strong>
        <span className="transfer-ribbon-arrow" aria-hidden="true">→</span>
        <span>
          {bindCandidates.size > 0
            ? tr("{0} の未連携セッションをクリックしてください", binding.slot.provider)
            : tr("{0} に紐付け可能な未連携セッションがありません", binding.slot.provider)}
        </span>
        <div className="transfer-ribbon-actions">
          <label className="bind-confirm-toggle">
            <input
              type="checkbox"
              checked={binding.confirm}
              disabled={binding.busy}
              onChange={e => setBinding(prev => prev ? { ...prev, confirm: e.target.checked } : null)}
            />
            <span>{tr("未確認転送も完了にする")}</span>
          </label>
          <button type="button" disabled={binding.busy} onClick={() => setBinding(null)}>
            {tr("キャンセル")} <kbd>Esc</kbd>
          </button>
        </div>
      </div>
    )}
    {binding?.error && <div role="alert" className="transfer-banner error-banner">
      <span>{binding.error}</span>
    </div>}
    {composer.view?.error && composerFailure && <div role="alert" className="transfer-banner error-banner">
      <div className="banner-copy">
        <strong>{composerFailure.message}</strong>
        {!composer.view.source && <small>{tr("ボードの")} {composer.view.provider} {tr("から送信元を選ぶこともできます。")}</small>}
      </div>
      <div className="banner-actions">
        {!composer.view.source && <button type="button" onClick={() => void composer.retry()}>{tr("再試行")}</button>}
        {composerFailure.diagnostic && <DiagnosticCopy report={composerFailure.diagnostic}/>}
      </div>
    </div>}
    {composer.view?.recovery && (
      <div role="status" className="transfer-banner warning-banner recovery-banner">
        <div className="banner-copy">
          <strong>{tr("貼り付け後の確認が必要です")}{composer.view.recovery.recipientLabel ? tr("（宛先: {0}）", composer.view.recovery.recipientLabel) : ""}</strong>
          <small>{composer.view.recovery.reason}{composer.view.recovery.copied ? tr(" · 本文はクリップボードへコピー済みです。") : ""}</small>
        </div>
        <TransferActions
          recipient={activeProvider || undefined}
          key={composer.view.recovery.token}
          diagnostic={composer.view.recovery.diagnostic}
          token={composer.view.recovery.token}
          getWindowRevision={() => latestWindowRevision.current}
          onRestoringChange={active => { restoringCount.current += active ? 1 : -1; }}
          changed={composer.finish}
        />
      </div>
    )}
    {shortcuts?.enabled[2] && !shortcuts.available[2] && <p className="warning">{shortcuts.labels[2]} {tr("を登録できませんでした。設定で連携先を開くキーを変更または無効にできます。")}</p>}
    {shortcuts?.enabled[1] && !shortcuts.available[1] && <p className="warning">{shortcuts.labels[1]} {tr("を登録できませんでした。一覧から P で渡せます。")}</p>}
    {shortcuts?.enabled[0] && !shortcuts.available[0] && <p role="alert" className="warning">{shortcuts.labels[0]} {tr("を登録できませんでした。一覧はそのまま利用できます。")}</p>}
    {composer.waiting && <div role="status" className="warning">
      {tr("処理が終わり次第、転送フォームを開きます。")}
      <button onClick={composer.cancelOpen}>{tr("キャンセル")}</button>
    </div>}
    {composer.hiddenNotice && <div role="status" className="warning">
      <FailureDetail error={composer.hiddenNotice}/> <button onClick={composer.resume}>{tr("連携入力欄を開く")}</button>
    </div>}
    {!composer.view && composer.retained.map(form => <div key={form.view.key} role="status" className="warning">
      {form.view.provider} {tr("の下書きが残っています。")}
      <button onClick={() => composer.resumeRetained(form)}>{tr("連携入力欄を開く")}</button>
      <button onClick={() => composer.discardRetained(form)}>{tr("破棄")}</button>
    </div>)}
    {grouped && jevStatus === "error" && !composer.view && <p role="alert" className="warning">
      {tr("対話の傾向の TypeSafe API キーを確認できませんでした。")}<button type="button" onClick={() => setJevRetry(n => n + 1)}>{tr("再試行")}</button>
    </p>}
    {actionError && <p role="alert" className="warning"><FailureDetail error={actionError}/></p>}
    {launch && launchFailure && <div className="transfer-banner warning-banner" role="alert">
      <span>{launch.provider}「{launch.session.title || tr("（無題）")}{tr("」を開けませんでした。")}{launchFailure.message}</span>
      <div className="banner-actions">
        {adapterInfo(launch.provider)?.reconcileArchives && <button type="button" onClick={() => {
          void copyText(launch.session.id).then(() => setCopyStatus(tr("コピーしました")), e => setCopyStatus(String(e)));
        }}>{tr("会話 ID をコピー")}</button>}
        {launchFailure.diagnostic && <DiagnosticCopy report={launchFailure.diagnostic}/>}
        <small role="status">{copyStatus}</small>
      </div>
    </div>}
    <div className="board-wrap" ref={boardWrap} style={originId ? {"--origin-ink": adapterColor(originId)} as React.CSSProperties : undefined}>
      <div onClickCapture={event => {
          if (!event.metaKey || !composer.view) return;
          const value = (event.target as Element).closest<HTMLElement>("[data-route-value]")?.dataset.routeValue;
          if (value) {
            event.preventDefault(); event.stopPropagation();
            toggleSource(transferOptions.find(o=>o.value===value));
            if (picking) board.current?.focus();
          }
        }}
        className={grouped ? "board split" : order === "updated" ? "board" : "board aligned workspace-mode"}
        style={{
          "--columns": Math.max(1, providers.length),
          "--column-min": providers.length > 3 ? "275px" : "0px",
        } as React.CSSProperties}
        ref={board} tabIndex={composer.view ? 0 : -1} aria-label={tr("セッション一覧")}>
        {!loadedCatalog && settingsError && <div className="empty-columns">{settingsError}
          <button disabled={saving} onClick={() => void configure(undefined, true)}>{tr("再試行")}</button></div>}
        {loadedCatalog && !providers.length && <div className="empty-columns">{tr("表示中のハーネスがありません。")}
          <button onClick={() => setSettingsOpen(true)}>{tr("設定を開く")}</button></div>}
        <ObservationScope enabled={observation !== "off"}>
        {grouped && !!providers.length && <SplitBoard pinFirst={pinFirst} observation={observation} items={items} selected={selected} statusTime={statusTime}
          headings={providers.map((p, i) => <ProviderHeading key={p} {...headingProps(p, i)}/>)}
          loading={!inventory && !error} inventory={inventory} history={setHistory} jump={cycleTo}
          focusAfterObservation={composer.view ? focusComposerNote : focusList}
          cycleOrigin={cycling ? originItem : undefined} notify={pushSnack}
          archive={selectedProvider && adapterInfo(selectedProvider)?.capabilities.includes("archive") ? beginArchive : undefined}
          folded={folded} quietCount={quietCount} toggleFold={()=>{localStorage.setItem("fold-handed-off",String(!folded));setFolded(!folded);}}
          binding={binding ? canBind : undefined} bind={entry => void confirmBind(entry.session)}
          openDrafts={openDrafts} details={detailsButton} select={setPreferred}
          open={entry => void openRow(entry.column, entry.session)}
          pass={entry => openSource(providers[entry.column], entry.id)}
          sendTo={member => { if (selected) openSource(providers[selected.column], selected.id, member); }}
          transfer={composer.view ? {
            key: composer.view.key,
            hydrated: composer.view.hydrated,
            loadingOptions: !!composer.view.loadingOptions,
            form, source:transferSource, sources, options:transferOptions, cursor, activeRoute,
            slots: composer.view.recovery ? [] : slots, columnCycles,
            close: () => void composer.close(), busy:composer.view.busy,
            origin:transferSource ?? composer.view.opening,
            disabled: !!composer.view.busy || !!composer.view.recovery, choose,
            retry: entry => void composer.retry(entry.id),
          } : undefined}/>}
        </ObservationScope>
        {!grouped && providers.map((p, i) => <SessionColumn
          key={p}
          {...headingProps(p, i)}
          openDrafts={openDrafts}
          actions={actions}
          rows={rows[i]}
          dates={dateHeadings[i]}
          headings={headings}
          onHoverCard={setHoveredCard}
          activeOrigin={activeOrigin}
          directPartners={activeDirectPartners}
          groupsBySession={bySession[i]}
          sourceProvider={composer.view?.source?.provider ?? composer.view?.provider}
          sourceLabel={composer.view?.source?.provider === p ? srcAnchorLabel : undefined}
          targetLabel={activeRoute?.provider === p ? targetAnchorLabel : undefined}
          newChatNotice={adapterInfo(p)?.projectWorkspace ? composer.view?.source?.newChatNotice : undefined}
          topSlots={topSlotsByCol[i]}
          activeRouteValue={activeRoute?.provider === p ? activeRoute.value : undefined}
          optionBySessionId={transferOptionMaps[i]}
          memberLabels={memberLabelsByCol[i]}
          onSelectOption={choose}
          onHoverOption={hoverPending ? undefined : setHoveredOption}
          extraSources={sources.filter(s=>s.provider===p).map(s=>s.sessionId)} cursorValue={cursor?.value}
          sourceId={composer.view?.source?.provider === p ? composer.view.source.id : undefined}
          targetId={activeRoute?.provider === p ? activeRoute.sessionId ?? undefined : undefined}
          inventory={inventory ?? undefined}
          bindingMode={!!binding && binding.slot.provider === p}
          eligible={binding
            ? (binding.slot.provider === p && !binding.busy ? bindCandidates : new Set())
            : composer.view && !composer.view.source && !composer.view.busy && p === composer.view.provider
              ? new Set(rows[i].map(s => s?.id))
              : composer.view
                ? new Set(
                    !composer.view.recovery && !composer.view.busy
                      ? [...transferOptionMaps[i].keys()]
                      : [],
                  )
                : undefined}
          loading={!inventory?.[p] && !error}
          selectedId={selected?.column === i ? selected.id : undefined}
          openingId={launch?.provider === p && !launch.error ? launch.session.id : undefined}
          failedId={launch?.provider === p && launch.error ? launch.session.id : undefined}
          onOpen={composer.view || binding ? undefined : session => void openRow(i, session)}
          onSelect={session => {
            if (binding) {
              if (binding.slot.provider === p && bindCandidates.has(session.id)) {
                void confirmBind(session);
              }
              return;
            }
            if (!composer.view) {
              setPreferred({ column: i, id: session.id });
              return;
            }
            if (!composer.view.source && p === composer.view.provider) return void composer.retry(session.id);
            const option = transferOptionMaps[i].get(session.id);
            if (option) choose(option);
          }}
        />)}
      </div>
      {!grouped && (activeOrigin || transferBridge) && !archive && !history && !settingsOpen &&
        <BatonBridge containerRef={boardWrap} boardRef={board} origin={activeOrigin} transfer={transferBridge} layoutKey={bridgeLayoutKey}/>}
      {composer.view && !inline && <BoardPanel board={board} mode="transfer" hidden={selectingTarget}
        layoutKey={bridgeLayoutKey + transferSource?.id}>{form}</BoardPanel>}
      {!composer.view && detailsOpen && selected && <BoardPanel board={board} mode="details" layoutKey={bridgeLayoutKey}>
        {group && inventory && <BatonRail compact={grouped} key={group.id} ref={rail}
          statusTime={statusTime} nextMember={nextPartner}
          selected={selected} group={group} inventory={inventory} visibleKeys={visibleKeys} jump={jump}
          openDrafts={() => openDrafts(group.id)}
          reveal={member => {
            setDetailsOpen(false);
            setQuery("");
            setActionOnly(false);
            void configure(catalog.map(a => a.id === member.provider ? {...a, state: "visible"} : a), false, member);
          }}/>}
        <section className="details" aria-label={tr("選択中のセッション")}>
          {session && state ? <>
            <div><span className="pill" style={providerStyle(providers[selected.column])}>{adapterInfo(providers[selected.column])?.name}</span>
              <strong>{session.title || tr("（無題）")}</strong>
              <button className="close-details" onClick={() => { setDetailsOpen(false); focusList(); }}>{tr("閉じる")}</button></div>
            <small>{[...session.repositories, session.projectName, ...session.folders].filter(Boolean).join(" · ")}</small>
            <small>{[
              state.detail ?? state.label,
              state.sideDetail,
              state.alsoUnread && tr("未読"),
              state.originLabel,
              state.source,
              cardUpdatedAt(session) && new Date(cardUpdatedAt(session)!).toLocaleString(language),
            ].filter(Boolean).join(" · ")}</small>
            {session.sideSessions?.some(side => side.unreadSource === "baton_side_completion") &&
              <button onClick={() => acknowledge(providers[selected.column], session)}>{tr("サイドの返答を確認済みにする")}</button>}
            {selectedProvider && adapterInfo(selectedProvider)?.capabilities.includes("archive") && <button disabled={!canArchive(selectedProvider, session.id)} onClick={beginArchive}>{tr("アーカイブ")} <kbd>A</kbd></button>}
            {group && <div className="handoff"><span><b>{group.title}</b></span>
              <button onClick={() => setHistory(group)}>{tr("転送履歴を開く")} <kbd>H</kbd></button></div>}
          </> : <small>{tr("選択中のセッションはありません")}</small>}
        </section>
      </BoardPanel>}
    </div>
    <div popover="auto" id="board-help" ref={help}>
      {composer.view ? <>
        <span><kbd>⌘L / ⌘N</kbd> {tr("連携先 / 新規")}</span>
        {!!providers.length && <span><kbd>⌘{columnKeys}</kbd> {grouped ? tr("ハーネス切替") : tr("列切替")}</span>}
        <span><kbd>Tab</kbd> {tr("宛先を選ぶ")}</span>
        <span><kbd>↑↓←→</kbd> {tr("候補を移動")}</span>
        <span><kbd>L / N{providers.length ? " / " + columnKeys : ""}</kbd> {tr("宛先切替")}</span>
        <span><kbd>Enter</kbd> {tr("宛先を決めて入力欄へ")}</span>
        <span><kbd>Tab</kbd> {tr("一覧から送る範囲へ")}</span>
        <span><kbd>⌘F</kbd> {tr("検索")}</span>
        <span><kbd>Enter / ↓</kbd> {tr("検索から一覧へ")}</span>
        <span><kbd>⌘↩</kbd> {tr("一覧で送信元追加・解除、依頼欄で貼り付け")}</span>
        <span><kbd>Esc</kbd> {tr("クリア / 入力欄へ / 閉じる")}</span>
      </> : <>
        <span><kbd>↑↓</kbd> {tr("行を移動")}</span>
        <span><kbd>←→</kbd> {grouped ? tr("会話を切替") : tr("列を移動")}</span>
        <span><kbd>Enter</kbd> {tr("開く")}</span>
        <span><kbd>P</kbd> {tr("Baton を渡す")}</span>
        <span><kbd>I</kbd> {tr("詳細と連携操作")}</span>
        <span><kbd>A</kbd> {tr("アーカイブ")}</span>
        <span><kbd>H</kbd> {tr("転送履歴")}</span>
        {nextPartner && <span><kbd>L / ⇧L</kbd> {tr("次 / 前の連携相手")}</span>}
        {(nextPartner || (grouped && group)) && <span><kbd>F6 / ⇧F6</kbd> {tr("連携操作 / 検索")}</span>}
        <span><kbd>N / ⇧N</kbd> {tr("次 / 前の要対応")}</span>
        <span><kbd>V / ⇧V</kbd> {tr("並び順")}</span>
        <span><kbd>S</kbd> {tr("ピン優先")}</span>
        <span><kbd>/</kbd> {tr("検索")}</span>
        <span><kbd>Esc</kbd> {tr("クリア / 閉じる")}</span>
        {shortcuts?.enabled[0] && shortcuts.available[0] && <span><kbd>{shortcuts.labels[0]}</kbd> {tr("表示切替")}</span>}
      </>}
    </div>
    {snacks.length > 0 && <div className="snackbar-stack" aria-live="polite" role="status">
      {snacks.map(snack => (
        <div key={snack.id} className={"snackbar " + snack.tone}>{snack.message}</div>
      ))}
    </div>}
    {!composer.view && draftGroup && !!drafts?.length && <DraftPicker key={draftGroup.id}
      group={draftGroup} drafts={drafts} inventory={inventory ?? undefined}
      close={() => setPicker(undefined)}
      onStartBind={slot => setBinding({ group: draftGroup, slot, confirm: true, busy: false, error: "" })}/>}
    {settingsOpen && shortcuts && <SettingsDialog controls={controls} settings={shortcuts} close={() => setSettingsOpen(false)} saved={setShortcuts}/>}
    {liveTarget && <ArchiveDialog statusTime={statusTime} target={liveTarget} onBusy={busy => { archiving.current = busy; }} archiveReady={canArchive(liveTarget.provider, liveTarget.session.id)} close={() => { setFallback(null); setArchive(null); }} finished={finishArchive}/>}
    {history && <TransferHistory key={`history:${history.id}`} pair={history.id} title={history.title} close={() => setHistory(null)}/>}
    {access.guide && <PermissionGuide access={access}/>}
  </main></CancellationContext.Provider></PermissionContext.Provider>;
}


// Cache verdicts independently of the current inspector’s opt-in.
function ObservationScope({enabled, children}: {enabled: boolean; children: React.ReactNode}) {
  const cache = useObservationCache(enabled);
  return <ObservationCache.Provider value={cache}>{children}</ObservationCache.Provider>;
}
