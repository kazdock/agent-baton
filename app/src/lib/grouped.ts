import type { RouteOption } from "../../../shared/transfer-types";
import { cardUpdatedAt, updateOrder, providers, sessionKey, type BatonGroup, type Selection, type Session } from "./board";

export type Entry = Selection & { session: Session; label: string; ordinal: number; option?: RouteOption };
export type Item = {
  key: string;
  group?: BatonGroup;
  members: Entry[];
  latest: Entry;
  orderAtMs: number;
  pinned: boolean;
  source: boolean;
  quiet?: boolean;
};

export function groupedItems(lists: Session[][], groups: Map<string, BatonGroup>[], options: Map<string, RouteOption>[],
  pinFirst: boolean, source?: { provider: string; id: string }) {
  const items = new Map<string, Item>();
  lists.forEach((list, column) => {
    const provider = providers[column];
    for (const session of list) {
      const id = session.id;
      const group = groups[column].get(id);
      const key = sessionKey(provider, id);
      const member = group?.members.find(m => m.provider === provider && m.id === id);
      const ordinal = member?.ordinal ?? 1;
      const duplicate = group?.members.some(m => m.provider === provider && m.id !== id);
      const label = member?.shortLabel || (duplicate ? provider + " " + ordinal : provider);
      const entry = { column, id, session, label, ordinal, option: options[column].get(id) };
      let item = items.get(key);
      if (!item) {
        item = { key, group, members: [], latest: entry, orderAtMs: -Infinity, pinned: false, source: false };
        items.set(key, item);
      }
      item.members.push(entry);
      item.orderAtMs = Math.max(item.orderAtMs, updateOrder(session));
      item.pinned ||= !!session.pinned;
      item.source ||= source?.provider === provider && source.id === id;
      if ((cardUpdatedAt(session) ?? 0) > (cardUpdatedAt(item.latest.session) ?? 0)) item.latest = entry;
    }
  });
  for (const item of items.values()) {
    item.members.sort((a, b) => a.column - b.column || a.ordinal - b.ordinal || a.id.localeCompare(b.id));
  }
  return [...items.values()].sort((a, b) =>
    (pinFirst && Number(b.pinned) - Number(a.pinned)) ||
    b.orderAtMs - a.orderAtMs || a.key.localeCompare(b.key));
}

export function matches(entry: Entry, selection: Selection | null) {
  return entry.column === selection?.column && entry.id === selection.id;
}

function step<T>(list: T[], index: number, key: string) {
  return list[(index + (key === "ArrowRight" ? 1 : -1) + list.length) % list.length];
}

export function moveItem(items: Item[], selected: Selection, key: string): Selection {
  const index = items.findIndex(item => item.members.some(m => matches(m, selected)));
  const members = items[index].members;
  if (key === "ArrowLeft" || key === "ArrowRight") {
    return step(members, members.findIndex(m => matches(m, selected)), key);
  }
  return items[index + (key === "ArrowDown" ? 1 : -1)]?.latest ?? selected;
}

export function moveDestination(items: Item[], slots: RouteOption[], current: RouteOption | undefined, key: string) {
  const stops = [slots, ...items.map(item => item.latest.option ? [item.latest.option] : [])];
  let row = stops.findIndex(routes => routes.some(r => r.value === current?.value));
  if (row < 0) row = items.findIndex(item => item.source) + 1;
  if (key === "ArrowLeft" || key === "ArrowRight") {
    return slots.length ? step(slots, slots.findIndex(r => r.value === current?.value), key) : undefined;
  }
  const delta = key === "ArrowDown" ? 1 : -1;
  for (let i = row + delta; stops[i]; i += delta) {
    if (stops[i].length) return stops[i][0];
  }
}
