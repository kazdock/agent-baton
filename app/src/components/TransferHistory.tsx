import { tr, backendText } from "../../../shared/i18n";
import { useEffect, useRef, useState } from "react";
import { eventLabel, renderHistoryMermaid } from "../../../shared/history-svg";
import type { HistoryData } from "../../../shared/history-types";
import { copyText, loadHistory, actOnTransfer } from "../lib/backend";

import { HistoryTimeline } from "./HistoryTimeline";

export function TransferHistory({ pair, title, close }: { pair: string; title: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<HistoryData>();
  const [error, setError] = useState("");
  const [copyMessage, setCopyMessage] = useState("");
  const [confirmDelete, setConfirmDelete] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [refreshSince, setRefreshSince] = useState(0);
  const [loadingSnapshot, setLoadingSnapshot] = useState(true);
  const [summaryError, setSummaryError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => { modal.close(); };
  }, []);
  useEffect(() => {
    let active = true;
    setError("");
    setSummaryError("");
    setLoadingSnapshot(true);
    void (async () => {
      let loaded = false;
      try {
        let history = await loadHistory(pair, undefined, refreshSince);
        const openedEvents = new Set(history.events.map(event => event.id));
        const attempted = new Set<string>();
        let itemError = "";
        while (active) {
          const job = history.summaryJobs?.find(item => openedEvents.has(item.eventId) && !attempted.has(item.key));
          setLoadingSnapshot(false);
          setData({ ...history, needsSummary: Boolean(job) });
          loaded = true;
          if (!job) {
            setSummaryError(itemError || (history.needsSummary ? tr("会話が更新されました。最新の内容を要約できます。") : ""));
            break;
          }
          attempted.add(job.key);
          history = await loadHistory(pair, job.key, refreshSince);
          if (history.summaryError) itemError = backendText(history.summaryError);
        }
      } catch (reason) {
        if (active) {
          setLoadingSnapshot(false);
          (loaded ? setSummaryError : setError)(String(reason));
        }
      }
    })();
    return () => { active = false; };
  }, [pair, attempt, refreshSince]);
  async function copy() {
    if (!data) return;
    try {
      await copyText(renderHistoryMermaid(data, {}));
      setCopyMessage(tr("コピーしました"));
    } catch { setCopyMessage(tr("クリップボードにコピーできませんでした")); }
  }
  return <dialog ref={dialog} className="history transfer-history" aria-labelledby="history-title"
    onCancel={e => { e.preventDefault(); close(); }}>
    <header><div><small>{tr("転送履歴")}</small><h2 id="history-title">{title}</h2></div>
      <div className="history-tools">
        {data?.summaryEnabled && data.events.length > 0 && <button disabled={loadingSnapshot || (data.needsSummary && !summaryError)}
          onClick={() => { setLoadingSnapshot(true); setRefreshSince(Date.now()); }}>{tr("要約を再生成")}</button>}
      <button onClick={close} autoFocus aria-label={tr("履歴を閉じる")}>{tr("閉じる")}</button></div></header>
    <div className="history-body">
      {error ? <p role="alert">{error} <button onClick={() => setAttempt(n => n + 1)}>{tr("再試行")}</button></p>
        : !data ? <p role="status">{tr("転送履歴を読み込み中…")}</p>
        : <>
          <div className="history-legend"><span>{tr("人型は自分の発言、色付きの点はエージェントの返答")}</span>
            <small role="status">{loadingSnapshot ? tr("履歴を読み込み中…") : summaryError ? tr("一部を抜粋で表示") : data.needsSummary ? tr("OpenAI で要約中…") : data.summaryEnabled && data.events.length ? tr("要約の更新完了") : ""}</small></div>
          {summaryError && <p role="status">{summaryError} <button onClick={() => setAttempt(n => n + 1)}>{tr("要約を再試行")}</button></p>}
          <HistoryTimeline data={data} remove={setConfirmDelete} changed={() => setAttempt(n => n + 1)}/>
          {data.notices?.map(notice => <p className="warning" key={notice}>{notice}</p>)}
          <details><summary>{tr("転送記録をテキストで読む")}</summary>
            {!data.events.length && <p>{tr("転送履歴はまだありません")}</p>}
            <ol>{data.events.map(event => <li key={event.id}>
              {event.kind === "transfer" ? `${event.senderLabel ?? event.sender} → ${event.recipientLabel ?? event.recipient}` : event.memberLabel ?? event.provider} · {eventLabel(event, {})}
            </li>)}</ol>
          </details>
        </>}
    </div>
    {confirmDelete && <section className="delete-confirm" role="alert">
      {tr("この転送1件の記録と対応する下書きを削除します。各アプリの会話は残ります。")}
      <button disabled={deleting} onClick={() => setConfirmDelete("")}>{tr("キャンセル")}</button>
      <button disabled={deleting} onClick={async () => {
        setDeleting(true);
        try { await actOnTransfer("delete-transfer", confirmDelete); close(); }
        catch (cause) { setError(String(cause)); setConfirmDelete(""); }
        finally { setDeleting(false); }
      }}>{tr("この Baton 記録を削除する")}</button></section>}
    <footer><button onClick={copy} disabled={!data}>{tr("Mermaid 形式でコピー")}</button><span role="status">{copyMessage}</span></footer>
  </dialog>;
}
