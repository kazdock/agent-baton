import { tr, language, backendText } from "../../../shared/i18n";
import type { Provider } from "../../../shared/history-types";


export type { Provider };
export interface Adapter {
  id: Provider;
  name: string;
  state: "visible" | "hidden" | "disabled";
  capabilities: string[];
  directory?: string | null;
  color?: string;
  warnings?: Record<string, string | null>;
  archiveUnknownWarning?: string;
  reconcileArchives?: boolean;
  sidebar?: boolean;
  starred?: boolean;
  projectWorkspace?: boolean;
  foregroundRequiresAccessibility?: boolean;
  archiveRequiresAccessibility?: boolean;
  openRequiresAccessibility?: boolean;
  diagnostics: {stage: string; message: string}[];
}

// One board per webview. Helpers and event handlers read the same published snapshot.
export let adapters: Adapter[] = [];
export let providers: readonly Provider[] = adapters.map(a => a.id);
export function publishAdapters(rows: Adapter[]) {
  adapters = rows;
  providers = rows.filter(a => a.state === "visible").map(a => a.id);
}
export const adapterInfo = (id: string) => adapters.find(a => a.id === id);
export function latestOnly(id: string) {
  const caps = adapterInfo(id)?.capabilities;
  return !!caps?.includes("latest_exchange") && !caps.includes("read_messages");
}
export function canTransferFrom(id: string) {
  return latestOnly(id) || !!adapterInfo(id)?.capabilities.includes("read_messages");
}
export function adapterColor(id: string) {
  const color = adapterInfo(id)?.color;
  if (color && /^[a-z0-9-]+$/.test(color)) return "var(--ink-" + color + ")";
  let hash = 0;
  for (const c of id) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return "light-dark(hsl(" + hash % 360 + " 58% 38%), hsl(" + hash % 360 + " 72% 73%))";
}

// An external ID can also be an existing CSS class (e.g. "board" or "card").
export function providerStyle(id: string) {
  return { "--ink": adapterColor(id) } as React.CSSProperties;
}

export interface Session {
  id: string;
  title: string | null;
  projectId?: string | null;
  installationId?: string | null;
  bridgeSessionId?: string;
  projectName: string | null;
  repositories: string[];
  localGitDir?: string | null;
  folders: string[];
  updatedAtMs: number | null;
  requestAtMs?: number | null;
  subagentActivityAtMs?: number[];
  sideSessions?: SideSession[];
  orderAtMs?: number;
  frozenUpdateMs?: number | null;
  status: string;
  statusSource: string | null;
  snapshot?: boolean;
  liveQuestion?: boolean;
  alsoWaitingForUser?: boolean;
  readReceipt?: boolean;
  pinned?: boolean | null;
  unread?: boolean | null;
  unreadSource?: string | null;
  lastTurn: string | null;
  lastTurnSource: string | null;
}

type SideSession = Pick<Session, "snapshot" | "liveQuestion" | "alsoWaitingForUser" | "readReceipt" | "status" | "statusSource" | "lastTurn" | "lastTurnSource" | "updatedAtMs" | "requestAtMs" | "subagentActivityAtMs" | "unread" | "unreadSource"> & { id?: string; sideTabKey?: string; finishedAtMs?: number | null };

export interface ProviderInventory {
  // Present only while the current listing is provisional. Newly listed cards
  // become transfer destinations once their column is confirmed.
  previouslyConfirmedIds?: ReadonlySet<string>;
  sessions: Session[];
  warnings?: string[];
  diagnostics?: Array<{
    feature: string;
    stage: string;
    message: string;
    firstSeenAtMs: number;
    lastSeenAtMs: number;
    count: number;
  }>;
  error?: string;
}
export type SessionOrder = { time: number; hasRequest: boolean };

// A bounded transcript or temporarily unavailable database may omit an earlier request.
export function orderSessions(data: ProviderInventory, previous: Map<string, SessionOrder>): ProviderInventory {
  const sessions = data.sessions.map(session => {
    const known = previous.get(session.id);
    let request = session.requestAtMs;
    for (const side of session.sideSessions ?? []) {
      if (side.requestAtMs != null && (request == null || side.requestAtMs > request)) {
        request = side.requestAtMs;
      }
    }
    const orderAtMs = request == null
      ? known?.time ?? session.updatedAtMs ?? 0
      : Math.max(known?.hasRequest ? known.time : 0, request);
    previous.set(session.id, { time: orderAtMs, hasRequest: request != null || !!known?.hasRequest });
    return { ...session, orderAtMs };
  });
  sessions.sort((a, b) => b.orderAtMs - a.orderAtMs || a.id.localeCompare(b.id));
  return { ...data, sessions };
}

export type MemberAvailability = "archived" | "missing" | "unknown";

export interface Member {
  memberId?: string;
  preferredRecipientId?: string | null;
  hasConfirmedOutbound?: boolean;
  untransferredTurns?: number;
  progress?: { state: "unknown"; turns?: never } | { state: "handed_off" | "synced" | "solo"; turns: number };
  latestInGroup?: boolean;
  provider: Provider;
  id: string;
  ordinal?: number;
  label?: string;
  shortLabel?: string;
  availability?: MemberAvailability;
  title?: string | null;
  updatedAtMs?: number | null;
}
export interface PendingSlot {
  memberId: string;
  provider: Provider;
  ordinal: number;
  label?: string;
  shortLabel: string;
}
export interface BoardRoute {
  sender: Provider;
  recipient: Provider;
  senderId?: string;
  recipientId?: string;
  senderLabel?: string;
  recipientLabel?: string;
  number: number;
}
export interface PendingTransfer extends BoardRoute {
  senderIds?: string[];
  token: string;
  createdMs: number | null;
  pasted: boolean;
  note: string;
}
export interface BatonEdge {
  firstFrom?: string;
  latestConfirmed?: boolean;
  both?: boolean;
  fromMemberId: string;
  toMemberId: string;
  fromProvider: Provider;
  toProvider: Provider;
  fromId?: string;
  toId?: string;
  confirmed: boolean;
  lastNumber: number;
}
export interface BatonGroup {
  lastConfirmed?: (BoardRoute & { justConfirmed: boolean }) | null;
  newlyConfirmed?: BoardRoute[];
  unconfirmed?: PendingTransfer[];
  pendingSlots?: PendingSlot[];
  edges?: BatonEdge[];
  number?: number;
  id: string;
  title: string;
  members: Member[];
  count: number;
  hasUnconfirmed?: boolean;
  latest: {
    token?: string;
    sender: Provider;
    recipient: Provider;
    senderId?: string;
    recipientId?: string;
    senderLabel?: string;
    recipientLabel?: string;
    confirmed: boolean;
    pasted: boolean;
    summary: string;
  } | null;
}
export interface BatonState {
  groups: BatonGroup[];
  draftTargets?: { provider: Provider; id: string; target?: Provider; route?: string }[];
  readAt?: number;
  error?: string;
}
export type Inventory = Partial<Record<Provider, ProviderInventory>> & { baton?: BatonState };
export type Slots = (Session | null)[][];

function participantOrder(a: Member | PendingSlot, b: Member | PendingSlot) {
  return providers.indexOf(a.provider) - providers.indexOf(b.provider) || (a.ordinal ?? 1) - (b.ordinal ?? 1);
}

export function groupParticipants(group: BatonGroup): (Member | PendingSlot)[] {
  const pending = group.pendingSlots ?? providers.filter(p =>
    group.unconfirmed?.some(d => d.recipient === p) && !group.members.some(m => m.provider === p)
  ).map(provider => ({ provider, ordinal: 1, shortLabel: provider, memberId: "pending-" + provider }));
  return [...group.members, ...pending].sort(participantOrder);
}

export type ResolvedMemberState =
  | { kind: "active"; session: Session }
  | { kind: "archived" }
  | { kind: "provider_error" }
  | { kind: "missing" }
  | { kind: "unknown" };

export function resolveMemberState(member: Member, inventory?: Inventory): ResolvedMemberState {
  const column = inventory && Object.hasOwn(inventory, member.provider) ? inventory[member.provider] : undefined;
  if (column?.error) return { kind: "provider_error" };
  const session = column?.sessions.find(s => s.id === member.id);
  if (session) return { kind: "active", session };
  if (column?.previouslyConfirmedIds) return { kind: "unknown" };
  if (member.availability === "archived") return { kind: "archived" };
  if (member.availability === "missing") return { kind: "missing" };
  return { kind: "unknown" };
}

export interface GroupStatusSummary {
  activeMembers: { member: Member; session: Session }[];
  archivedMembers: Member[];
  offlistMembers: { member: Member; kind: "provider_error" | "missing" | "unknown" }[];
  pendingSlots: PendingSlot[];
  pendingTransfers: PendingTransfer[];
  existingUnconfirmed: PendingTransfer[];
  unpastedPendingCount: number;
  pastedPendingCount: number;
}

export function summarizeGroupStatus(group: BatonGroup, inventory?: Inventory): GroupStatusSummary {
  const activeMembers: { member: Member; session: Session }[] = [];
  const archivedMembers: Member[] = [];
  const offlistMembers: { member: Member; kind: "provider_error" | "missing" | "unknown" }[] = [];
  const sortedMembers = [...group.members].sort(participantOrder);
  for (const member of sortedMembers) {
    if (!providers.includes(member.provider)) continue;
    const resolved = resolveMemberState(member, inventory);
    if (resolved.kind === "active") {
      activeMembers.push({ member, session: resolved.session });
    } else if (resolved.kind === "archived") {
      archivedMembers.push(member);
    } else {
      offlistMembers.push({ member, kind: resolved.kind });
    }
  }
  const pendingSlots = groupParticipants(group).filter((m): m is PendingSlot => !("id" in m));
  const pendingSlotIds = new Set(pendingSlots.map(s => s.memberId));
  const pendingProviders = new Set(pendingSlots.map(s => s.provider));
  const pendingTransfers: PendingTransfer[] = [];
  const existingUnconfirmed: PendingTransfer[] = [];
  for (const draft of group.unconfirmed ?? []) {
    const isPending = draft.recipientId
      ? pendingSlotIds.has(draft.recipientId)
      : (!group.members.some(m => m.provider === draft.recipient) && pendingProviders.has(draft.recipient));
    if (isPending) pendingTransfers.push(draft);
    else existingUnconfirmed.push(draft);
  }
  const unpastedPendingCount = pendingTransfers.filter(d => !d.pasted).length;
  const orphanPendingSlots = pendingSlots.filter(slot =>
    !pendingTransfers.some(d => d.recipientId ? d.recipientId === slot.memberId : d.recipient === slot.provider)
  ).length;
  const pastedPendingCount = (pendingTransfers.length - unpastedPendingCount) + orphanPendingSlots;
  return {
    activeMembers,
    archivedMembers,
    offlistMembers,
    pendingSlots,
    pendingTransfers,
    existingUnconfirmed,
    unpastedPendingCount,
    pastedPendingCount,
  };
}

export const sortModes = ["updated", "workspace", "split"] as const;
export type SortMode = typeof sortModes[number];
export type PinPlacement = "top" | "within";

function workspaceKey(s: Session, provider: Provider) {
  const repo = s.repositories[0];
  // Inventory omits the host only for GitHub's owner/repository identifiers.
  if (repo) return "repo:" + (repo.split("/").length === 2 ? repo.toLowerCase() : repo);
  if (s.localGitDir) return "git:" + s.localGitDir;
  if (s.folders[0]) return "folder:" + s.folders[0];
  if (s.projectId) return provider + ":id:" + s.projectId;
  return s.projectName ? provider + ":name:" + s.projectName : "";
}

export function boardLayout(visible: Session[][], mode: SortMode,
  pinFirst: boolean, placement: PinPlacement, workspaceFilter?: Set<string>) {
  // Workspace bands retain request order. Pin partitioning preserves order within each section.
  if (mode !== "workspace") {
    visible = visible.map(list => [...list].sort((a, b) => updateOrder(b) - updateOrder(a) || a.id.localeCompare(b.id)));
  }
  const lists = pinFirst ? visible.map(list => [...list.filter(s => s.pinned), ...list.filter(s => !s.pinned)]) : visible;
  const headings = new Map<number, string>();
  if (!lists.length || mode !== "workspace") return { rows: lists, headings };

  const bands = new Map<string, { label: string; columns: Session[][]; newest: number; pinned: boolean }>();
  const pins = providers.map(() => [] as Session[]);
  lists.forEach((list, i) => {
    for (const s of list) {
      if (pinFirst && placement === "top" && s.pinned) {
        pins[i].push(s);
        continue;
      }
      const key = workspaceKey(s, providers[i]);
      const band = bands.get(key) ?? { label: s.repositories[0] || s.localGitDir?.replace(/\/\.git$/, "").split("/").at(-1) || s.projectName || (s.folders[0] ? project(s) : s.projectId) || tr("プロジェクトなし"), columns: providers.map(() => [] as Session[]),
        newest: -Infinity, pinned: false };
      band.columns[i].push(s);
      band.newest = Math.max(band.newest, s.orderAtMs ?? -Infinity);
      band.pinned ||= !!s.pinned;
      bands.set(key, band);
    }
  });
  const rows: Slots = providers.map(() => []);
  function appendBand(label: string, columns: Session[][]) {
    // Filter within each band so hidden cards still determine workspace order.
    if (workspaceFilter) {
      columns = columns.map((list, i) => list.filter(s => workspaceFilter.has(sessionKey(providers[i], s.id))));
      if (!columns.some(list => list.length)) return;
    }
    headings.set(rows[0].length, label);
    const height = Math.max(...columns.map(c => c.length));
    columns.forEach((column, i) => {
      for (let j = 0; j < height; j++) rows[i].push(column[j] ?? null);
    });
  }
  if (pins.some(column => column.length)) appendBand(tr("📌 ピン留め / スター付き"), pins);
  const ordered = [...bands].sort(([ka, a], [kb, b]) => Number(!ka) - Number(!kb)
    || (pinFirst ? Number(b.pinned) - Number(a.pinned) : 0) || b.newest - a.newest || ka.localeCompare(kb));
  for (const [, band] of ordered) appendBand(band.label, band.columns);
  return { rows, headings };
}

export const STALE_RUNNING_MS = 15 * 60_000;
const STALE_RUNNING_DETAIL = tr("{0}分以上更新なし", STALE_RUNNING_MS / 60_000);

export type StatusTone = "error" | "attention" | "running" | "unread" | "reply" | "idle" | "unknown";
export type StatusOrigin = "live" | "history" | "snapshot" | "unread" | "none";

export interface StatusDescription {
  label: string;
  detail: string | null;
  tone: StatusTone;
  origin: StatusOrigin;
  originLabel: string | null;
  source: string | null;
  pulsing: boolean;
  alsoUnread: boolean;
  sideDetail?: string;
  approvalPending?: boolean;
  replyPending?: boolean;
}

const originLabels: Record<StatusOrigin, string | null> = {
  live: tr("リアルタイム取得"),
  history: tr("履歴から推定"),
  snapshot: tr("保存データ"),
  unread: tr("未読状態から判定"),
  none: null,
};

function statusResult(
  s: SideSession & { unread?: boolean | null },
  label: string,
  tone: StatusTone,
  origin: StatusOrigin,
  source: string | null,
  pulsing = false,
  detail: string | null = null,
): StatusDescription {
  return {
    label,
    detail,
    tone,
    origin,
    originLabel: originLabels[origin],
    source,
    pulsing,
    alsoUnread: s.unread === true && tone !== "unread",
  };
}

function ownStatus(s: SideSession & Pick<Session, "unread" | "unreadSource">, now: number): StatusDescription {
  const snapshot = s.snapshot;
  const statusOrigin: StatusOrigin = snapshot ? "snapshot" : "live";
  const hasLiveStatus = !snapshot && ["error", "waiting_for_approval", "waiting_for_user", "stopped", "running", "cancelling", "idle"].includes(s.status);
  const isStale = s.updatedAtMs != null && now - s.updatedAtMs >= STALE_RUNNING_MS;

  // 1. Error
  if (s.status === "error") {
    return statusResult(s, tr("エラー"), "error", statusOrigin, s.statusSource);
  }
  if (!hasLiveStatus && s.lastTurn === "failed") {
    return statusResult(s, tr("エラー"), "error", "history", s.lastTurnSource);
  }

  // 2. Waiting for approval / user input
  if (s.status === "waiting_for_approval") {
    const label = s.alsoWaitingForUser ? tr("承認待ち・返答待ち") : tr("承認待ち");
    return { ...statusResult(s, label, "attention", statusOrigin, s.statusSource, !snapshot),
      approvalPending: true, replyPending: s.alsoWaitingForUser };
  }
  if (s.status === "waiting_for_user") {
    return { ...statusResult(s, tr("返答待ち"), "attention", statusOrigin, s.statusSource, !snapshot), replyPending: true };
  }

  const asyncQuestion = s.status === "running" && s.liveQuestion;
  if ((!hasLiveStatus || asyncQuestion) && s.lastTurn === "waiting_for_user") {
    return { ...statusResult(s, tr("返答待ち"), "attention", "history", s.lastTurnSource, true), replyPending: true };
  }

  // 3. Interrupted / stopped
  if (s.status === "stopped") {
    return statusResult(s, tr("中断"), "attention", statusOrigin, s.statusSource);
  }

  // 4. Running / cancelling (stale non-live records fall back to no-update attention)
  if (s.status === "running" || s.status === "cancelling") {
    if (snapshot && s.updatedAtMs == null) return statusResult(s, tr("未完了"), "attention", "snapshot", s.statusSource);
    if (snapshot && isStale) {
      return statusResult(s, tr("更新なし"), "attention", "snapshot", s.statusSource, false, STALE_RUNNING_DETAIL);
    }
    return statusResult(s, s.status === "cancelling" ? tr("停止中") : tr("稼働中"), "running", statusOrigin, s.statusSource);
  }
  const activeChildren = s.subagentActivityAtMs?.filter(time => now - time < STALE_RUNNING_MS).length;
  if (!hasLiveStatus && activeChildren) {
    return statusResult(s, tr("稼働中 · 子{0}件", activeChildren), "running", "history", "subagents");
  }
  if (!hasLiveStatus && s.lastTurn === "interrupted") {
    return statusResult(s, tr("中断"), "attention", "history", s.lastTurnSource);
  }
  if (!hasLiveStatus && s.lastTurn === "unfinished") {
    if (s.updatedAtMs == null) return statusResult(s, tr("未完了"), "attention", "history", s.lastTurnSource);
    if (isStale) {
      return statusResult(s, tr("更新なし"), "attention", "history", s.lastTurnSource, false, STALE_RUNNING_DETAIL);
    }
    return statusResult(s, tr("稼働中"), "running", "history", s.lastTurnSource);
  }

  // 5. Unread (promoted to primary status when otherwise idle/unknown)
  if (s.unread === true) {
    return statusResult(s, tr("未読"), "unread", "unread", s.unreadSource ?? s.statusSource ?? s.lastTurnSource);
  }

  if (s.unread == null && s.lastTurn === "completed" && s.unreadSource === "claude_reply_after_focus") {
    return statusResult(s, tr("返答あり"), "reply", "history", s.unreadSource, false,
      tr("Claude で最後に会話を表示した後に返答が完了しました。未読かどうかは不明です。"));
  }

  // 6. Idle / completed
  if (s.status === "idle") {
    return statusResult(s, tr("待機中"), "idle", statusOrigin, s.statusSource);
  }
  if (!hasLiveStatus && s.lastTurn === "completed") {
    return statusResult(s, tr("待機中"), "idle", "history", s.lastTurnSource);
  }

  // 7. Unknown
  return statusResult(s, tr("不明"), "unknown", "none", s.statusSource ?? s.lastTurnSource);
}

export function describe(s: Session, now = Date.now()): StatusDescription {
  const main = ownStatus(s, now);
  const unread: StatusDescription[] = [];
  const running: StatusDescription[] = [], approvals: StatusDescription[] = [], replies: StatusDescription[] = [];
  for (const side of s.sideSessions ?? []) {
    const liveTurn = side.status === "running" && side.liveQuestion;
    const expiredQuestion = !liveTurn && side.lastTurn === "waiting_for_user" &&
      (side.updatedAtMs == null || now - side.updatedAtMs >= STALE_RUNNING_MS);
    const state = ownStatus(expiredQuestion ? { ...side, lastTurn: null } : side, now);
    if (side.unread) unread.push(statusResult(side, tr("未読"), "unread", "unread", side.unreadSource ?? null));
    if (state.tone === "running") running.push(state);
    else if (side.subagentActivityAtMs?.some(time => now - time < STALE_RUNNING_MS)) {
      running.push(statusResult(side, tr("稼働中"), "running", "history", "subagents"));
    }
    if (state.approvalPending) approvals.push(state);
    if (state.replyPending) replies.push(state);
  }
  const notices = [
    { states: approvals, label: tr("承認待ち") },
    { states: replies, label: tr("返答待ち") },
    { states: running, label: tr("稼働中") },
    { states: unread, label: tr("未読") },
  ].filter(n => n.states.length);
  if (!notices.length) return main;
  const first = notices[0];
  const parentWaiting = main.approvalPending || main.replyPending;
  const useSide = main.tone !== "error" && !parentWaiting &&
    (first.states === unread ? ["idle", "unknown", "reply"].includes(main.tone) :
      main.tone !== "running" || first.states !== running);
  const primary = useSide ? first.states[0] : main;
  const details = notices.filter(n => !useSide || n !== first)
    .map(n => tr("サイド{0}件{1}", n.states.length, n.label));
  if (useSide) details.unshift(tr("親：{0}", main.label));
  return { ...primary, label: useSide ? tr("{0} · サイド{1}件", first.label, first.states.length) : main.label,
    approvalPending: main.approvalPending || approvals.length > 0,
    replyPending: main.replyPending || replies.length > 0,
    alsoUnread: primary.tone !== "unread" && (s.unread === true || unread.length > 0), sideDetail: details.join(" · ") };
}

export function nextStatusDeadline(inventory: Inventory | null, now: number) {
  let next = Infinity;
  function consider(time: number) {
    const deadline = time + STALE_RUNNING_MS;
    if (deadline > now) next = Math.min(next, deadline);
  }
  for (const provider of providers) {
    for (const main of inventory?.[provider]?.sessions ?? []) {
      for (const row of [main, ...main.sideSessions ?? []]) {
        for (const time of row.subagentActivityAtMs ?? []) consider(time);
        if (row.updatedAtMs != null && (row.lastTurn === "unfinished" ||
            row.snapshot || (row !== main && row.lastTurn === "waiting_for_user"))) {
          consider(row.updatedAtMs);
        }
      }
    }
  }
  return next;
}

export function summary(sessions: Session[], now = Date.now()) {
  const counts = { error: 0, attention: 0, running: 0, reply: 0, unread: 0, unreadKnown: 0 };
  for (const session of sessions) {
    const { tone, alsoUnread } = describe(session, now);
    if (tone === "error" || tone === "attention" || tone === "running" || tone === "reply") {
      counts[tone]++;
    }
    const unread = tone === "unread" || alsoUnread;
    if (unread) counts.unread++;
    if (unread || typeof session.unread === "boolean") counts.unreadKnown++;
  }
  return counts;
}

export function unreadCountLabel(provider: Provider, counts: ReturnType<typeof summary>, total: number) {
  if (adapterInfo(provider)?.sidebar && counts.unreadKnown < total) {
    return counts.unreadKnown ? tr("未読 {0}（{1}件確認）", counts.unread, counts.unreadKnown) : tr("未読数不明");
  }
  return counts.unread ? tr("未読 {0}", counts.unread) : null;
}

export function cardUpdatedAt(s: Session) {
  return Math.max(s.updatedAtMs ?? 0, ...(s.sideSessions ?? []).map(side => side.finishedAtMs ?? 0)) || null;
}

// Each group compares its own direct neighbors, including resolved off-list members.
export function progressGroups(inventory: Inventory | null): BatonGroup[] {
  const groups = inventory?.baton?.groups ?? [];
  const times = new Map<string, number>();
  const sources = new Set(groups.flatMap(g => g.members.map(m => m.provider)));
  for (const provider of sources) {
    if (inventory?.[provider]?.error) continue;
    for (const session of inventory?.[provider]?.sessions ?? []) {
      const when = cardUpdatedAt(session);
      if (when) times.set(sessionKey(provider, session.id), when);
    }
  }
  return groups.map(group => {
    const stamps = group.members.map(m => times.get(sessionKey(m.provider, m.id)) ?? m.updatedAtMs ?? 0);
    const newest = stamps.filter(t => t > 0).length >= 2 ? Math.max(...stamps) : 0;
    return { ...group, members: group.members.map((m, i) => ({
      ...m,
      progress: inventory?.baton?.error || inventory?.[m.provider]?.error ? undefined : m.progress,
      latestInGroup: newest > 0 && stamps[i] === newest,
    })) };
  });
}

export function updateOrder(s: Session) {
  // Newly discovered rows follow even existing rows with no known timestamp.
  if (s.frozenUpdateMs === null) return -1;
  return s.frozenUpdateMs ?? cardUpdatedAt(s) ?? 0;
}

// Compare local calendar dates even across daylight saving transitions.
function calendarDay(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

function updateLabel(s: Session, today: number, pinFirst: boolean) {
  if (pinFirst && s.pinned) return tr("ピン留め・スター付き");
  const timestamp = updateOrder(s);
  if (timestamp <= 0) return s.frozenUpdateMs === null ? tr("編集中に追加") : tr("更新日時不明");
  const date = new Date(timestamp);
  const days = today - calendarDay(date);
  if (days <= 0) return tr("今日");
  if (days === 1) return tr("昨日");
  if (days < 7) return date.toLocaleDateString(language, {weekday:"long"});
  if (days < 30) return Math.floor(days / 7) + tr("週間前");
  if (days < 365) return Math.min(11, Math.floor(days / 30)) + tr("ヶ月前");
  return Math.floor(days / 365) + tr("年前");
}

export function updateHeadings(rows: (Session | null)[], now: number, pinFirst: boolean) {
  const today = calendarDay(new Date(now));
  let previous = "";
  return rows.map(row => {
    if (!row) return null;
    const label = updateLabel(row, today, pinFirst);
    if (label === previous) return null;
    previous = label;
    return label;
  });
}

export function project(s: Session) {
  const basename = (value?: string) => value?.split("/").filter(Boolean).at(-1);
  return basename(s.repositories[0]) || s.projectName || basename(s.folders[0]) || tr("プロジェクトなし");
}

export function filtered(inventory: Inventory | null, query: string, now = Date.now()): Session[][] {
  if (!query.trim()) return providers.map(provider => inventory?.[provider]?.sessions ?? []);
  const terms = query.trim().toLocaleLowerCase().split(/\s+/);
  return providers.map(provider => (inventory?.[provider]?.sessions ?? []).filter(s => {
    const state = describe(s, now);
    const text = [provider, s.title, s.projectName, ...s.repositories, ...s.folders, state.label, state.sideDetail, state.alsoUnread ? tr("未読") : ""]
      .join(" ").toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  }));
}

export type Selection = { column: number; id: string };
export function resolve(rows: Slots, selection: Selection | null): Selection | null {
  if (selection && rows[selection.column].some(s => s?.id === selection.id)) return selection;
  const column = selection && rows[selection.column].some(Boolean)
    ? selection.column : rows.findIndex(list => list.some(Boolean));
  const first = rows[column]?.find(s => s !== null);
  return first ? { column, id: first.id } : null;
}

export function move(rows: Slots, selected: Selection, key: string): Selection {
  let { column } = selected;
  let row = rows[column].findIndex(s => s?.id === selected.id);
  if (key === "ArrowLeft" || key === "ArrowRight") {
    const step = key === "ArrowLeft" ? -1 : 1;
    do { column += step; } while (rows[column] && !rows[column].some(Boolean));
    if (!rows[column]) return selected;
    const candidates = rows[column];
    let nearest = -1;
    candidates.forEach((s, i) => {
      if (s && (nearest < 0 || Math.abs(row - i) < Math.abs(row - nearest))) nearest = i;
    });
    row = nearest;
  } else {
    const step = key === "ArrowUp" ? -1 : 1;
    do { row += step; } while (rows[column][row] === null);
  }
  const next = rows[column][row];
  return next ? { column, id: next.id } : selected;
}

export function warning(provider: Provider, code: string) {
  const messages = adapterInfo(provider)?.warnings;
  const key = code.split(":", 1)[0];
  const message = messages && Object.hasOwn(messages, key) ? messages[key] : code;
  return message && backendText(message);
}

export function sessionKey(provider: Provider, id: string) {
  return `${provider}:${id}`;
}

export function edgeConnectsSession(edge: BatonEdge, provider: Provider, id: string): boolean {
  return (edge.fromProvider === provider && edge.fromId === id)
    || (edge.toProvider === provider && edge.toId === id);
}

export function edgeMatchesPair(
  edge: BatonEdge,
  a: { provider: Provider; id?: string | null; memberId?: string | null },
  b: { provider: Provider; id?: string | null; memberId?: string | null },
): boolean {
  const matchesEndpoint = (
    epProvider: Provider,
    epId: string | undefined,
    epMemberId: string,
    target: { provider: Provider; id?: string | null; memberId?: string | null },
  ) => {
    if (target.memberId && epMemberId === target.memberId) return true;
    return epProvider === target.provider && !!target.id && epId === target.id;
  };
  return (
    (matchesEndpoint(edge.fromProvider, edge.fromId, edge.fromMemberId, a)
      && matchesEndpoint(edge.toProvider, edge.toId, edge.toMemberId, b))
    || (matchesEndpoint(edge.fromProvider, edge.fromId, edge.fromMemberId, b)
      && matchesEndpoint(edge.toProvider, edge.toId, edge.toMemberId, a))
  );
}

export function directPartnerKeys(group: BatonGroup | undefined, provider: Provider, id: string): Set<string> | null {
  if (!group || group.edges === undefined) return null;
  const partners = new Set<string>();
  for (const edge of group.edges) {
    if (edge.fromProvider === provider && edge.fromId === id && edge.toId) {
      partners.add(sessionKey(edge.toProvider, edge.toId));
    } else if (edge.toProvider === provider && edge.toId === id && edge.fromId) {
      partners.add(sessionKey(edge.fromProvider, edge.fromId));
    }
  }
  return partners;
}

export function availableMembers(group: BatonGroup, inventory: Inventory) {
  return group.members.filter(m => providers.includes(m.provider) && inventory[m.provider]?.sessions.some(s => s.id === m.id))
    .sort(participantOrder);
}

export function adjacentMember(members: Member[], index: number, direction: 1 | -1): Member | undefined {
  if (members.length < 2 || index < 0 || index >= members.length) return;
  return members[(index + direction + members.length) % members.length];
}

export function relativeTime(timestamp: number | null) {
  if (timestamp === null) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
  if (!minutes) return tr("たった今");
  if (minutes < 60) return minutes + tr("分前");
  if (minutes < 1440) return Math.floor(minutes / 60) + tr("時間前");
  return Math.floor(minutes / 1440) + tr("日前");
}
