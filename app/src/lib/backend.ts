import { language } from "../../../shared/i18n";
import type { HistoryData } from "../../../shared/history-types";
import { Channel, invoke } from "./ipc";
import type { BatonState, Inventory, Member, Provider, ProviderInventory } from "./board";

type ColumnUpdate = { baton: BatonState } | { provider: Provider; data: ProviderInventory; provisional?: boolean };
export function loadInventory(update: (column: ColumnUpdate) => void, focus = false, fresh = false, awayMs?: number) {
  const onColumn = new Channel<ColumnUpdate>();
  onColumn.onmessage = update;
  return invoke<Inventory>("session_inventory", { onColumn, focus, fresh, awayMs });
}
export const hideBoard = (revision?: number) => invoke<void>("hide_board", { revision });
export const leaveBoard = (revision: number) => invoke<void>("leave_board", { revision });
export interface ShortcutSettings {
  labels: [string, string, string];
  enabled: [boolean, boolean, boolean];
  available: [boolean, boolean, boolean];
}
export const shortcutSettings = () => invoke<ShortcutSettings>("shortcut_settings");
export const saveShortcuts = (
  labels: ShortcutSettings["labels"],
  enabled: ShortcutSettings["enabled"],
) => invoke<ShortcutSettings>("save_shortcuts", { labels, enabled });
export type BoardFocusResult = {
  forRevision: number; target: (Member & { sideTabKey?: string }) | null; error?: string | null;
};
export type WindowIntent = { revision: number } & (
  | { mode: "permission" }
  | { mode: "hidden" }
  | { mode: "toggle" }
  | { mode: "local-pass" }
  | { mode: "board"; pending?: boolean; target: (Member & { sideTabKey?: string }) | null; openedAtMs: number; error?: string | null }
  | { mode: "pass"; provider: Provider; id: string }
  | { mode: "pass-pending" }
  | { mode: "pass-error"; provider?: Provider; error: string }
);
export const currentWindowIntent = () => invoke<WindowIntent | null>("current_window_intent");
export const openLocalPass = () => invoke<void>("open_local_pass");

export const loadHistory = (pair: string, jobKey?: string, refreshSince = 0) => invoke<HistoryData>("baton_history", { pair, language, summarize: Boolean(jobKey), refreshSince, jobKey });
export const copyText = (text: string, fallbackStatus?: string) => invoke<void>("copy_text", { text, fallbackStatus });
export const openExternalUrl = (url: string, background = false) =>
  invoke<void>("open_external_url", { url, background });
export const revealInFinder = (path: string) => invoke<void>("reveal_in_finder", { path });
export const openSession = (provider: Provider, id: string, title: string) =>
  invoke<boolean>("open_session", { provider, id, title });

import type { DraftResult, Source } from "../../../shared/transfer-types";
import type { SavedFormDraft } from "../../../shared/form-draft";

function transfer<T>(operation: string, target: string, id?: string, payload?: unknown, windowRevision?: number) {
  return invoke<T>("transfer_command", { operation, target, id, input: JSON.stringify(payload), windowRevision });
}
export const dismissDiagnostic = (provider: Provider, report: NonNullable<ProviderInventory["diagnostics"]>[number]) =>
  transfer<{ dismissed: boolean }>("dismiss-diagnostic", provider, undefined, report);
export type LoadedForm = { source: Source; draft: SavedFormDraft | null };
export const loadForm = (provider: Provider, id: string, confirmed: Provider[], listed: boolean, primary: (form: LoadedForm) => void) => {
  const requestId = crypto.randomUUID();
  let started = false;
  let canceled = false;
  const cancel = () => void invoke("cancel_transfer_form", { requestId }).catch(() => {});
  const onUpdate = new Channel<{ kind: "started" } | { kind: "primary"; form: LoadedForm }>(update => {
    if (update.kind === "started") {
      started = true;
      if (canceled) cancel();
    } else if (!canceled) {
      primary(update.form);
    }
  });
  return {
    response: invoke<LoadedForm>("load_transfer_form", { requestId, provider, id, confirmed, listed, onUpdate }),
    cancel() {
      if (canceled) return;
      canceled = true;
      if (started) cancel();
    },
  };
};
export const saveForm = (source: Source, draft: SavedFormDraft, previous: string | null, moveFrom?: { provider: Provider; id: string; revision?: string }) =>
  transfer<void>("form-save", source.provider, source.id, { draft, previous, moveFrom });
export const clearForm = (source: Source, revision: string | null) =>
  transfer<void>("form-clear", source.provider, source.id, { revision });
export const pasteForm = (source: Source, revision: string, windowRevision: number, copyOnly = false) =>
  transfer<DraftResult>("form-paste", source.provider, source.id, { revision, copyOnly }, windowRevision);
export type TransferAction = "copy" | "mark" | "restore" | "discard" | "rewind" | "confirm" | "delete-transfer";
export const actOnTransfer = (action: TransferAction, token: string, windowRevision?: number) =>
  transfer<Partial<DraftResult> & { message?: string; sessionId?: string }>(action, token, undefined, undefined, windowRevision);
export const bindSlot = (pair: string, member: string, sessionId: string, confirm = true) =>
  transfer<{ pairId: string; memberId: string; sessionId: string; autoConfirmed?: boolean; manuallyConfirmed?: boolean; message?: string }>(
    "bind-slot", pair, sessionId, { member, confirm },
  );
export const archiveSession = (id: string, provider: string) =>
  invoke<"archived" | "alreadyArchived">("archive_session", { id, provider });


export const setAiEnabled = (api: Api, enabled: boolean) => invoke<void>("set_ai_enabled", {api, enabled});
type Api = "history" | "jev";
export const apiKeyStatus = (api: Api, settings = false) => invoke<{ enabled: boolean; directory: string; environment: boolean; stored: boolean; storedError: string | null }>("api_key_status", { api, settings });
export const changeApiKey = (api: Api, key: string | null) => invoke<void>("change_api_key", { api, key });

export type MobileSettingsAction = "status" | "enable" | "disable" | "rotate" | "retry" | "awake" | "sleep";
export interface MobileStatus {
  enabled: boolean;
  running?: boolean;
  error?: string | null;
  paired?: boolean;
  pin?: string;
  expires?: number;
  qr?: { size: number; path: string };
  url?: string;
  keepAwake?: boolean;
  push?: boolean;
}
export const mobileSettings = (action: MobileSettingsAction) => invoke<MobileStatus>("mobile_settings", { action });
