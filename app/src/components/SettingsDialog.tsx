import { tr } from "../../../shared/i18n";
import { LanguageSetting } from "./LanguageSetting";
import { MobileSettings } from "./MobileSettings";
import { AdapterSettings, type AdapterControls } from "./AdapterSettings";
import { ApiKeySettings } from "./ApiKeySettings";
import { PermissionContext } from "../hooks/useDesktopPermission";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { saveShortcuts, type ShortcutSettings } from "../lib/backend";

const ACTIONS = [
  tr("一覧の表示・非表示"),
  tr("前面の会話から Baton を渡す"),
  tr("前面の会話の連携先を開く"),
] as const;

export function SettingsDialog({ settings, close, saved, controls }: {
  controls: AdapterControls;
  settings: ShortcutSettings;
  close: () => void;
  saved: (settings: ShortcutSettings) => void;
}) {
  const [tab, setTab] = useState<"adapters" | "general" | "mobile">("adapters");
  const access = useContext(PermissionContext)!;
  const dialog = useRef<HTMLDialogElement>(null);
  const [labels, setLabels] = useState(settings.labels);
  const [enabled, setEnabled] = useState(settings.enabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  async function save() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      saved(await saveShortcuts(labels, enabled));
      close();
    } catch (cause) {
      setError(String(cause));
      setBusy(false);
    }
  }
  return <dialog ref={dialog} className="history archive-dialog adapter-settings" aria-labelledby="settings-title"
    onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <header><h2 id="settings-title">{tr("設定")}</h2><LanguageSetting/></header>
    <nav className="settings-tabs">
      <button aria-pressed={tab === "adapters"} onClick={() => setTab("adapters")}>{tr("ハーネスと列表示")}</button>
      <button aria-pressed={tab === "general"} onClick={() => setTab("general")}>{tr("ショートカット・権限")}</button>
      <button aria-pressed={tab === "mobile"} onClick={() => setTab("mobile")}>{tr("モバイル")}</button>
    </nav>
    {tab === "mobile" && <MobileSettings close={close}/>}
    {tab === "adapters" && <div className="history-body"><AdapterSettings controls={controls}/>
      <div className="archive-actions"><button onClick={close}>{tr("閉じる")}</button></div>
    </div>}
    <div className="history-body" hidden={tab !== "general"}><h3>{tr("アクセシビリティ権限")}</h3>
    <p>{access.status ? access.status.trusted ? tr("許可済み") : tr("未許可") : access.error ? tr("状態を確認できませんでした") : tr("確認中…")}</p>
    <button onClick={() => access.show({ reason: tr("未読の読み取り、会話を開く操作、自動貼り付けに使用します。") })}>{tr("設定手順を開く")}</button>
    {tab === "general" && <><ApiKeySettings api="history"/><ApiKeySettings api="jev"/></>}
    <h3>{tr("ショートカット設定")}</h3>
    <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <p id="shortcut-help">{tr("修飾キーとキー名を + でつなぎます（例：Cmd+Shift+B）。文字キーには Ctrl または Cmd を含めてください。使わない操作はオフにできます。")}</p>
      <div className="settings-fields">{ACTIONS.map((name, i) => {
        const inputId = `shortcut-input-${i}`;
        const active = enabled[i];
        return <div key={name} className="settings-field" data-disabled={!active || undefined}>
          <div className="settings-field-head">
            <label htmlFor={inputId}>{name}</label>
            <label className="shortcut-switch">
              <span>{active ? tr("有効") : tr("無効")}</span>
              <input type="checkbox" role="switch" checked={active} disabled={busy}
                aria-label={tr("{0}のショートカットを有効にする", name)}
                onChange={event => {
                  const next: ShortcutSettings["enabled"] = [...enabled];
                  next[i] = event.target.checked;
                  setEnabled(next);
                  setError("");
                }}/>
            </label>
          </div>
          <input id={inputId} className="shortcut-input" required={active} spellCheck={false} autoComplete="off"
            aria-describedby="shortcut-help" disabled={busy || !active}
            value={labels[i]} onChange={event => {
              const next: ShortcutSettings["labels"] = [...labels];
              next[i] = event.target.value;
              setLabels(next);
              setError("");
            }}/>
        </div>;
      })}</div>
      {error && <p role="alert" className="warning">{error}</p>}
      <div className="archive-actions">
        <button type="button" disabled={busy} onClick={close}>{tr("キャンセル")}</button>
        <button className="primary" disabled={busy}>{busy ? tr("保存中…") : tr("保存")}</button>
      </div>
    </form></div>
  </dialog>;
}
