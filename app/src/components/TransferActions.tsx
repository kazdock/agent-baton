import { tr, backendText } from "../../../shared/i18n";
import { adapterInfo } from "../lib/board";
import { DiagnosticCopy } from "./HarnessDiagnostic";
import { PermissionContext, usePermissionForTarget } from "../hooks/useDesktopPermission";
import { createContext, useContext, useRef, useState } from "react";
import { actOnTransfer, copyText, type TransferAction } from "../lib/backend";
import type { ReceiptStatus } from "../../../shared/history-types";

type Owner = {provider: string; id: string};
export const CancellationContext = createContext<{
  protectedOwners: Owner[];
  completed: (message: string, edit?: Owner) => void;
}>({protectedOwners: [], completed: () => {}});

type Props = {
  recipient?: string;
  diagnostic?: string;
  board?: "detail" | "list";
  token: string;
  needsBinding?: boolean;
  confirmed?: boolean;
  receiptStatus?: ReceiptStatus;
  pasted?: boolean;
  rewind?: boolean;
  getWindowRevision?: () => number;
  onRestoringChange?: (active: boolean) => void;
  changed: (action: TransferAction) => void;
};
export function TransferActions({
  board,
  recipient,
  diagnostic,
  token,
  needsBinding,
  confirmed,
  receiptStatus,
  pasted,
  rewind,
  getWindowRevision,
  onRestoringChange,
  changed,
}: Props) {
  const target = recipient ? adapterInfo(recipient) : undefined;
  const pending = !confirmed && receiptStatus !== "dismissed";
  const {protectedOwners, completed} = useContext(CancellationContext);
  const permissions = useContext(PermissionContext)!;
  const access = usePermissionForTarget(permissions, pending && board !== "list" ? token : undefined);
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [retryReport, setRetryReport] = useState<string | null>();
  const [status, setStatus] = useState("");
  async function act(action: TransferAction) {
    if (action !== "restore" || !target?.foregroundRequiresAccessibility) return execute(action);
    access.requirePermission({
      reason: tr("送信先に本文を貼り直すには、画面操作を許可してください。"),
      resume: () => void execute(action),
      alternative: { label: tr("本文をコピー"), run: () => void execute("copy") },
    });
  }
  async function execute(action: TransferAction) {
    const ticket = access.generation.current;
    if (running.current) return;
    running.current = true;
    setBusy(true);
    const restoring = action === "restore";
    if (restoring) onRestoringChange?.(true);
    try {
      const cancelling = action === "discard" || action === "rewind";
      if (cancelling && protectedOwners.length) {
        // The visible sender may be a co-sender. Check the actual form owner.
        const owner = await actOnTransfer("copy", token);
        if (protectedOwners.some(form => form.provider === owner.provider && form.id === owner.sessionId)) {
          setStatus(tr("送信元に未保存の入力があります。先にその入力を保存または破棄してください。"));
          return;
        }
      }
      const result = await actOnTransfer(action, token, restoring ? getWindowRevision?.() : undefined);
      if (restoring) {
        access.report(result.detail, ticket);
        setRetryReport(result.diagnostic ?? null);
      }
      if (result.preserveClipboard) {
        setStatus(backendText(result.detail ?? result.status ?? tr("操作先が変わったため中断しました")));
        return;
      }
      if (result.body !== undefined) {
        await copyText(result.body, result.newChatFallback ? result.status : undefined);
        setStatus([backendText(result.detail ?? result.status ?? ""), tr("本文をコピーしました")].filter(Boolean).join(" · "));
        return;
      }
      setStatus(backendText(result.message ?? result.status ?? tr("転送記録を更新しました")));
      changed(action);
      if (cancelling) {
        completed(backendText(result.message ?? tr("転送を取り消しました")), action === "rewind" && result.provider && result.sessionId
          ? {provider: result.provider, id: result.sessionId} : undefined);
      }
    } catch (e) { if (restoring) access.report(e, ticket); setStatus(String(e)); }
    finally {
      if (restoring) onRestoringChange?.(false);
      running.current = false;
      setBusy(false);
    }
  }
  const report = retryReport === undefined ? diagnostic : retryReport;
  const button = (action: TransferAction, label: string) =>
    <button disabled={busy} type="button" onClick={() => void act(action)}>{label}</button>;
  return <div className="transfer-actions">
    {pending && board !== "list" && (!recipient || (target?.state !== "disabled" && target?.capabilities.includes("paste"))) && button("restore", tr("貼り直す"))}
    {!board && pending && !pasted && button("mark", tr("手動で貼り付け済みにする"))}
    {button("copy", tr("本文をコピー"))}
    {report && <DiagnosticCopy key={report} report={report}/>}
    {pending && button("rewind", tr("取り消して編集に戻る"))}
    {pending && button("discard", tr("転送を取り消す"))}
    {pending && !needsBinding && <button title={tr("添付した全発言を受領済みとし、差分を進めます")} disabled={busy} onClick={() => void act("confirm")}>{tr("受領済みにする")}</button>}
    <small role="status">{status}</small>
  </div>;
}
