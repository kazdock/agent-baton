export type Provider = string;
export type TransferScope = "since" | "latest" | "ref";
export type ReceiptStatus = "pending" | "confirmed" | "dismissed";

export type ParticipantLane = {
  memberId: string;
  provider: Provider;
  sessionId: string | null;
  ordinal: number;
  label?: string;
  shortLabel: string;
  title?: string | null;
  pending?: boolean;
};

export type Transfer = {
  token: string;
  sender: Provider;
  recipient: Provider;
  senderId?: string;
  senderIds?: string[];
  recipientId?: string;
  senderLabel?: string;
  recipientLabel?: string;
  note: string;
  scope: TransferScope | null;
  pasted: boolean;
  confirmed: boolean;
  receiptStatus?: ReceiptStatus;
  rewind: boolean;
};

export type Exchange = { user: string; agent: string };

export type ActivityEvent = {
  id: string;
  kind: "activity";
  provider: Provider;
  memberId?: string;
  memberLabel?: string;
  overview?: Exchange;
  exchanges?: Exchange[];
  phase: "before_send" | "pending";
  turns: number;
  waitingReply: boolean;
  excerpt: string;
  fallback: string;
  summary: string | null;
  staleSummary?: string | null;
};

export type TransferEvent = {
  id: string;
  kind: "transfer";
  requestSummary?: string;
  seq: number;
  token: string;
  sender: Provider;
  recipient: Provider;
  senderId?: string;
  senderIds?: string[];
  recipientId?: string;
  senderLabel?: string;
  recipientLabel?: string;
  note: string;
  scope: TransferScope | null;
  pasted: boolean;
  confirmed: boolean;
  receiptStatus?: ReceiptStatus;
  receiptDetail?: string | null;
  excerpt: string;
  fallback: string;
  summary: string | null;
};

export type HistoryEvent = ActivityEvent | TransferEvent;

export type HistoryData = {
  id: string;
  title: string;
  provider?: Provider | null;
  status: string;
  sessions?: Partial<Record<Provider, string>>;
  participants: Provider[];
  participantLanes?: ParticipantLane[];
  transfers: Transfer[];
  events: HistoryEvent[];
  summaryEnabled?: boolean;
  needsSummary?: boolean;
  summaryJobs?: { key: string; eventId: string }[];
  summaryError?: string | null;
  notices?: string[];
};
