import { tr, language } from "../../../shared/i18n";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ControllerContext, keyOf, problem, request, standalone, type Panel } from "./data";
import { useBoard } from "./useBoard";
import { ErrorLine, Header, Icon, Loading } from "./ui";
import type { Launcher } from "./links";
import { List } from "./List";
import { Detail } from "./Detail";
import { Composer } from "./Composer";
import { Pending } from "./Pending";
import { History } from "./History";
import { Settings } from "./Settings";
import "./mobile.css";

// Only the list and the current conversation are pages. Keep IDs, input and
// scroll positions in memory, out of the URL and browser history.
function useNavigation() {
  const [key, setKey] = useState<string>();
  const [panel, setPanel] = useState<Panel>();
  const [path] = useState(() => crypto.randomUUID());
  const last = useRef<string>(undefined);
  const board = useRef<HTMLElement>(null);
  const offset = useRef(0);
  const swipe = useRef<{ x: number; y: number }>(undefined);
  // Finishing an old request must not dismiss a newer sheet.
  const dismiss = useCallback(() => setPanel((active) => (active === panel ? undefined : active)), [panel]);
  const detail = useCallback(
    (next: string) => {
      setPanel(undefined);
      if (history.state?.conversation !== path) {
        offset.current = board.current?.querySelector(".list-scroll")?.scrollTop ?? 0;
        history.pushState({ conversation: path }, "");
      }
      last.current = next;
      setKey(next);
    },
    [path],
  );
  const list = useCallback(() => {
    if (history.state?.conversation === path) history.back();
    else setKey(undefined);
  }, [path]);
  useLayoutEffect(() => {
    const pop = (event: PopStateEvent) => {
      setPanel(undefined);
      setKey(event.state?.conversation === path ? last.current : undefined);
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, [path]);
  useLayoutEffect(() => {
    if (!key && board.current) {
      const el = board.current.querySelector(".list-scroll");
      if (el) el.scrollTop = offset.current;
    }
  }, [key]);
  const edge = {
    onTouchStart(e: React.TouchEvent) {
      swipe.current = undefined;
      if (e.touches.length !== 1 || e.touches[0].clientX > 30) return;
      const el = e.target as Element;
      if (el.closest("textarea,input,select") || el.closest(".rail,pre,.md-table,.diagram-scroll")?.scrollLeft) return;
      swipe.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    },
    onTouchCancel() {
      swipe.current = undefined;
    },
    onTouchEnd(e: React.TouchEvent) {
      const start = swipe.current;
      swipe.current = undefined;
      if (!start || e.touches.length) return;
      const dx = e.changedTouches[0].clientX - start.x;
      const dy = e.changedTouches[0].clientY - start.y;
      if (dx > 68 && dx > Math.abs(dy) * 1.6) list();
    },
  };
  return { key, detail, list, board, edge, panel, show: setPanel, dismiss };
}

function Pair({ refresh }: { refresh: () => void }) {
  const [pin, setPin] = useState(""),
    [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <main className="pair">
      <img src="/icon.png" width="76" alt="" />
      <h1>{tr("Mac と接続")}</h1>
      {!standalone() && (
        <p className="hint">
          {tr("Safari の共有メニューから「ホーム画面に追加」を選び、追加した Baton でコードを入力してください。")}
        </p>
      )}
      <p>{tr("Mac の Agent Baton で「設定」→「モバイル」を開き、8桁のコードを確認してください。")}</p>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || pin.length !== 8) return;
          setBusy(true);
          try {
            await request("pair", { pin });
            refresh();
          } catch (e) {
            setError(problem(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        <input
          aria-label={tr("ペアリングコード")}
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="0000 0000"
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 8))}
        />
        <button className="primary" disabled={busy || pin.length !== 8}>
          {busy ? tr("接続中…") : tr("ペアリング")}
        </button>
      </form>
      <ErrorLine error={error} />
    </main>
  );
}
function App() {
  const nav = useNavigation();
  const { key, detail, list, panel, dismiss } = nav;
  const { board, refresh, refreshing, receipt, track, error, unpaired } = useBoard();
  const [notice, setNotice] = useState<{ text: string; key?: string; link?: Launcher }>();
  const show = (next: Panel) => {
    setNotice(undefined);
    nav.show(next);
  };
  const notify = useCallback((text: string, link?: Launcher) => setNotice({ text, link }), []);
  useEffect(() => {
    if (unpaired) {
      dismiss();
      setNotice(undefined);
    }
  }, [unpaired, dismiss]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), notice.key || notice.link ? 7500 : 3700);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!receipt) return;
    setNotice({ text: receipt.provider + tr(" で受領済み"), key: keyOf(receipt) });
  }, [receipt]);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const fit = () => {
      if (viewport.scale !== 1) return;
      const html = document.documentElement;
      html.style.setProperty("--app-height", viewport.height + "px");
      html.style.setProperty("--app-top", viewport.offsetTop + "px");
      html.toggleAttribute("data-keyboard", window.innerHeight - viewport.height > 120);
    };
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    fit();
    return () => {
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
    };
  }, []);
  if (unpaired) return <Pair refresh={refresh} />;
  if (!board)
    return (
      <main className="pair">
        <img src="/icon.png" alt="" width="76" />
        <h1>Agent Baton</h1>
        {error ? <ErrorLine error={error} retry={refresh} /> : <Loading>{tr("Mac の会話を読み込み中…")}</Loading>}
      </main>
    );
  const online = !error;
  const current = key && board.byKey.get(key);
  return (
    <ControllerContext
      value={{
        board,
        online,
        receipt,
        refreshing,
        refresh,
        track,
        notify,
        detail,
        list,
        show,
        dismiss,
        feedback: notice?.text,
      }}
    >
      <div className="app">
        {!online && (
          <div className="connection-error" role="alert">
            <span>{tr("更新できません · 最終取得")} {new Date(board.readAt).toLocaleTimeString(language)}</span>
            <button disabled={refreshing} onClick={refresh}>
              {tr("再試行")}
            </button>
          </div>
        )}
        <main className="page" ref={nav.board} hidden={!!key}>
          <List filtersOpen={panel?.kind === "filters"} />
        </main>
        {key && (
          <main key={key} className="page detail-page" {...nav.edge}>
            {current ? (
              <Detail card={current} />
            ) : (
              <>
                <Header title={tr("会話")} />
                <p className="empty">{tr("この会話は現在の一覧にありません。")}</p>
              </>
            )}
          </main>
        )}
        {panel?.kind === "settings" && <Settings />}
        {panel?.kind === "pending" && <Pending source={panel.key} token={panel.token} close={dismiss} />}
        {panel?.kind === "history" && <History pair={panel.pair} />}
        {panel?.kind === "send" && (
          <Composer card={board.byKey.get(panel.card.key) ?? panel.card} initialTarget={panel.target} />
        )}
        {notice && !panel && (
          <div className="snack" role="status">
            {notice.key && <Icon name="check" />}
            <span>{notice.text}</span>
            {notice.key && board.byKey.has(notice.key) && key !== notice.key && (
              <button
                onClick={() => {
                  detail(notice.key!);
                  setNotice(undefined);
                }}
              >
                {tr("会話を見る")} <Icon name="next" size={15} />
              </button>
            )}
            {notice.link && (
              <a href={notice.link.url}>
                {notice.link.label} <Icon name="open" size={14} />
              </a>
            )}
            <button aria-label={tr("通知を閉じる")} onClick={() => setNotice(undefined)}>
              <Icon name="close" size={16} />
            </button>
          </div>
        )}
      </div>
    </ControllerContext>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
