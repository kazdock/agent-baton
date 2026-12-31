import { tr, backendText } from "../../../shared/i18n";
import { useEffect, useState } from "react";
import { changeApiKey, apiKeyStatus, setAiEnabled, revealInFinder } from "../lib/backend";

export function ApiKeySettings({ api }: { api: "history" | "jev" }) {
  const observation = api === "jev";
  const name = observation ? "TypeSafe" : "OpenAI";
  const variable = observation ? "TYPESAFE_API_KEY" : "OPENAI_API_KEY";
  const [key, setKey] = useState("");
  const [status, setStatus] = useState<Awaited<ReturnType<typeof apiKeyStatus>>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    apiKeyStatus(api, true).then(value => { if (active) setStatus(value); },
      cause => { if (active) setError(String(cause)); });
    return () => { active = false; };
  }, [api]);
  async function update(value: string | null | boolean) {
    setBusy(true);
    setError("");
    try {
      if (typeof value === "boolean") {
        await setAiEnabled(api, value);
        setStatus(previous => previous && { ...previous, enabled: value });
      } else {
        await changeApiKey(api, value);
        setKey("");
        setStatus(await apiKeyStatus(api, true));
      }
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  }
  return <section className="history-key-settings">
    {observation ? <>
      <h3>{tr("対話の傾向（Jev）")}</h3>
      <p>{tr("「連携と進捗」で「対話の傾向」を押すと、起点の会話と直接の連携相手の全履歴から未判定の回答とその文脈、受領済みの直近4転送に関する発言を TypeSafe AI に送信します。参照のみの転送は除きます。オンにした会話を選ぶたびに分析を再開し、更新に追従します。設定は再起動後も残ります。パネルの × でその起点だけをオフにできます。API 利用料がかかります。判定結果はこの Mac に保存します。")}</p>
    </> : <>
      <h3>{tr("転送履歴の要約")}</h3>
      <p>{tr("有効にすると、Mac で履歴を開いたときやモバイルで要約を依頼したときに、未要約の会話と転送依頼を OpenAI に送信します。モデルは GPT-5.4 mini（medium）です。API 利用料がかかります。")}</p>
    </>}
    <label><input type="checkbox" checked={status?.enabled ?? false} disabled={busy || !status}
      onChange={e => void update(e.target.checked)}/> {tr("{0} への送信を許可する", name)}</label>
    {!observation && status?.directory && <p>{tr("履歴・設定の保存先")} <button onClick={() => void revealInFinder(status.directory).catch(e => setError(String(e)))}>{status.directory}</button></p>}
    <label htmlFor={api + "-key"}>{name} {tr("API キー")}</label>
    <input id={api + "-key"} className="shortcut-input" type="password" autoComplete="off" spellCheck={false}
      value={key} onChange={e => setKey(e.target.value)} disabled={busy}/>
    <small role="status">{status && [status.environment && tr("環境変数 ") + variable + tr(" を優先して使用"), (status.storedError && backendText(status.storedError)) || (status.stored ? tr("Keychain に保存済み") : tr("Keychain 未登録"))].filter(Boolean).join(" · ")}</small>
    <div className="archive-actions">
      <button type="button" disabled={busy || !status?.stored} onClick={() => void update(null)}>{tr("Keychain から削除")}</button>
      <button type="button" disabled={busy || !key.trim()} onClick={() => void update(key)}>{tr("Keychain に保存")}</button>
    </div>
    {error && <p role="alert">{error}</p>}
  </section>;
}
