import { tr } from "../../../shared/i18n";
import { TurnProgress } from "../components/TurnProgress";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { providerStyle, relativeTime } from "../lib/board";
import { keyOf, matches, peerFor, useBaton, usePreference, type Card } from "./data";
import { Brand, Icon, Identity, Search, Sheet, Status } from "./ui";

const filters = [
  ["all", tr("すべて"), (_c: Card) => true],
  ["attention", tr("要対応"), (c: Card) => ["attention", "error"].includes(c.status.tone)],
  ["linked", tr("連携中"), (c: Card) => !!c.group],
  ["running", tr("実行中"), (c: Card) => c.status.tone === "running"],
] as const;

function Row({ card }: { card: Card }) {
  const { detail, show, board, receipt } = useBaton();
  const { key, group, member } = card;
  const peer = peerFor(card, board);
  const peers = group?.members.filter((m) => m.memberId !== group.id) ?? [];
  const pending = group?.unconfirmed ?? [];
  const arrived = receipt && keyOf(receipt) === key && Date.now() - receipt.time < 2400;
  const open = () => detail(key);
  if (card.quiet)
    return (
      <button onClick={open} className="panel quiet">
        <Brand provider={card.provider} />
        <span className="truncate">{card.title}</span>
        <TurnProgress member={member} latest/>
        <Icon name="next" size={14} />
      </button>
    );
  const linked = peers.map((m) => m.provider).join("・");
  return (
    <article className={"panel list-card" + (arrived ? " receipt-flash" : "")} style={providerStyle(card.provider)}>
      <button className="card-main" onClick={open}>
        <span className="card-body">
          <span className="row">
            <Brand provider={card.provider} />
            {card.pinned && (
              <span className="star" aria-label={tr("ピン留め")}>
                ★
              </span>
            )}
            <span className="push" />
            <Status card={card} />
          </span>
          <strong className="card-title">{card.title}</strong>
          <span className="row">
            <Identity card={card} />
            <time>{member?.latestInGroup && <b>{tr("★最新")} </b>}{relativeTime(card.when)}</time>
          </span>
        </span>
        <Icon name="next" size={20} />
      </button>
      <div className="card-bottom">
        {!!pending.length ? (
          <button
            className="pill review"
            aria-haspopup="dialog"
            onClick={() => show({ kind: "pending", key, token: pending[0].token })}
          >
            <Icon name="clock" size={15} />
            {tr("未確認")} {pending.length}
          </button>
        ) : (
          !!linked && (
            <span className="linked-badge">
              <Icon name="link" size={15} />
              <span className="truncate">{linked}</span>
            </span>
          )
        )}
        <TurnProgress member={member}/>
        <span className="push" />
        {card.canRead ? (
          <button
            className={"pill send-shortcut" + (peer ? " return" : "")}
            aria-haspopup="dialog"
            onClick={() => show({ kind: "send", card, target: peer?.key })}
          >
            {peer ? (
              <>
                {tr("連携先へ転送")} <Icon name="arrow" size={16} />
              </>
            ) : (
              <>
                {tr("転送")} <Icon name="down" size={15} />
              </>
            )}
          </button>
        ) : (
          <span className="subtle">{tr("一覧のみ")}</span>
        )}
      </div>
    </article>
  );
}

const pullThreshold = 80;

function PullList({ children }: { children: ReactNode }) {
  const { refresh, refreshing } = useBaton();
  const list = useRef<HTMLDivElement>(null);
  const [distance, setDistance] = useState(0);
  const [manual, setManual] = useState(false);

  useEffect(() => {
    const el = list.current!;
    let origin: Touch | undefined;
    let pull = 0;

    function cancel() {
      origin = undefined;
      pull = 0;
      setDistance(0);
    }
    function start(event: TouchEvent) {
      cancel();
      if (event.touches.length === 1 && el.scrollTop <= 0) origin = event.touches[0];
    }
    function move(event: TouchEvent) {
      if (!origin) return;
      if (event.touches.length !== 1 || el.scrollTop > 0) return cancel();
      const { clientX, clientY } = event.touches[0];
      const dy = clientY - origin.clientY;
      if (dy <= 0 || dy < Math.abs(clientX - origin.clientX)) return cancel();
      if (event.cancelable) event.preventDefault();
      pull = Math.min(dy, 120);
      setDistance(pull);
    }
    function end() {
      if (pull >= pullThreshold) {
        setManual(true);
        refresh();
      }
      cancel();
    }

    // React の touchmove は passive なので、下に引いたときだけ標準スクロールを止める。
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("touchmove", move, { passive: false });
    el.addEventListener("touchend", end);
    el.addEventListener("touchcancel", cancel);
    return () => {
      el.removeEventListener("touchstart", start);
      el.removeEventListener("touchmove", move);
      el.removeEventListener("touchend", end);
      el.removeEventListener("touchcancel", cancel);
    };
  }, [refresh]);

  useEffect(() => {
    if (!refreshing) setManual(false);
  }, [refreshing]);

  const busy = manual && refreshing;
  return (
    <>
      <div className={"pull-refresh" + (busy ? " spinning" : "")} role="status"
        style={{ height: busy ? 40 : distance / 2 }}>
        {(busy || distance > 0) && (
          <>
            <Icon name="refresh" size={16} />
            {busy ? tr("更新中…") : distance >= pullThreshold ? tr("離して更新") : tr("下に引いて更新")}
          </>
        )}
      </div>
      <div ref={list} className="scroll list-scroll">
        {children}
      </div>
    </>
  );
}

export function List({ filtersOpen }: { filtersOpen: boolean }) {
  const { board, show, dismiss, online } = useBaton();
  const [filter, setFilter] = useState<(typeof filters)[number][0]>("all");
  const [term, setTerm] = useState<string | null>(null);
  const [pin, setPin] = usePreference("pin", true);
  const [fold, setFold] = usePreference("fold", true);
  const [limit, setLimit] = useState(45);
  const [, label, accepts] = filters.find(([id]) => id === filter)!;
  const query = term?.trim();
  const rows = query
    ? board.cards.filter((c) => matches(query, c.title, c.provider, c.project, c.id, c.status.label))
    : fold
      ? board.cards.filter((c) => !c.quiet)
      : board.cards;
  const cards = rows.filter(accepts);
  if (pin) cards.sort((a, b) => Number(b.pinned) - Number(a.pinned));

  function search(value: string | null) {
    setTerm(value);
    setLimit(45);
  }
  function select(id: typeof filter) {
    setFilter(id);
    setLimit(45);
    dismiss();
  }
  return (
    <>
      <header className="topbar list-header" aria-label="Agent Baton">
        {term !== null ? (
          <>
            {filter !== "all" && <small className="search-scope">{label}</small>}
            <Search
              autoFocus
              value={term}
              change={search}
              placeholder={filter === "all" ? undefined : tr("{0}の会話を検索", label)}
            />
            <button className="text" onClick={() => search(null)}>
              {tr("閉じる")}
            </button>
          </>
        ) : (
          <>
            <div className={"filter-pill" + (filter !== "all" ? " active" : "")}>
              <button className="row" aria-haspopup="dialog" onClick={() => show({ kind: "filters" })}>
                <i className={online ? "online" : "offline"} role="img" aria-label={online ? tr("Mac に接続") : tr("オフライン")} />
                {label}
                <span>{cards.length}</span>
                {filter === "all" && <Icon name="down" size={14} />}
              </button>
              {filter !== "all" && (
                <button aria-label={tr("絞り込みを解除")} onClick={() => select("all")}>
                  <Icon name="close" size={16} />
                </button>
              )}
            </div>
            <button className="icon" aria-label={tr("検索")} onClick={() => setTerm("")}>
              <Icon name="search" />
            </button>
            <button className="icon" aria-label={tr("設定")} aria-haspopup="dialog" onClick={() => show({ kind: "settings" })}>
              <Icon name="settings" size={19} />
            </button>
          </>
        )}
      </header>
      {filtersOpen && (
        <Sheet title={tr("表示と絞り込み")} close={dismiss}>
          <div className="filter-options">
            <h3>{tr("ステータス")}</h3>
            <div className="filters">
              {filters.map(([id, name, test]) => (
                <button key={id} aria-pressed={filter === id} onClick={() => select(id)}>
                  {name}
                  <span>{rows.filter(test).length}</span>
                </button>
              ))}
            </div>
            <h3>{tr("並び順・表示オプション")}</h3>
            <label className="toggle">
              <Icon name="pin" size={15} />
              {tr("ピン留めした会話を優先表示")}
              <input type="checkbox" checked={pin} onChange={() => setPin(!pin)} />
            </label>
            <label className="toggle">
              {tr("引き継ぎ後・更新なしを表示 (")}{board.cards.filter((c) => c.quiet).length}{tr("件)")}
              <input type="checkbox" checked={!fold} onChange={() => setFold(!fold)} />
            </label>
          </div>
        </Sheet>
      )}
      <PullList>
        {!!board.issues.length && <div className="warning">{board.issues.join("・")} {tr("を取得できませんでした。")}</div>}
        {!!board.pending.length && (
          <button className="pending-line" aria-haspopup="dialog" onClick={() => show({ kind: "pending" })}>
            <Icon name="clock" size={17} />
            <b>{tr("受領確認中")} {board.pending.length}{tr("件")}</b>
            <span className="push" />
            {tr("再コピー・紐付け")}
            <Icon name="down" size={16} />
          </button>
        )}
        <div className="card-stack">
          {cards.slice(0, limit).map((c) => (
            <Row key={c.key} card={c} />
          ))}
          {cards.length > limit && (
            <button className="secondary" onClick={() => setLimit(limit + 60)}>
              {tr("さらに表示 · 残り")} {cards.length - limit} {tr("件")}
            </button>
          )}
          {!cards.length && (
            <div className="empty">
              <Icon name="chat" size={30} />
              <b>
                {query
                  ? tr("一致する会話がありません")
                  : filter === "attention"
                    ? tr("対応が必要な会話はありません")
                    : tr("表示できる会話がありません")}
              </b>
              {term !== null || filter !== "all" ? (
                <button
                  className="text"
                  onClick={() => {
                    setFilter("all");
                    search(null);
                  }}
                >
                  {tr("すべての会話へ")}
                </button>
              ) : board.cards.length ? (
                <p>{tr("左上の「すべて」から引き継ぎ済みの会話を表示できます。")}</p>
              ) : (
                <p>{tr("Mac 側のハーネスと列の設定を確認してください。")}</p>
              )}
            </div>
          )}
        </div>
      </PullList>
    </>
  );
}
