import { backendText, tr, language } from "../../../shared/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { mobileSettings, type MobileSettingsAction, type MobileStatus } from "../lib/backend";

export function MobileSettings({ close }: { close: () => void }) {
  const [status, setStatus] = useState<MobileStatus>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<"disable" | "rotate">();
  const revision = useRef(0);
  const change = useCallback(async (action: MobileSettingsAction) => {
    const current = ++revision.current;
    if (action !== "status") {
      setBusy(true);
      setConfirm(undefined);
    }
    try {
      const result = await mobileSettings(action);
      if (current === revision.current) {
        setStatus(result);
        setError("");
      }
    } catch (e) {
      if (current === revision.current) setError(String(e));
    } finally {
      if (current === revision.current) setBusy(false);
    }
  }, []);
  useEffect(() => {
    void change("status");
  }, [change]);
  useEffect(() => {
    if (busy || !status?.pin) return;
    const timer = setInterval(() => {
      if (!document.hidden) void change("status");
    }, 3000);
    return () => clearInterval(timer);
  }, [busy, status?.pin, change]);
  return (
    <div className="history-body mobile-settings">
      <h3>{tr("iPhone との連携")}</h3>
      <p>{tr("この Mac の会話と転送履歴を iPhone から確認し、転送する本文を iPhone でコピーできます。")}</p>
      {!status && !error && <p>{tr("接続状態を確認中…")}</p>}
      {error && (
        <p role="alert" className="warning">
          {error}
        </p>
      )}
      {status?.error && (
        <p role="alert" className="warning">
          {backendText(status.error)}
        </p>
      )}
      {status?.enabled && (
        <>
          <div className="mobile-connection">
            {status.qr && status.running && (
              <svg
                role="img"
                aria-label={tr("Baton の接続先 QR コード")}
                viewBox={"0 0 " + status.qr.size + " " + status.qr.size}
                shapeRendering="crispEdges"
              >
                <rect width="100%" height="100%" fill="white" />
                <path d={status.qr.path} fill="black" />
              </svg>
            )}
            <div>
              <strong>
                {!status.running
                  ? tr("サーバー停止中")
                  : status.paired
                    ? tr("ペアリング済み")
                    : status.pin
                      ? tr("接続待ち")
                      : tr("コードを再発行してください")}
              </strong>
              <p>{status.url}</p>
              {status.running && status.pin && (
                <>
                  <span className="mobile-pin">
                    {status.pin.slice(0, 4)} {status.pin.slice(4)}
                  </span>
                  <small>
                    {tr("コードは")}{" "}
                    {new Date(status.expires! * 1000).toLocaleTimeString(language, {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}{" "}
                    {tr("まで有効 · 1回限り")}
                  </small>
                </>
              )}
              {status.paired && (
                <p>{tr("iPhone の通知は")}{status.push ? tr("有効") : tr("オフ")}{tr("です。通知設定は iPhone 側で変更できます。")}</p>
              )}
            </div>
          </div>
          {status.pin && (
            <ol>
              <li>{tr("iPhone で Tailscale に接続して QR コードを開きます。")}</li>
              <li>{tr("Safari の共有メニューから「ホーム画面に追加」を選びます。")}</li>
              <li>{tr("ホーム画面の Baton を開き、上の8桁を入力します。")}</li>
            </ol>
          )}
          <label className="adapter-line">
            <input
              type="checkbox"
              checked={!!status.keepAwake}
              disabled={busy}
              onChange={(e) => change(e.target.checked ? "awake" : "sleep")}
            />
            {tr("連携中は Mac の自動スリープを防ぐ")}
          </label>
          <p>{tr("画面ロックはそのまま使えます。蓋を閉じたときのスリープは防げません。バッテリーの消費にご注意ください。")}</p>
        </>
      )}
      <details open={status && !status.enabled}>
        <summary>{tr("接続に必要な Tailscale の設定")}</summary>
        <p>
          {tr("HTTPS でこの Mac に接続できる端末を Tailscale で制限してください。Serve\n          の転送先は次のとおりです。既存の設定を変更する前に転送先を確認してください。")}
        </p>
        <code>tailscale serve --bg http://127.0.0.1:48763</code>
        <p>
          {tr("Baton はネットワークの設定を変更しません。無効化すると Mac\n          の受け付けを停止し、ペアリングと通知登録を削除します。")}
        </p>
      </details>
      {confirm ? (
        <>
          <p className="warning" role="alert">
            {tr("現在の iPhone は接続できなくなり、通知も停止します。")}
            {confirm === "rotate" ? tr("新しいコードを発行しますか？") : tr("連携を無効にしますか？")}
          </p>
          <div className="archive-actions">
            <button onClick={() => setConfirm(undefined)}>{tr("キャンセル")}</button>
            <button onClick={() => change(confirm)}>{confirm === "rotate" ? tr("再発行する") : tr("無効にする")}</button>
          </div>
        </>
      ) : (
        <div className="archive-actions">
          {status?.enabled && (
            <>
              <button disabled={busy} onClick={() => setConfirm("disable")}>
                {tr("無効にする")}
              </button>
              <button disabled={busy} onClick={() => setConfirm("rotate")}>
                {tr("コードを再発行")}
              </button>
              {!status.running && (
                <button disabled={busy} onClick={() => change("retry")}>
                  {tr("起動を再試行")}
                </button>
              )}
            </>
          )}
          {status && !status.enabled && (
            <button disabled={busy} onClick={() => change("enable")}>
              {tr("連携を有効にする")}
            </button>
          )}
          {error && (
            <button disabled={busy} onClick={() => change("status")}>
              {tr("再読み込み")}
            </button>
          )}
          <button disabled={busy} onClick={close}>
            {tr("閉じる")}
          </button>
        </div>
      )}
    </div>
  );
}
