import { tr, backendText } from "../../../shared/i18n";
import { useState } from "react";
import { copyText } from "../lib/backend";

export function operationFailure(error: string): { message: string; diagnostic?: string } {
  if (error.startsWith("{")) {
    try {
      const value = JSON.parse(error);
      if (value && typeof value.message === "string" && typeof value.diagnostic === "string") return { ...value, message: backendText(value.message) };
    } catch { /* Ordinary backend errors are plain text. */ }
  }
  return { message: backendText(error) };
}

export function DiagnosticCopy({ report, onDismiss }: { report: string; onDismiss?: () => void }) {
  const [feedback, setFeedback] = useState<{ report: string; message: string }>();
  async function copy() {
    try {
      await copyText(report);
      setFeedback({ report, message: tr("コピーしました ✓") });
    } catch {
      setFeedback({ report, message: tr("コピーできませんでした。もう一度お試しください。") });
    }
  }
  return <span className="diagnostic-action">
    <button type="button" className="diagnostic-copy" onClick={copy}>{tr("診断情報をコピー")}</button>
    {onDismiss && <button type="button" className="diagnostic-copy" onClick={onDismiss}>{tr("確認済みにする")}</button>}
    <small role="status">{feedback?.report === report ? feedback.message : ""}</small>
  </span>;
}

export function FailureDetail({ error }: { error: string }) {
  const { message, diagnostic } = operationFailure(error);
  return <>{message} {diagnostic && <DiagnosticCopy key={diagnostic} report={diagnostic}/>}</>;
}
