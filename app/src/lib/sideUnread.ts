import type { Provider, ProviderInventory, Session } from "./board";

const prefix = "board-side-read-v1/";
const startedKey = prefix + "started";

export function startSideTracking(store: Storage, now: number) {
  if (!Number(store.getItem(startedKey))) store.setItem(startedKey, String(now));
}

function remember(store: Storage, key: string, time: number) {
  if (time > Number(store.getItem(key))) store.setItem(key, String(time));
}

// A card action covers its snapshot. A verified foreground tab covers replies up to its observation time.
export function acknowledgeSides(store: Storage, provider: Provider, session: Session, viewedAt?: number) {
  for (const side of session.sideSessions ?? []) {
    const time = viewedAt ?? (side.unreadSource === "baton_side_completion" ? side.finishedAtMs : null);
    if (side.id && time) {
      remember(store, prefix + provider + "/" + side.id, time);
    }
  }
}

export function applySideUnread(store: Storage, provider: Provider, column: ProviderInventory): ProviderInventory {
  const started = Number(store.getItem(startedKey));
  return { ...column, sessions: column.sessions.map(session => {
    if (!session.sideSessions?.length) return session;
    const sideSessions = session.sideSessions.map(side => {
      const finished = side.finishedAtMs;
      if (!side.id || !finished) return side;
      const key = prefix + provider + "/" + side.id;
      // A positive native signal owns this completion. Once it clears, don't resurrect
      // the same reply from the transcript. A visible read row or a matching read receipt is also definitive.
      if (side.unreadSource !== "baton_side_completion" &&
          (side.unread || (side.unread === false && side.readReceipt))) {
        remember(store, key, finished);
        return side;
      }
      if (side.lastTurn !== "interrupted" && finished > Math.max(started, Number(store.getItem(key)))) {
        return { ...side, unread: true, unreadSource: "baton_side_completion" };
      }
      return side.unreadSource === "baton_side_completion" ? { ...side, unread: null, unreadSource: null } : side;
    });
    return { ...session, sideSessions };
  }) };
}
