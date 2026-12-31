import { tr } from "../../../shared/i18n";
import { TurnProgress } from "./TurnProgress";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { canTransferFrom, adapterInfo, updateHeadings, cardUpdatedAt, describe, project, providers, providerStyle, relativeTime,
  type Provider, type BatonEdge, type Selection, type BatonGroup, type Inventory, type Member } from "../lib/board";
import { matches, type Entry, type Item } from "../lib/grouped";
import type { RouteOption, Source } from "../../../shared/transfer-types";
import type { SourceSelection } from "../../../shared/form-draft";
import { DesktopMarkdownPreview } from "./DesktopMarkdownPreview";
import { DialogueTendencies } from "./DialogueTendencies";
import { FlowMotion, type FlowSourceSpec, type FlowTargetSpec } from "./FlowMotion";
import type { NoticeTone } from "../hooks/useComposer";
import { copyText } from "../lib/backend";
import { usePreview } from "../hooks/usePreview";

interface Transfer {
  key: number;
  hydrated: boolean;
  loadingOptions: boolean;
  form: ReactNode;
  source?: Source;
  sources?: SourceSelection[];
  options: RouteOption[];
  slots: RouteOption[];
  columnCycles: ReadonlyMap<Provider, {routes: RouteOption[]; next?: RouteOption}>;
  origin?: Source;
  busy: boolean;
  close: () => void;
  activeRoute?: RouteOption;
  cursor?: RouteOption;
  disabled: boolean;
  choose: (option: RouteOption) => void;
  retry: (entry: Entry) => void;
}

interface Props {
  focusAfterObservation: () => void;
  observation: "off" | "paused" | "active";
  items: Item[];
  selected: Selection | null;
  cycleOrigin?: Item;
  pinFirst: boolean;
  statusTime: number;
  headings: ReactNode;
  loading: boolean;
  inventory: Inventory | null;
  binding?: (entry: Entry) => boolean;
  bind: (entry: Entry) => void;
  select: (entry: Entry) => void;
  open: (entry: Entry) => void;
  pass: (entry: Entry) => void;
  details: ReactNode;
  openDrafts: (id: string, tokens?: string[]) => void;
  history: (group: BatonGroup) => void;
  archive?: () => void;
  jump: (member: Member) => void;
  sendTo: (member: Member) => void;
  transfer?: Transfer;
  folded: boolean;
  quietCount: number;
  toggleFold: () => void;
  notify?: (message: string, tone?: NoticeTone) => void;
}

const promptMaxHeight = 152;
const promptHysteresis = 34;
const promptFadeReserve = 18;

const clippedBlockSelector = [
  ":scope > .reply-prompt-inner > .reply-markdown > :not(ul, ol, blockquote)",
  ":scope > .reply-prompt-inner > .reply-markdown > :is(ul, ol) > li",
  ":scope > .reply-prompt-inner > .reply-markdown > blockquote > *",
].join(", ");

function syncClippedContent(clip: HTMLElement | null, collapsed: boolean) {
  if (!clip) return;
  if (collapsed) clip.scrollTop = 0;
  const cutoff = clip.getBoundingClientRect().bottom - promptFadeReserve;
  for (const block of clip.querySelectorAll<HTMLElement>(clippedBlockSelector)) {
    const hiddenBlock = collapsed && block.getBoundingClientRect().top >= cutoff;
    if (hiddenBlock) block.setAttribute("aria-hidden", "true");
    else block.removeAttribute("aria-hidden");
  }
  for (const el of clip.querySelectorAll<HTMLElement>("button, [tabindex]")) {
    const hidden = collapsed && el.getBoundingClientRect().bottom > cutoff;
    if (hidden && document.activeElement === el) el.blur();
    el.tabIndex = hidden ? -1 : 0;
    el.style.pointerEvents = hidden ? "none" : "";
    if (hidden) el.setAttribute("aria-hidden", "true");
    else el.removeAttribute("aria-hidden");
  }
}

function MessageCopy({text, label, notify}: {text: string; label: string; notify: Props["notify"]}) {
  if (!text.trim()) return null;
  return <button type="button" className="message-copy" aria-label={label} title={label}
    onClick={event => {
      event.stopPropagation();
      void copyText(text).then(
        () => notify?.(tr("コピーしました"), "success"),
        () => notify?.(tr("コピーに失敗しました"), "warning"),
      );
    }}>{tr("コピー")}</button>;
}

function UserPrompt({
  text, quotedBlocks, notify,
}: {
  text: string; quotedBlocks: number; notify?: (message: string, tone?: NoticeTone) => void;
}) {
  const clipRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const expanded = expandedFor === text;
  const collapsed = overflowing && !expanded;

  useLayoutEffect(() => {
    const inner = innerRef.current;
    if (!inner) {
      setOverflowing(false);
      return;
    }
    const measure = () => {
      const nextOverflow = inner.offsetHeight > promptMaxHeight + promptHysteresis;
      setOverflowing(nextOverflow);
      syncClippedContent(clipRef.current, nextOverflow && !expanded);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [text, expanded]);

  useLayoutEffect(() => {
    syncClippedContent(clipRef.current, collapsed);
  }, [collapsed, text]);

  if (!text) {
    return <div className="reply-prompt reply-prompt-quote">
      <div className="reply-prompt-head">
        <span><strong>{tr("自分")}</strong><small> {tr("· Baton 引用")} {quotedBlocks}{tr("件")}</small></span>
      </div>
    </div>;
  }

  const toggle = () => setExpandedFor(prev => prev === text ? null : text);

  return <div className="reply-prompt" data-overflow={overflowing || undefined} data-collapsed={collapsed || undefined}>
    <div className="reply-prompt-head" onClick={overflowing ? toggle : undefined}>
      <span><strong>{tr("自分")}</strong>{quotedBlocks > 0 && <small> {tr("· Baton 引用")} {quotedBlocks}{tr("件")}</small>}</span>
      {overflowing && <small className="reply-prompt-hint">{collapsed ? tr("折りたたみ中 ▼") : tr("折りたたむ ▲")}</small>}
      <MessageCopy text={text} label={tr("自分の発言をコピー")} notify={notify}/>
    </div>
    <div ref={clipRef} className="reply-prompt-clip">
      <div ref={innerRef} className="reply-prompt-inner">
        <DesktopMarkdownPreview text={text} foldCode={false} onNotify={notify}/>
      </div>
    </div>
    {overflowing && <button type="button" className="reply-fold-toggle" aria-expanded={expanded} onClick={toggle}>
      {collapsed ? tr("▼ 自分の発言をすべて表示") : tr("▲ 自分の発言を折りたたむ")}
    </button>}
  </div>;
}

function ReplyPreview({entry, notify}: {entry: Entry; notify?: (message: string, tone?: NoticeTone) => void}) {
  const provider = providers[entry.column];
  const supported = canTransferFrom(provider);
  const live = adapterInfo(provider)?.capabilities.includes("latest_exchange");
  const [attempt, refresh] = useState(0);
  const response = usePreview<{working?: boolean; notice?: string; userPrompt: string; assistantReply: string | null; quotedBlocks: number}>(
    supported ? {operation: "session_preview", provider, session: entry.id, updated: entry.session.updatedAtMs, live} : null, attempt);
  const result = response?.value;
  useEffect(() => {
    if (!result?.working) return;
    const timer = window.setTimeout(() => refresh(n => n + 1), 5000);
    return () => window.clearTimeout(timer);
  }, [result]);
  return <section className="reply-preview">
    <h3>{tr("最新のやり取り")} {live && <button type="button" onClick={() => refresh(n => n + 1)}>{tr("再読み込み")}</button>}</h3>
    {!result ? <small>{supported ? response?.error ?? tr("読み込み中…") : tr("会話の読み取りに対応していません")}</small> :
      <div className="reply-body">
        {(result.userPrompt || result.quotedBlocks > 0) &&
          <UserPrompt text={result.userPrompt} quotedBlocks={result.quotedBlocks} notify={notify}/>}
        <div className="reply-speaker" style={providerStyle(provider)}>
          <div className="reply-speaker-head">
            <strong>{provider}</strong>
            {result.assistantReply && <MessageCopy text={result.assistantReply} label={tr("返答をコピー")} notify={notify}/>}
          </div>
          {result.notice && <small>{result.notice}</small>}
          {result.assistantReply ? <DesktopMarkdownPreview text={result.assistantReply} onNotify={notify}/> :
            !result.notice && <small>{result.userPrompt || result.quotedBlocks ? tr("返答待ち…") : tr("まだ返答はありません")}</small>}
        </div>
      </div>}
  </section>;
}

type FlowProps = Pick<Props,"inventory"|"jump"|"sendTo"|"openDrafts"|"transfer"> & {group?: BatonGroup; selectedId?: string};

function RouteKey({option, transfer}: {option: RouteOption; transfer: Transfer}) {
  const index = providers.indexOf(option.provider);
  const cycle = transfer.columnCycles.get(option.provider);
  if (index < 0 || index >= 9 || !cycle?.routes.includes(option)) return null;
  const next = cycle.next === option;
  return <kbd aria-hidden="true" data-next={next || undefined}>⌘{index + 1}</kbd>;
}

function FlowSlots({slots, transfer}: {slots: RouteOption[]; transfer: Transfer}) {
  return slots.map(option => {
    const active = transfer.activeRoute?.value === option.value;
    const label = option.kind === "new" ? "＋ " + option.provider : option.provider + " · " + option.label;
    return <button key={option.value} type="button" className="flow-node flow-slot"
      style={providerStyle(option.provider)} data-route-value={option.value} data-new={option.kind === "new" || undefined}
      data-endpoint={active ? "target" : undefined} aria-pressed={active}
      data-picker-cursor={transfer.cursor?.value === option.value || undefined}
      disabled={transfer.disabled} onClick={() => transfer.choose(option)} title={label}>
      {active && <i className="arrival-ring"/>}
      <span>{label}</span><RouteKey option={option} transfer={transfer}/>
    </button>;
  });
}

// Keep the selected node in view while either stack of partners scrolls.
function FlowSide({left, edges, group, selectedId, inventory, jump, sendTo, openDrafts, transfer}:
  FlowProps & {group: BatonGroup; left: boolean; edges: BatonEdge[]}) {
  const stack = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = stack.current!;
    function connect() {
      const box = list.getBoundingClientRect();
      const center = box.top + box.height / 2;
      for (const link of list.querySelectorAll<HTMLElement>(".flow-link")) {
        const rect = link.getBoundingClientRect();
        const offset = center - rect.top - rect.height / 2;
        // Spread arrivals along the central card so adjacent arrows stay distinct.
        const dy = offset - Math.max(-11, Math.min(11, offset * .4));
        for (const path of link.querySelectorAll("path")) {
          // Coordinates run from peer to center, mirrored for the right stack.
          path.setAttribute("d", path.dataset.incoming
            ? `M0 0 C24 0 20 ${dy} 44 ${dy}`
            : `M48 ${dy} C24 ${dy} 28 0 4 0`);
        }
      }
    }
    const observer = new ResizeObserver(connect);
    observer.observe(list);
    list.addEventListener("scroll", connect);
    connect();
    return () => {observer.disconnect(); list.removeEventListener("scroll", connect);};
  }, [edges]);
  useLayoutEffect(() => {
    const node = stack.current?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (node && !transfer) node.scrollIntoView({block: "nearest"});
  }, [selectedId, !!transfer]);
  return <div ref={stack} className={left ? "flow-side left" : "flow-side right"}>
    {edges.map(edge => {
      const incoming = edge.toMemberId === group.id;
      const id = incoming ? edge.fromMemberId : edge.toMemberId;
      const member = group.members.find(m => m.memberId === id);
      const slot = group.pendingSlots?.find(m => m.memberId === id);
      const provider = incoming ? edge.fromProvider : edge.toProvider;
      const live = member && inventory?.[provider]?.sessions.find(s => s.id === member.id);
      const title = live?.title || member?.title || (member ? tr("一覧外") : tr("紐付け待ち"));
      const direction = (edge.both ? tr("往復・直近は") : "") + (incoming ? tr("受信") : tr("送信"));
      const pending = !(edge.latestConfirmed ?? edge.confirmed);
      const tokens = group.unconfirmed?.filter(t => t.senderIds?.includes(id) || t.senderId === id || t.recipientId === id)
        .map(t => t.token);
      const option = transfer?.options.find(o => member ? o.provider === provider && o.sessionId === member.id : o.memberId === id);
      const source = member && transfer?.sources?.find(s => s.provider === provider && s.sessionId === member.id);
      const target = !!option && transfer?.activeRoute?.value === option.value;
      const selected = !transfer && id === selectedId;
      const status = selected ? tr("選択中") : source ? tr("送信元") : target ? tr("送信先") : pending ? tr("未確認") : live ? describe(live).label : tr("一覧外");
      return <div key={id} className="flow-link" data-pending={pending || undefined} data-active={target || undefined} style={providerStyle(provider)}>
        <svg aria-hidden="true" viewBox="0 -1 48 2" preserveAspectRatio="none">
          {(edge.both ? [!incoming, incoming] : [incoming]).map(towardCenter =>
            <path key={String(towardCenter)} data-incoming={towardCenter || undefined}
              transform={edge.both ? `translate(0 ${towardCenter === left ? -5 : 5})` : undefined}
              opacity={towardCenter === incoming ? 1 : .36}
              strokeDasharray={pending && towardCenter === incoming ? "4 3" : undefined}
              markerEnd="url(#flow-arrow)"/>)}
        </svg>
        <button className="flow-node" disabled={transfer ? !option || transfer.disabled : !!member && !live}
          data-endpoint={source ? "source" : target ? "target" : undefined}
          data-provider={provider} data-session-id={member?.id ?? undefined} data-member-id={id}
          data-picker-cursor={!!option && option.value === transfer?.cursor?.value || undefined}
          aria-pressed={transfer ? target : selected}
          data-route-value={option?.value} data-flow={left ? "left" : "right"}
          title={title+" · "+direction+" · "+status} aria-label={provider+" "+title+" "+direction+" "+status}
          onClick={() => transfer ? option && transfer.choose(option) : member ? jump(member) : openDrafts(group.id)}>
          {target && <i className="arrival-ring"/>}
          <small><b>{member?.shortLabel || slot?.shortLabel || provider}</b>{(transfer || !tokens?.length) && <span>{status}</span>}
            {transfer && option && !source && <RouteKey option={option} transfer={transfer}/>}
          </small>
          <span className="flow-caption">
            <span>{title}</span>
            {!transfer && <TurnProgress member={member} latest compact/>}
          </span>
        </button>
        {!transfer && !!tokens?.length && <button className="flow-pending" aria-label={title+tr(" の未確認転送を開く")}
          onClick={() => openDrafts(group.id, tokens)}>{tr("未確認 ▾")}</button>}
        {!transfer && !selected && member && live && <button className="flow-send" title={tr("この会話へ渡す (P)")} onClick={() => sendTo(member)}>{tr("渡す")}</button>}
      </div>;
    })}
  </div>;
}

function FlowGraph({active, ...props}: FlowProps & {active: Entry}) {
  const {group, transfer} = props;
  const left: BatonEdge[] = [];
  const right: BatonEdge[] = [];
  if (group) for (const edge of group.edges ?? []) {
    const outgoing = (edge.firstFrom ?? edge.fromMemberId) === group.id;
    (outgoing ? right : left).push(edge);
  }
  const provider = providers[active.column];
  const center = group?.members.find(m => m.memberId === group.id);
  const atCenter = !props.selectedId || props.selectedId === group?.id;
  const Center = atCenter ? "div" : "button";
  const peers = group?.edges?.map(e => e.fromMemberId === group.id ? e.toMemberId : e.fromMemberId) ?? [];
  const slots = transfer?.slots.filter(o => !o.memberId || !peers.includes(o.memberId)) ?? [];
  return <section className="flow-graph" data-composing={!!transfer || undefined} aria-label={tr("連携の流れ")}>
    <h3>{tr("連携の流れ")}</h3>
    <svg width="0" height="0" style={{position:"absolute"}} aria-hidden="true">
      <defs><marker id="flow-arrow" markerUnits="userSpaceOnUse" markerWidth="8" markerHeight="8"
        refX="4" refY="4" orient="auto"><path d="M0 0L8 4L0 8Z" fill="var(--accent)"/></marker></defs>
    </svg>
    <div className="flow-stage">
      <div className="flow-map" data-new-route={!peers.length || undefined}>
        {group && !!left.length && <FlowSide {...props} group={group} left edges={left}/>}
        <div className="flow-center" style={providerStyle(provider)}>
          <Center className="flow-node" data-flow={atCenter ? undefined : "center"} data-selected={atCenter || undefined}
            onClick={!atCenter && center ? () => props.jump(center) : undefined}
            data-endpoint={transfer ? "source" : undefined} title={active.session.title ?? undefined}>
            <small><b>{center?.shortLabel || provider}</b><span>{transfer ? tr("送信元") : !peers.length ? tr("連携相手なし") :
              atCenter ? tr("選択中") : tr("起点 · {0}", describe(active.session).label)}</span></small>
            <span className="flow-caption">
              <span>{active.session.title || tr("（無題）")}</span>
              {!transfer && <TurnProgress member={center} latest compact/>}
            </span>
          </Center>
          {!atCenter && center && <button className="flow-send" title={tr("この会話へ渡す (P)")} onClick={() => props.sendTo(center)}>{tr("渡す")}</button>}
        </div>
        {group && !!right.length && <FlowSide {...props} group={group} left={false} edges={right}/>}
      </div>
      {transfer && slots.length > 0 && <div className="flow-extras">
        <FlowSlots slots={slots} transfer={transfer}/>
      </div>}
    </div>
  </section>;
}
function routeIdentity(route: RouteOption): string {
  if (route.kind === "new") return `${route.provider}:new`;
  if (route.memberId) return `${route.provider}:m:${route.memberId}`;
  if (route.sessionId) return `${route.provider}:s:${route.sessionId}`;
  return route.value;
}

interface SidebarAnchor {
  key: string;
  endpointKey: string;
  role: "source" | "target";
  provider: Provider;
  label: string;
  scrollTo: () => void;
}
export function revealStreamRow(row: HTMLElement) {
  const list = row.parentElement;
  if (list && row === list.querySelector(".stream-row")) list.scrollTop = 0;
  else row.scrollIntoView({block:"nearest"});
}

const defaultWidth = 350;
const minWidth = 240;
const widthKey = "board-sidebar-width";

function useSidebarWidth() {
  const sidebar = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const [preferred, setPreferred] = useState(() => {
    const saved = Number(localStorage.getItem(widthKey));
    return Number.isFinite(saved) && saved >= minWidth ? saved : defaultWidth;
  });
  const [maximum, setMaximum] = useState(defaultWidth);
  useLayoutEffect(() => {
    const board = sidebar.current!.parentElement!;
    const measure = () => setMaximum(Math.max(minWidth, board.clientWidth - 360));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(board);
    return () => observer.disconnect();
  }, []);

  const width = Math.min(preferred, maximum);
  function resize(value: number) {
    const next = Math.round(Math.max(minWidth, Math.min(maximum, value)));
    if (next === width) return;
    setPreferred(next);
    localStorage.setItem(widthKey, String(next));
  }
  const separator = <div className="sidebar-divider" role="separator" tabIndex={0}
    aria-label={tr("セッション一覧の幅")} aria-orientation="vertical"
    aria-valuemin={minWidth} aria-valuemax={maximum} aria-valuenow={width}
    title={tr("ドラッグで幅を変更、ダブルクリックで初期幅に戻す")}
    onMouseDown={event => event.preventDefault()}
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { x: event.clientX, width };
    }}
    onPointerMove={event => {
      const start = drag.current;
      if (start && event.currentTarget.hasPointerCapture(event.pointerId))
        resize(start.width + event.clientX - start.x);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onDoubleClick={() => {
      setPreferred(defaultWidth);
      localStorage.removeItem(widthKey);
    }}
    onKeyDown={event => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      event.stopPropagation();
      resize(width + (event.key === "ArrowLeft" ? -10 : 10));
    }}
  />;
  return { sidebar, width, separator };
}

const observationRootsKey = "dialogue-observation-roots";

function loadObservationRoots(): Set<string> {
  try {
    const roots = JSON.parse(localStorage.getItem(observationRootsKey) ?? "[]");
    if (Array.isArray(roots) && roots.every(key => typeof key === "string")) return new Set(roots);
  } catch {
    // Invalid preferences must never enable analysis.
  }
  return new Set();
}

export function SplitBoard(props: Props) {
  const { sidebar, width, separator } = useSidebarWidth();
  const {items, selected, statusTime, transfer, binding, openDrafts, inventory} = props;
  const list = useRef<HTMLDivElement>(null);
  const inspector = useRef<HTMLElement>(null);
  const origin = transfer?.origin;
  const current = origin ? items.find(item => providers[item.latest.column] === origin.provider && item.latest.id === origin.id)
    : items.find(item => matches(item.latest, selected));
  const active = current?.latest;
  const provider = active && providers[active.column];
  const group = current?.group;
  const anchor = transfer ? undefined : props.cycleOrigin;
  const flow = anchor ?? current;
  const flowProvider = flow && providers[flow.latest.column];
  const selectedId = anchor?.group?.members.find(m => m.provider === provider && m.id === active?.id)?.memberId;
  const analysisTarget = props.observation !== "off" && flow && flowProvider &&
    adapterInfo(flowProvider)?.capabilities.includes("read_messages")
    ? flow.key : undefined;
  const [observedRoots, setObservedRoots] = useState(loadObservationRoots);
  const observe = !!analysisTarget && observedRoots.has(analysisTarget);
  function setObservation(enabled: boolean) {
    if (!analysisTarget) return;
    const next = new Set(observedRoots);
    if (enabled) next.add(analysisTarget);
    else next.delete(analysisTarget);
    localStorage.setItem(observationRootsKey, JSON.stringify([...next]));
    setObservedRoots(next);
  }

  const isTransfer = !!transfer;
  const transferSlots = transfer?.slots;
  const transferSources = transfer?.sources;
  const activeRoute = transfer?.activeRoute;
  const originProvider = provider ?? transfer?.origin?.provider;
  const originId = active?.id ?? transfer?.origin?.id;

  const peers = useMemo(
    () => (active && group ? (group.edges?.map(e => e.fromMemberId === group.id ? e.toMemberId : e.fromMemberId) ?? []) : []),
    [active, group],
  );
  const onRightMapSession = (pr: string, id?: string | null) =>
    !!active && !!id && !!group?.members.some(m => m.provider === pr && m.id === id && !!m.memberId && peers.includes(m.memberId));
  const visibleSlots = useMemo(
    () => (isTransfer && transferSlots ? (active ? transferSlots.filter(o => !o.memberId || !peers.includes(o.memberId)) : transferSlots) : []),
    [isTransfer, transferSlots, active, peers],
  );

  const flowSources = useMemo<FlowSourceSpec[]>(() => {
    if (!isTransfer) return [];
    const raw = transferSources?.length
      ? transferSources
      : (originProvider && originId ? [{ provider: originProvider, sessionId: originId }] : []);
    return raw.map(s => {
      const isCenter = !!active && provider === s.provider && active.id === s.sessionId;
      const onMap = isCenter || onRightMapSession(s.provider, s.sessionId);
      return {
        key: `${s.provider}:${s.sessionId}`,
        provider: s.provider,
        sessionId: s.sessionId,
        isCenter,
        onRightMap: onMap,
      };
    });
  }, [isTransfer, transferSources, originProvider, originId, active, provider, group, peers]);

  const flowTarget = useMemo<FlowTargetSpec | undefined>(() => {
    if (!isTransfer || !activeRoute) return undefined;
    const isSlot = visibleSlots.some(o => o.value === activeRoute.value);
    const isPeer = !isSlot && (onRightMapSession(activeRoute.provider, activeRoute.sessionId)
      || (!!activeRoute.memberId && peers.includes(activeRoute.memberId)));
    return {
      key: routeIdentity(activeRoute),
      provider: activeRoute.provider,
      value: activeRoute.value,
      sessionId: activeRoute.sessionId,
      memberId: activeRoute.memberId,
      onRightMap: isSlot || isPeer,
      isSlot,
      dashed: activeRoute.kind === "new" || !!activeRoute.pending,
    };
  }, [isTransfer, activeRoute, visibleSlots, active, group, peers]);

  const wiredSidebarSources = useMemo(
    () => new Set(flowSources.filter(s => !s.onRightMap).map(s => s.key)),
    [flowSources],
  );
  const wiredSidebarTargetKey = flowTarget && !flowTarget.onRightMap && flowTarget.sessionId
    ? `${flowTarget.provider}:${flowTarget.sessionId}`
    : undefined;

  const [anchors, setAnchors] = useState<{ top: SidebarAnchor[]; bottom: SidebarAnchor[] }>({ top: [], bottom: [] });
  useEffect(() => {
    if (!isTransfer || (!wiredSidebarSources.size && !wiredSidebarTargetKey)) {
      setAnchors(prev => (prev.top.length || prev.bottom.length ? { top: [], bottom: [] } : prev));
      return;
    }
    const scrollEl = list.current;
    if (!scrollEl) return;

    let rafId: number | null = null;
    const compute = () => {
      const vp = scrollEl.getBoundingClientRect();
      if (vp.bottom <= vp.top) return;
      const topList: SidebarAnchor[] = [];
      const bottomList: SidebarAnchor[] = [];

      const checkSidebarRow = (role: "source" | "target", pr: Provider, sessionId: string, fallbackLabel?: string) => {
        const selector = `.stream-row[data-provider="${CSS.escape(pr)}"][data-id="${CSS.escape(sessionId)}"]`;
        const rowEl = scrollEl.querySelector<HTMLElement>(selector);
        if (!rowEl) return;
        const rect = rowEl.getBoundingClientRect();
        if (!rect.height) return;
        const cy = rect.top + rect.height / 2;
        const title = inventory?.[pr]?.sessions.find(s => s.id === sessionId)?.title || fallbackLabel || tr("（無題）");
        const endpointKey = `${pr}:${sessionId}`;
        const entry: SidebarAnchor = {
          key: `${role}:${endpointKey}`,
          endpointKey,
          role,
          provider: pr,
          label: `${role === "target" ? tr("送信先") : tr("送信元")} · ${pr} · ${title}`,
          scrollTo: () => list.current?.querySelector<HTMLElement>(selector)?.scrollIntoView({ block: "center", behavior: "smooth" }),
        };
        if (cy < vp.top + 4) topList.push(entry);
        else if (cy > vp.bottom - 4) bottomList.push(entry);
      };

      if (flowTarget && !flowTarget.onRightMap && flowTarget.sessionId) {
        checkSidebarRow("target", flowTarget.provider, flowTarget.sessionId, flowTarget.value);
      }
      for (const src of flowSources) {
        if (!src.onRightMap) checkSidebarRow("source", src.provider, src.sessionId);
      }

      setAnchors(prev => {
        const same = (a: SidebarAnchor[], b: SidebarAnchor[]) =>
          a.length === b.length && a.every((x, i) => x.key === b[i].key && x.label === b[i].label);
        if (same(prev.top, topList) && same(prev.bottom, bottomList)) return prev;
        return { top: topList, bottom: bottomList };
      });
    };

    const schedule = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        compute();
      });
    };

    compute();
    scrollEl.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const observer = new ResizeObserver(schedule);
    observer.observe(scrollEl);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      scrollEl.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      observer.disconnect();
    };
  }, [isTransfer, flowSources, flowTarget, wiredSidebarSources, wiredSidebarTargetKey, items, inventory]);

  const dates = useMemo(() => {
    const appended = isTransfer && props.folded ? props.quietCount : 0;
    const regular = items.slice(0, items.length - appended);
    const labels = updateHeadings(regular.map(i => i.latest.session), statusTime, props.pinFirst);
    if (appended) labels.push(tr("引き継ぎ後・更新なし"));
    return labels;
  }, [items, statusTime, props.pinFirst, props.folded, props.quietCount, isTransfer]);
  const itemsLayoutSignature = useMemo(
    () => items.map((i, index) => `${i.key}:${i.quiet ? 1 : 0}:${dates[index] ?? ""}`).join("|"),
    [items, dates],
  );
  const flowLayoutKey = useMemo(
    () => (isTransfer
      ? JSON.stringify([
          current?.key,
          width,
          props.folded,
          props.quietCount > 0,
          flowTarget?.key,
          flowTarget?.value,
          flowTarget?.dashed,
          flowSources.map(s => [s.key, s.onRightMap]),
          peers,
          visibleSlots.map(s => [s.value, s.label]),
          anchors.top.map(a => a.key),
          anchors.bottom.map(a => a.key),
          itemsLayoutSignature,
        ])
      : ""),
    [isTransfer, current?.key, width, props.folded, props.quietCount, flowTarget, flowSources, peers, visibleSlots, anchors, itemsLayoutSignature],
  );
  useLayoutEffect(() => {
    const pane = inspector.current;
    // A restored, expanded chart already brought itself into view during this commit.
    if (observe && !transfer && pane && !pane.querySelector(".tendencies[data-expanded]")) pane.scrollTop = 0;
  }, [observe, current?.key, !!transfer]);
  useLayoutEffect(() => {
    const selector = transfer?.cursor ? "[data-picker-cursor]" : '[data-endpoint="target"]';
    inspector.current?.querySelector(selector)?.scrollIntoView({block:"nearest", inline:"nearest"});
  }, [transfer?.cursor?.value, transfer?.activeRoute?.value, current?.key]);
  const position = useRef<{row: HTMLElement; top: number} | null>(null);
  useLayoutEffect(() => {
    const container = list.current;
    const previous = position.current;
    // The composer temporarily removes aria-pressed, even while typing in the same session.
    const row = container?.querySelector<HTMLElement>('[data-picker-cursor=true], [aria-pressed=true]') ??
      (transfer && previous && previous.row.parentElement === container ? previous.row : null);
    if (!container || !row) {
      position.current = null;
      return;
    }
    const top = row.offsetTop;
    if (previous?.row === row) {
      // Follow new arrivals at the top. Further down, keep the selected row in place.
      const firstTop = (container.firstElementChild as HTMLElement).offsetTop;
      const scroll = container.scrollTop;
      const next = scroll + top - previous.top;
      if (scroll <= firstTop || next <= firstTop) container.scrollTop = 0;
      else if (top !== previous.top) container.scrollTop = next;
    } else {
      revealStreamRow(row);
    }
    position.current = {row, top};
  }, [dates, current?.key, transfer?.cursor?.value, !!transfer]);
  return <>
    <section className="session-stream" ref={sidebar} style={{ width }}>
      <div className="group-headings">{props.headings}</div>
      {props.quietCount > 0 && <button className="fold-bar" onClick={props.toggleFold}>{tr("引き継ぎ後・更新なし")} {props.quietCount}{tr("件を")}{props.folded ? tr("表示") : tr("隠す")}</button>}
      <div className="column-anchors-top">
        {anchors.top.map(anchor => (
          <button
            key={anchor.key}
            type="button"
            className="offscreen-anchor"
            style={providerStyle(anchor.provider)}
            data-anchor-role={anchor.role}
            data-anchor-key={anchor.endpointKey}
            data-provider={anchor.provider}
            onClick={anchor.scrollTo}
          >
            {anchor.role === "target" && <i className="arrival-ring" aria-hidden="true"/>}
            <span className="anchor-text">↑ {anchor.label}</span>
            <small>{tr("戻る")}</small>
          </button>
        ))}
      </div>
      <div className="stream-scroll" ref={list}>
        {!items.length && <p className="empty">{props.loading ? tr("読み込み中…") : tr("表示するセッションがありません")}</p>}
        {items.map(({latest:e, key, group:g, source, quiet}, index) => {
          const s=e.session, pr=providers[e.column], state=describe(s,statusTime);
          const me=g?.members.find(m=>m.id===e.id && m.provider===pr);
          const isSource=source || transfer?.sources?.some(item=>item.provider===pr && item.sessionId===e.id);
          const target=!!e.option && e.option.value===transfer?.activeRoute?.value;
          const rowKey = `${pr}:${e.id}`;
          const wired = wiredSidebarTargetKey === rowKey ? "target" : wiredSidebarSources.has(rowKey) ? "source" : undefined;
          const peer = group?.members.find(m =>
            m.memberId !== group.id && m.provider === pr && m.id === e.id);
          const neighbor = !transfer && peer;
          const pending=g?.unconfirmed?.length;
          return <Fragment key={key}>
          {dates[index] && <h3 className="update-heading">{dates[index]}</h3>}
          <button className="card stream-row" style={providerStyle(pr)}
            aria-pressed={!transfer && matches(e, selected)} tabIndex={!transfer && matches(e,selected) ? 0 : -1}
            data-id={e.id} data-provider={pr} data-status={state.alsoUnread ? "unread" : ["idle","unknown"].includes(state.tone) ? undefined : state.tone}
            data-route-value={e.option?.value} data-source={isSource || undefined} data-target={target || undefined}
            data-wired={wired}
            data-picker-cursor={!!e.option && e.option.value===transfer?.cursor?.value || undefined}
            data-quiet={quiet || undefined} data-bind-candidate={binding?.(e) || undefined}
            disabled={binding ? !binding(e) : !!transfer?.disabled}
            onFocus={()=>{if (!binding && !transfer && !matches(e,selected)) props.select(e);}}
            onKeyDown={event=>{
              if (!binding && !transfer && event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (!event.repeat) props.open(e);
              }
            }}
            onDoubleClick={()=>{if (!binding && !transfer) props.open(e);}}
            onClick={()=>{
              if (binding) props.bind(e);
              else if (!transfer) props.select(e);
              else if (!transfer.source) transfer.retry(e);
              else if (e.option) transfer.choose(e.option);
            }}>
            {target && <i className="arrival-ring"/>}
            {wired && <i className="edge-notch" aria-hidden="true"/>}
            <span className="stream-line stream-title"><b>{s.pinned && "★ "}{peer?.shortLabel || (group?.id === g?.id && me?.shortLabel) || pr}</b><strong>{s.title || tr("（無題）")}</strong>
              {neighbor && <span className="stream-peer" title={tr("選択中の会話と直接連携")}>{tr("連携")}</span>}
              {isSource ? <span className="endpoint-badge source">{tr("送信元")}</span> :
               target ? <span className="endpoint-badge target">{tr("送信先")}</span> : quiet && !transfer ? <TurnProgress member={me} latest/> : null}</span>
            {!quiet && <span className="stream-line"><span className={(["idle","unknown"].includes(state.tone)?"status-quiet ":"status-badge ")+state.tone}>{state.label}{state.alsoUnread && tr(" · 未読")}</span>
              <small>{project(s)}</small>
              {!!pending ? <em onDoubleClick={event=>event.stopPropagation()} onClick={event=>{if (!transfer && !binding && g){event.stopPropagation(); openDrafts(g.id);}}}>{tr("未確認")} {pending}</em> : null}
              <TurnProgress member={me} compact={!!pending}/>
              <time>{me?.latestInGroup && <b>{tr("★最新")} </b>}{relativeTime(cardUpdatedAt(s))}</time></span>}
          </button></Fragment>;
        })}
      </div>
      <div className="column-anchors-bottom">
        {anchors.bottom.map(anchor => (
          <button
            key={anchor.key}
            type="button"
            className="offscreen-anchor"
            style={providerStyle(anchor.provider)}
            data-anchor-role={anchor.role}
            data-anchor-key={anchor.endpointKey}
            data-provider={anchor.provider}
            onClick={anchor.scrollTo}
          >
            {anchor.role === "target" && <i className="arrival-ring" aria-hidden="true"/>}
            <span className="anchor-text">↓ {anchor.label}</span>
            <small>{tr("戻る")}</small>
          </button>
        ))}
      </div>
    </section>
    {separator}
    <section className="session-inspector" ref={inspector}>
      {active && provider && <div className="inspector-head">
        <strong>{active.session.pinned && "★ "}{active.session.title || tr("（無題）")}</strong>
        <small><TurnProgress member={group?.members.find(m => m.memberId === group.id)} latest/> {provider} · {project(active.session)} · {describe(active.session,statusTime).label} · {relativeTime(cardUpdatedAt(active.session))}</small>
        <div inert={!!transfer}><button onClick={()=>props.open(active)}>{tr("開く ↵")}</button>
          <button className="split-pass" onClick={()=>props.pass(active)}>{tr("Baton を渡す P")}</button>
          {analysisTarget && <button type="button" aria-pressed={observe}
            title={observe ? tr("起点「{0}」の分析をオフにする", flow?.latest.session.title || tr("（無題）")) : tr("今後、起点「{0}」を選ぶたびに、起点と直接の連携相手の未判定の回答と文脈を TypeSafe AI に送信します（有料）", flow?.latest.session.title || tr("（無題）"))}
            onClick={() => setObservation(!observe)}>{tr("対話の傾向")}</button>}
          {group && <button onClick={()=>props.history(group)}>{tr("履歴 H")}</button>}
          {!!group?.unconfirmed?.length && <button onClick={()=>openDrafts(group.id)}>{tr("送信未確認")} {group.unconfirmed.length}{tr("件")}</button>}
          {props.archive && <button onClick={props.archive}>{tr("アーカイブ A")}</button>}
          {props.details}</div>
      </div>}
      {flow && <FlowGraph key={`flow:${flow.key}`} active={flow.latest} {...props} group={flow.group} selectedId={selectedId}/>}
      {observe && flow && flowProvider &&
        <DialogueTendencies provider={flowProvider} session={flow.latest.session} group={flow.group} selectedId={selectedId} inventory={inventory}
          stop={() => { setObservation(false); props.focusAfterObservation(); }} composing={!!transfer} paused={props.observation === "paused"}/>}
      {!active && transfer && transfer.slots.length > 0 && <div className="flow-extras">
        <FlowSlots slots={transfer.slots} transfer={transfer}/>
      </div>}
      {transfer ? <section className="split-form" aria-label={tr("転送モード")}>
        <div className="split-guide"><small>{tr("⌘クリック / ⌘↩ 送信元を追加・解除　クリック / ↵ 宛先を選択")}</small>
          <button disabled={transfer.busy} onClick={transfer.close}>{tr("閉じる Esc")}</button></div>
        {transfer.form}
      </section> : active && <ReplyPreview key={current.key} entry={active} notify={props.notify}/>}
    </section>
    {transfer && <FlowMotion
      transferKey={transfer.key}
      hydrated={transfer.hydrated}
      loadingOptions={transfer.loadingOptions}
      sources={flowSources}
      target={flowTarget}
      layoutKey={flowLayoutKey}
    />}
  </>;
}
