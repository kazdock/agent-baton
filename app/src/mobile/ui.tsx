import { tr } from "../../../shared/i18n";
import { useLayoutEffect, useId, useRef, type ReactNode, type TouchEvent } from "react";
import { opening } from "./links";
import { adapterInfo, providerStyle } from "../lib/board";
import { suffix, useBaton, type Card } from "./data";

const paths = {
  search: "M20 20l-5-5 M17 10.5a6.5 6.5 0 1 1-13 0a6.5 6.5 0 1 1 13 0",
  refresh: "M20 8A8.5 8.5 0 1 0 20 16M20 3v5h-5",
  settings: "M4 7h8m4 0h4M4 17h4m4 0h8M16 7a2 2 0 1 1-4 0a2 2 0 1 1 4 0M12 17a2 2 0 1 1-4 0a2 2 0 1 1 4 0",
  back: "M15 5 8 12l7 7",
  next: "M9 5l7 7-7 7",
  down: "M5 9l7 7 7-7",
  plus: "M12 5v14M5 12h14",
  close: "M6 6l12 12M18 6 6 18",
  arrow: "M4 12h16M14 6l6 6-6 6",
  link: "M3 8h17m-4-4 4 4-4 4M21 16H4m4-4-4 4 4 4",
  pin: "M8 3h8l-1 7 3 3v2H6v-2l3-3-1-7ZM12 15v6",
  check: "m4 12 5 5L20 6",
  open: "M11 5H5v14h14v-6M14 4h6v6m0-6L10 14",
  history: "M3 10a9 9 0 1 1 1 7M3 5v5h5M12 7v5l3 2",
  copy: "M9 9h11v12H9zM5 15H3V3h11v2",
  clock: "M21 12a9 9 0 1 1-18 0a9 9 0 1 1 18 0M12 7v5l3 2",
  edit: "M4 16 16 4l4 4L8 20H4zM14 6l4 4",
  list: "M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11",
  folder: "M3 6h7l2 2h9v11H3z",
  bell: "M4 17h16l-2-3V9a6 6 0 1 0-12 0v5zm6 3q2 3 4 0",
  more: "M5 12h.3m6.7 0h.3m6.7 0h.3",
  document: "M5 3h9l5 5v13H5zM13 3v6h6M9 13h6M9 17h4",
  chat: "M3 5h18v12H10l-6 4v-4H3zM7 9h10M7 13h6",
  warn: "M12 3 2 20h20zM12 9v4m0 3v.1",
  spark: "M10 4q1 8 8 8-7 1-8 9-1-8-8-9 7-1 8-8M19 2v6M16 5h6",
  trash: "M4 6h16M7 6l1 15h8l1-15M10 3h4M11 10v7m2-7v7",
  user: "M7 8a5 5 0 1 0 10 0 5 5 0 1 0-10 0M3 21a9 6 0 0 1 18 0",
};
export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
export function Brand({ provider, compact = false }: { provider: string; compact?: boolean }) {
  const title = adapterInfo(provider)?.name || provider;
  return (
    <span className="brand" style={providerStyle(provider)}>
      <span className="brand-icon" aria-hidden="true">
        {provider === "Codex" ? (
          <svg viewBox="0 0 20 20">
            <path d="m4 6 4 4-4 4m6 0h6" />
          </svg>
        ) : provider === "Antigravity" ? (
          <svg viewBox="0 0 20 20">
            <path d="M3 14Q6 14 8 8Q10 2 12 8Q14 14 17 14M8 14q2-3 4 0" />
          </svg>
        ) : provider === "Claude" ? (
          <svg viewBox="0 0 20 20">
            <path d="M10 3v14M3 10h14M5 5l10 10M15 5 5 15" />
          </svg>
        ) : (
          title.charAt(0)
        )}
      </span>
      {!compact && <span className="truncate">{title}</span>}
    </span>
  );
}
export function Status({ card }: { card: Card }) {
  return (
    <span className={"status " + card.status.tone}>
      <i />
      {card.status.label}
    </span>
  );
}
export function Identity({ card }: { card: Card }) {
  return (
    <span className="identity">
      <Icon name="folder" size={13} />
      <span className="truncate">{card.project}</span>
      <code>{suffix(card.id)}</code>
    </span>
  );
}
export function SmallCard({ card }: { card: Card }) {
  return (
    <span className="small-card">
      <span className="row">
        <Brand provider={card.provider} />
        <Status card={card} />
      </span>
      <strong className="truncate">{card.title}</strong>
      <Identity card={card} />
    </span>
  );
}

export function Search({
  value,
  change,
  autoFocus,
  placeholder = tr("会話名・フォルダ・ID で検索"),
}: {
  value: string;
  change: (text: string) => void;
  autoFocus?: boolean;
  placeholder?: string;
}) {
  return (
    <label className="search">
      <Icon name="search" size={19} />
      <input
        type="search"
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => change(e.target.value)}
        aria-label={placeholder}
        placeholder={placeholder}
        autoComplete="off"
        enterKeyHint="search"
      />
    </label>
  );
}
export function ExternalLink({ provider, id, card }: { provider: string; id?: string; card?: Card }) {
  const { board } = useBaton();
  const link = opening(board.cards, provider, id, card);
  if (!link) return null;
  return (
    <a className="pill launch" href={link.url} aria-label={link.label + tr(" を開く")}>
      {link.label} <Icon name="open" size={16} />
    </a>
  );
}
export function Header({ title, children }: { title: string; children?: ReactNode }) {
  const { list } = useBaton();
  return (
    <header className="topbar detail-header">
      <button className="pill back-list" onClick={list}>
        <Icon name="back" size={19} />
        {tr("一覧")}
      </button>
      <h1>{title}</h1>
      <div className="top-actions">{children}</div>
    </header>
  );
}
export function Refresh() {
  const { refresh, refreshing } = useBaton();
  return (
    <button
      className={"icon" + (refreshing ? " spinning" : "")}
      onClick={refresh}
      disabled={refreshing}
      aria-label={tr("更新")}
    >
      <Icon name="refresh" size={20} />
    </button>
  );
}
export function ErrorLine({ error, retry }: { error?: string; retry?: () => void }) {
  return error ? (
    <div className="warning" role="alert">
      {error}
      {retry && (
        <button className="text" onClick={retry}>
          {tr("再試行")}
        </button>
      )}
    </div>
  ) : null;
}
export function Loading({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="loading">
      <i />
      {children}
    </div>
  );
}
export function Sheet({
  title,
  close,
  children,
  actions,
  main = false,
  className = "",
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  actions?: ReactNode;
  main?: boolean;
  className?: string;
}) {
  const { feedback, online, refresh, refreshing } = useBaton();
  const dialog = useRef<HTMLDialogElement>(null);
  const start = useRef<{ x: number; y: number }>(undefined);
  const id = useId();
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  // A scroll that merely reaches the top must never discard a draft. Only
  // pull the topmost sheet when the gesture also started at the top.
  function begin(e: TouchEvent<HTMLDialogElement>) {
    start.current = undefined;
    const el = e.target as HTMLElement;
    if (e.touches.length !== 1 || el.closest("dialog") !== e.currentTarget || el.closest("input,textarea,select,pre"))
      return;
    for (let node: HTMLElement | null = el; node && node !== e.currentTarget; node = node.parentElement)
      if (node.scrollTop > 1) return;
    start.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }
  function reset() {
    start.current = undefined;
    const el = dialog.current;
    if (el) {
      el.removeAttribute("data-pulling");
      el.style.removeProperty("--pull");
    }
  }
  function move(e: TouchEvent<HTMLDialogElement>) {
    if (!start.current) return;
    if (e.touches.length !== 1) return reset();
    const dx = e.touches[0].clientX - start.current.x,
      dy = e.touches[0].clientY - start.current.y;
    if (dy < -5 || Math.abs(dx) > Math.max(8, dy)) return reset();
    if (dy < 5) return;
    e.currentTarget.dataset.pulling = "";
    e.currentTarget.style.setProperty("--pull", Math.min(180, dy) * 0.8 + "px");
  }
  function end(e: TouchEvent<HTMLDialogElement>) {
    if (!start.current) return;
    const dx = e.changedTouches[0].clientX - start.current.x,
      dy = e.changedTouches[0].clientY - start.current.y;
    reset();
    if (!e.touches.length && dy > 76 && dy > Math.abs(dx) * 1.4) close();
  }
  return (
    <dialog
      className={"sheet " + (main ? "main-sheet " : "") + className}
      ref={dialog}
      aria-labelledby={id}
      onTouchStart={begin}
      onTouchMove={move}
      onTouchEnd={end}
      onTouchCancel={reset}
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
        close();
      }}
      onClick={(e) => {
        if (e.target === dialog.current) close();
      }}
    >
      <div className="sheet-inner">
        <div className="sheet-head">
          <h2 id={id} tabIndex={-1}>
            {title}
          </h2>
          {actions}
          <button className="icon" aria-label={tr("閉じる")} onClick={close}>
            <Icon name="close" size={18} />
          </button>
        </div>
        {main && !online && (
          <div className="connection-error" role="alert">
            {tr("Mac に接続できません")}
            <button disabled={refreshing} onClick={refresh}>
              {tr("再試行")}
            </button>
          </div>
        )}
        {main && feedback && (
          <div className="sheet-feedback" role="status">
            {feedback}
          </div>
        )}
        {children}
      </div>
    </dialog>
  );
}
