// Bridges Prisma rows to the JSON shape the frontend consumes: Decimal becomes a plain number of
// rupees for display, Date becomes ISO-8601, and internal columns the UI has no business knowing
// about (passwordHash above all) never leave this file.
//
// Every money field keeps its historical numeric shape for compatibility and, where a client may
// need the exact value, gains an `...Exact` decimal string beside it. Numbers are derived from
// exact paise, so they are the nearest double to a two-decimal value and render exactly.
import type {
  Group,
  LedgerApproval,
  LedgerMember,
  LedgerSession,
  LedgerSettlement,
  LedgerSettlementRevision,
  LedgerTransaction,
  User,
  Prisma,
} from '@prisma/client';
import { formatGroupCode, initialsOf } from './codes.js';
import {
  paiseToDecimalString,
  toPaise,
  toRupees,
  type PartnerTotals,
  type SettlementComputation,
} from './money.js';
import { formatDateOnly } from './validation.js';
import { describePartnershipVerdict } from '../domain/ledgerDomain.js';
import { HttpError } from '../middleware/errorHandler.js';

function dec(value: Prisma.Decimal): number {
  return toRupees(toPaise(value));
}

function exact(value: Prisma.Decimal): string {
  return paiseToDecimalString(toPaise(value));
}

export type LedgerMode = 'partnership' | 'individual';

/// Which product this account is, and the ONLY place that decides it: the workspace type recorded
/// when the account was created (0011), which never changes.
///
/// It used to be inferred - 'individual' on the membership, overridden to 'partnership' once a
/// second member existed. Since anyone holding the 4-digit group code could become that second
/// member, a stranger could turn somebody's private records account into a "partnership" with
/// themselves in it. The type is now a fact, not a deduction, and an individual workspace cannot
/// gain a member at all. A group with no workspace fails closed.
export function workspaceTypeOf(group: { workspace?: { type: string } | null }): LedgerMode {
  const type = group.workspace?.type;
  if (type === 'partnership' || type === 'individual') return type;
  throw new HttpError(403, 'This account is not set up for Ledger+.', 'NO_WORKSPACE');
}

/// An individual account's group is an implementation detail of sign-in. Its code, name and
/// membership are never part of what the client is told.
export function serializeGroup(group: Group, type: LedgerMode) {
  return {
    id: group.id,
    ...(type === 'partnership' ? { code: group.code, displayCode: formatGroupCode(group.code) } : {}),
    name: group.name,
    frozen: group.frozen,
    createdAt: group.createdAt.toISOString(),
  };
}

export function serializePartner(member: LedgerMember & { user: User }) {
  return {
    userId: member.userId,
    name: member.user.name,
    phone: member.user.phone,
    initials: initialsOf(member.user.name),
    partnerCode: member.user.userCode ?? '',
    role: member.role,
    joinedAt: member.joinedAt.toISOString(),
  };
}

export function serializeUser(user: User, group: Group, type: LedgerMode) {
  return {
    id: user.id,
    name: user.name,
    phone: user.phone,
    initials: initialsOf(user.name),
    partnerCode: user.userCode ?? '',
    groupId: user.groupId,
    ...(type === 'partnership' ? { groupCode: group.code, displayGroupCode: formatGroupCode(group.code) } : {}),
  };
}

export function serializeSession(session: LedgerSession) {
  return {
    id: session.id,
    seq: session.seq,
    status: session.status,
    version: session.version,
    startedAt: session.startedAt.toISOString(),
    closedAt: session.closedAt ? session.closedAt.toISOString() : null,
  };
}

/// `ownerName` is denormalized in at read time rather than stored on the row: the ledger card
/// needs a name, but the transaction's source of truth is the ownerId.
export function serializeTransaction(txn: LedgerTransaction, names: Map<string, string>) {
  return {
    id: txn.id,
    sessionId: txn.sessionId,
    ownerId: txn.ownerId,
    ownerName: names.get(txn.ownerId) ?? 'Former partner',
    ownerInitials: initialsOf(names.get(txn.ownerId) ?? '?'),
    type: txn.type as 'received' | 'expense',
    category: txn.category,
    amount: dec(txn.amount),
    amountExact: exact(txn.amount),
    date: formatDateOnly(txn.date),
    notes: txn.notes,
    createdById: txn.createdById,
    createdByName: names.get(txn.createdById) ?? 'Former partner',
    /// True when one partner recorded this for the other.
    recordedOnBehalf: txn.createdById !== txn.ownerId,
    /// Correction lineage. A reversal counts negatively in every total.
    reversalOfId: txn.reversalOfId,
    correctionOfId: txn.correctionOfId,
    isReversal: txn.reversalOfId !== null,
    reason: txn.reason,
    clientTransactionId: txn.clientTransactionId,
    /// 'online' | 'offline-sync'
    source: txn.source,
    createdAt: txn.createdAt.toISOString(),
    updatedAt: txn.updatedAt.toISOString(),
    deletedById: txn.deletedById,
    deletedByName: txn.deletedById ? names.get(txn.deletedById) ?? 'Former partner' : null,
    deletedAt: txn.deletedAt ? txn.deletedAt.toISOString() : null,
  };
}

export function serializePartnerTotals(totals: PartnerTotals) {
  return {
    userId: totals.userId,
    name: totals.name,
    initials: initialsOf(totals.name),
    received: toRupees(totals.received),
    expense: toRupees(totals.expense),
    net: toRupees(totals.net),
    shareBalance: toRupees(totals.shareBalance),
  };
}

/// `viewerUserId` phrases the verdict for whoever is reading ("You pay Rahul ₹1,250"). The
/// payer, payee and amount are the settlement engine's; nothing is recomputed here.
export function serializeSettlementComputation(result: SettlementComputation, viewerUserId: string | null = null) {
  return {
    verdict: {
      status: result.from && result.to && result.amount > 0n ? ('payment_due' as const) : ('settled' as const),
      payer: result.from,
      payee: result.to,
      amountExact: paiseToDecimalString(result.amount),
      summary: describePartnershipVerdict({ payer: result.from, payee: result.to, amountPaise: result.amount }, viewerUserId),
    },
    partners: result.partners.map(serializePartnerTotals),
    totalReceived: toRupees(result.totalReceived),
    totalExpense: toRupees(result.totalExpense),
    totalProfit: toRupees(result.totalProfit),
    sharePerPartner: toRupees(result.sharePerPartner),
    from: result.from,
    to: result.to,
    amount: toRupees(result.amount),
    amountExact: paiseToDecimalString(result.amount),
    roundingResidualPaise: Number(result.roundingResidual),
  };
}

export function serializeSettlement(settlement: LedgerSettlement) {
  return {
    id: settlement.id,
    sessionId: settlement.sessionId,
    seq: settlement.seq,
    /// "Settlement #001"
    label: `Settlement #${String(settlement.seq).padStart(3, '0')}`,
    startedAt: settlement.startedAt.toISOString(),
    closedAt: settlement.closedAt.toISOString(),
    totalReceived: dec(settlement.totalReceived),
    totalExpense: dec(settlement.totalExpense),
    totalProfit: dec(settlement.totalProfit),
    sharePerPartner: dec(settlement.sharePerPartner),
    fromUserId: settlement.fromUserId,
    fromUserName: settlement.fromUserName,
    toUserId: settlement.toUserId,
    toUserName: settlement.toUserName,
    amount: dec(settlement.amount),
    amountExact: exact(settlement.amount),
    summary: settlement.summary,
    /// Whether the money actually moved, as opposed to merely having been calculated.
    paid: settlement.paidAt !== null,
    paidAt: settlement.paidAt ? settlement.paidAt.toISOString() : null,
    paidById: settlement.paidById,
    amended: settlement.amendmentCount > 0,
    amendmentCount: settlement.amendmentCount,
    amendedAt: settlement.amendedAt ? settlement.amendedAt.toISOString() : null,
    originalAmount: settlement.originalAmount === null ? null : dec(settlement.originalAmount),
    version: settlement.version,
    transactionDigest: settlement.transactionDigest,
    sessionVersion: settlement.sessionVersion,
    createdAt: settlement.createdAt.toISOString(),
  };
}

export function serializeRevision(revision: LedgerSettlementRevision) {
  return {
    version: revision.version,
    totalReceived: dec(revision.totalReceived),
    totalExpense: dec(revision.totalExpense),
    totalProfit: dec(revision.totalProfit),
    amount: dec(revision.amount),
    amountExact: exact(revision.amount),
    fromUserName: revision.fromUserName,
    toUserName: revision.toUserName,
    transactionDigest: revision.transactionDigest,
    reason: revision.reason,
    supersededById: revision.supersededById,
    supersededAt: revision.supersededAt.toISOString(),
    summary: revision.summary,
  };
}

/// A change waiting on the other partner. `isMine` is resolved server-side so the UI never
/// has to work out whether to offer Approve/Reject or Withdraw.
export function serializeApproval(approval: LedgerApproval, names: Map<string, string>, viewerId: string) {
  return {
    id: approval.id,
    kind: approval.kind as
      | 'close_session'
      | 'amend_settlement'
      | 'mark_paid'
      | 'unmark_paid'
      | 'edit_transaction'
      | 'delete_transaction'
      | 'correct_transaction',
    status: approval.status,
    requestedById: approval.requestedById,
    requestedByName: names.get(approval.requestedById) ?? 'Former partner',
    requestedAt: approval.requestedAt.toISOString(),
    settlementId: approval.settlementId,
    sessionId: approval.sessionId,
    transactionId: approval.transactionId,
    boundVersion: approval.boundVersion,
    boundDigest: approval.boundDigest,
    reason: approval.reason,
    payload: approval.payload,
    isMine: approval.requestedById === viewerId,
  };
}
