import { tr, backendText } from "../../../shared/i18n";
import { TurnProgress } from "../components/TurnProgress";
import { useState } from "react";
import { MarkdownPreview, PromptExcerpt } from "../components/MarkdownPreview";
import { relativeTime } from "../lib/board";
import { keyOf, peerFor, query, useBaton, useLoad, type Card } from "./data";
import { cardNode, Flow, type Node } from "./Flow";
import { Brand, ErrorLine, ExternalLink, Header, Icon, Identity, Loading, Refresh, Sheet, Status } from "./ui";

type Conversation = { notice?: string; userPrompt: string; assistantReply: string | null; quotedBlocks: number };
function Reply({ card }: { card: Card }) {
  const { data, error, retry } = useLoad<Conversation>(query("preview", card), undefined, card.when ?? 0);
  const [expanded, setExpanded] = useState(false);
  const { notify } = useBaton();
  const [manualCopy, setManualCopy] = useState("");
  function copyButton(text: string | null, label: string) {
    if (!text?.trim()) return null;
    return (
      <button type="button" className="icon" aria-label={label} onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          notify(tr("コピーしました"));
        } catch {
          setManualCopy(text);
        }
      }}>
        <Icon name="copy" size={16} />
      </button>
    );
  }
  const hasPrompt = !!data?.userPrompt || !!data?.quotedBlocks;
  const long = (data?.assistantReply?.length ?? 0) > 9000;
  if (error) return <ErrorLine error={error} retry={retry} />;
  if (!data) return <Loading>{tr("やり取りを読み込み中…")}</Loading>;
  return (
    <>
      {hasPrompt && (
        <div className="prompt-row">
          <details className="prompt">
            <summary>
              <Icon name="user" size={15} />
              <b>{tr("自分")}</b>
              {!!data.quotedBlocks && <small>{tr("引用")} {data.quotedBlocks}</small>}
              <PromptExcerpt text={data.userPrompt || tr("転送した会話")} />
              <Icon name="down" size={14} />
            </summary>
            {data.userPrompt && <MarkdownPreview text={data.userPrompt} />}
          </details>
          {copyButton(data.userPrompt, tr("自分の発言をコピー"))}
        </div>
      )}
      <div className="answer">
        <div className="row">
          <Brand provider={card.provider} />
          <time>{relativeTime(card.when)}</time>
          {copyButton(data.assistantReply, tr("返答をコピー"))}
        </div>
        {data.notice && <p className="subtle">{backendText(data.notice)}</p>}
        {data.assistantReply ? (
          <MarkdownPreview text={long && !expanded ? data.assistantReply.slice(0, 9000) + "…" : data.assistantReply} />
        ) : (
          !data.notice && <p className="subtle">{hasPrompt ? tr("返答待ちです。") : tr("まだ返答はありません。")}</p>
        )}
        {long && !expanded && (
          <button className="text" onClick={() => setExpanded(true)}>
            {tr("残りの返答を表示")}
          </button>
        )}
      </div>
      {manualCopy && (
        <Sheet title={tr("手動でコピー")} close={() => setManualCopy("")}>
          <p>{tr("コピーできませんでした。本文を選択してコピーしてください。")}</p>
          <textarea rows={10} readOnly aria-label={tr("コピーする本文")} value={manualCopy} onFocus={(e) => e.currentTarget.select()} />
        </Sheet>
      )}
    </>
  );
}
export function Detail({ card }: { card: Card }) {
  const { detail, show, board } = useBaton();
  const { key, group } = card;
  const peer = peerFor(card, board);
  const pending = group?.unconfirmed ?? [];
  const peers: Node[] = [];
  const slots = group?.pendingSlots ?? [];
  for (const edge of group?.edges ?? []) {
    const id = edge.toMemberId === group?.id ? edge.fromMemberId : edge.toMemberId;
    const member = group?.members.find((m) => m.memberId === id);
    const slot = slots.find((m) => m.memberId === id);
    const other = member && board.byKey.get(keyOf(member));
    if (other) peers.push({ ...cardNode(other), edge, progress: <TurnProgress member={member} latest compact/>, select: () => detail(other.key) });
    else if (slot)
      peers.push({
        key: id,
        provider: slot.provider,
        title: tr("新規会話"),
        edge,
        label: tr("紐付け待ち"),
      });
    else if (member)
      peers.push({
        key: keyOf(member),
        provider: member.provider,
        id: member.id,
        title: member.title || tr("一覧外の会話"),
        progress: <TurnProgress member={member} latest compact/>,
        edge,
        label: member.availability === "archived" ? tr("アーカイブ済み") : tr("一覧外"),
      });
  }
  return (
    <>
      <Header title={tr("連携と進捗")}>
        <ExternalLink provider={card.provider} id={card.id} card={card} />
      </Header>
      <div className="scroll inset">
        <div className="detail-title">
          <div className="row">
            <Brand provider={card.provider} />
            <span className="push" />
            <Status card={card} />
          </div>
          <h2>{card.title}</h2>
          <div className="row">
            <Identity card={card} />
          </div>
        </div>
        {group && (
          <section className="graph">
            <div className="section-title">
              <h3>{tr("連携図")}</h3>
              <button className="pill" aria-haspopup="dialog" onClick={() => show({ kind: "history", pair: group.id })}>
                <Icon name="history" size={16} />
                {tr("履歴")}
              </button>
            </div>
            <Flow center={group?.id} sources={[{ ...cardNode(card), label: tr("選択中"), progress: <TurnProgress member={card.member} latest compact/> }]} peers={peers} />
            <div className="legend">
              <span>
                <i />
                {tr("受領済み")}
              </span>
              <span>
                <i className="dashed" />
                {tr("確認中")}
              </span>
              <TurnProgress member={card.member}/>
            </div>
          </section>
        )}
        {!!pending.length && (
          <button
            className="pending-line"
            aria-haspopup="dialog"
            onClick={() => show({ kind: "pending", key, token: pending[0].token })}
          >
            <Icon name="clock" />
            {tr("受領確認中")} {pending.length}{tr("件")}<span className="push" />
            {tr("再コピー・紐付け")}
            <Icon name="down" />
          </button>
        )}
        <div className="section-title">
          <h3>{tr("最新のやり取り")}</h3>
          <Refresh />
        </div>
        <section className="panel exchange">
          {card.canRead ? <Reply card={card} /> : <p>{tr("このアダプターでは本文を取得できません。")}</p>}
        </section>
      </div>
      {card.canRead && (
        <footer className="bar">
          <button
            className="primary"
            aria-haspopup="dialog"
            onClick={() => show({ kind: "send", card, target: peer?.key })}
          >
            <Icon name={peer ? "arrow" : "link"} />
            <span className="truncate">{peer ? tr("連携先へ転送") : tr("Baton を渡す")}</span>
          </button>
        </footer>
      )}
    </>
  );
}
