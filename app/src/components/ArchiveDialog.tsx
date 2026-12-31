import { tr, language } from "../../../shared/i18n";
import { FailureDetail } from "./HarnessDiagnostic";
import { PermissionContext, usePermissionForTarget } from "../hooks/useDesktopPermission";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { archiveSession, openSession } from "../lib/backend";
import { providerStyle, adapterInfo, describe, project, type BatonGroup, type Session } from "../lib/board";

export interface ArchiveTarget {
  provider: string;
  session: Session;
  group?: BatonGroup;
  apiUnavailable: boolean;
}

export function ArchiveDialog({ statusTime, target, archiveReady, close, finished, onBusy }: {
  statusTime: number;
  target: ArchiveTarget;
  archiveReady: boolean;
  onBusy: (busy: boolean) => void;
  close: () => void;
  finished: (result: "archived" | "alreadyArchived" | "opened") => void;
}) {
  const info = adapterInfo(target.provider);
  const permissions = useContext(PermissionContext)!;
  const access = usePermissionForTarget(permissions, target.session.id);
  const { session, group } = target;
  const dialog = useRef<HTMLDialogElement>(null);
  const archiveButton = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const status = describe(session, statusTime);
  const progress = group?.members.find(m => m.provider === target.provider && m.id === session.id)?.progress;
  const warnings = [
    ["running", "attention"].includes(status.tone) && status.label,
    group?.hasUnconfirmed && tr("未確認の転送があります"),
    progress?.state === "unknown" && info?.capabilities.includes("read_messages") && tr("連携後の進行を確認できません"),
    !!progress?.turns && tr("連携後に独自に{0}ターン進んでいます", progress.turns),
  ].filter(Boolean).join(" · ");
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    archiveButton.current?.focus();
    return () => modal.close();
  }, []);
  function act(open: boolean) {
    const requiresAccess = open ? info?.openRequiresAccessibility : info?.archiveRequiresAccessibility;
    if (!requiresAccess) return execute(open);
    access.requirePermission({ reason: target.provider + (open ? tr(" でこの会話を開く") : tr(" でアーカイブする")) + tr("には、画面操作を許可してください。"),
      resume: () => void execute(open) });
  }
  async function execute(open: boolean) {
    const ticket = access.generation.current;
    if (busy || (!open && !archiveReady)) return;
    onBusy(true);
    setBusy(true);
    setError("");
    try {
      if (open) {
        await openSession(target.provider, session.id, session.title ?? "");
        finished("opened");
      } else {
        finished(await archiveSession(session.id, target.provider));
      }
    } catch (cause) {
      access.report(cause, ticket);
      setError(String(cause));
      setBusy(false);
    } finally {
      onBusy(false);
    }
  }
  return <dialog ref={dialog} className="history archive-dialog" aria-labelledby="archive-title"
    onKeyDown={event => {
      if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229 ||
          event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      const button = event.target instanceof HTMLButtonElement ? event.target : archiveButton.current;
      if (!event.repeat) button?.click();
    }}
    onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <header><h2 id="archive-title">{tr("セッションをアーカイブ")}</h2></header>
    <div className="history-body">
      <span className="pill" style={providerStyle(target.provider)}>{info?.name}</span> <strong>{session.title || tr("（無題）")}</strong>
      <p><small>{project(session)} · {session.updatedAtMs ? new Date(session.updatedAtMs).toLocaleString(language) + tr(" 更新 · ") : ""}ID {session.id.slice(-8)}</small></p>
      {group && <p>{tr("連携相手と転送履歴は残ります。")}</p>}
      {info?.archiveRequiresAccessibility && <p>{info.name} {tr("を前面に出して操作します。処理中は入力を控えてください。実行中の処理が停止したり、子会話もアーカイブされたりする場合があります。追加の確認はアプリ側で行ってください。")}</p>}
      {warnings && <p className="warning">{warnings}</p>}
      {target.apiUnavailable && <p>{tr("ローカル API に接続できません。再試行するか、")}{info?.name ?? target.provider} {tr("で開いてください。")}</p>}
      {error && <p role="alert" className="warning"><FailureDetail error={error}/></p>}
      <div className="archive-actions">
        <button disabled={busy} onClick={close}>{tr("キャンセル")}</button>
        {info?.capabilities.includes("open_session") && (error || target.apiUnavailable) && <button disabled={busy} onClick={() => act(true)}>{info.name} {tr("で開く")}</button>}
        <button disabled={busy || !archiveReady} ref={archiveButton} className="primary" onClick={() => act(false)}>
          {busy ? tr("処理中…") : error || target.apiUnavailable ? tr("再試行") : tr("アーカイブする")}
        </button>
      </div>
    </div>
  </dialog>;
}
