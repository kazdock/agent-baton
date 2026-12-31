import { tr } from "../../../shared/i18n";
import { invoke } from "../lib/ipc";
import { useLayoutEffect, useRef, useState } from "react";
import type { PermissionControls } from "../hooks/useDesktopPermission";

export function PermissionGuide({ access }: { access: PermissionControls }) {
  const modal = useRef<HTMLDialogElement>(null);
  const [failure, setFailure] = useState("");
  const guide = access.guide!;
  useLayoutEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  function settings(reveal = false) {
    setFailure("");
    void invoke("permission_settings", { reveal }).catch(e => setFailure(String(e)));
  }
  const bundled = access.status?.bundled;
  const name = bundled === undefined ? tr("Agent Baton または起動元のターミナル") : bundled ? "Agent Baton" : tr("起動元のターミナル");
  return <dialog ref={modal} className="history archive-dialog" aria-labelledby="permission-heading"
    onCancel={event => { event.preventDefault(); access.show(null); }}>
    <header><h2 id="permission-heading">{tr("アクセシビリティを許可する")}</h2></header>
    <div className="history-body">
      <p>{guide.reason}</p>
      <p>{tr("システム設定の「プライバシーとセキュリティ」→「アクセシビリティ」で、")}{name} {tr("をオンにしてください。")}</p>
      {guide.resume && <p>{tr("許可を確認したら、この操作を続けます。")}</p>}
      {guide.shortcut && <p>{tr("許可したら元のアプリに戻り、ショートカットをもう一度押してください。")}</p>}
      <details><summary>{tr("一覧に見つからない、または許可が反映されないとき")}</summary>
        <p>{tr("「＋」から")} {name} {tr("を追加してください。古い登録がある場合は「−」で削除し、現在使っているものを追加し直してください。")}</p>
        {bundled && <button onClick={() => settings(true)}>{tr("Finder でアプリを表示")}</button>}
      </details>
      {(failure || access.error) && <p role="alert">{failure || access.error}</p>}
      <div className="archive-actions">
        <button onClick={() => access.show(null)}>{tr("あとで設定する")}</button>
        {guide.alternative && <button onClick={() => { access.show(null); guide.alternative?.run(); }}>{guide.alternative.label}</button>}
        <button className="primary" onClick={() => settings()}>{tr("システム設定を開く")}</button>
      </div>
    </div>
  </dialog>;
}
