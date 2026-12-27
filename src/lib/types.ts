// The JSON contract, exactly as backend/src/services/serializers.ts produces it.

export type TxnType = 'received' | 'expense';

export interface Me {
  user: {
    id: string;
    name: string;
    phone: string;
    initials: string;
    partnerCode: string;
    groupId: string;
    /// Partnership accounts only. An individual account is never told its group's code.
    groupCode?: string;
    displayGroupCode?: string;
  };
  group: {
    id: string;
    /// Partnership accounts only (see user.groupCode).
    code?: string;
    displayCode?: string;
    name: string;
    frozen: boolean;
    createdAt: string;
  };
  role: string;
  /// Which product this account is: a shared partnership, or one person's private records.
  /// Decided by the server from the account's workspace type, which never changes (see
  /// workspaceTypeOf in backend/src/services/serializers.ts) - never by the URL. It is what the
  /// whole navigation is routed off, and the server enforces the same boundary on every route.
  mode: 'partnership' | 'individual';
  partners: Partner[];
  session: SessionInfo;
}

export interface Partner {
  userId: string;
  name: string;
  phone: string;
  initials: string;
  partnerCode: string;
  role: string;
  joinedAt: string;
}

export interface SessionInfo {
  id: string;
  seq: number;
  status: string;
  version?: number;
  startedAt: string;
  closedAt: string | null;
}

export interface Transaction {
  id: string;
  sessionId: string;
  ownerId: string;
  ownerName: string;
  ownerInitials: string;
  type: TxnType;
  category: string;
  /// For display. `amountExact` is the exact two-decimal string.
  amount: number;
  amountExact: string;
  date: string;
  notes: string;
  createdById: string;
  createdByName: string;
  /// One partner recorded this for the other.
  recordedOnBehalf: boolean;
  /// Correction lineage: a reversal cancels `reversalOfId` (it counts negatively); a correction
  /// replaces `correctionOfId`. Both carry the reason given.
  reversalOfId: string | null;
  correctionOfId: string | null;
  isReversal: boolean;
  reason: string | null;
  createdAt: string;
  updatedAt: string;
  deletedById: string | null;
  deletedByName: string | null;
  deletedAt: string | null;
}

export interface DeletedRecord extends Transaction {
  sessionSeq: number | null;
  sessionLabel: string;
  inSettledSession: boolean;
  canPermanentlyDelete: boolean;
  status: string;
}

export interface PartnerTotals {
  userId: string;
  name: string;
  initials: string;
  received: number;
  expense: number;
  net: number;
  shareBalance: number;
}

export interface SettlementView {
  partners: PartnerTotals[];
  totalReceived: number;
  totalExpense: number;
  totalProfit: number;
  sharePerPartner: number;
  from: { userId: string; name: string } | null;
  to: { userId: string; name: string } | null;
  amount: number;
  amountExact?: string;
  /// 0 or 1: the paise an odd difference leaves between the partners after the transfer.
  roundingResidualPaise?: number;
}

/// The server's who-pays-whom for a partnership, already phrased for the signed-in reader.
export interface PartnershipVerdict {
  status: 'payment_due' | 'settled';
  payer: { userId: string; name: string } | null;
  payee: { userId: string; name: string } | null;
  amountExact: string;
  summary: string;
}

export type IndividualEntryKind = 'expense' | 'payment_made' | 'incoming' | 'payment_received';

export interface IndividualVerdict {
  status: 'person_owes_you' | 'you_owe_person' | 'settled';
  payer: 'person' | 'you' | null;
  payee: 'person' | 'you' | null;
  amount: string;
  summary: string;
}

/// A private record about someone without a Ledger+ account. Figures are server-confirmed.
export interface IndividualRecord {
  id: string;
  ledgerId: string;
  ledgerType: 'individual';
  displayName: string;
  phone: string | null;
  notes: string;
  archived: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /// Positive: they owe you. Negative: you owe them. Scoped to the OPEN session: closing one
  /// freezes its result and the next begins at zero.
  outstanding: string;
  verdict: IndividualVerdict;
  totals: Record<IndividualEntryKind, string>;
  /// The open session these figures belong to. Stamped onto entries saved on this device, so
  /// one saved for a session that has since closed is refused rather than re-filed into the new
  /// one. Null only on a record whose session could not be read.
  session: { id: string; seq: number; startedAt: string } | null;
}

/// One period of an individual record. `outstanding` and `result` are live figures while it is
/// open and the frozen ones once it is closed - in both cases, what this period comes to.
export interface IndividualSessionView {
  id: string;
  seq: number;
  status: 'active' | 'closed';
  startedAt: string;
  closedAt: string | null;
  /// 'settled': the balance was paid. 'written_off': it will not be, and the owner said why.
  /// 'new_session': the period came to exactly zero.
  closeReason: 'settled' | 'written_off' | 'new_session' | null;
  settled: boolean;
  outstanding: string | null;
  result: string | null;
  entryCount: number | null;
  /// How a balance was closed. Null for a period that came to zero, and for older sessions.
  closingEvent?: ClosingEvent | null;
}

export type SettlementMethod = 'cash' | 'upi' | 'bank_transfer' | 'cheque' | 'other';

export interface ClosingEvent {
  id: string;
  kind: 'settled' | 'written_off';
  /// Always positive; `direction` says who owed whom.
  amount: string;
  direction: 'person_to_owner' | 'owner_to_person';
  method: SettlementMethod | null;
  reference: string;
  note: string;
  reason: string | null;
  createdAt: string;
}

/// The individual dashboard's figures, all of them computed by the server over the signed-in
/// owner's own records. Amounts are exact decimal strings, as everywhere else.
export interface IndividualSummary {
  totals: {
    /// Sum of every positive outstanding balance.
    owedToYou: string;
    /// Sum of the absolute value of every negative one.
    youOwe: string;
    /// owedToYou - youOwe. Positive means more is owed to you than by you.
    net: string;
  };
  counts: { people: number; owingYou: number; youOwe: number; settled: number };
  topOwingYou: Array<{ personId: string; displayName: string; amount: string }>;
  topYouOwe: Array<{ personId: string; displayName: string; amount: string }>;
}

export interface SessionHistory {
  /// The open period, with the count and fingerprint of exactly the entries a close would
  /// freeze. Both are sent back on a confirmed settle or close, which refuses if they moved.
  current: (IndividualSessionView & {
    entryCount: number;
    digest: string;
    outstanding: string;
    verdict: IndividualVerdict;
    totals: Record<IndividualEntryKind, string>;
  }) | null;
  past: IndividualSessionView[];
}

export interface IndividualEntry {
  id: string;
  ledgerId: string;
  /// The period this entry belongs to. Entries of a closed period can no longer be changed.
  sessionId: string;
  kind: IndividualEntryKind;
  label: string;
  effect: 1 | -1;
  amount: number;
  amountExact: string;
  date: string;
  notes: string;
  category: string;
  createdAt: string;
  clientCreatedAt: string | null;
  source: 'online' | 'offline-sync';
  operationId: string | null;
  replacesEntryId: string | null;
  voided: boolean;
  voidedAt: string | null;
  voidReason: string | null;
}

export interface Overview extends SettlementView {
  verdict?: PartnershipVerdict;
  session: SessionInfo;
  transactionCount: number;
  /// Present on the settlement preview: identifies exactly the state a close would settle.
  transactionDigest?: string;
}

export interface SettlementSummary {
  partners: Array<{
    userId: string;
    name: string;
    received: number;
    expense: number;
    net: number;
    shareBalance: number;
  }>;
  transactions: Transaction[];
  transactionCount: number;
  groupCode: string;
  closedByName: string;
}

export interface Settlement {
  id: string;
  sessionId: string;
  seq: number;
  label: string;
  startedAt: string;
  closedAt: string;
  totalReceived: number;
  totalExpense: number;
  totalProfit: number;
  sharePerPartner: number;
  fromUserId: string | null;
  fromUserName: string;
  toUserId: string | null;
  toUserName: string;
  amount: number;
  summary: SettlementSummary;
  /// Whether the money actually moved, as opposed to merely having been calculated.
  paid: boolean;
  paidAt: string | null;
  paidById: string | null;
  amended: boolean;
  amendmentCount: number;
  amendedAt: string | null;
  originalAmount: number | null;
  amountExact: string;
  /// Incremented on every change to the settlement; payment and amendment requests bind to it.
  version: number;
  transactionDigest: string | null;
  createdAt: string;
}

/// A superseded version of a settlement, kept whole when it was amended.
export interface SettlementRevision {
  version: number;
  totalReceived: number;
  totalExpense: number;
  totalProfit: number;
  amount: number;
  amountExact: string;
  fromUserName: string;
  toUserName: string;
  transactionDigest: string | null;
  reason: string;
  supersededById: string;
  supersededAt: string;
}

/// One side of an edit_transaction approval's payload - what an entry looked like before, or
/// what it is being changed to.
export interface EditSnapshot {
  type: TxnType;
  category: string;
  amount: string;
  date: string;
  notes: string;
}

export type ApprovalKind =
  | 'close_session'
  | 'amend_settlement'
  | 'mark_paid'
  | 'unmark_paid'
  | 'edit_transaction'
  | 'delete_transaction'
  | 'correct_transaction';

/// A change waiting on the other partner. Each is bound on the server to the exact state it was
/// requested against; if that state moves first, approving it is refused as stale.
export interface PendingApproval {
  id: string;
  kind: ApprovalKind;
  status: string;
  requestedById: string;
  requestedByName: string;
  requestedAt: string;
  settlementId: string | null;
  sessionId: string | null;
  transactionId: string | null;
  reason: string | null;
  payload: {
    sessionSeq?: number;
    transactionCount?: number;
    settlementLabel?: string;
    settledSessionSeq?: number;
    fromUserName?: string;
    toUserName?: string;
    totalProfit?: string;
    type?: TxnType;
    category?: string;
    amount?: string;
    date?: string;
    notes?: string;
    ownerId?: string;
    reason?: string;
    proposed?: EditSnapshot;
    original?: EditSnapshot;
    replacement?: EditSnapshot | null;
  };
  /// Resolved server-side, so the UI never has to work out whether to offer
  /// Approve/Reject or Withdraw.
  isMine: boolean;
}

export interface ReportView {
  mode: 'monthly' | 'yearly';
  period: string;
  label: string;
  received: number;
  expense: number;
  profit: number;
  transactionCount: number;
  byCategory: Array<{ category: string; amount: number }>;
  perPartner: PartnerTotals[];
}

/// What GET /individual/export returns: private records and nothing else. There is no group,
/// no partner and no settlement in here, because none of those are read to build it.
export interface IndividualExportBundle {
  owner: { name: string; phone: string };
  scope: { personId: string | null; from: string | null; to: string | null; allHistory: boolean };
  records: Array<
    IndividualRecord & {
      entries: IndividualEntry[];
      sessions: IndividualSessionView[];
    }
  >;
  generatedAt: string;
}

export interface ExportBundle {
  group: Me['group'];
  partners: Partner[];
  currentSession: SessionInfo;
  current: SettlementView;
  sessions: SessionInfo[];
  settlements: Settlement[];
  transactions: Array<Transaction & { sessionSeq: number | null }>;
  generatedAt: string;
}
