import { tr, language } from "../../../shared/i18n";
import { useEffect, useState } from "react";
import { problem, request, standalone, useBaton, usePreference } from "./data";
import { LanguageSetting } from "../components/LanguageSetting";
import { Brand, ErrorLine, Icon, Sheet } from "./ui";

type PushInfo = { enabled: boolean; publicKey?: number[] };
function Notifications() {
  const { refresh, online, notify } = useBaton();
  const [enabled, setEnabled] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [badge, setBadge] = usePreference("badge", false);
  const capable = standalone() && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const supportsBadge = standalone() && "setAppBadge" in navigator;
  useEffect(() => {
    request<PushInfo>("push", { action: "status" })
      .then((result) => setEnabled(result.enabled))
      .catch((e) => setError(problem(e)));
  }, []);
  async function act(action: "enable" | "disable" | "test" | "badge") {
    setBusy(true);
    setError("");
    try {
      if (action === "enable") {
        if ((await Notification.requestPermission()) !== "granted")
          throw new Error(tr("通知が許可されていません。iPhone の通知設定を確認してください。"));
        const info = await request<PushInfo>("push", { action: "prepare" });
        await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
        const reg = await navigator.serviceWorker.ready;
        const previous = await reg.pushManager.getSubscription();
        const key = new Uint8Array(info.publicKey!);
        if (
          previous &&
          String(new Uint8Array(previous.options.applicationServerKey ?? new ArrayBuffer(0))) !== String(key)
        )
          await previous.unsubscribe();
        const subscription = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        const status = await request<PushInfo>("push", { action, language, subscription: subscription.toJSON(), badge });
        setEnabled(status.enabled);
        notify(tr("通知を有効にしました。テスト通知で確認できます。"));
      } else if (action === "badge") {
        if (enabled) await request("push", { action, language, badge: !badge });
        if (badge) await navigator.clearAppBadge();
        setBadge(!badge);
        refresh();
      } else if (action === "disable") {
        await request("push", { action, language });
        setEnabled(false);
        const registration = await navigator.serviceWorker?.getRegistration();
        const sub = await registration?.pushManager.getSubscription();
        await sub?.unsubscribe();
        notify(tr("通知を停止しました"));
      } else {
        await request("push", { action, language });
        notify(tr("テスト通知を送信しました"));
      }
    } catch (e) {
      setError(problem(e));
      request<PushInfo>("push", { action: "status" })
        .then((result) => setEnabled(result.enabled))
        .catch(() => {});
    } finally {
      setBusy(false);
    }
  }
  const disabled = busy || !online || enabled === undefined;
  return (
    <section className="panel item">
      <h3 className="row">
        <Icon name="bell" />
        {tr("作業完了・承認待ちの通知")}
      </h3>
      <p>
        {tr("有効にすると Mac が約40秒ごとに進捗を確認します。Apple\n        の通知サービスには件数と種類だけを送り、会話名や本文は含めません。")}
      </p>
      {!capable && <p className="hint">{tr("通知は iOS 16.4 以降でホーム画面に追加した Baton から設定できます。")}</p>}
      {enabled ? (
        <div className="actions">
          <button className="secondary" disabled={disabled} onClick={() => act("disable")}>
            {tr("通知を停止")}
          </button>
          <button className="primary" disabled={disabled} onClick={() => act("test")}>
            {tr("テスト通知")}
          </button>
        </div>
      ) : (
        capable && (
          <button className="secondary" disabled={disabled} onClick={() => act("enable")}>
            {tr("通知を有効にする")}
          </button>
        )
      )}
      {supportsBadge && (
        <label className="toggle">
          <input type="checkbox" disabled={disabled} checked={badge} onChange={() => act("badge")} />
          {tr("要対応の件数をアイコンに表示")}
        </label>
      )}
      <ErrorLine error={error} />
    </section>
  );
}
export function Settings() {
  const { board, dismiss } = useBaton();
  return (
    <Sheet title={tr("モバイル設定")} close={dismiss} main>
      <div className="scroll inset settings">
        <section className="panel item"><LanguageSetting/></section>
        <Notifications />
        <div className="section-title">
          <h3>{tr("Mac との接続")}</h3>
        </div>
        <section className="panel item">
          <b>{location.host}</b>
          <p>{tr("ペアリングの管理と自動スリープの抑止は Mac 版の「設定」→「モバイル」で変更できます。")}</p>
          {board.adapters.map((a) => (
            <div className="row adapter" key={a.id}>
              <Brand provider={a.id} />
              <small>
                {a.state === "visible" ? tr("表示中") : tr("非表示")} ·{" "}
                {a.capabilities.includes("read_messages") ? tr("本文対応") : a.capabilities.includes("latest_exchange") ? tr("直近のみ") : tr("一覧のみ")}
              </small>
            </div>
          ))}
          <button className="text" onClick={() => location.reload()}>
            <Icon name="refresh" size={16} />
            {tr("最新版を読み込む")}
          </button>
        </section>
        <small className="build-label">Agent Baton · Mobile 3</small>
      </div>
    </Sheet>
  );
}
