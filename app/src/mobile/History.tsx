import { tr, language, backendText } from "../../../shared/i18n";
import { useEffect, useState } from "react";
import { eventLabel, renderHistoryMermaid } from "../../../shared/history-svg";
import type { HistoryData, HistoryEvent } from "../../../shared/history-types";
import { providerStyle, sessionKey } from "../lib/board";
import { problem, request, suffix, useBaton } from "./data";
import { Brand, ErrorLine, Icon, Loading, Sheet } from "./ui";

function Timeline({
  data,
  remove,
  busy,
  summarize,
}: {
  data: HistoryData;
  remove: (token: string) => void;
  busy: boolean;
  summarize: (key: string) => void;
}) {
  const { board, detail, show } = useBaton();
  const lanes =
    data.participantLanes ??
    data.participants.map((provider) => ({
      provider,
      memberId: provider,
      shortLabel: provider,
      title: "",
      sessionId: null,
    }));
  const laneIndex = (id: string | undefined, p: string) =>
    Math.max(
      0,
      lanes.findIndex((l) => (id ? l.memberId === id : l.provider === p)),
    );
  const count = Math.max(1, lanes.length);
  const fraction = (i: number) => ((i + 0.5) * 100) / count;
  function summaryButton(event: HistoryEvent) {
    const job = data.summaryJobs?.find((j) => j.eventId === event.id);
    return (
      job && (
        <button disabled={busy} className="text" onClick={() => summarize(job.key)}>
          <Icon name="spark" size={14} />
          {tr("AI 要約")}
        </button>
      )
    );
  }
  return (
    <div className="sequence" style={{ minWidth: count * 103 }}>
      <div className="lane-head">
        {lanes.map((lane) => {
          const key = lane.sessionId && sessionKey(lane.provider, lane.sessionId);
          const available = !!key && board.byKey.has(key);
          return (
            <button
              key={lane.memberId}
              style={providerStyle(lane.provider)}
              disabled={!available}
              onClick={() => key && detail(key)}
            >
              <Brand provider={lane.provider} />
              <span className="truncate">{lane.title || lane.shortLabel}</span>
              <code>
                {lane.sessionId ? suffix(lane.sessionId) : tr("新規")}
                {available && <Icon name="next" size={13} />}
              </code>
            </button>
          );
        })}
      </div>
      <div className="events">
        <div className="tracks">
          {lanes.map((lane) => (
            <i key={lane.memberId} style={providerStyle(lane.provider)} />
          ))}
        </div>
        {data.events.map((event) => {
          if (event.kind === "activity") {
            const i = laneIndex(event.memberId, event.provider);
            const excerpt = event.overview;
            return (
              <div
                key={event.id}
                style={{ width: 100 / count + "%", marginLeft: (i * 100) / count + "%" }}
                className="activity"
              >
                <details className="panel" style={providerStyle(event.provider)}>
                  <summary>
                    <small>
                      {event.phase === "pending"
                        ? event.waitingReply
                          ? tr("返答待ち")
                          : tr("未転送")
                        : (event.exchanges?.length ?? 0) + tr(" 往復")}
                    </small>
                    {excerpt?.user && (
                      <span>
                        <Icon name="user" size={13} />
                        {excerpt.user}
                      </span>
                    )}
                    <span>{excerpt?.agent || eventLabel(event, {})}</span>
                    <Icon name="down" size={14} />
                  </summary>
                  {event.exchanges?.map((x, j) => (
                    <div key={j} className="exchange-line">
                      {x.user && (
                        <p>
                          <b>{tr("自分")}</b> {x.user}
                        </p>
                      )}
                      {x.agent && (
                        <p>
                          <b>{event.provider}</b> {x.agent}
                        </p>
                      )}
                    </div>
                  ))}
                  {summaryButton(event)}
                </details>
              </div>
            );
          }
          const from = event.senderIds?.map((id) => laneIndex(id, event.sender)) ?? [
            laneIndex(event.senderId, event.sender),
          ];
          const to = laneIndex(event.recipientId, event.recipient);
          const dismissed = event.receiptStatus === "dismissed";
          const pending = !dismissed && !event.confirmed;
          const middle = (fraction(Math.min(...from, to)) + fraction(Math.max(...from, to))) / 2;
          return (
            <div key={event.id} className={"pass" + (pending ? " pending" : dismissed ? " dismissed" : "")}>
              <div className="arrows" aria-hidden="true">
                {from.map((origin, i) => (
                  <i
                    key={i}
                    className={origin > to ? "reverse" : ""}
                    style={{
                      ...providerStyle(lanes[origin]?.provider || event.sender),
                      marginLeft: fraction(Math.min(origin, to)) + "%",
                      width: (Math.abs(to - origin) * 100) / count + "%",
                    }}
                  />
                ))}
              </div>
              <details className="panel" style={{ marginLeft: Math.max(0, Math.min(28, middle - 36)) + "%" }}>
                <summary>
                  <div className="row">
                    <b>{"#" + event.seq}</b>
                    <small>{event.confirmed ? tr("受領済み") : dismissed ? tr("追跡終了") : tr("受領確認中")}</small>
                    <span className="push" />
                    <Icon name="down" size={14} />
                  </div>
                  <b>
                    {event.senderLabel || event.sender} → {event.recipientLabel || event.recipient}
                  </b>
                  <span>{eventLabel(event, {})}</span>
                </summary>
                {event.receiptDetail && <p>{event.receiptDetail}</p>}
                {event.requestSummary && <p>{event.requestSummary}</p>}
                {event.note && <blockquote>{event.note}</blockquote>}
                {event.excerpt && event.excerpt !== event.note && <p>{event.excerpt}</p>}
                {summaryButton(event)}
                {pending && (
                  <button
                    className="pill review"
                    aria-haspopup="dialog"
                    onClick={() => show({ kind: "pending", token: event.token })}
                  >
                    {tr("再コピー・受領確認")}
                  </button>
                )}
                <button className="text danger" disabled={busy} onClick={() => remove(event.token)}>
                  <Icon name="trash" size={14} />
                  {tr("この記録を削除")}
                </button>
              </details>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function History({ pair }: { pair: string }) {
  const { dismiss, refresh, online, notify } = useBaton();
  const [data, setData] = useState<HistoryData>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  async function load(jobKey?: string) {
    if (busy) return;
    if (
      jobKey &&
      !window.confirm(
        tr("この項目の会話内容を Mac から OpenAI API に送って要約しますか？ 設定済みのキーを使い、利用料金が発生する場合があります。"),
      )
    )
      return;
    setBusy(true);
    setError("");
    try {
      const next = await request<HistoryData>("history", { pair, jobKey, language });
      setData(next);
      setError(backendText(next.summaryError || ""));
    } catch (e) {
      setError(problem(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void load();
  }, [pair]);
  async function remove(token: string) {
    if (!window.confirm(tr("Mac と共有している転送記録と下書き1件を削除しますか？ 各アプリの会話は残ります。"))) return;
    setBusy(true);
    try {
      await request("pending", { token, action: "delete-transfer" });
      refresh();
      notify(tr("転送記録を削除しました"));
      dismiss();
    } catch (e) {
      setError(problem(e));
    } finally {
      setBusy(false);
    }
  }
  async function copy() {
    if (!data) return;
    const value = renderHistoryMermaid(data, {});
    try {
      await navigator.clipboard.writeText(value);
      notify(tr("Mermaid 形式でコピーしました"));
      setText("");
    } catch {
      setText(value);
    }
  }
  return (
    <Sheet
      title={tr("転送履歴")}
      close={dismiss}
      main
      className="history-sheet"
      actions={
        <button className="icon" disabled={!online || busy} onClick={() => load()} aria-label={tr("履歴を更新")}>
          <Icon name="refresh" />
        </button>
      }
    >
      <ErrorLine error={error} retry={() => load()} />
      {busy && <Loading>{data ? tr("履歴を更新中…") : tr("転送履歴を取得中…")}</Loading>}
      <div className="scroll timeline-scroll">
        {data && (
          <>
            <Timeline data={data} remove={remove} busy={busy || !online} summarize={load} />
            {!data.events.length && <p className="empty">{tr("まだ転送記録はありません。")}</p>}
            {data.notices?.map((n) => (
              <p key={n} className="warning">
                {n}
              </p>
            ))}
          </>
        )}
      </div>
      {text && (
        <textarea value={text} readOnly onFocus={(e) => e.currentTarget.select()} aria-label={tr("Mermaid 形式の履歴")} />
      )}
      <footer className="bar">
        <button disabled={busy || !data?.events.length} className="secondary" onClick={copy}>
          <Icon name="copy" size={16} />
          {tr("Mermaid 形式でコピー")}
        </button>
      </footer>
    </Sheet>
  );
}
