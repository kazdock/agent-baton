import { tr, backendText } from "../../../shared/i18n";
import { usePreview } from "../hooks/usePreview";
import { adapterInfo, canTransferFrom, latestOnly, project, providerStyle, providers, sessionKey, type Inventory, type Session } from "../lib/board";
import { useLayoutEffect, useMemo, useState, type RefObject } from "react";
import type { useComposer } from "../hooks/useComposer";
import type { RouteOption } from "../../../shared/transfer-types";
import { DiagnosticCopy, operationFailure } from "./HarnessDiagnostic";

interface Props {
  route?: RouteOption;
  inventory: Inventory | null;
  options: RouteOption[];
  pendingCount: number;
  openPending: () => void;
  targetLabel?: string;
  lostNewFallback?: RouteOption;
  pickTarget: () => void;
  model: ReturnType<typeof useComposer>;
  scopeRef: RefObject<HTMLButtonElement | null>;
  noteRef: RefObject<HTMLTextAreaElement | null>;
}

function Identity({title, card, snippet}: {title: string; card?: Session; snippet?: string | null}) {
  const text = snippet?.trim().slice(0, 160);
  const workspace = card && project(card);
  return <span className="route-identity" title={[title, text, workspace].filter(Boolean).join("\n")}>
    <strong>{title}</strong>
    {(text || workspace) && <small>
      {text && <span>{text}</span>}
      {workspace && <span>{workspace}</span>}
    </small>}
  </span>;
}

export function Composer({ model, route, inventory, options, pendingCount, openPending, targetLabel, lostNewFallback, pickTarget, noteRef, scopeRef }: Props) {
  const { view } = model;
  useLayoutEffect(() => {
    noteRef.current?.focus();
  }, [noteRef]);

  const sources = view?.draft.sources ?? [];
  const [attempt, setAttempt] = useState(0);
  const packet = usePreview<{sources: {title:string; snippet?:string; turns?:number; error?: string}[]; netTurns:number}>(
    view?.hydrated && sources.length ? {operation:"packet_preview",provider:sources[0].provider,sources,route:route?.value,attempt} : null);
  const invalid = packet?.value?.sources.some(item => item.error);
  const cards = useMemo(() => new Map(providers.flatMap(provider =>
    inventory?.[provider]?.sessions.map(card => [sessionKey(provider, card.id), card] as const) ?? []
  )), [inventory]);
  const session = (provider: string, id?: string | null) => id ? cards.get(sessionKey(provider, id)) : undefined;
  const dest = route && session(route.provider, route.sessionId);
  const readable = (item: RouteOption) => item.sessionId && canTransferFrom(item.provider);
  const recent = usePreview<{userPrompt: string; assistantReply: string | null}>(
    route && dest && readable(route) ? {operation:"session_preview", provider:route.provider, session:dest.id, updated:dest.updatedAtMs, live:adapterInfo(route.provider)?.capabilities.includes("latest_exchange")} : null);
  const labels = useMemo(() => new Map(view?.source?.participants?.flatMap(m =>
    m.sessionId ? [[sessionKey(m.provider, m.sessionId), m.shortLabel] as const] : []
  )), [view?.source?.participants]);
  const choices = useMemo(() => options.flatMap(item => {
    if (!item.sessionId || !readable(item) || sources.some(s =>
      s.provider === item.provider && s.sessionId === item.sessionId)) return [];
    const card = cards.get(sessionKey(item.provider, item.sessionId));
    return card ? [<option key={item.value} value={item.value}>
      {labels.get(sessionKey(item.provider, item.sessionId)) || item.provider} · {card.title || item.sessionId} · {project(card)}
    </option>] : [];
  }), [options, sources, cards, labels]);
  if (!view) return null;
  const { source, draft, busy, recovery, hydrated, previousNote } = view;
  const loadFailure = source && !hydrated && view.error && operationFailure(view.error);
  const checking = !hydrated || route?.checkingWorkspace;
  const preview = route?.preview;
  const range = preview && !preview.dependsOnTransfer ? preview[draft.scope === "latest" ? "latest" : "since"] : null;

  return <section className="composer" aria-label={tr("Baton を渡す")}>
    <fieldset disabled={busy || !!recovery}>
      {source && !recovery && <div className="composer-sources">
        <small>{tr("送信元")}</small>
        {pendingCount > 0 && <button type="button" disabled={!hydrated || !!previousNote} onClick={openPending}>
          {tr("未確認")} {pendingCount}{tr("件を確認・取消")}</button>}
        {draft.pendingToken && pendingCount > 0 && <small>{tr("別の宛先に貼ると前の転送も残ります")}</small>}
        {sources.map((item,i) => {
          const info = packet?.value?.sources[i];
          const card = session(item.provider, item.sessionId);
          const title = card?.title || (!info?.error && info?.title) || (i===0 && source.title) || item.sessionId;
          const label = labels.get(sessionKey(item.provider, item.sessionId)) || item.provider;
          const latest = item.scope==="latest";
          return <span key={item.provider+":"+item.sessionId} className="source-pill" style={providerStyle(item.provider)}>
            <Identity title={label + " · " + title} card={card} snippet={info?.snippet}/>
            <button type="button" className="source-scope" disabled={latestOnly(item.provider)} ref={i===0 ? scopeRef : undefined}
              aria-pressed={latest} aria-label={latest ? tr("直近の返答") : tr("前回の続き")}
              onKeyDown={e=>{
                if (e.key==="Tab" || e.key==="Escape") {
                  e.preventDefault(); e.stopPropagation(); noteRef.current?.focus();
                } else if (e.key==="ArrowLeft" || e.key==="ArrowRight") {
                  e.preventDefault();
                  const buttons=e.currentTarget.closest(".composer-sources")?.querySelectorAll<HTMLButtonElement>(".source-scope");
                  buttons?.[(i+(e.key==="ArrowRight"?1:-1)+sources.length)%sources.length]?.focus();
                }
              }}
              onClick={()=>{
                const next = [...sources];
                next[i]={...item,scope:latest?"since":"latest"};
                model.edit({sources:next,scope:next[0].scope});
              }}>{latest?tr("直近"):tr("続き")}{info?.error ? tr(" · 取得不可") : info?.turns!=null?" "+info.turns+tr("発言"):""}{!latestOnly(item.provider) && " ▾"}</button>
            {i>0 && <button type="button" aria-label={title+tr(" を送信元から外す")} onClick={()=>model.edit({sources:sources.filter((_,j)=>j!==i)})}>×</button>}
          </span>;
        })}
        {!!choices.length && <select aria-label={tr("主送信元を差し替え")} value="" disabled={!view.canSubmit}
          onChange={e => {
            const choice = options.find(o => o.value === e.target.value);
            if (choice) void model.replaceSource(choice);
          }}>
          <option value="" disabled>{tr("差し替え")}</option>
          {choices}
        </select>}
        <button type="button" title={tr("一覧で ⌘↩ または ⌘クリック")} onClick={()=>pickTarget()}>{tr("＋ 追加")}</button>
      </div>}
      {source && !recovery && <div className="composer-target">
        <small>{tr("↓ 宛先")}</small>
        <div className="destination-identity" style={route && providerStyle(route.provider)}>
          <Identity title={targetLabel ?? (checking ? tr("確認中…") : tr("未選択"))} card={dest}
            snippet={recent?.value?.assistantReply || recent?.value?.userPrompt}/>
        </div>
        {sources.length === 1 && route && readable(route) && adapterInfo(source.provider)?.capabilities.includes("paste") &&
          <button type="button" disabled={!view.canSubmit} onClick={() => void model.replaceSource(route,true)}>{tr("⇄ 入れ替え")}</button>}
        {lostNewFallback && <button type="button" onClick={() => {
          model.chooseOption(lostNewFallback);
          noteRef.current?.focus();
        }}>{lostNewFallback.provider} {tr("で新規会話にする")}</button>}
        <button type="button" onClick={()=>pickTarget()}>{tr("宛先を選ぶ")} <kbd>Tab</kbd></button>
      </div>}
      {packet?.value?.sources.map((s, i) => s.error && adapterInfo(sources[i].provider)?.capabilities.includes("latest_exchange") && <small key={i}>{backendText(s.error)}</small>)}
      <div className="composer-main">
        <textarea
          aria-label={tr("今回の依頼")}
          ref={noteRef}
          value={draft.note}
          placeholder={tr("今回の依頼（任意）— ⌘L 連携先、⌘N 新規、Tab でボード選択、⌘↩ で貼り付け")}
          rows={6}
          onCompositionStart={e => { if (!hydrated) model.edit({ note: e.currentTarget.value }); }}
          onChange={e => model.edit({ note: e.target.value })}
        />
        <div className="composer-side">
          <button
            type="button"
            className="paste"
            disabled={!route || checking || !view.canSubmit || invalid}
            onClick={() => void model.paste()}
            title={targetLabel}
          >{busy ? tr("処理中…") : <>{route && <span>{targetLabel}</span>}{tr("貼り付け ⌘↩")}</>}</button>
        </div>
      </div>
    </fieldset>
    <div className="composer-meta">
      {loadFailure ? <>
        <small role="alert" title={loadFailure.message}>{loadFailure.message}</small>
        {loadFailure.diagnostic && <DiagnosticCopy report={loadFailure.diagnostic}/>}
        <button className="discard-link" type="button" onClick={() => {
          void model.retry();
          noteRef.current?.focus();
        }}>{tr("再試行")}</button>
      </> : previousNote ? <>
        <small title={previousNote}>{tr("保存済みの依頼「")}{previousNote}」</small>
        <button className="discard-link" type="button" onClick={() => { model.resolveNote(true); noteRef.current?.focus(); }}>{tr("前の文に戻す")}</button>
        <button className="discard-link" type="button" onClick={() => { model.resolveNote(false); noteRef.current?.focus(); }}>{tr("今の入力を使う")}</button>
      </> : <small className="range-preview" style={route && providerStyle(route.provider)}>
        {!hydrated
          ? (view.error ? tr("送信元を取得できませんでした") : tr("送信元を取得中…"))
          : !route
            ? tr("ボードから送信先を選んでください")
            : route.checkingWorkspace ? tr("新規会話の作業フォルダを確認中…")
             : invalid ? tr("取得できない送信元があります")
            : packet?.value ? sources.length+tr("件の送信元 · 計")+packet.value.netTurns+tr("発言")
            : sources.length>1 ? packet?.error ?? tr("添付範囲を確認中…")
            : preview?.dependsOnTransfer
              ? tr("依頼文と過去の転送記録に応じて添付範囲が決まります")
              : range
                ? range.turns
                  ? tr("{0}発言 · {1}「{2}」", range.turns, range.speaker, range.snippet)
                  : tr("添付する発言はありません")
                : view.loadingOptions ? tr("添付範囲を確認中…") : tr("プレビュー未取得")}
      </small>}
      {(invalid || packet?.error) && !recovery && <button type="button" className="discard-link" disabled={busy}
        onClick={()=>{setAttempt(n=>n+1); noteRef.current?.focus();}}>{tr("添付範囲を再取得")}</button>}
      {hydrated && !previousNote && model.hasDraft && !recovery && (
        <button type="button" className="discard-link" disabled={busy} onClick={() => void model.discardDraft()}>
          {tr("下書きを破棄")}
        </button>
      )}
    </div>
  </section>;
}
