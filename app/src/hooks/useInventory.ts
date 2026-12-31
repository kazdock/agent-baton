import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { loadInventory } from "../lib/backend";
import { adapterInfo, updateOrder, describe, orderSessions, providers, type BatonState, type Inventory, type Provider, type ProviderInventory, type Session, type SessionOrder } from "../lib/board";

import { acknowledgeSides, applySideUnread, startSideTracking } from "../lib/sideUnread";

import { hasConfirmedColumn } from "../lib/transfer";

// A structure notification may arrive during a slower inventory read. Keep the
// newer membership and carry over details only for the same session and member.
function mergeBaton(previous: BatonState | undefined, next: BatonState, lightweight: boolean): BatonState {
  if (!previous) return next;
  if (next.error) return { ...previous, error: next.error };
  if ((previous.readAt ?? 0) > (next.readAt ?? 0)) return previous;
  if (lightweight && !previous.error && next.readAt && next.readAt === previous.readAt) return previous;
  if (!lightweight) return next;
  const prior = new Map(previous.groups.map(group => [group.id, group]));
  // Progress belongs to a conversation, including when seen from a peer's graph.
  const changed = new Set(next.groups.filter(g =>
    prior.get(g.id)?.lastConfirmed?.number !== g.lastConfirmed?.number
  ).map(g => g.id));
  return { ...next, groups: next.groups.map(group => {
    const old = prior.get(group.id);
    if (!old) return group;
    const members = group.members.map(member => {
      const found = old.members.find(m => m.memberId === member.memberId && m.id === member.id);
      if (!found) return member;
      const merged = { ...found, ...member };
      if (!member.progress && changed.has(member.memberId ?? group.id)) delete merged.progress;
      return merged;
    });
    const latest = group.latest && old.latest && group.latest.token === old.latest.token
      ? { ...group.latest, summary: old.latest.summary } : group.latest;
    return { ...group, members, latest };
  }) };
}

// Both streamed columns and the final snapshot use the same rules. Only a
// successful complete listing can remove a card or invalidate its destination.
function projectColumn(provider: Provider, ordered: ProviderInventory, previous: Inventory | null, provisional = false) {
  const oldColumn = previous?.[provider];
  if (ordered.error && oldColumn) {
    return { ...ordered, sessions: oldColumn.sessions, previouslyConfirmedIds: new Set<string>() };
  }
  if (!provisional) return ordered;
  const previousSessions = oldColumn?.sessions ?? [];
  const previouslyConfirmedIds = oldColumn?.previouslyConfirmedIds ??
    new Set(hasConfirmedColumn(provider, previous) ? previousSessions.map(card => card.id) : []);
  // Publish new sessions and statuses while the unread lookup is still running.
  const byId = new Map(previousSessions.map(session => [session.id, session]));
  const sessions = ordered.sessions.map(session => {
    const known = byId.get(session.id);
    byId.delete(session.id);
    const sides = new Map(known?.sideSessions?.map(side => [side.id, side]));
    const sideSessions = session.sideSessions?.map(side => {
      const old = sides.get(side.id);
      return old && old.finishedAtMs === side.finishedAtMs &&
        (!side.readReceipt || !old.readReceipt && old.unreadSource !== "baton_side_completion" && old.unread)
        ? { ...side, unread: old.unread, unreadSource: old.unreadSource } : side;
    });
    return known ? { ...session, sideSessions, unread: known.unread, unreadSource: known.unreadSource } : session;
  });
  if (byId.size) {
    for (const row of byId.values()) if (previouslyConfirmedIds.has(row.id)) sessions.push(row);
    sessions.sort((a, b) => (b.orderAtMs ?? 0) - (a.orderAtMs ?? 0) || a.id.localeCompare(b.id));
  }
  return { ...ordered, previouslyConfirmedIds, sessions, diagnostics: oldColumn?.diagnostics };
}

function hasAllColumns(inventory: Inventory | null) {
  return !!inventory?.baton && !inventory.baton.error &&
    providers.every(provider => hasConfirmedColumn(provider, inventory));
}

// Freeze the ordering inputs for the lifetime of an edit, never the rows
// themselves. Removals, membership, status and unread receipts stay live.
function useEditingOrder(inventory: Inventory | null, editing?: number) {
  const base = useRef<{ key?: number; board: Inventory | null }>({ board: null });
  useLayoutEffect(() => {
    if (!editing || base.current.key !== editing || !base.current.board) {
      base.current = { key: editing, board: inventory };
    } else if (inventory && providers.some(p => !base.current.board?.[p] && inventory[p])) {
      // A shortcut can begin before the first columns are delivered.
      base.current.board = { ...inventory, ...base.current.board };
    }
  }, [editing, inventory]);
  return useMemo(() => {
    const initial = base.current.board;
    if (!editing || base.current.key !== editing || !initial || initial === inventory || !inventory) return inventory;
    const result = { ...inventory };
    for (const provider of providers) {
      const column = inventory[provider];
      const old = initial[provider];
      if (!column || !old || old === column) continue;
      const live = new Map(column.sessions.map(row => [row.id, row]));
      const sessions: Session[] = [];
      for (const row of old.sessions) {
        const now = live.get(row.id);
        if (!now) continue;
        live.delete(row.id);
        sessions.push({ ...now, orderAtMs: row.orderAtMs, frozenUpdateMs: updateOrder(row), pinned: row.pinned });
      }
      for (const row of live.values()) sessions.push({ ...row, orderAtMs: 0, frozenUpdateMs: null, pinned: false });
      result[provider] = { ...column, sessions };
    }
    return result;
  }, [editing, inventory]);
}

export function useInventory(editing: number | undefined, revision: number, ready: boolean, desktopBusy: () => boolean) {
  const [inventory, setInventory] = useState<Inventory | null>(null);
  function publishStructure(baton: BatonState) {
    setInventory(previous => {
      const merged = mergeBaton(previous?.baton, baton, true);
      return previous?.baton === merged ? previous : Object.assign({}, previous, { baton: merged });
    });
  }
  useEffect(() => {
    if (!ready) return;
    let active = true;
    const listener = listen<BatonState>("baton-structure", event => {
      if (active) publishStructure(event.payload);
    });
    return () => {
      active = false;
      void listener.then(unlisten => unlisten());
    };
  }, [ready]);
  const orderTimes = useRef<Record<Provider, Map<string, SessionOrder>>>(Object.create(null));
  const archiveRevision = useRef(0);
  const [error, setError] = useState("");
  const [completedRevision, setCompletedRevision] = useState<number>();
  const focusRequested = useRef(false);
  const awaySince = useRef<number | null>(null);
  const awayMs = useRef<number | undefined>(undefined);
  const blocked = useEffectEvent(desktopBusy);
  const confirmedRevision = useRef<number | undefined>(undefined);
  useEffect(() => {
    function leave() {
      awaySince.current ??= performance.now();
    }
    function enter() {
      if (document.hidden || awaySince.current === null) return;
      awayMs.current = Math.max(awayMs.current ?? 0, Math.round(performance.now() - awaySince.current));
      awaySince.current = null;
    }
    function visibility() {
      if (document.hidden) leave();
      else enter();
    }
    if (document.hidden || !document.hasFocus()) leave();
    window.addEventListener("blur", leave);
    window.addEventListener("focus", enter);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("blur", leave);
      window.removeEventListener("focus", enter);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  useEffect(() => {
    if (!ready) return;
    startSideTracking(localStorage, Date.now());
    let disposed = false;
    let pending = false;
    let active = false;
    let fresh = confirmedRevision.current !== revision || !!error || !hasAllColumns(inventory);
    let started = 0;
    let timer: number;
    function schedule() {
      clearTimeout(timer);
      if (disposed || document.hidden || pending) return;
      // Include the slow live API in the active-cycle budget; leave a quiet period on overruns.
      const activeDelay = Math.max(800, Math.min(1000, started + 1400 - performance.now()));
      const delay = document.hasFocus() ? (active ? activeDelay : 3000) : 5000;
      timer = window.setTimeout(refresh, focusRequested.current ? 0 : delay);
    }
    function resume() {
      clearTimeout(timer);
      if (document.hidden) {
        focusRequested.current = false;
        return;
      }
      focusRequested.current = true;
      if (!pending) timer = window.setTimeout(refresh, 0);
    }
    async function refresh() {
      clearTimeout(timer);
      if (disposed || document.hidden || pending) return;
      if (blocked()) {
        timer = window.setTimeout(refresh, 350);
        return;
      }
      const startedAtRevision = archiveRevision.current;
      pending = true;
      started = performance.now();
      const focus = focusRequested.current || awayMs.current !== undefined;
      const elapsedAway = focus ? awayMs.current : undefined;
      awayMs.current = undefined;
      focusRequested.current = false;
      try {
        const current = () => !disposed && !focusRequested.current && startedAtRevision === archiveRevision.current;
        let finished = false;
        let membershipReady = false;
        const next = await loadInventory(update => {
          if (finished || !current()) return;
          if ("baton" in update) {
            membershipReady = !update.baton.error;
            return publishStructure(update.baton);
          }
          const { provider, data, provisional } = update;
          if (!providers.includes(provider)) return;
          const ordered = orderSessions(applySideUnread(localStorage, provider, data), orderTimes.current[provider] ??= new Map());
          // Keep archive warnings with their column until the matching groups arrive.
          const waitForGroups = !membershipReady && adapterInfo(provider)?.reconcileArchives && !data.error;
          setInventory(previous => waitForGroups && previous?.[provider] ? previous
            : { ...previous, [provider]: projectColumn(provider, ordered, previous, provisional) });
        }, focus, fresh, elapsedAway).finally(() => { finished = true; });
        fresh = !hasAllColumns(next);
        if (current()) {
          if (!fresh) confirmedRevision.current = revision;
          for (const provider of providers) {
            const column = next[provider];
            if (column) next[provider] = orderSessions(applySideUnread(localStorage, provider, column), orderTimes.current[provider] ??= new Map());
          }
          active = providers.some(p => next[p]?.sessions.some(s => describe(s).tone === "running"));
          setInventory(previous => {
            const merged = { ...next };
            if (next.baton) merged.baton = mergeBaton(previous?.baton, next.baton, false);
            for (const provider of providers) {
              const column = next[provider];
              if (column) merged[provider] = projectColumn(provider, column, previous);
            }
            return merged;
          });
          setError("");
        }
      } catch (cause) {
        if (!disposed && startedAtRevision === archiveRevision.current && !focusRequested.current) {
          fresh = true;
          setError(String(cause));
        }
      } finally {
        pending = false;
        if (!disposed) {
          if (!focusRequested.current) setCompletedRevision(revision);
          schedule();
        }
      }
    }
    timer = window.setTimeout(refresh, 0);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("blur", schedule);
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("blur", schedule);
    };
  }, [revision, ready]);
  function removeArchived(provider: string, id: string) {
    archiveRevision.current++;
    setInventory(current => {
      const column = current?.[provider];
      if (!column) return current;
      const next = { ...current, [provider]: { ...column, sessions: column.sessions.filter(s => s.id !== id) } };
      const baton = current?.baton;
      if (baton) next.baton = { ...baton, groups: baton.groups.map(group => ({
        ...group, members: group.members.map(m => m.provider === provider && m.id === id
          ? { ...m, availability: "archived" as const } : m),
      })) };
      return next;
    });
  }
  function acknowledge(provider: Provider, session: Session, through?: number) {
    acknowledgeSides(localStorage, provider, session, through);
    setInventory(current => current?.[provider] ? {
      ...current, [provider]: applySideUnread(localStorage, provider, current[provider]),
    } : current);
  }
  function canArchive(provider: Provider, id: string) {
    const column = inventory?.[provider];
    // A failed column keeps its cards for orientation, not as actionable data.
    return !!inventory?.baton && !inventory.baton.error && !!column && !column.error
      && !column.previouslyConfirmedIds && column.sessions.some(row => row.id === id);
  }
  return { inventory: useEditingOrder(inventory, editing), error, canArchive, completedRevision, removeArchived, acknowledge };
}
