import { tr } from "../../../shared/i18n";
import { useState } from "react";
import { relativeTime, type PendingTransfer } from "../lib/board";
import { copyPacket, keyOf, matches, pendingId, problem, request, suffix, useBaton, type Reference } from "./data";
import { Brand, ErrorLine, ExternalLink, Icon, Refresh, Search, Sheet, SmallCard } from "./ui";

export function CopyFallback({ body, done }: { body: string; done: () => void }) {
  const [manual, setManual] = useState(false);
  return (
    <div className="result">
      <p role="status">
        {manual
          ? tr("本文を選択してコピーしてください。")
          : tr("下書きを保存しました。再コピーするか、本文を選択してください。")}
      </p>
      <button
        className="secondary"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(body);
            done();
          } catch {
            setManual(true);
          }
        }}
      >
        <Icon name="copy" size={16} />
        {tr("再コピー")}
      </button>
      <details open={manual} onToggle={(e) => setManual(e.currentTarget.open)}>
        <summary>
          {tr("コピー用の本文")} <Icon name="down" size={16} />
        </summary>
        <textarea readOnly aria-label={tr("コピーする本文")} value={body} onFocus={(e) => e.currentTarget.select()} />
      </details>
    </div>
  );
}
function Item({ item }: { item: PendingTransfer }) {
  const { board, detail, refresh, notify, online } = useBaton();
  const [busy, setBusy] = useState(false);
  const [binding, setBinding] = useState(false);
  const [term, setTerm] = useState("");
  const [fallback, setFallback] = useState<string>();
  const [error, setError] = useState("");
  const target = board.members.get(item.recipientId ?? "");
  const sender = board.members.get(item.senderId ?? "");
  const dest = target && board.byKey.get(keyOf(target));
  const source = sender && board.byKey.get(keyOf(sender));
  const bindable = board.cards.filter(
    (c) => c.provider === item.recipient && c.key !== source?.key && matches(term, c.title, c.project, c.id),
  );
  async function act(action: "confirm" | "discard" | "bind" | "copy", session?: Reference) {
    if (busy || !online) return;
    if (
      action === "confirm" &&
      !window.confirm(tr("実際に貼り付けて送信したことを確認しましたか？ 受領済みにして次の差分へ進めます。"))
    )
      return;
    if (action === "discard" && !window.confirm(tr("この転送の受領確認を終了しますか？ 差分位置は進みません。"))) return;
    if (action === "bind" && session) {
      const card = board.byKey.get(keyOf(session));
      if (
        !window.confirm(
          tr("この会話に紐付けますか？\n\n") +
            card?.title +
            "\n" +
            session.provider +
            " · " +
            card?.project +
            " " +
            suffix(session.id),
        )
      )
        return;
      setBinding(false);
    }
    setBusy(true);
    setError("");
    try {
      const payload = { action, token: item.token, provider: session?.provider, id: session?.id };
      if (action === "copy") {
        const saved = await copyPacket(request("pending", payload));
        if (saved.written) notify(tr("再コピーしました"));
        else setFallback(saved.body);
      } else {
        const result = await request<{ message?: string; confirmed?: boolean }>("pending", payload);
        notify(result.message || (result.confirmed ? tr("受領済みです。") : tr("紐付けました。受領を確認しています。")));
        refresh();
      }
    } catch (e) {
      setError(problem(e));
      refresh();
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel item">
      <div className="row">
        <Brand provider={item.sender} />
        <Icon name="arrow" size={15} />
        <Brand provider={item.recipient} />
        <time>{relativeTime(item.createdMs)}</time>
      </div>
      <h3>
        {"#" + item.number} · {dest?.title || target?.title || (target ? tr("一覧外の会話") : tr("新しい会話"))}
      </h3>
      {target && (
        <small>
          {dest?.project} {suffix(target.id)}
        </small>
      )}
      {source && (
        <p>
          {tr("送信元 ·")} {source.title}
          {item.senderLabel?.includes(" + ") ? tr(" ほか") : ""}
        </p>
      )}
      {item.note && <blockquote>{item.note}</blockquote>}
      {!target && <p className="subtle">{tr("送信後に自動で見つからない場合は、新しく作った会話を選んでください。")}</p>}
      {fallback && (
        <CopyFallback
          body={fallback}
          done={() => {
            setFallback(undefined);
            notify(tr("再コピーしました"));
          }}
        />
      )}
      <ErrorLine error={error} />
      <div className="actions">
        {!fallback && (
          <button className="primary" disabled={busy || !online} onClick={() => act("copy")}>
            <Icon name="copy" size={16} />
            {tr("再コピー")}
          </button>
        )}
        <ExternalLink provider={item.recipient} id={target?.id} card={dest} />
      </div>
      <div className="actions">
        {!target ? (
          <button
            className="secondary"
            aria-haspopup="dialog"
            disabled={busy || !online}
            onClick={() => setBinding(true)}
          >
            {tr("会話を紐付ける")}
          </button>
        ) : (
          dest && (
            <button className="pill" onClick={() => detail(dest.key)}>
              {tr("宛先を確認")} <Icon name="next" size={15} />
            </button>
          )
        )}
      </div>
      <div className="actions">
        <button className="text muted" disabled={busy || !online} onClick={() => act("discard")}>
          {tr("追跡を終了")}
        </button>
        {target && (
          <button className="text" disabled={busy || !online} onClick={() => act("confirm")}>
            {tr("受領済みにする")}
          </button>
        )}
      </div>
      {binding && (
        <Sheet title={item.recipient + tr(" の会話を紐付ける")} close={() => setBinding(false)}>
          <Search value={term} change={setTerm} />
          <div className="options">
            {bindable.map((c) => (
              <button key={c.key} onClick={() => act("bind", c)}>
                <SmallCard card={c} />
              </button>
            ))}
            {!bindable.length && <p>{tr("候補がありません。送信後に一覧を更新してください。")}</p>}
          </div>
        </Sheet>
      )}
    </section>
  );
}
export function Pending({ source, token, close }: { source?: string; token?: string; close: () => void }) {
  const { board } = useBaton();
  const items = source ? (board.byKey.get(source)?.group?.unconfirmed ?? []) : board.pending;
  const first = token && pendingId(token);
  const sorted = [...items].sort((a, b) => Number(pendingId(b.token) === first) - Number(pendingId(a.token) === first));
  return (
    <Sheet title={tr("受領確認中")} close={close} main actions={<Refresh />} className="pending-sheet">
      <div className="scroll inset card-stack">
        {sorted.map((item) => (
          <Item key={item.number} item={item} />
        ))}
        {!sorted.length && (
          <div className="empty">
            <Icon name="check" size={28} />
            {tr("確認中の転送はありません。")}
            <button className="text" onClick={close}>
              {tr("完了")}
            </button>
          </div>
        )}
      </div>
    </Sheet>
  );
}
