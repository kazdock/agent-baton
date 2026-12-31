import { tr } from "../../../shared/i18n";
import { Channel, invoke } from "../lib/ipc";
import { createContext, useContext, useEffect, useState } from "react";
import type { BatonGroup, Inventory, Session } from "../lib/board";

export type Axis = "stance" | "convergence" | "concreteness";
export type Signal = "topic" | "agreement" | "standoff" | "narrowing";
export type Turn = { slot: number; fromSlots: number[]; human: boolean; action?: string; secondary?: string; axes?: Record<Axis, number> };
export type Lane = { memberId: string; provider: string; label: string; turns: Turn[]; unavailable?: boolean };
export type Group = { count: number; insufficient: boolean; scores?: Record<Signal, number> };
export type Observation = { lanes: Lane[]; group: Group | null; progress?: boolean; error?: string };

function revision(session: Session) {
  return session.status === "running" || session.lastTurn === "unfinished"
    ? {at: session.requestAtMs, status: "running"}
    : {at: session.updatedAtMs, status: session.status, lastTurn: session.lastTurn};
}

type Result = { version: string; data: Observation };

export function useObservationCache(enabled: boolean) {
  const cache = useState(() => new Map<string, Result>());
  const [recent, setRecent] = cache;
  useEffect(() => {
    if (!enabled && recent.size) setRecent(new Map());
  }, [enabled, recent]);
  return cache;
}

export const ObservationCache = createContext<ReturnType<typeof useObservationCache> | null>(null);

export function useObservation(provider: string, session: Session, group: BatonGroup | undefined,
                               inventory: Inventory | null, paused: boolean) {
  const [visible, setVisible] = useState(!document.hidden);
  const [retry, setRetry] = useState(0);
  const [recent, setRecent] = useContext(ObservationCache)!;
  const id = session.id;
  const identity = JSON.stringify([provider, id, group?.id, group?.lastConfirmed?.number, group?.count,
    group?.unconfirmed?.map(t => t.number), group?.members.map(m => [m.memberId, m.provider, m.id, m.label, m.ordinal])]);
  const current = revision(session);
  const revisions = group?.members.map(m => {
    const live = inventory?.[m.provider]?.sessions.find(s => s.id === m.id);
    return live ? revision(live) : {at: m.updatedAtMs, status: m.availability};
  });
  const version = JSON.stringify([current, revisions]);
  const cached = recent.get(identity);
  // Keep the chart in place during a refresh, but only a complete, current result can skip a read.
  const data = cached?.version === version ? cached.data :
    cached && !cached.data.error ? {...cached.data, progress: true} : undefined;
  const reuse = !!data && !data.progress && !data.error && !data.lanes.some(lane => lane.unavailable)
    && current.at != null && !revisions?.some(r => r.at == null);
  useEffect(() => {
    const change = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  }, []);
  useEffect(() => {
    if (!visible || paused || reuse) return;
    let active = true;
    let requestId: string | undefined;
    function publish(update: (current?: Observation) => Observation | null) {
      if (!active) return;
      setRecent(previous => {
        const old = previous.get(identity);
        const value = update(old?.version === version ? old.data : undefined);
        const next = new Map(previous);
        next.delete(identity);
        if (value) next.set(identity, {version, data: value});
        if (next.size > 24) next.delete(next.keys().next().value!);
        return next;
      });
    }
    const timer = window.setTimeout(() => {
      requestId = crypto.randomUUID();
      const onUpdate = new Channel<Observation | {turns: Turn[]} | {group: Group}>();
      onUpdate.onmessage = data => {
        if (!requestId) return;
        publish(old => {
          if ("lanes" in data) return data;
          if (!old) return null;
          if ("group" in data) return {...old, group: data.group};
          const updates = new Map(data.turns.map(t => [t.slot, t]));
          return {...old, lanes: old.lanes.map(lane => ({
            ...lane, turns: lane.turns.map(t => updates.get(t.slot) ?? t),
          }))};
        });
      };
      invoke<Observation | null>("board_tendencies", {provider, id, requestId, onUpdate}).then(
        data => {
          requestId = undefined;
          publish(() => data ?? {lanes: [], group: null, error: tr("設定で TypeSafe API キーを確認してください。")});
        },
        error => {
          requestId = undefined;
          publish(old => ({lanes: [], group: null, ...old, progress: false, error: String(error)}));
        },
      );
    }, 400);
    return () => {
      active = false;
      clearTimeout(timer);
      if (requestId) void invoke("cancel_transfer_form", {requestId}).catch(() => {});
    };
  }, [identity, version, visible, paused, reuse, provider, id, retry]);
  return {identity, data, retry: () => setRetry(n => n + 1)};
}
