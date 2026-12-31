import { tr } from "../../../shared/i18n";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { adapterInfo, sessionKey } from "../lib/board";
import { boardRouteOptions, openingSource } from "../lib/transfer";
import type { SourceSelection } from "../../../shared/form-draft";
import type { RouteOption } from "../../../shared/transfer-types";
import {
  copyPacket,
  Declined,
  pendingId,
  preference,
  problem,
  request,
  suffix,
  targetCard,
  useBaton,
  useLoad,
  type Card,
} from "./data";
import { cardNode, Flow, type Node } from "./Flow";
import { opening } from "./links";
import { CopyFallback, Pending } from "./Pending";
import { EditChips, quickDefaults, SourcePicker, TargetPicker } from "./Pickers";
import { Brand, ErrorLine, Icon, Loading, Sheet } from "./ui";

interface Preview {
  sources: { title: string; turns: number }[];
  characters: number;
  netTurns: number;
  version: string;
  history?: string;
}
function selection(c: Card): SourceSelection {
  return { provider: c.provider, sessionId: c.id, scope: c.latestOnly ? "latest" : "since" };
}
function sourceKey(s: SourceSelection) {
  return sessionKey(s.provider, s.sessionId);
}
function optionKey(o: RouteOption) {
  return o.sessionId ? sessionKey(o.provider, o.sessionId) : o.value;
}
// In-memory only. A personal request is never saved as a template automatically.
let recent: string[] = [];

export function Composer({ card, initialTarget }: { card: Card; initialTarget?: string }) {
  const { board, dismiss, refresh, track, receipt, online, notify } = useBaton();
  const origin = openingSource(card.provider, card.id, board.inventory);
  const routes = boardRouteOptions(origin, board.inventory);
  const [sources, setSources] = useState<SourceSelection[]>([selection(card)]);
  const [selected, setSelected] = useState<RouteOption>();
  const [note, setNote] = useState("");
  const [chips, setChips] = useState(() => preference("quick", quickDefaults));
  const [sheet, show] = useState<"targets" | "sources" | "chips" | "pending">();
  const [focused, focus] = useState(false);
  const [full, setFull] = useState(false);
  const [replacement, setReplacement] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [fallback, setFallback] = useState<{ body: string; token?: string; target: RouteOption }>();
  const [unresolved, setUnresolved] = useState<{ target: RouteOption; data: object }>();
  const writing = useRef(false);
  const text = useRef<HTMLTextAreaElement>(null);
  const previewArea = useRef<HTMLButtonElement>(null);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const keys = sources.map(sourceKey);
  const items = sources.map((s) => board.byKey.get(sourceKey(s)));
  const missing = items.some((c) => !c?.canRead);
  const options = routes
    .filter(
      (o) =>
        !keys.includes(optionKey(o)) &&
        (o.kind !== "new" || adapterInfo(o.provider)?.capabilities.includes("new_session")),
    )
    .map((o) => {
      const member = o.memberId && board.members.get(o.memberId);
      const draft = o.pending && card.group?.unconfirmed?.find((p) => p.recipientId === o.memberId);
      if (draft) return { ...o, label: tr("下書き #") + draft.number + " · " + (draft.note || tr("新規会話")) };
      return member && member.title ? { ...o, label: member.title } : o;
    });
  // A pending slot can acquire a real session ID while the user is typing.
  // Never substitute a different endpoint, even if the member ID still matches.
  const target =
    fallback?.target ??
    unresolved?.target ??
    options.find((o) =>
      selected ? o.value === selected.value && o.sessionId === selected.sessionId : optionKey(o) === initialTarget,
    );
  const dest = target && targetCard(board, target);
  const destName = dest?.title || target?.label || tr("宛先を選択");
  const link = target && opening(board.cards, target.provider, target.sessionId, dest);
  const sameProvider = !!target && target.provider === card.provider;
  const previous =
    !!target?.memberId &&
    card.group?.unconfirmed?.find(
      (item) => item.senderId === card.group?.id && item.recipientId === target.memberId && !item.pasted,
    );
  const replace = previous && previous.token === replacement;
  const payload = target
    ? { provider: card.provider, id: card.id, sources, route: target.value, targetId: target.sessionId ?? null }
    : undefined;
  const preview = useLoad<Preview>(
    payload && !missing && !fallback && !unresolved ? "packet" : "",
    payload && { ...payload, full },
    undefined,
    100,
  );
  const summary = preview.data;
  const chars = (summary?.characters ?? 0) + Array.from(note).length + (note && summary?.characters ? 2 : 0);
  const verified = !!receipt && !!fallback?.token && pendingId(receipt.token) === pendingId(fallback.token);
  const close = () => show(undefined);
  const reset = () => {
    setFull(false);
    setError("");
    setReplacement(undefined);
  };
  function choose(option: RouteOption) {
    if (busy || fallback) return;
    setSelected(option);
    reset();
    close();
  }
  function toggle(c: Card) {
    if (c.key === card.key || busy || fallback) return;
    setSources(keys.includes(c.key) ? sources.filter((s) => sourceKey(s) !== c.key) : [...sources, selection(c)]);
    reset();
  }
  const senders: Node[] = sources.map((source, i) => {
    const item = items[i];
    return {
      ...(item
        ? cardNode(item)
        : { key: keys[i], provider: source.provider, id: source.sessionId, title: i ? tr("一覧外の会話") : card.title }),
      remove:
        i > 0 && !busy
          ? () => {
              setSources(sources.filter((_, j) => i !== j));
              reset();
            }
          : undefined,
      controls: (
        <div className="segment" role="group" aria-label={source.provider + tr(" の転送範囲")}>
          {(["since", "latest"] as const).map((scope) => (
            <button
              key={scope}
              disabled={busy || (scope === "since" && item?.latestOnly)}
              aria-pressed={scope === source.scope}
              onClick={() => {
                setSources(sources.map((s, j) => (j === i ? { ...s, scope } : s)));
                setFull(false);
                setError("");
              }}
            >
              {scope === "since" ? tr("差分") : tr("直近")}
            </button>
          ))}
        </div>
      ),
    };
  });
  const destination: Node = {
    key: target ? optionKey(target) : "choose",
    provider: target?.provider ?? "",
    id: target?.sessionId ?? undefined,
    project: dest?.project,
    title: target?.kind === "new" ? tr("＋ 新しい会話") : destName,
    destination: target ? "selected" : "empty",
    select: !busy && options.length ? () => show("targets") : undefined,
  };
  useEffect(() => {
    if (verified) dismiss();
  }, [verified, dismiss]);
  useLayoutEffect(() => {
    if (full && summary) previewArea.current?.scrollIntoView({ block: "start" });
  }, [full, summary]);

  function copied(open: boolean) {
    if (!active.current) return;
    // Commit the original page before switching apps, even if iOS suspends us.
    flushSync(() => {
      dismiss();
      notify(tr("コピーしました"), open ? link : undefined);
    });
    if (open && link && !document.hidden) {
      try {
        window.location.assign(link.url);
      } catch {
        notify(tr("コピーしました"), link);
      }
    }
  }

  async function copy(open: boolean) {
    if (!target || !payload || !online || writing.current || fallback || missing) return;
    if (!unresolved && !summary) return;
    if (
      !unresolved &&
      replace &&
      previous &&
      !window.confirm(tr("未送信の下書き #") + previous.number + tr(" を差し替えてコピーしますか？"))
    )
      return;
    setBusy(true);
    writing.current = true;
    setError("");
    const transfer = unresolved?.data ?? {
      ...payload,
      note,
      version: summary?.version,
      replace: replace && previous ? previous.token : undefined,
      requestId: crypto.randomUUID(),
    };
    try {
      const saved = await copyPacket(request("transfers", transfer));
      setUnresolved(undefined);
      if (saved.token) track(saved.token);
      if (note.trim() && note.length <= 60 && !chips.includes(note))
        recent = [note, ...recent.filter((s) => s !== note)].slice(0, 3);
      if (saved.written) copied(open);
      else setFallback({ body: saved.body, token: saved.token, target });
    } catch (e) {
      setError(problem(e));
      if (e instanceof Declined) {
        setUnresolved(undefined);
        preview.retry();
      } else {
        // Replaying a newly generated preview here could create a second
        // handoff, especially if the first one created a new recipient slot.
        setUnresolved({ target, data: transfer });
      }
    } finally {
      writing.current = false;
      setBusy(false);
      refresh();
    }
  }
  const canCopy = online && !busy && !!target && !missing && !!summary && (!!summary.netTurns || !!note.trim());
  const title = unresolved
    ? tr("コピーの再試行")
    : fallback
      ? tr("下書きからコピー")
      : sources.length > 1
        ? tr("まとめて転送")
        : tr("Baton を渡す");
  return (
    <Sheet
      title={title}
      close={dismiss}
      main
      className={"transfer-sheet" + (focused ? " editing" : "")}
      actions={
        !fallback &&
        !unresolved && (
          <button className="pill" disabled={busy} aria-haspopup="dialog" onClick={() => show("sources")}>
            <Icon name="plus" size={15} />
            {tr("送信元")}
          </button>
        )
      }
    >
      {unresolved || fallback ? (
        <div className="scroll inset recovery">
          {target && <Brand provider={target.provider} />}
          <h3>{destName}</h3>
          {target?.sessionId && (
            <small>
              {dest?.project} {suffix(target.sessionId)}
            </small>
          )}
          {fallback ? (
            <CopyFallback body={fallback.body} done={() => copied(false)} />
          ) : (
            <>
              {note && <blockquote>{note}</blockquote>}
              <p>
                {tr("Mac への保存結果が分かりませんでした。同じ内容で再試行すると、保存済みの下書きがあればそのまま使います。")}
              </p>
              <ErrorLine error={error} />
              {missing && <ErrorLine error={tr("送信元を取得できません。復旧後に再試行できます。")} retry={refresh} />}
              <div className="actions">
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    setUnresolved(undefined);
                    reset();
                  }}
                >
                  {tr("編集に戻る")}
                </button>
                <button className="primary" disabled={busy || !online || missing} onClick={() => copy(false)}>
                  {busy ? tr("確認中…") : tr("同じ内容で再試行")}
                </button>
              </div>
            </>
          )}
        </div>
      ) : (
        <>
          {focused && (
            <div className="mini">
              <Brand provider={card.provider} />
              {sources.length > 1 && "+" + (sources.length - 1)}
              <Icon name="arrow" size={15} />
              {target ? <Brand provider={target.provider} /> : tr("未選択")}
              <button className="text" onMouseDown={(e) => e.preventDefault()} onClick={() => text.current?.blur()}>
                {tr("完了")}
              </button>
            </div>
          )}
          <div className="scroll compose-scroll inset">
            <div className="compose-graph">
              <Flow sources={senders} peers={[destination]} />
              {!options.length && (
                <ErrorLine error={tr("転送できる宛先がありません。Mac の列設定を確認してください。")} retry={refresh} />
              )}
              {missing && <ErrorLine error={tr("送信元を取得できません。入力した内容を保持しています。")} retry={refresh} />}
              {(selected || initialTarget) && !target && (
                <ErrorLine error={tr("宛先が変わりました。もう一度選んでください。")} />
              )}
              {sameProvider && <p className="amber small">{tr("同じハーネスの別の会話へ転送します。")}</p>}
              {target?.kind === "new" && <p className="subtle">{tr("コピー後、相手のアプリで新しい会話を作ってください。")}</p>}
              {previous && (
                <section className="existing">
                  <button
                    className="pill review"
                    disabled={busy}
                    aria-haspopup="dialog"
                    onClick={() => show("pending")}
                  >
                    {tr("未確認の転送 #")}{previous.number} <Icon name="down" size={15} />
                  </button>
                  <label>
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={!!replace}
                      onChange={(e) => setReplacement(e.target.checked ? previous.token : undefined)}
                    />
                    {tr("下書きを差し替える")}
                  </label>
                </section>
              )}
            </div>
            <div className="row note-head">
              <label htmlFor="note">
                {tr("今回の依頼")} <small>{tr("任意")}</small>
              </label>
              <button
                className="icon"
                disabled={busy}
                aria-label={tr("クイック依頼を編集")}
                aria-haspopup="dialog"
                onClick={() => show("chips")}
              >
                <Icon name="edit" size={16} />
              </button>
            </div>
            <div className="chips">
              {[...new Set([...chips, ...recent])].map((chip) => (
                <button
                  key={chip}
                  disabled={busy}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setNote(note ? note + "\n" + chip : chip)}
                >
                  {chip}
                </button>
              ))}
            </div>
            <textarea
              ref={text}
              id="note"
              aria-label={tr("依頼文")}
              value={note}
              disabled={busy}
              rows={5}
              placeholder={tr("依頼を入力")}
              onFocus={() => focus(true)}
              onBlur={() => focus(false)}
              onChange={(e) => setNote(e.target.value)}
            />
            {target && (
              <>
                <button
                  ref={previewArea}
                  className="packet-info"
                  disabled={busy || missing}
                  aria-expanded={full}
                  onClick={() => setFull(!full)}
                >
                  <Icon name="document" size={16} />
                  {summary ? (
                    <>
                      {summary.netTurns} {tr("発言 ·")} {chars.toLocaleString()} {tr("文字")}
                    </>
                  ) : preview.error ? (
                    tr("確認が必要")
                  ) : (
                    tr("差分を計算中…")
                  )}
                  <span className="push" />
                  {full ? tr("本文を閉じる") : tr("本文を確認")}
                  <Icon name="down" size={15} />
                </button>
                {full && (
                  <section className="preview">
                    {!summary && !preview.error && <Loading>{tr("差分を準備中…")}</Loading>}
                    {summary && (
                      <>
                        <div className="preview-totals">
                          {summary.sources.map((s, i) => (
                            <small key={i}>
                              {sources[i].provider} · {s.title} · {s.turns} {tr("発言")}
                            </small>
                          ))}
                          <small>{tr("重複引用を除去 · 照合用 ID はコピー時に確定")}</small>
                        </div>
                        <pre className="packet-body">
                          {[note, summary.history].filter(Boolean).join("\n\n") || tr("転送する本文がありません。")}
                        </pre>
                      </>
                    )}
                  </section>
                )}
              </>
            )}
          </div>
          <footer className="composer">
            <ErrorLine error={error || preview.error} retry={preview.error ? preview.retry : undefined} />
            {summary && !summary.netTurns && !note.trim() && (
              <small className="subtle">{tr("新しい発言がありません。範囲を変えるか依頼を入力してください。")}</small>
            )}
            <div className="actions">
              {link && (
                <button
                  className="secondary"
                  disabled={!canCopy}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => copy(false)}
                >
                  {tr("コピーのみ")}
                </button>
              )}
              <button
                className="primary"
                disabled={!canCopy}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => copy(!!link)}
              >
                {!link && <Icon name="copy" size={17} />}
                {busy
                  ? tr("準備中…")
                  : link
                    ? tr("コピーして開く")
                    : sources.length > 1
                      ? tr("まとめてコピー")
                      : sources[0].scope === "latest"
                        ? tr("直近をコピー")
                        : tr("差分をコピー")}
                {link && <Icon name="open" size={17} />}
              </button>
            </div>
          </footer>
        </>
      )}
      {sheet === "targets" && <TargetPicker options={options} selected={target?.value} choose={choose} close={close} />}
      {sheet === "sources" && (
        <SourcePicker
          items={board.cards.filter((c) => c.key !== card.key && c.key !== dest?.key && c.canRead)}
          selected={keys}
          change={toggle}
          close={close}
        />
      )}
      {sheet === "chips" && (
        <EditChips
          current={chips}
          close={close}
          done={(values) => {
            setChips(values);
            close();
          }}
        />
      )}
      {sheet === "pending" && <Pending source={card.key} token={previous ? previous.token : undefined} close={close} />}
    </Sheet>
  );
}
