import { tr, backendText } from "../../../shared/i18n";
import { latestOnly, adapterInfo, providers } from "../lib/board";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { applyTransferResultToDraft, initialDraft, isSameDraftContent, reconcileDraft, type FormDraft, type ReconciledDraftResult, type RouteTarget, type SavedFormDraft } from "../../../shared/form-draft";
import type { RouteOption, Source } from "../../../shared/transfer-types";
import type { Inventory, Provider } from "../lib/board";
import { usePermissionForTarget, type PermissionControls } from "./useDesktopPermission";
import { clearForm, copyText, loadForm, pasteForm, saveForm, type LoadedForm } from "../lib/backend";
import { membershipChanged, openingSource, hasConfirmedColumn, boardRouteOptions, optionDisplayLabel } from "../lib/transfer";

const emptyOptions: RouteOption[] = [];

export type NoticeTone = "info" | "success" | "warning";

export type LostTargetInfo = {
  provider: Provider | "";
  route: RouteTarget | null;
};

export type ComposerRecovery = {
  token: string;
  reason: string;
  diagnostic?: string;
  copied: boolean;
  recipientLabel?: string;
};

export type ComposerState = {
  key: number;
  provider: Provider;
  lookupId: string;
  // Only the backend response permits saving or submitting the draft.
  source?: Source;
  opening?: Source;
  previousNote?: string;
  editingNote?: boolean;
  editingScope?: boolean;
  draft: FormDraft;
  busy: boolean;
  loadingOptions?: boolean;
  refreshingMembership?: boolean;
  explicitTarget?: boolean;
  error?: string;
  lostTarget?: LostTargetInfo;
  recovery?: ComposerRecovery;
};

type RetainedForm = {
  view: ComposerState;
  persisted: SavedFormDraft | null;
  pending: SavedFormDraft | null;
  reload: boolean;
};

type OpenRequest = { provider: Provider; lookupId: string; error?: string } | { retained: RetainedForm };

function matchesSource(view: ComposerState, request: Extract<OpenRequest, { provider: Provider }>) {
  return view.provider === request.provider && view.lookupId === request.lookupId;
}

function restoredLostTarget(restored: ReconciledDraftResult | null): LostTargetInfo | undefined {
  if (restored?.action === "keep" && restored.needsTarget) {
    return { provider: restored.lostRoute?.pr || restored.draft.provider, route: restored.lostRoute ?? null };
  }
}

function effectiveDraft(view: ComposerState): FormDraft {
  const draft = view.draft;
  if (draft.manualContent || draft.note || !draft.provider) return draft;
  const value = draft.routes[draft.provider];
  const slot = view.source?.options.find(option => option.pending && option.value === value);
  return slot?.draftNote === undefined ? draft : { ...draft, note: slot.draftNote, scope: slot.draftScope ?? draft.scope,
    sources: draft.sources?.map((item,i) => i ? item : {...item,scope:slot.draftScope==="latest"?"latest":"since"}) };
}

type ComposerCallbacks = {
  access: PermissionControls;
  getWindowRevision: () => number;
  getInventory?: () => Inventory | null;
  onNotify?: (message: string, tone?: NoticeTone) => void;
};

export function useComposer(callbacks: ComposerCallbacks) {
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  const [view, setView] = useState<ComposerState | null>(null);
  const [returnedToBoard, setReturnedToBoard] = useState(false);
  const [retained, setRetained] = useState<RetainedForm[]>([]);
  const retainedRef = useRef<RetainedForm[]>([]);
  const [waiting, setWaiting] = useState(false);
  const requested = useRef<OpenRequest | null>(null);
  const switching = useRef(false);
  const closingOnBoard = useRef(false);
  const pasting = useRef(false);
  const destination = view?.draft.provider;
  const pastePermission = usePermissionForTarget(callbacks.access,
    view && destination && !returnedToBoard && !waiting ? JSON.stringify([view.key, destination, view.draft.routes[destination]]) : undefined);
  const nextKey = useRef(0);
  const current = useRef(view);
  const generation = useRef(0);
  const loading = useRef<ReturnType<typeof loadForm> | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const persisted = useRef<SavedFormDraft | null>(null);
  const pending = useRef<SavedFormDraft | null>(null);
  const queue = useRef(Promise.resolve());

  function notify(message: string, tone: NoticeTone = "info") {
    callbacksRef.current.onNotify?.(message, tone);
  }
  function resolveOptions(source: Source | undefined): RouteOption[] {
    return source ? boardRouteOptions(source, callbacksRef.current.getInventory?.() ?? null) : emptyOptions;
  }
  function boardFormSource(source: Source, reset = false): Source {
    const inventory = callbacksRef.current.getInventory?.();
    const options = resolveOptions(source);
    // Choosing a fresh chat instead of a vanished partner requires an
    // intentional reset. Initial hydration must preserve the lost identity.
    if (!reset) return { ...source, options };
    const defaults = { ...source.defaults };
    for (const provider of Object.keys(defaults) as Provider[]) {
      if (options.some(o => o.value === defaults[provider])) continue;
      defaults[provider] = hasConfirmedColumn(provider, inventory ?? null)
        ? options.find(o => o.provider === provider && o.kind === "new")?.value : undefined;
    }
    return { ...source, options, defaults };
  }
  function normalizeScope(draft: FormDraft): FormDraft {
    if (!draft.sources?.some(s => s.scope !== "latest" && latestOnly(s.provider))) return draft;
    const sources = draft.sources.map(s => latestOnly(s.provider) ? {...s, scope: "latest" as const} : s);
    return {...draft, sources, scope: sources[0].scope};
  }
  function display(next: ComposerState | null) {
    if (!next) closingOnBoard.current = false;
    if (next) next = {...next, draft: normalizeScope(next.draft)};
    current.current = next;
    setView(next);
  }
  function cancelLoading() {
    generation.current++;
    loading.current?.cancel();
    loading.current = null;
  }
  function updateRetained(update: (forms: RetainedForm[]) => RetainedForm[]) {
    retainedRef.current = update(retainedRef.current);
    setRetained(retainedRef.current);
  }
  function fail(error: unknown) {
    if (current.current) display({ ...current.current, error: String(error || tr("Baton 操作に失敗しました。")), busy: false });
  }
  function flush() {
    clearTimeout(timer.current);
    const owner = current.current;
    const source = owner?.source;
    const write = async () => {
      const draft = pending.current;
      if (!source || !draft || current.current?.key !== owner.key) return;
      await saveForm(source, draft, persisted.current?.revision ?? null);
      if (current.current?.key !== owner.key) return;
      persisted.current = draft;
      if (pending.current === draft) pending.current = null;
    };
    const task = queue.current.then(write);
    queue.current = task.catch(() => {});
    return task;
  }
  function savePending() {
    const key = current.current?.key;
    void flush().catch(error => {
      const v = current.current;
      if (v && v.key === key && !v.busy) fail(error);
    });
  }
  function stage(draft: FormDraft) {
    const view = current.current;
    const tentative = !view?.explicitTarget && view?.source?.options.some(o =>
      o.checkingWorkspace && o.value === draft.routes[draft.provider]);
    if (tentative) {
      const routes = { ...draft.routes };
      delete routes[draft.provider];
      draft = { ...draft, provider: "", routes };
    }
    pending.current = { ...normalizeScope(draft), revision: crypto.randomUUID() };
    clearTimeout(timer.current);
    timer.current = window.setTimeout(savePending, 400);
  }
  function edit(changes: Partial<FormDraft>, clearLost = false) {
    const v = current.current;
    if (!v || v.busy || v.recovery) return;
    const editingContent = changes.note !== undefined || changes.scope !== undefined;
    const base = editingContent ? { ...effectiveDraft(v), manualContent: true } : v.draft;
    const draft = { ...base, ...changes };
    const nextLost = clearLost ? undefined : v.lostTarget;
    if (v.source && isSameDraftContent(v.draft, draft) && nextLost === v.lostTarget && (!clearLost || v.explicitTarget)) return;
    const next = { ...v, draft, editingNote: v.editingNote || changes.note !== undefined,
      editingScope: v.editingScope || changes.scope !== undefined || !!changes.sources, explicitTarget: v.explicitTarget || clearLost, lostTarget: nextLost, recovery: undefined, error: v.source ? undefined : v.error };
    display(next);
    if (v.source && !v.previousNote) stage(draft);
  }
  function resolveNote(restore: boolean) {
    const v = current.current;
    if (!v?.source || !v.previousNote || v.busy) return;
    const draft = { ...v.draft, note: restore ? v.previousNote : v.draft.note, manualContent: true };
    stage(draft);
    display({ ...v, draft, previousNote: undefined });
  }
  function park() {
    const v = current.current;
    if (!v) return;
    const form = {
      view: v,
      persisted: persisted.current,
      pending: pending.current,
      reload: !v.source || !!(loading.current || v.loadingOptions),
    };
    cancelLoading();
    updateRetained(forms => [...forms, form]);
    clearTimeout(timer.current);
    display(null);
  }
  async function advance() {
    const requestedForm = requested.current;
    const previous = current.current;
    if (switching.current || !requestedForm || previous?.busy) return;
    if (previous && "provider" in requestedForm && matchesSource(previous, requestedForm)
      && !previous.recovery && (!previous.error || pending.current)) {
      resume();
      return;
    }
    switching.current = true;
    try {
      if (previous && !await close(true) && requested.current) {
        park();
      }
      const next = requested.current;
      if (!next) return;
      cancelOpen();
      setReturnedToBoard(false);
      const form = retainedRef.current.find(item =>
        "retained" in next ? item === next.retained : matchesSource(item.view, next)
      );
      if (form) {
        updateRetained(forms => forms.filter(item => item !== form));
        persisted.current = form.persisted;
        pending.current = form.pending;
        display(form.view);
        if (form.reload) void load(form.view, true);
        return;
      }
      if ("retained" in next) return;
      persisted.current = null;
      pending.current = null;
      const opening = { key: ++nextKey.current, ...next, draft: initialDraft(), busy: false };
      if (next.error) display(opening);
      else void load(opening);
    } finally {
      switching.current = false;
    }
  }
  function requestOpen(next: OpenRequest) {
    requested.current = next;
    if (current.current) setWaiting(true);
    void advance();
  }
  function cancelOpen() {
    requested.current = null;
    setWaiting(false);
  }
  function resume() {
    cancelOpen();
    closingOnBoard.current = false;
    setReturnedToBoard(false);
    const v = current.current;
    if (v?.loadingOptions && !loading.current) void load(v, true);
  }
  const advanceAfterOperation = useEffectEvent(() => {
    if (closingOnBoard.current && !requested.current) closeAfterReturning();
    else void advance();
  });
  useEffect(() => { void advanceAfterOperation(); }, [view]);

  async function load(opening: ComposerState, resume = false) {
    cancelLoading();
    const request = generation.current;
    const inventory = callbacksRef.current.getInventory?.() ?? null;
    const confirmed = providers.filter(p => hasConfirmedColumn(p, inventory));
    const listed = !!inventory?.[opening.provider]?.sessions.some(s => s.id === opening.lookupId);
    const identity = opening.lookupId ? openingSource(opening.provider, opening.lookupId, inventory) : undefined;
    display(resume && opening.source ? opening : { ...opening, opening: identity, error: undefined, lostTarget: undefined,
      draft: { ...opening.draft, ...(!opening.explicitTarget && identity
        ? { provider: identity.defaultProvider, routes: identity.defaults, sources: opening.draft.sources ?? initialDraft(identity).sources } : {}) } });
    let complete = false;
    function apply({ source, draft: saved }: LoadedForm, loadingOptions: boolean) {
      const v = current.current;
      if (!v || request !== generation.current) return;
      if (!source.title && identity) source = { ...source, title: identity.title };
      const boardSource = boardFormSource(source);
      if (v.source) {
        // A workspace check and the preview may complete separately. Never
        // restore a second time, including after resume or a draft discard.
        const provider = v.draft.provider;
        const before = v.source.options.find(o => o.value === v.draft.routes[provider]);
        let draft = v.draft;
        if (before?.checkingWorkspace && !v.explicitTarget && !boardSource.options.some(o => o.value === before.value)) {
          draft = { ...draft, provider: boardSource.defaultProvider, routes: boardSource.defaults };
        } else if (v.refreshingMembership && before?.sessionId && source.pairId) {
          // Group merges may replace a member id. Only carry the selection
          // across if it still denotes the very same conversation.
          const same = boardSource.options.find(o => o.provider === provider && o.sessionId === before.sessionId);
          if (same) draft = { ...draft, routes: { ...draft.routes, [provider]: same.value } };
        }
        if (v.refreshingMembership && !saved && persisted.current?.pendingToken) persisted.current = null;
        display({ ...v, draft, source, refreshingMembership: false, loadingOptions });
        if (pending.current && (draft !== v.draft || before?.checkingWorkspace)) stage(draft);
        reconcileInventory();
        return;
      }
      // Restore an unresolved route by identity so the note remains editable. Only
      // boardRouteOptions determines which of those identities can be submitted.
      const inventory = callbacksRef.current.getInventory?.();
      const unresolved = source.options.filter(option => {
        return !hasConfirmedColumn(option.provider, inventory ?? null) && !boardSource.options.some(o => o.value === option.value);
      });
      const restoreSource = unresolved.length
        ? { ...boardSource, options: [...boardSource.options, ...unresolved] } : boardSource;
      const restored = saved && reconcileDraft(saved, restoreSource);
      // A saved target can be in the second batch. Reconcile it only once it
      // is visible or we know it really is unavailable.
      let draft = restored?.action === "keep" ? { ...restored.draft } : initialDraft(restoreSource);
      // A provider with no primary options can still have an explicit saved
      // route. Keep it when the user edits or saves before expansion completes.
      if (loadingOptions && restored?.action === "keep") {
        draft.routes = { ...saved?.routes, ...draft.routes };
      }
      const edited = v.editingNote || v.editingScope || v.explicitTarget;
      const previousNote = v.editingNote && draft.note && draft.note !== v.draft.note ? draft.note : undefined;
      let selected = restored;
      if (v.explicitTarget || (edited && !saved && v.opening?.defaultProvider)) {
        const provider = v.draft.provider;
        const chosen = reconcileDraft({ ...draft, revision: "", provider,
          routes: { ...draft.routes, [provider]: v.draft.routes[provider] } }, restoreSource);
        selected = chosen;
        if (chosen.action === "keep") draft = chosen.draft;
      }
      if (edited) draft = { ...draft, note: v.editingNote ? v.draft.note : draft.note,
        scope: v.editingScope ? v.draft.scope : draft.scope, manualContent: true,
        sources: v.editingScope ? v.draft.sources : draft.sources };
      if (!selected && draft.provider && draft.routes[draft.provider]) {
        selected = reconcileDraft({ ...draft, revision: "" }, restoreSource);
      }
      const lostTarget = !loadingOptions && draft.provider && hasConfirmedColumn(draft.provider, inventory ?? null)
        ? restoredLostTarget(selected) : undefined;
      persisted.current = saved;
      display({ ...v, source, opening: undefined, draft, previousNote,
        explicitTarget: v.explicitTarget || restored?.action === "keep", lostTarget, loadingOptions });
      if (edited && !previousNote) stage(draft);
      if (edited) return;
      if (lostTarget && saved) {
        notify(tr("前回の依頼文を復元しました（宛先を再選択してください）"), "warning");
      } else if (restored?.action === "keep" && saved?.note.trim()) {
        notify(tr("前回の下書きを復元しました"), "info");
      }
    }
    try {
      const read = loadForm(opening.provider, opening.lookupId, confirmed, listed, primary => {
        if (!complete) apply(primary, true);
      });
      loading.current = read;
      const form = await read.response;
      apply(form, false);
    } catch (error) {
      const v = current.current;
      if (v && request === generation.current) {
        if (v.refreshingMembership) {
          // Inventory refreshes retry this lookup. Preserve unrelated save
          // and paste errors, and do not leave a stale banner after recovery.
          display({ ...v, refreshingMembership: false, loadingOptions: false });
          notify(tr("連携情報を更新できませんでした。次の一覧更新時に再試行します。"), "warning");
        } else if (v.source) display({ ...v, loadingOptions: false, error: v.error ?? String(error) });
        // The lookup failed, but a card selected on the board is still known.
        // Keep its editor mounted. Only a successful load enables save/paste.
        else display({ ...v, loadingOptions: false, error: String(error), busy: false });
      }
    } finally {
      complete = true;
      if (request === generation.current) loading.current = null;
    }
  }
  function reconcileInventory() {
    const v = current.current;
    if (!v?.source || v.busy || v.recovery || v.refreshingMembership) return;
    if (membershipChanged(v.source, callbacksRef.current.getInventory?.() ?? null)) {
      void load({ ...v, refreshingMembership: true }, true);
      return;
    }
    const provider = v.draft.provider;
    if (!provider) return;
    if (!hasConfirmedColumn(provider, callbacksRef.current.getInventory?.() ?? null)) return;
    const source = boardFormSource(v.source);
    const selected = v.draft.routes[provider];
    if (source.options.some(option => option.value === selected)) {
      if (v.lostTarget) display({ ...v, lostTarget: undefined });
      return;
    }
    if (selected) {
      if (v.loadingOptions) return;
      const result = reconcileDraft({ ...v.draft, revision: "" }, source);
      const lostTarget = restoredLostTarget(result);
      if (result.action === "keep" && !result.needsTarget && result.draft.routes[provider]) {
        const draft = { ...v.draft, routes: { ...v.draft.routes, [provider]: result.draft.routes[provider] } };
        if (pending.current) stage(draft);
        display({ ...v, draft, lostTarget: undefined });
      } else if (lostTarget && !v.lostTarget) display({ ...v, lostTarget });
      return;
    }
  }
  function retry(lookupId?: string) {
    const v = current.current;
    if (v && !v.source && !v.busy) return load({ ...v, lookupId: lookupId ?? v.lookupId });
  }
  async function clearCurrentDraft(source: Source) {
    clearTimeout(timer.current);
    // A debounced write may already have started. Clear only its own revision.
    await queue.current;
    if (persisted.current) await clearForm(source, persisted.current.revision);
    persisted.current = null;
    pending.current = null;
  }
  async function discardDraft() {
    const v = current.current;
    if (!v?.source || v.busy || v.recovery) return;
    display({ ...v, busy: true });
    try {
      await clearCurrentDraft(v.source);
      const latest = current.current ?? v;
      display({ ...latest, draft: initialDraft(latest.source && boardFormSource(latest.source, true)), explicitTarget: false,
        previousNote: undefined, editingNote: false, editingScope: false, lostTarget: undefined, error: undefined, busy: false });
      notify(tr("下書きを破棄しました"), "info");
    } catch (error) { fail(error); }
  }
  async function close(replacing = false) {
    const v = current.current;
    if (!v) return true;
    if (v.busy) return false;
    // An empty form can still own a pasted packet. Keep its replacement token.
    const cancelEmpty = !replacing && !closingOnBoard.current && !v.draft.note.trim()
      && !v.draft.pendingToken && !persisted.current?.pendingToken && !v.recovery;
    if (v.previousNote || (!cancelEmpty && !v.source && (v.draft.note || v.editingScope || v.explicitTarget))) {
      park();
      return true;
    }
    if (cancelEmpty && v.source && (pending.current || persisted.current)) {
      display({ ...v, busy: true });
      try {
        await clearCurrentDraft(v.source);
      } catch (error) { fail(error); return false; }
    }
    const hadPendingNote = !!(v.source && pending.current && v.draft.note.trim());
    if (!pending.current) {
      cancelLoading();
      display(null);
      return true;
    }
    display({ ...v, busy: true });
    try {
      await flush();
      if (replacing && !requested.current && !closingOnBoard.current) {
        display({ ...(current.current ?? v), busy: false });
        return true;
      }
      cancelLoading();
      display(null);
      if (hadPendingNote) notify(tr("入力中の下書きを保存しました"), "info");
      return true;
    } catch (error) { fail(error); return false; }
  }
  function canSubmit(view: ComposerState) {
    return !!view.source && !view.busy && !view.recovery && !view.previousNote && !view.lostTarget &&
      !view.refreshingMembership && !membershipChanged(view.source, callbacksRef.current.getInventory?.() ?? null);
  }
  function pasteTarget(view: ComposerState) {
    const provider = view.draft.provider;
    if (!provider || !canSubmit(view)) return;
    return resolveOptions(view.source).find(option =>
      !option.checkingWorkspace && option.provider === provider && option.value === view.draft.routes[provider]);
  }
  async function replaceSource(option: RouteOption, swap = false) {
    const v = current.current;
    if (!v?.source || !canSubmit(v) || !option.sessionId) return;
    const old = v.source;
    const provider = option.provider, id = option.sessionId;
    const inventory = callbacksRef.current.getInventory?.() ?? null;
    const draft = effectiveDraft(v);
    const target = swap ? { provider: old.provider, sessionId: old.id } : pasteTarget(v);
    const extras = draft.sources?.slice(1) ?? [];
    if (swap && extras.length) return;
    cancelLoading();
    display({ ...v, busy: true, error: undefined, loadingOptions: false });
    try {
      await flush();
      const confirmed = providers.filter(p => hasConfirmedColumn(p, inventory));
      const listed = !!inventory?.[provider]?.sessions.some(card => card.id === id);
      const loaded = await loadForm(provider, id, confirmed, listed, () => {}).response;
      if (retainedRef.current.some(f => matchesSource(f.view, {provider, lookupId: id}))) {
        throw new Error(tr("変更先の送信元に別の下書きがあります。先にその下書きを確認してください。"));
      }
      const title = inventory?.[provider]?.sessions.find(card => card.id === id)?.title;
      const source = { ...loaded.source, title: loaded.source.title || title || id };
      const route = target?.sessionId && resolveOptions(source).find(o =>
        o.provider === target.provider && o.sessionId === target.sessionId);
      const scope = latestOnly(provider) || draft.scope === "latest" ? "latest" : "since";
      const next: SavedFormDraft = {
        provider: route ? route.provider : "", routes: route ? { [route.provider]: route.value } : {},
        sources: [{ provider, sessionId: id, scope }, ...extras],
        note: draft.note, scope, manualContent: true, revision: crypto.randomUUID(),
      };
      await saveForm(source, next, loaded.draft?.revision ?? null, {
        provider: old.provider, id: old.id, revision: persisted.current?.revision,
      });
      persisted.current = next;
      display({ key: ++nextKey.current, provider, lookupId: id, source, draft: next, busy: false, explicitTarget: true });
      if (target && !route) notify(tr("宛先を選び直してください"));
    } catch (error) {
      const restored = { ...v, busy: false };
      if (v.loadingOptions) void load(restored, true);
      else display(restored);
      notify(String(error), "warning");
    }
  }
  function paste() {
    const view = current.current;
    const target = view && pasteTarget(view);
    if (!view || !target) return;
    const run = (copyOnly: boolean) => {
      const active = current.current;
      if (!active?.source || active.key !== view.key) return;
      const option = pasteTarget(active);
      if (option?.provider === target.provider && option.value === target.value) {
        void submitPaste(active, active.source, option, copyOnly);
      }
    };
    if (!adapterInfo(target.provider)?.foregroundRequiresAccessibility) return run(false);
    pastePermission.requirePermission({
      reason: tr("宛先の入力欄へ Baton を貼り付けるには、画面操作を許可してください。"),
      resume: () => run(false),
      alternative: { label: tr("本文をコピーして手動で貼り付ける"), run: () => run(true) },
    });
  }
  async function submitPaste(v: ComposerState, source: Source, targetOption: RouteOption, copyOnly: boolean) {
    const access = callbacksRef.current.access;
    const ticket = access.generation.current;
    const windowRevision = callbacksRef.current.getWindowRevision();
    display({ ...v, busy: true, error: undefined });
    pasting.current = true;
    try {
      const draft = effectiveDraft(v);
      const saved = pending.current ?? persisted.current;
      if (!saved || !isSameDraftContent(draft, saved)) stage(draft);
      await flush();
      const result = await pasteForm(source, persisted.current!.revision, windowRevision, copyOnly);
      if (result.body !== undefined && result.token) {
        const syncedDraft: SavedFormDraft = result.draft ?? {
          ...applyTransferResultToDraft(v.draft, result),
          revision: persisted.current!.revision,
        };
        persisted.current = syncedDraft;
        let copied = false;
        if (!result.preserveClipboard) {
          try {
            await copyText(result.body, result.newChatFallback ? result.status : undefined);
            copied = true;
            notify(tr("本文をクリップボードへコピーしました"), "warning");
          } catch {
            notify(tr("本文をクリップボードへコピーできませんでした"), "warning");
          }
        }
        const reason = backendText(result.detail ?? result.status);
        if (!copyOnly) access.report(reason, ticket);
        display({
          ...(current.current ?? v),
          draft: syncedDraft,
          lostTarget: undefined,
          busy: false,
          recovery: {
            token: result.token,
            reason,
            diagnostic: result.diagnostic,
            copied,
            recipientLabel: result.recipientLabel ?? optionDisplayLabel(targetOption, callbacksRef.current.getInventory?.() ?? null),
          },
        });
      } else {
        cancelLoading();
        display(null);
        notify(`${result.confirmed || copyOnly ? tr("送信済みです") : tr("貼り付けを実行しました")}（${optionDisplayLabel(targetOption, callbacksRef.current.getInventory?.() ?? null)}）`, "success");
      }
    } catch (error) {
      access.report(error, ticket);
      const leaving = closingOnBoard.current;
      closingOnBoard.current = false;
      fail(error);
      if (leaving || requested.current) {
        notify(String(error || tr("貼り付けに失敗しました。")), "warning");
      }
    }
    finally { pasting.current = false; }
  }
  function closeAfterReturning() {
    if (!current.current || current.current.busy) return;
    closingOnBoard.current = false;
    void close();
  }
  function returnToBoard() {
    cancelOpen();
    const v = current.current;
    if (!v) return;
    setReturnedToBoard(true);
    closingOnBoard.current = true;
    closeAfterReturning();
  }
  const activeView = returnedToBoard || waiting ? null : view;
  function chooseOption(option: RouteOption) {
    const v = current.current;
    if (!v || !(v.source || v.opening) || v.busy || v.recovery) return;
    if (v.draft.sources?.some(s => s.provider === option.provider && s.sessionId === option.sessionId)) {
      notify(tr("送信元に選択中です。先に送信元から外してください。"), "warning");
      return;
    }
    const wasLost = !!v.lostTarget;
    edit({ provider: option.provider, routes: { ...v.draft.routes, [option.provider]: option.value } }, true);
    if (wasLost) {
      notify(tr("送信先を再接続しました（{0}）", optionDisplayLabel(option, callbacksRef.current.getInventory?.() ?? null)), "success");
    }
  }
  const hasDraft = !!(persisted.current || pending.current);
  const hiddenNotice = returnedToBoard && !waiting && !view?.busy && view?.error;
  const recoveryToken = activeView?.recovery?.token;
  return {
    hiddenNotice,
    // Closing can leave a save in flight or failed while the board is visible.
    protectedOwners: [...retained.map(form => form.view), ...(!activeView && view && !view.recovery ? [view] : [])]
      .map(form => ({provider: form.provider, id: form.source?.id || form.lookupId})),
    reconcileInventory,
    waiting,
    cancelOpen,
    resume,
    retained,
    resumeRetained: (form: RetainedForm) => requestOpen({ retained: form }),
    discardRetained: (form: RetainedForm) => {
      if (requested.current && "retained" in requested.current && requested.current.retained === form) {
        cancelOpen();
      }
      updateRetained(forms => forms.filter(item => item !== form));
    },
    view: activeView && { ...activeView, source: activeView.source ?? activeView.opening,
      hydrated: !!activeView.source, canSubmit: canSubmit(activeView), draft: effectiveDraft(activeView) },
    resolveNote,
    returnToBoard,
    isPasting: () => pasting.current,
    hasDraft,
    chooseOption,
    replaceSource,
    edit,
    open: (provider: Provider, lookupId: string, error?: string) => requestOpen({ provider, lookupId, error }),
    close,
    paste,
    retry,
    discardDraft,
    finish: () => {
      if (recoveryToken) {
        if (current.current?.recovery?.token === recoveryToken) {
          cancelLoading();
          display(null);
        }
      }
    },
  };
}
