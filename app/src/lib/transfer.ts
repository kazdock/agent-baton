import { tr, backendText } from "../../../shared/i18n";
import { resolveRouteForProvider } from "../../../shared/form-draft";
import type { RouteOption, RouteTarget, Source } from "../../../shared/transfer-types.ts";
import { adapters, adapterInfo, groupParticipants, providers, type Inventory, type Provider, type Session, type Slots } from "./board.ts";

export function sourceShortLabel(source: Source | undefined, fallbackProvider: Provider): string {
  if (!source) return fallbackProvider;
  const participant = source.participants?.find(
    p =>
      (source.sourceMemberId && p.memberId === source.sourceMemberId) ||
      (p.provider === source.provider && p.sessionId === source.id),
  );
  return participant?.shortLabel || source.provider;
}

export function optionDisplayLabel(option: RouteOption, inventory?: Inventory | null, sourceGroupNumber?: number): string {
  if (option.kind === "new") return `${option.provider} · ${backendText(option.label)}`;
  if (option.kind === "linked" && option.pending) return option.title;
  const liveTitle = option.sessionId
    ? inventory?.[option.provider]?.sessions.find(s => s.id === option.sessionId)?.title
    : undefined;
  if (option.kind === "linked") {
    const prefix = option.title.includes(" · ") ? option.title.split(" · ", 1)[0] : option.provider;
    return liveTitle ? `${prefix} · ${liveTitle}` : option.title;
  }
  if (option.kind === "recent") {
    const title = liveTitle || option.label.replace(/（#\d+ へ合流）$/, "");
    const action = !option.joinGroupNumber ? "" : sourceGroupNumber
      ? tr(" · #{0} と #{1} を統合", sourceGroupNumber, option.joinGroupNumber)
      : tr("（#{0} へ合流）", option.joinGroupNumber);
    return `${option.provider} · ${title}${action}`;
  }
  return option.title;
}

export function describeLostRoute(lost: RouteTarget | null | undefined, provider?: Provider | ""): string {
  const targetProvider = lost?.pr || provider || "";
  if (!lost) {
    return targetProvider ? tr("{0} の送信先", targetProvider) : tr("前回の送信先");
  }
  switch (lost.k) {
    case "member":
      return tr("{0} の連携済み会話", lost.pr);
    case "join":
      return tr("{0} の合流先の会話", lost.pr);
    case "recent":
      return tr("{0} の既存会話", lost.pr);
    case "new":
      return tr("{0} の新規会話", lost.pr);
    case "return":
      return tr("{0} の戻り先", lost.pr);
  }
}

export function columnTopSlots(options: readonly RouteOption[], provider: Provider): RouteOption[] {
  const newChats = options.filter(o => o.provider === provider && o.kind === "new");
  const pendingSlots = options
    .filter(o => o.provider === provider && o.kind === "linked" && o.pending)
    .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
  return [...newChats, ...pendingSlots];
}

export function archiveUnknown(provider: Provider, inventory: Inventory | null) {
  const code = adapterInfo(provider)?.archiveUnknownWarning;
  return !!code && inventory?.[provider]?.warnings?.includes(code);
}

export function hasConfirmedColumn(provider: Provider, inventory: Inventory | null) {
  const column = inventory?.[provider];
  return !!column && !column.previouslyConfirmedIds && !column.error && !archiveUnknown(provider, inventory);
}

// Only a change to this source's membership can invalidate the form's
// member routes. A receipt can bind a pending member without changing its id.
export function membershipChanged(source: Source, inventory: Inventory | null) {
  const board = inventory?.baton;
  if (!source.readAt || !board?.readAt || board.error || board.readAt <= source.readAt) return false;
  const group = board.groups.find(g =>
    g.members.some(m => (!g.edges || m.memberId === g.id) && m.provider === source.provider && m.id === source.id) ||
    (source.sourceMemberId && g.pendingSlots?.some(s => s.memberId === source.sourceMemberId)));
  if (!group) return !!source.pairId;
  if (group.id !== source.pairId) return true;
  const members = new Map(source.participants?.map(p => [p.memberId, p.sessionId]));
  const current = groupParticipants(group);
  return members.size !== current.length || current.some(m => !m.memberId ||
    members.get(m.memberId) !== ("id" in m ? m.id : null));
}

// Display and navigation only. An inventory card is not proof that the saved
// form revision is current, or that a new workspace is available.
export function openingSource(provider: Provider, id: string, inventory: Inventory | null): Source {
  const board = inventory?.baton;
  const group = board?.groups.find(g => g.members.some(m => (!g.edges || m.memberId === g.id) && m.provider === provider && m.id === id));
  const sender = group?.members.find(m => m.provider === provider && m.id === id);
  const title = inventory?.[provider]?.sessions.find(s => s.id === id)?.title ?? sender?.title ?? provider;
  const pair = group?.id ?? "new";
  const participants = group ? groupParticipants(group).flatMap(m => m.memberId ? [{
    ...m, memberId: m.memberId, ordinal: m.ordinal ?? 1, sessionId: "id" in m ? m.id : null, shortLabel: m.shortLabel ?? m.provider,
  }] : []) : [];
  const options: RouteOption[] = [];
  for (const member of participants) {
    if (!member.memberId || member.memberId === sender?.memberId) continue;
    const label = member.sessionId ? member.shortLabel + " · " + group?.title : tr("送信未確認の下書き");
    options.push({ kind: "linked", provider: member.provider, sessionId: member.sessionId,
      memberId: member.memberId, ordinal: member.ordinal, title: label, label, pending: !member.sessionId,
      value: JSON.stringify({ k: "member", p: pair, pr: member.provider, m: member.memberId }) });
  }
  for (const pr of providers) {
    options.push({ kind: "new", provider: pr, title: pr + tr(" · 新規会話"), label: tr("新規会話"),
      checkingWorkspace: adapterInfo(pr)?.projectWorkspace,
      value: JSON.stringify({ k: "new", p: pair, pr }) });
  }
  const source: Source = { provider, id, title, options, pairId: group?.id, sourceMemberId: sender?.memberId,
    participants, defaults: {}, defaultProvider: "" };
  const saved = board?.draftTargets?.find(d => d.provider === provider && d.id === id);
  if (saved?.target && saved.route) {
    const { value } = resolveRouteForProvider(saved.route, saved.target, {
      ...source, options: boardRouteOptions(source, inventory),
    });
    if (value) {
      source.defaultProvider = saved.target;
      source.defaults[saved.target] = value;
    }
  } else if (!saved && sender && !board?.error) {
    const peers = options.filter(o => o.kind === "linked");
    const partner = peers.find(o => o.memberId === sender.preferredRecipientId);
    if (partner) {
      source.defaultProvider = partner.provider;
      source.defaults[partner.provider] = partner.value;
    }
  }
  return source;
}

export function boardRouteOptions(source: Source, inventory: Inventory | null): RouteOption[] {
  const options = source.options.filter(o => providers.includes(o.provider)
    ? o.kind === "new" || (o.kind === "linked" && o.pending)
    : o.kind === "linked" && adapterInfo(o.provider)?.state === "hidden");
  for (const provider of providers) {
    const byId = new Map(source.options.filter(o => o.provider === provider && o.sessionId && o.kind !== "return")
      .map(o => [o.sessionId, o]));
    const column = inventory?.[provider];
    if (!column || archiveUnknown(provider, inventory) || (adapterInfo(provider)?.reconcileArchives && column.error)) {
      options.push(...Array.from(byId.values()).filter(o => source.verifiedRoutes?.includes(o.value)));
      continue;
    }
    const confirmedIds = column.previouslyConfirmedIds;
    const cards = confirmedIds
      ? column.sessions.filter(card => confirmedIds.has(card.id))
      : column.sessions;
    if (column.error || column.previouslyConfirmedIds) {
      const listed = new Set(cards.map(card => card.id));
      options.push(...Array.from(byId.values()).filter(o =>
        ((column.error && o.kind === "linked") || source.verifiedRoutes?.includes(o.value)) &&
        o.sessionId && !listed.has(o.sessionId) &&
        !(provider === source.provider && o.sessionId === source.id)));
    }
    for (const card of cards) {
      if (provider === source.provider && card.id === source.id) continue;
      const existing = byId.get(card.id);
      if (existing) {
        options.push(existing);
        continue;
      }
      if (!inventory?.baton || inventory.baton.error) continue;
      const value = JSON.stringify({ k: "recent", p: source.pairId ?? "new",
        pr: provider, s: card.id });
      options.push({ kind: "recent", provider, value, sessionId: card.id, title: card.title ?? card.id, label: card.title ?? card.id,
        preview: source.recentPreviews?.[provider] });
    }
  }
  return options;
}

export function providerCycleRoutes(options: readonly RouteOption[], provider: Provider): RouteOption[] {
  const inColumn = options.filter(o => o.provider === provider);
  return [...inColumn.filter(o => o.kind === "linked"), ...inColumn.filter(o => o.kind === "new")];
}

export function cycleRoutes(options: readonly RouteOption[], kind: "linked" | "new"): RouteOption[] {
  return adapters.map(a => a.id).flatMap(provider => options.filter(o => o.provider === provider && o.kind === kind));
}

export function stepRoute(
  list: readonly RouteOption[],
  current: RouteOption | undefined,
  direction: 1 | -1,
): RouteOption | undefined {
  if (!list.length) return undefined;
  const index = current ? list.findIndex(o => o.value === current.value) : -1;
  if (index < 0) return direction > 0 ? list[0] : list[list.length - 1];
  return list[(index + direction + list.length) % list.length];
}

export function preserveTransferEndpoints(
  inventory: Inventory | null,
  visible: Session[][],
  source?: { provider: Provider; id: string },
  target?: { provider: Provider; sessionId?: string | null },
  extraSources?: readonly { provider: Provider; sessionId: string }[],
): Session[][] {
  if (!inventory || (!source && !target?.sessionId && !extraSources?.length)) return visible;
  return providers.map((provider, col) => {
    const mustKeepIds = new Set<string>();
    if (source && source.provider === provider) mustKeepIds.add(source.id);
    if (target?.sessionId && target.provider === provider) mustKeepIds.add(target.sessionId);
    if (extraSources) {
      for (const item of extraSources) {
        if (item.provider === provider && item.sessionId) mustKeepIds.add(item.sessionId);
      }
    }
    if (!mustKeepIds.size) return visible[col];

    const current = visible[col];
    const present = new Set(current.map(s => s.id));
    let missing = false;
    for (const id of mustKeepIds) {
      if (!present.has(id)) {
        missing = true;
        break;
      }
    }
    if (!missing) return current;

    const full = inventory[provider]?.sessions ?? [];
    return full.filter(s => present.has(s.id) || mustKeepIds.has(s.id));
  });
}

export function moveTransferTarget(
  options: readonly RouteOption[],
  rows: Slots,
  current: RouteOption | undefined,
  fallbackProvider: Provider,
  key: "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight",
): RouteOption | undefined {
  const columns: RouteOption[][] = providers.map((provider, colIndex) => {
    const topSlots = columnTopSlots(options, provider);
    const bySessionId = new Map<string, RouteOption>();
    for (const option of options) {
      if (option.provider === provider && option.sessionId && option.kind !== "return") {
        bySessionId.set(option.sessionId, option);
      }
    }
    const cards: RouteOption[] = [];
    for (const session of rows[colIndex]) {
      if (!session) continue;
      const matched = bySessionId.get(session.id);
      if (matched) cards.push(matched);
    }
    return [...topSlots, ...cards];
  });

  if (!columns.length) return current;
  let col = current ? providers.indexOf(current.provider) : providers.indexOf(fallbackProvider);
  if (col < 0) col = 0;
  let row = current ? columns[col].findIndex(o => o.value === current.value) : -1;

  if (key === "ArrowDown" || key === "ArrowUp") {
    const list = columns[col];
    if (!list.length) return current;
    const step = key === "ArrowDown" ? 1 : -1;
    const nextRow = row < 0 ? (step > 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, row + step));
    return list[nextRow];
  }

  const step = key === "ArrowRight" ? 1 : -1;
  let nextCol = col + step;
  while (nextCol >= 0 && nextCol < columns.length && !columns[nextCol].length) {
    nextCol += step;
  }
  if (nextCol < 0 || nextCol >= columns.length) return current;
  const list = columns[nextCol];
  const nextRow = Math.max(0, Math.min(list.length - 1, row < 0 ? 0 : row));
  return list[nextRow];
}
