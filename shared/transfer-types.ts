import type { Provider, TransferScope } from "./history-types";
export type { Provider, TransferScope };
export type RouteKind = "linked" | "return" | "new" | "recent";
export type RouteTarget =
  | { k: "member"; p: string; pr: Provider; m: string }
  | { k: "new"; p: string; pr: Provider }
  | { k: "recent" | "join"; p: string; pr: Provider; s: string }
  | { k: "return"; p: string; pr: Provider; m: string; slot: string };
export type ParticipantInfo = {
  memberId: string;
  provider: Provider;
  sessionId: string | null;
  ordinal: number;
  label?: string;
  shortLabel: string;
  pending?: boolean;
};
export type ScopePreview = {
  turns: number;
  speaker: string;
  snippet: string;
};
export type RoutePreview =
  | { dependsOnTransfer: true }
  | { dependsOnTransfer?: false; since: ScopePreview; latest: ScopePreview };
export type RouteOption = {
  sessionId?: string | null;
  memberId?: string | null;
  ordinal?: number;
  pending?: boolean;
  draftNote?: string;
  draftScope?: TransferScope;
  joinGroupNumber?: number;
  slotId?: string | null;
  value: string;
  provider: Provider;
  title: string;
  label: string;
  kind?: RouteKind;
  preview?: RoutePreview;
  checkingWorkspace?: boolean;
};
export type Source = {
  readAt?: number;
  verifiedRoutes?: string[];
  recentPreviews?: Partial<Record<Provider, RoutePreview>>;
  provider: Provider;
  id: string;
  title: string;
  options: RouteOption[];
  defaultProvider: Provider | "";
  defaults: Partial<Record<Provider, string>>;
  pairId?: string | null;
  sourceMemberId?: string | null;
  members?: Partial<Record<Provider, string>>;
  participants?: ParticipantInfo[];
  newChatNotice?: string | null;
  confirmedTokens?: string[];
};
export type DraftResult = {
  provider?: Provider;
  memberId?: string;
  recipientLabel?: string;
  status: string;
  detail?: string;
  diagnostic?: string;
  newChatFallback?: boolean;
  preserveClipboard?: boolean;
  body?: string;
  token?: string;
  pairId?: string;
  confirmed?: boolean;
  draft?: {
    provider: Provider | "";
    routes: Partial<Record<Provider, string>>;
    note: string;
    scope: string;
    pendingToken?: string;
    revision: string;
  };
};
