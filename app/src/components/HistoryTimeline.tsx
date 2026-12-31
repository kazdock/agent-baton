import { tr } from "../../../shared/i18n";
import { providerStyle } from "../lib/board";
import { useState } from "react";
import type { ActivityEvent, Exchange, HistoryData } from "../../../shared/history-types";
import { TransferActions } from "./TransferActions";

function Lines({ value, agent }: { value: Exchange; agent: string }) {
  return <>{value.user && <div className="speaker-line"><span className="speaker-mark" title={tr("自分")} role="img" aria-label={tr("自分")}>
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <circle cx="8" cy="5" r="2.5"/><path d="M2.8 14a5.2 5.2 0 0 1 10.4 0"/></svg></span>{value.user}</div>}
    {value.agent && <div className="speaker-line"><span className="speaker-mark agent-mark" role="img" aria-label={agent} title={agent}>●</span>{value.agent}</div>}</>;
}

function Activity({ event }: { event: ActivityEvent }) {
  const [open, setOpen] = useState(false);
  const agent = event.memberLabel || event.provider;
  const turns = event.exchanges || [];
  const status = event.phase === "pending" ? (event.waitingReply ? tr("未転送 · 返答待ち") : tr("未転送 · 進行中")) : undefined;
  return <article className="history-activity" style={providerStyle(event.provider)} data-pending={event.phase === "pending"}>
    {(status || turns.length > 1) && <div className="activity-heading"><small>{status || (turns.length + tr("往復のまとめ"))}</small>
      {turns.length > 1 && <button aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "▾" : "▸"} {turns.length}{tr("往復")}</button>}</div>}
    <Lines value={event.overview ?? {user: "", agent: event.summary || event.fallback}} agent={agent}/>
    {open && <ol className="exchange-tree" role="list">{turns.map((turn, i) => <li key={i}><small>#{i + 1}</small>
      <Lines value={turn} agent={agent}/>
      {event.waitingReply && i === turns.length - 1 && !turn.agent && <small>{tr("返答待ち…")}</small>}</li>)}</ol>}
  </article>;
}

export function HistoryTimeline({ data, changed, remove }: { data: HistoryData; remove: (token: string) => void; changed: () => void }) {
  const lanes = data.participantLanes ?? data.participants.map(provider => ({provider, memberId: provider, shortLabel: provider, title: ""}));
  const index = (id: string | undefined, provider: string) => Math.max(0, lanes.findIndex(lane => id ? lane.memberId === id : lane.provider === provider));
  let transferNumber = 0;
  return <div className="timeline-scroll"><div className="history-canvas" style={{minWidth: lanes.length * 220}}>
    <div className="sequence-row" style={{gridTemplateColumns: `repeat(${Math.max(1, lanes.length)}, minmax(0, 1fr))`}}>
      {lanes.map(lane => <div key={lane.memberId} className="lane-title" style={providerStyle(lane.provider)}><b>{lane.shortLabel}</b>
        <small title={lane.title || undefined}>{lane.title}</small></div>)}
    </div>
    <div className="sequence-events">
      <div className="lane-tracks" aria-hidden="true">{lanes.map(lane => <i key={lane.memberId}/>)}</div>
      {data.events.map(event => {
        if (event.kind === "activity") return <div key={event.id} className="sequence-row" style={{gridTemplateColumns: `repeat(${lanes.length},minmax(0,1fr))`}}>
          <div style={{gridColumn: index(event.memberId, event.provider) + 1}}><Activity event={event}/></div></div>;
        const from = index(event.senderId, event.sender), to = index(event.recipientId, event.recipient);
        const transfer = data.transfers.find(t => t.token === event.token);
        transferNumber += 1;
        const sameLane = from === to;
        const columns = Math.max(1, lanes.length);
        const origins = event.senderIds?.map(id => index(id, event.sender)) ?? [from];
        const left = Math.min(to, ...origins), right = Math.max(to, ...origins);
        const start = left + (sameLane ? 0 : 0.5);
        const span = Math.max(1, right-left);
        const dismissed = event.receiptStatus === "dismissed";
        const pending = !event.confirmed && !dismissed;
        const status = event.confirmed ? tr("送信済み") : dismissed ? tr("追跡終了") : event.pasted ? tr("手動送信待ち") : tr("貼り付け未確認");
        const needsBinding = data.participantLanes?.some(lane =>
          lane.memberId === event.recipientId && lane.sessionId === null);
        const actions = transfer && <TransferActions {...transfer} needsBinding={needsBinding} changed={changed}/>;
        return <div key={event.id} className="handoff-row" data-unconfirmed={pending} data-dismissed={dismissed || undefined}
          style={{...(!pending && !dismissed && providerStyle(event.sender)), marginLeft: (start / columns * 100) + "%", width: (span / columns * 100) + "%"}}>
          <details><summary><b>#{transferNumber}</b> {event.summary || event.fallback}
            {event.scope === "latest" && <small> {tr("· 直近のみ")}</small>}
            {!event.confirmed && <small className="handoff-status">{status}</small>}</summary>
            <small>{event.senderLabel || event.sender} → {event.recipientLabel || event.recipient}{event.confirmed ? tr(" · 送信済み") : dismissed ? tr(" · 追跡終了") : ""}</small>
            {event.receiptDetail && <p>{event.receiptDetail}</p>}
            {event.requestSummary && event.requestSummary !== event.summary && <p>{event.requestSummary}</p>}
            {event.note && <details className="original-note"><summary>{tr("依頼の原文")}</summary><p>{event.note}</p></details>}
            {transfer && <button onClick={() => remove(transfer.token)}>{tr("この転送記録を削除")}</button>}
            {!pending && actions}</details>
          {pending && actions}
          {!sameLane && origins.map((origin,i) => <div key={origin} className="handoff-arrow" data-reverse={to < origin}
            style={{width: Math.abs(to-origin)*100/span+"%", marginLeft:(Math.min(to,origin)-left)*100/span+"%",top:i*5}}/>)}</div>;
      })}
    </div>
  </div></div>;
}
