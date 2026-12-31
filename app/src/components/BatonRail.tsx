import { tr } from "../../../shared/i18n";
import { TurnProgress } from "./TurnProgress";
import { Direction } from "./DraftPicker";
import { useEffect, useRef, useState, type Ref } from "react";
import {
  cardUpdatedAt,
  describe,
  providers, adapterInfo, providerStyle,
  relativeTime,
  sessionKey,
  summarizeGroupStatus,
  type BatonGroup,
  type Inventory,
  type Member,
  type Selection,
} from "../lib/board";

interface Props {
  compact?: boolean;
  reveal: (member: Member) => void;
  openDrafts: () => void;
  statusTime: number;
  ref?: Ref<HTMLElement>;
  group: BatonGroup;
  nextMember?: Member;
  selected: Selection;
  inventory: Inventory;
  visibleKeys?: ReadonlySet<string>;
  jump: (member: Member) => void;
}

function offlistBadge(kind: "archived" | "provider_error" | "missing" | "unknown"): { label: string; detail: string } {
  switch (kind) {
    case "archived":
      return { label: tr("アーカイブ済み"), detail: tr("元アプリでアーカイブされています（転送履歴は残っています）") };
    case "provider_error":
      return { label: tr("取得エラー"), detail: tr("このアプリの一覧取得に失敗しているため状態を確認できません") };
    case "missing":
      return { label: tr("見つかりません"), detail: tr("削除済み、またはローカル履歴が見つかりません") };
    case "unknown":
      return { label: tr("一覧外"), detail: tr("通常の一覧に表示されていません（アーカイブ状態不明）") };
  }
}

function OfflistMembersDialog({
  mode,
  archivedMembers,
  offlistMembers,
  close,
}: {
  mode: "archived" | "offlist";
  archivedMembers: Member[];
  offlistMembers: { member: Member; kind: "provider_error" | "missing" | "unknown" }[];
  close: () => void;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = modal.current!;
    element.showModal();
    return () => element.close();
  }, []);
  const items = mode === "archived"
    ? archivedMembers.map(member => ({ member, kind: "archived" as const }))
    : offlistMembers;
  const heading = mode === "archived"
    ? tr("アーカイブ済みの連携メンバー（{0}件）", items.length)
    : tr("一覧外・状態未確認の連携メンバー（{0}件）", items.length);
  const sub = mode === "archived"
    ? tr("元アプリでアーカイブされた過去の連携セッションです。転送履歴は残っています。")
    : tr("通常一覧に見つからないメンバーです（アーカイブとは区別して表示しています）。");
  return <dialog ref={modal} className="draft-picker offlist-dialog" onCancel={close} aria-label={heading}>
    <header>
      <strong>{heading}</strong>
      <small>{sub}</small>
      <button type="button" onClick={close} aria-label={tr("閉じる")}>{tr("閉じる")}</button>
    </header>
    <div className="offlist-list">
      {items.map(({ member, kind }) => {
        const info = offlistBadge(kind);
        return <article key={member.memberId ?? member.provider + member.id} className="offlist-item" style={providerStyle(member.provider)}>
          <div className="offlist-item-head">
            <b className="provider-name">{member.shortLabel ?? member.provider}</b>
            <span className={"offlist-badge " + kind}>{info.label}</span>
            {member.updatedAtMs != null && <small>{member.latestInGroup && tr("★最新 ")}{relativeTime(member.updatedAtMs)}</small>}
          </div>
          <div className="offlist-item-title">{member.title || (kind === "provider_error" ? tr("一覧取得エラーのため確認できません") : tr("（タイトル不明）"))}</div>
          <small>{info.detail}</small>
        </article>;
      })}
    </div>
  </dialog>;
}

export function BatonRail({ reveal,
  compact,
  openDrafts,
  statusTime,
  ref,
  group,
  selected,
  nextMember,
  inventory,
  visibleKeys,
  jump,
}: Props) {
  const { lastConfirmed, unconfirmed = [] } = group;
  const [offlistModal, setOfflistModal] = useState<"archived" | "offlist" | null>(null);
  const summary = summarizeGroupStatus(group, inventory);
  const offlist = summary.offlistMembers;
  const first = unconfirmed[0];
  useEffect(() => {
    if (offlistModal === "archived" && !summary.archivedMembers.length) setOfflistModal(null);
    if (offlistModal === "offlist" && !offlist.length) setOfflistModal(null);
  }, [offlistModal, summary.archivedMembers.length, offlist.length]);

  const pendingParts: string[] = [];
  if (summary.unpastedPendingCount > 0) {
    pendingParts.push(tr("貼付未確認 {0}件", summary.unpastedPendingCount));
  }
  if (summary.pastedPendingCount > 0) {
    pendingParts.push(tr("紐付け待ち {0}件", summary.pastedPendingCount));
  }
  if (summary.existingUnconfirmed.length > 0) {
    pendingParts.push(tr("送信未確認 {0}件", summary.existingUnconfirmed.length));
  }
  const pendingHeadline = pendingParts.length
    ? pendingParts.join(" · ")
    : tr("送信未確認{0}", unconfirmed.length > 1 ? ` ${unconfirmed.length}` : "");

  const hiddenMembers = group.members.filter(m => !providers.includes(m.provider)).map(m => {
    const a = adapterInfo(m.provider);
    const hidden = a?.state === "hidden" && a.capabilities.includes("list_sessions");
    return <button type="button" className={compact ? "rail-offlist-btn" : "rail-node"} style={providerStyle(m.provider)} key={m.memberId ?? sessionKey(m.provider,m.id)}
      disabled={!hidden} onClick={() => reveal(m)}>
      {m.latestInGroup && tr("★最新 ")}{m.shortLabel ?? m.provider} · {hidden ? tr("列を表示") : !a ? tr("未導入") : a.state === "disabled" ? tr("無効") : tr("一覧なし")}
    </button>;
  });

  return <section data-receipt={lastConfirmed?.justConfirmed || undefined} ref={ref} className={compact ? "baton-rail compact" : "baton-rail"} tabIndex={compact ? -1 : undefined} aria-label={tr("選択中の Baton 連携")}>
    {!compact && <div className="rail-members">
      {hiddenMembers}
      {summary.activeMembers.map(({ member, session }) => {
        const { provider } = member;
        const title = session.title || tr("（無題）");
        const current = providers[selected.column] === provider && selected.id === member.id;
        const next = nextMember?.provider === provider && nextMember.id === member.id;
        const hiddenBySearch = !!visibleKeys && !visibleKeys.has(sessionKey(provider, member.id));
        return <button type="button" key={member.memberId ?? provider + member.id} className="rail-node" style={providerStyle(provider)} aria-current={current || undefined}
          title={hiddenBySearch ? tr("{0}（検索で非表示・クリックで検索解除して移動）", title) : title}
          onClick={() => jump(member)}>
          <span className="rail-info">
            <span><i aria-hidden="true" className="agent-dot"/> <b className="provider-name">{member.shortLabel ?? provider}</b>
              {member.latestInGroup && tr(" ★最新")}
              {hiddenBySearch && <span className="rail-search-hidden">{tr("検索で非表示")}</span>}</span>
            <small>{title}</small>
            <small>{[describe(session, statusTime).label, relativeTime(cardUpdatedAt(session))].filter(Boolean).join(" · ")}</small>
          </span>
          <TurnProgress member={member} compact/>
          {current ? <b>{tr("選択中")}</b> : next && <kbd>L</kbd>}
        </button>;
      })}
    </div>}
    <div className="rail-caption rail-caption-row">
      <span className="rail-caption-main">{lastConfirmed ? <>{tr("前回の転送 #")}{lastConfirmed.number}　<Direction {...lastConfirmed}/>
        {lastConfirmed.justConfirmed && <span className="receipt"> {tr("✓ 相手ログで自動確認済み")}</span>}</> : tr("確定した転送はありません")}
        {group.newlyConfirmed?.filter(route => route.number !== lastConfirmed?.number).map(route =>
          <span className="receipt" key={route.number}>　{tr("✓ 自動確認 #")}{route.number} <Direction {...route}/></span>)}</span>
      {(first || (compact && hiddenMembers.length > 0) || summary.archivedMembers.length > 0 || offlist.length > 0) && (
        <span className="rail-offlist-actions">
          {compact && hiddenMembers}
          {first && (
            <button
              type="button"
              className="pending-bar pending-trigger"
              title={unconfirmed.map(d => `${d.senderLabel ?? d.sender} → ${d.recipientLabel ?? d.recipient}${d.note ? `「${d.note}」` : ""}`).join(" / ")}
              onClick={openDrafts}
            >
              <strong>● {pendingHeadline}</strong>
              <span>{unconfirmed.length === 1 ? tr("確認・片付け") : tr("一覧 ▾")}</span>
            </button>
          )}
          {summary.archivedMembers.length > 0 && (
            <button type="button" className="rail-offlist-btn" onClick={() => setOfflistModal("archived")}>
              {tr("アーカイブ済み")} {summary.archivedMembers.length}{tr("件 ▾")}
            </button>
          )}
          {offlist.length > 0 && (
            <button type="button" className="rail-offlist-btn" onClick={() => setOfflistModal("offlist")}>
              {tr("一覧外")} {offlist.length}{tr("件 ▾")}
            </button>
          )}
        </span>
      )}
    </div>
    {offlistModal && <OfflistMembersDialog
      mode={offlistModal}
      archivedMembers={summary.archivedMembers}
      offlistMembers={offlist}
      close={() => setOfflistModal(null)}
    />}
  </section>;
}
