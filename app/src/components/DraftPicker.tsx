import { tr } from "../../../shared/i18n";
import { useEffect, useRef, useState } from "react";
import { providerStyle, providers, relativeTime, resolveMemberState, type BatonGroup, type BoardRoute, type Inventory, type PendingSlot, type PendingTransfer } from "../lib/board";
import { actOnTransfer, type TransferAction } from "../lib/backend";
import { TransferActions } from "./TransferActions";

export function Direction({ sender, recipient, senderLabel, recipientLabel }: Pick<BoardRoute, "sender" | "recipient" | "senderLabel" | "recipientLabel">) {
  return <span className="direction"><b style={providerStyle(sender)}>{senderLabel ?? sender}</b> → <b style={providerStyle(recipient)}>{recipientLabel ?? recipient}</b></span>;
}

function findPendingSlot(draft: PendingTransfer, group?: BatonGroup): PendingSlot | undefined {
  if (!group?.pendingSlots?.length) return undefined;
  if (draft.recipientId) {
    return group.pendingSlots.find(slot => slot.memberId === draft.recipientId);
  }
  const matches = group.pendingSlots.filter(slot => slot.provider === draft.recipient);
  return matches.length === 1 ? matches[0] : undefined;
}

function recipientOfflistNote(draft: PendingTransfer, group?: BatonGroup, inventory?: Inventory): string | null {
  if (!group) return null;
  const member = draft.recipientId
    ? group.members.find(m => m.memberId === draft.recipientId)
    : (() => {
        const matches = group.members.filter(m => m.provider === draft.recipient);
        return matches.length === 1 ? matches[0] : undefined;
      })();
  if (!member) return null;
  const state = resolveMemberState(member, inventory);
  if (state.kind === "archived") return tr("宛先はアーカイブ済み");
  if (state.kind === "provider_error") return tr("宛先列の取得エラー中");
  if (state.kind === "missing") return tr("宛先が見つかりません");
  if (state.kind === "unknown") return tr("宛先は一覧外");
  return null;
}

function DraftRecord({
  draft,
  pendingSlot,
  offlistNote,
  initialOpen,
  onStartBind,
  changed,
}: {
  draft: PendingTransfer;
  pendingSlot?: PendingSlot;
  offlistNote: string | null;
  initialOpen: boolean;
  onStartBind?: (slot: PendingSlot) => void;
  changed: (action: TransferAction) => void;
}) {
  const [opened, setOpened] = useState(initialOpen);
  const [body, setBody] = useState("");
  useEffect(() => {
    if (!opened) return;
    let live = true;
    actOnTransfer("copy", draft.token).then(result => {
      if (live) setBody(result.body ?? tr("下書きが見つかりません"));
    }, error => { if (live) setBody(String(error)); });
    return () => { live = false; };
  }, [draft.token, opened]);
  const statusLabel = pendingSlot
    ? (draft.pasted ? tr("新規会話 · 貼付済み（紐付け待ち）") : tr("新規会話 · 自動貼り付け未確認"))
    : (draft.pasted ? tr("入力欄に貼り付け済み（送信未確認）") : tr("自動貼り付け未確認"));
  return <article className="draft-record">
    <div>
      <Direction {...draft}/>{" "}
      <small>{[relativeTime(draft.createdMs), statusLabel, offlistNote].filter(Boolean).join(" · ")}</small>
      <p>{tr("依頼")}　{draft.note || tr("（依頼文なし）")}</p>
    </div>
    <div className="draft-buttons">
      {pendingSlot && providers.includes(pendingSlot.provider) && onStartBind && (
        <button type="button" className="bind-slot-btn" onClick={() => onStartBind(pendingSlot)}>
          {tr("既存会話に紐付ける")}
        </button>
      )}
      {!opened && <button type="button" onClick={() => setOpened(true)}>{tr("下書きを開く")}</button>}
      <TransferActions needsBinding={!!pendingSlot} recipient={draft.recipient} token={draft.token} pasted={draft.pasted} board={opened ? "detail" : "list"} changed={changed}/>
    </div>
    {opened && <pre>{body}</pre>}
  </article>;
}

export function DraftPicker({
  drafts,
  group,
  inventory,
  onStartBind,
  close,
}: {
  drafts: PendingTransfer[];
  group?: BatonGroup;
  inventory?: Inventory;
  onStartBind?: (slot: PendingSlot) => void;
  close: () => void;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = modal.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog ref={modal} className="draft-picker" onCancel={close} aria-label={tr("送信未確認・紐付け待ちの転送")}>
    <header>
      <strong>{tr("送信未確認・紐付け待ち（")}{drafts.length}{tr("件）")}</strong>
      <small>{tr("受領すると自動で消えます。取り消しても相手アプリの入力内容や送信済みのメッセージは残ります。")}</small>
      <button type="button" onClick={close} aria-label={tr("閉じる")}>{tr("閉じる")}</button>
    </header>
    {drafts.map(draft => {
      const pendingSlot = findPendingSlot(draft, group);
      const offlistNote = pendingSlot ? null : recipientOfflistNote(draft, group, inventory);
      const label = (id?: string, fallback?: string) => {
        const member = group?.members.find(m => m.memberId === id);
        const title = member && (inventory?.[member.provider]?.sessions.find(s => s.id === member.id)?.title || member.title);
        const slot = group?.pendingSlots?.find(s => s.memberId === id);
        const name = member?.shortLabel || slot?.shortLabel || member?.provider || slot?.provider || fallback;
        return title ? [name, title].join(" · ") : name;
      };
      const senders = draft.senderIds?.map(id => label(id));
      const senderLabel = senders?.length
        ? (senders.every(Boolean) ? senders.join(" + ") : draft.senderLabel)
        : label(draft.senderId, draft.senderLabel);
      return <DraftRecord
        key={draft.token}
        draft={{...draft, senderLabel,
          recipientLabel: label(draft.recipientId, draft.recipientLabel)}}
        pendingSlot={pendingSlot}
        offlistNote={offlistNote}
        initialOpen={drafts.length === 1}
        onStartBind={onStartBind ? slot => { close(); onStartBind(slot); } : undefined}
        changed={action => {
          if (action === "restore") close();
        }}
      />;
    })}
  </dialog>;
}
