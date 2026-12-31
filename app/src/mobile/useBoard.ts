import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionOrder } from "../lib/board";
import {
  NotPaired,
  pendingId,
  preference,
  problem,
  readBoard,
  request,
  type Board,
  type BoardData,
  type Receipt,
} from "./data";

// iOS can evict the PWA while the destination app is open. Remember only
// opaque receipt identifiers, never the clipboard body or the user's note.
const receiptKey = "baton-awaiting";
function remembered() {
  const values = new Map<string, string>();
  try {
    const entries: unknown = JSON.parse(sessionStorage.getItem(receiptKey) ?? "[]");
    if (Array.isArray(entries))
      for (const id of entries.slice(0, 100)) {
        if (typeof id === "string" && /^\d+:\d+$/.test(id)) values.set(id, id + ":");
      }
  } catch {
    /* Storage can be unavailable in a private session. */
  }
  return values;
}
function remember(tokens: Map<string, string>) {
  try {
    if (!tokens.size) sessionStorage.removeItem(receiptKey);
    else sessionStorage.setItem(receiptKey, JSON.stringify([...tokens.keys()].slice(-100)));
  } catch {
    /* Keep the in-memory set. */
  }
}
export function useBoard() {
  const [board, setBoard] = useState<Board>();
  const [error, setError] = useState("");
  const [unpaired, setUnpaired] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [receipt, setReceipt] = useState<Receipt>();
  const orders = useRef(new Map<string, Map<string, SessionOrder>>());
  const [watched] = useState(remembered);
  const inFlight = useRef(false),
    rerun = useRef(false);
  const generation = useRef(0);
  const track = useCallback(
    (token: string) => {
      watched.set(pendingId(token), token);
      remember(watched);
    },
    [watched],
  );
  const refresh = useCallback(
    async function load() {
      if (document.hidden) return;
      if (inFlight.current) {
        rerun.current = true;
        return;
      }
      inFlight.current = true;
      setRefreshing(true);
      const revision = generation.current;
      const before = new Map(watched);
      try {
        const raw = await request<BoardData>("board");
        if (revision !== generation.current) return;
        const next = readBoard(raw, orders.current);
        setBoard(next);
        setError("");
        setUnpaired(false);
        if (preference("badge", false) && navigator.setAppBadge) {
          const count = next.cards.filter((c) => ["attention", "error"].includes(c.status.tone)).length;
          void navigator.setAppBadge(count).catch(() => {});
        }
        for (const item of next.pending) {
          watched.set(pendingId(item.token), item.token);
          before.delete(pendingId(item.token));
        }
        remember(watched);
        // Removal, replacement, and confirmation all make a pending entry disappear.
        // Only the exact confirmed record should cause an arrival animation.
        if (!raw.baton?.error && before.size) {
          const tokens = Array.from(before.values()).slice(0, 100);
          try {
            const result = await request<{ receipts: Receipt[] }>("receipts", { tokens });
            if (revision !== generation.current) return;
            for (const token of tokens) watched.delete(pendingId(token));
            remember(watched);
            if (result.receipts.length) setReceipt({ ...result.receipts.at(-1)!, time: Date.now() });
          } catch {
            /* Keep tracking until the Mac can verify the receipt. */
          }
        }
      } catch (e) {
        if (revision === generation.current && !(e instanceof NotPaired)) setError(problem(e));
      } finally {
        inFlight.current = false;
        const again = rerun.current && !document.hidden;
        rerun.current = false;
        if (again) void load();
        else setRefreshing(false);
      }
    },
    [watched],
  );
  useEffect(() => {
    function clear() {
      generation.current++;
      watched.clear();
      remember(watched);
      orders.current.clear();
      setUnpaired(true);
      setBoard(undefined);
      setReceipt(undefined);
      setError("");
      rerun.current = false;
    }
    window.addEventListener("baton-unpaired", clear);
    return () => window.removeEventListener("baton-unpaired", clear);
  }, []);
  useEffect(() => {
    if (unpaired) return;
    let timers: number[] = [];
    function stop() {
      timers.forEach((id) => window.clearTimeout(id));
      timers = [];
    }
    function resume() {
      stop();
      if (document.hidden) return;
      if (!inFlight.current) void refresh();
      if (watched.size)
        timers = [1500, 4000, 8500].map((ms) =>
          window.setTimeout(() => {
            if (!inFlight.current && watched.size) void refresh();
          }, ms),
        );
    }
    resume();
    const interval = setInterval(() => {
      if (!inFlight.current) void refresh();
    }, 20000);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("online", resume);
    navigator.serviceWorker?.addEventListener("message", resume);
    return () => {
      clearInterval(interval);
      stop();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("online", resume);
      navigator.serviceWorker?.removeEventListener("message", resume);
    };
  }, [refresh, unpaired, watched]);
  return { board, error, unpaired, refreshing, receipt, refresh, track };
}
