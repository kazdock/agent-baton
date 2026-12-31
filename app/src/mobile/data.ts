import { tr, backendText } from "../../../shared/i18n";
import { createContext, useContext, useEffect, useState } from "react";
import {
  cardUpdatedAt,
  progressGroups,
  describe,
  orderSessions,
  project,
  publishAdapters,
  sessionKey,
  type Adapter,
  type BatonGroup,
  type BatonState,
  type Inventory,
  type Member,
  type PendingTransfer,
  type Session,
  type SessionOrder,
  type StatusDescription,
} from "../lib/board";
import type { Launcher, RemoteIds } from "./links";
import type { DraftResult, RouteOption } from "../../../shared/transfer-types";

export interface Reference {
  provider: string;
  id: string;
}
export interface Card extends Reference, RemoteIds {
  key: string;
  title: string;
  project: string;
  when: number | null;
  order: number;
  pinned: boolean;
  quiet: boolean;
  status: StatusDescription;
  group?: BatonGroup;
  member?: Member;
  canRead: boolean;
  latestOnly: boolean;
}
export interface Board {
  inventory: BoardData;
  cards: Card[];
  byKey: Map<string, Card>;
  pending: PendingTransfer[];
  members: Map<string, Member>;
  adapters: Adapter[];
  issues: string[];
  readAt: number;
}
export type BoardData = Inventory & { baton?: BatonState & { adapters?: Adapter[] } };
export type Panel =
  | { kind: "send"; card: Card; target?: string }
  | { kind: "pending"; key?: string; token?: string }
  | { kind: "history"; pair: string }
  | { kind: "filters" }
  | { kind: "settings" };
export interface Receipt extends Reference {
  token: string;
  time: number;
}
export interface Controller {
  board: Board;
  online: boolean;
  refreshing: boolean;
  receipt?: Receipt;
  detail: (key: string) => void;
  list: () => void;
  show: (panel: Panel) => void;
  dismiss: () => void;
  refresh: () => void;
  track: (token: string) => void;
  notify: (message: string, link?: Launcher) => void;
  feedback?: string;
}
export const ControllerContext = createContext<Controller | null>(null);
export const useBaton = () => useContext(ControllerContext)!;
export const keyOf = (ref: Reference) => sessionKey(ref.provider, ref.id);
export const suffix = (id: string) => "#" + id.slice(-6);
export const titleFor = (t?: string | null) => t?.trim() || tr("タイトルなし");
export const pendingId = (token: string) => token.split(":", 2).join(":");
export const matches = (text: string, ...fields: (string | undefined | null)[]) => {
  const value = fields.join(" ").toLocaleLowerCase();
  return text
    .toLocaleLowerCase()
    .trim()
    .split(/\s+/)
    .every((term) => value.includes(term));
};
export function targetCard(board: Board, option: RouteOption) {
  return option.sessionId ? board.byKey.get(sessionKey(option.provider, option.sessionId)) : undefined;
}
export function peerFor(card: Card, board: Board) {
  const group = card.group;
  if (!group) return;
  const inbound = group.edges?.find((e) => e.toMemberId === group.id && (e.latestConfirmed ?? e.confirmed));
  const active = group.members.filter((m) => m.memberId !== group.id && !m.availability && board.byKey.has(keyOf(m)));
  const peer =
    active.find((m) => m.memberId === inbound?.fromMemberId) ??
    active.find((m) => m.memberId === card.member?.preferredRecipientId) ??
    (active.length === 1 ? active[0] : undefined);
  return peer && board.byKey.get(keyOf(peer));
}

export function readBoard(raw: BoardData, orders: Map<string, Map<string, SessionOrder>>): Board {
  const data = raw.baton;
  const groups = new Map<string, BatonGroup>();
  const pending = new Map<number, PendingTransfer>();
  const members = new Map<string, Member>();
  for (const g of progressGroups(raw)) {
    for (const m of g.members) {
      if (m.memberId) members.set(m.memberId, m);
      if (m.memberId === g.id) groups.set(keyOf(m), g);
    }
    for (const item of g.unconfirmed ?? [])
      if (
        !pending.has(item.number) ||
        (pending.get(item.number)?.senderLabel?.length ?? 0) < (item.senderLabel?.length ?? 0)
      )
        pending.set(item.number, item);
  }
  const adapters =
    data?.adapters ??
    Object.keys(raw)
      .filter((k) => k !== "baton")
      .map(
        (id) =>
          ({
            id,
            name: id,
            color: id.toLowerCase(),
            state: "visible",
            capabilities: ["read_messages", "new_session"],
            diagnostics: [],
          }) as Adapter,
      );
  publishAdapters(adapters);
  const issues: string[] = [];
  if (data?.error) issues.push(tr("連携情報"));
  const cards: Card[] = [];
  for (const adapter of adapters) {
    const provider = adapter.id,
      column = raw[provider];
    if (!column || adapter.state !== "visible") continue;
    if (column.error) issues.push(adapter.name || provider);
    if (!column.sessions) continue;
    const previous = orders.get(provider) ?? new Map<string, SessionOrder>();
    orders.set(provider, previous);
    for (const s of orderSessions(column, previous).sessions) {
      const session: Session = { ...s, folders: s.folders ?? [], repositories: s.repositories ?? [] };
      const key = sessionKey(provider, s.id),
        group = groups.get(key);
      const member = group?.members.find((m) => m.memberId === group.id);
      const status = describe(session);
      const quiet =
        member?.progress?.state === "handed_off" && !status.alsoUnread &&
        ["idle", "unknown"].includes(status.tone) &&
        !group?.hasUnconfirmed;
      cards.push({
        key,
        id: s.id,
        projectId: s.projectId,
        installationId: s.installationId,
        bridgeSessionId: s.bridgeSessionId,
        title: titleFor(s.title),
        provider,
        project: project(session),
        when: cardUpdatedAt(session),
        order: s.orderAtMs ?? 0,
        pinned: !!s.pinned,
        quiet,
        status,
        group,
        member,
        canRead: adapter.capabilities.includes("read_messages") || adapter.capabilities.includes("latest_exchange"),
        latestOnly: !adapter.capabilities.includes("read_messages") && adapter.capabilities.includes("latest_exchange"),
      });
    }
  }
  cards.sort((a, b) => b.order - a.order || a.key.localeCompare(b.key));
  return {
    inventory: raw,
    cards,
    byKey: new Map(cards.map((card) => [card.key, card])),
    members,
    adapters,
    issues,
    readAt: Date.now(),
    pending: [...pending.values()].sort((a, b) => b.number - a.number),
  };
}

export class NotPaired extends Error {}
// A definitive response from the Mac. On transport failures the transfer
// might have committed even though we have not seen its response yet.
export class Declined extends Error {}
export function problem(cause: unknown): string {
  if (cause instanceof TypeError) return tr("Mac の起動と Tailscale の接続を確認してください。");
  if (cause instanceof DOMException && cause.name === "TimeoutError")
    return tr("Mac の応答に時間がかかっています。再試行してください。");
  return cause instanceof Error ? cause.message : tr("接続できませんでした。");
}
export async function request<T>(path: string, payload?: object, signal?: AbortSignal): Promise<T> {
  const cancel = new AbortController();
  const abort = () => cancel.abort();
  const timer = setTimeout(
    () => cancel.abort(new DOMException(tr("接続がタイムアウトしました。"), "TimeoutError")),
    path === "history" ? 115000 : 48000,
  );
  const unsubscribe = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  };
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort);
  try {
    const response = await fetch("/api/" + path, {
      cache: "no-store",
      credentials: "same-origin",
      signal: cancel.signal,
      ...(payload && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    });
    if (response.status === 401) {
      window.dispatchEvent(new Event("baton-unpaired"));
      throw new NotPaired(tr("Mac でコードを確認してください。"));
    }
    if (response.status === 410)
      throw new Error(
        path === "pair"
          ? tr("コードが失効しました。Mac の設定で再発行してください。")
          : tr("通知の登録が切れました。もう一度有効にしてください。"),
      );
    if (response.status === 403 && path === "pair") throw new Error(tr("8桁のコードを確認してください。"));
    if (response.status === 413) throw new Declined(tr("依頼文が長すぎます。短くしてください。"));
    if (response.status === 422 && path === "push")
      throw new Error(tr("iPhone のホーム画面から試してください。Apple の通知サービスにのみ対応しています。"));
    if (!response.ok) throw new Error(tr("Mac で処理できませんでした。再度お試しください。"));
    const result = await response.json();
    if (result.error) throw new Declined(backendText(result.error));
    return result;
  } finally {
    unsubscribe();
  }
}

export function query(path: string, source: Reference) {
  return path + "?" + new URLSearchParams({ provider: source.provider, id: source.id });
}
export function useLoad<T>(path: string, payload?: object, version?: number, delay = 0) {
  const body = payload && JSON.stringify(payload);
  const key = path + (body ?? "");
  const [record, setRecord] = useState<{ key: string; data?: T; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!path) {
      setRecord(undefined);
      return;
    }
    const cancel = new AbortController();
    const timer = setTimeout(() => {
      request<T>(path, body ? JSON.parse(body) : undefined, cancel.signal)
        .then((data) => {
          if (!cancel.signal.aborted) setRecord({ key, data });
        })
        .catch((e) => {
          if (!cancel.signal.aborted) setRecord({ key, error: problem(e) });
        });
    }, delay);
    return () => {
      clearTimeout(timer);
      cancel.abort();
    };
  }, [key, path, body, version, attempt, delay]);
  const current = record?.key === key ? record : undefined;
  return {
    ...current,
    retry: () => {
      setRecord(undefined);
      setAttempt((n) => n + 1);
    },
  };
}

// WebKit requires the ClipboardItem to be submitted within the original tap.
// Keep the Mac's draft available even when iOS declines the write.
export async function copyPacket(result: Promise<DraftResult>) {
  let written: Promise<boolean>;
  try {
    const blob = result.then((d) => {
      if (!d.body) throw new Error(tr("本文がありません。"));
      return new Blob([d.body], { type: "text/plain" });
    });
    void blob.catch(() => {});
    written = navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]).then(
      () => true,
      () => false,
    );
  } catch {
    written = Promise.resolve(false);
  }
  const draft = await result;
  if (!draft.body) throw new Declined(draft.confirmed ? tr("すでに受領済みです。") : tr("下書きが更新されました。"));
  return { body: draft.body, token: draft.token, written: await written };
}

export function preference<T>(name: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem("baton-" + name) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}
export function savePreference(name: string, value: unknown) {
  try {
    localStorage.setItem("baton-" + name, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
export function usePreference<T>(name: string, fallback: T) {
  const [value, set] = useState<T>(() => preference(name, fallback));
  return [
    value,
    (v: T) => {
      set(v);
      savePreference(name, v);
    },
  ] as const;
}
export const standalone = () =>
  matchMedia("(display-mode: standalone)").matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;
