import { tr, language } from "../../../shared/i18n";
import { invoke } from "../lib/ipc";
import { useState } from "react";
import { DiagnosticCopy } from "./HarnessDiagnostic";

type Check = { status: string; label: string; observed: string };
type Report = {
  provider: string;
  providerVersion: string | null;
  elapsedMs: number;
  checks: Record<string, Check>;
};
type Diagnosis = {
  elapsedMs: number;
  features: Record<string, { name: string; expected: string }>;
  reports: Report[];
};

export function HarnessDoctor({ disabled }: { disabled: boolean }) {
  const [result, setResult] = useState<Diagnosis>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState("");
  async function run() {
    setBusy(true);
    setError("");
    setResult(undefined);
    setDetail("");
    try {
      setResult(await invoke<Diagnosis>("diagnose_harnesses", {language}));
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }
  const issues = result?.reports.flatMap(report => Object.entries(report.checks)
    .filter(([, check]) => ["warn", "fail"].includes(check.status))
    .map(([key, check]) => [report.provider, result.features[key].name, check.observed].join(" · ")));
  return <section className="doctor">
    <button disabled={busy || disabled} onClick={() => void run()}>{busy ? tr("診断中…") : tr("連携を一括診断")}</button>{" "}
    <small role="status">{result ? tr("{0} 件 · {1} ms · 異常・要確認 {2} 件", result.reports.length, result.elapsedMs, issues?.length)
      : tr("有効なハーネスを画面操作なしで確認します")}</small>
    {error && <p role="alert" className="warning">{error}</p>}
    {result && result.reports.length > 0 && <>
      <div className="doctor-grid"><table aria-label={tr("連携診断結果")}>
        <thead><tr><th>{tr("機能")}</th>{result.reports.map(r => <th key={r.provider}>
          {r.provider}<br/><small>{r.elapsedMs} ms</small></th>)}</tr></thead>
        <tbody>{Object.entries(result.features).map(([key, f]) => <tr key={key}>
          <th scope="row">{f.name}</th>{result.reports.map(r => {
            const c = r.checks[key];
            const text = [r.provider, r.providerVersion, f.name, c.label, c.observed, f.expected].filter(Boolean).join(" · ");
            return <td key={r.provider}><button data-status={c.status} title={text} aria-pressed={detail === text}
              onClick={() => setDetail(text)}>{c.label}</button></td>;
          })}</tr>)}</tbody>
      </table></div>
      <p role="status">{detail || tr("セルを選択すると確認条件と結果を表示します。")}</p>
      {issues?.map(issue => <div className="warning" key={issue}>{issue}</div>)}
      <DiagnosticCopy report={JSON.stringify(result, null, 2)}/>
      <small> {tr("全項目の JSON。会話名・本文は含みません。")}</small>
    </>}
  </section>;
}
