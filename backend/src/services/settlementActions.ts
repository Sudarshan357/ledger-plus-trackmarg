// The operations that change what a partnership has agreed its money is: closing the live
// session, amending a settled one, and confirming or withdrawing a payment.
//
// Each has two callers - performed directly (a single-partner group, where there is nobody to
// ask) or performed later by the approval that carried it - so there is exactly one copy. Each
// takes an optional BINDING: the state the approval was made against. If the state has moved,
// the operation refuses with StaleStateError rather than doing something nobody agreed to.
import { Prisma } from '@prisma/client';
import type { LedgerSettlement, LedgerSession } from '@prisma/client';
import * as settlementsRepo from '../db/repositories/settlements.repository.js';
import * as transactionsRepo from '../db/repositories/transactions.repository.js';
import * as ledgerSessionsRepo from '../db/repositories/ledgerSessions.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import {
  lockActiveSession,
  lockSession,
  lockSettlement,
  sessionDigest,
  setWriteMode,
} from '../db/ledgerLocks.js';
import { loadPartners } from './ledgerQueries.js';
import {
  computeSettlement,
  isStorable,
  paiseToDecimalString,
  toRupees,
  type SettlementComputation,
} from './money.js';
import { serializeTransaction } from './serializers.js';
import { formatDateOnly } from './validation.js';
import { HttpError } from '../middleware/errorHandler.js';

type Tx = Prisma.TransactionClient;

export interface Actor {
  id: string;
  name: string;
}

export interface AmendEntry {
  type: 'received' | 'expense';
  category: string;
  /// Exact Decimal(14,2) string.
  amount: string;
  date: Date;
  notes: string;
  ownerId: string;
}

/// The financial state has changed since the approval was requested.
export class StaleStateError extends HttpError {
  constructor(message = 'Something changed after this request was made, so it no longer describes the current figures. Ask again.') {
    super(409, message, 'APPROVAL_STALE');
  }
}

/// The figures a close would freeze, captured when the request is made and shown to the approver.
export interface CloseCapture {
  session: LedgerSession;
  digest: string;
  computation: SettlementComputation;
  transactionCount: number;
}

async function buildSummary(groupId: string, session: LedgerSession, groupCode: string, closedByName: string, tx: Tx) {
  const { partners, names } = await loadPartners(groupId, tx);
  const rows = await transactionsRepo.listLive(groupId, session.id, tx);
  const computation = computeSettlement(partners, rows);

  for (const figure of [computation.totalReceived, computation.totalExpense, computation.totalProfit, computation.amount]) {
    if (!isStorable(figure)) {
      throw new HttpError(422, 'These totals exceed what a settlement can record.', 'SETTLEMENT_OVERFLOW');
    }
  }

  return {
    computation,
    rows,
    summary: {
      partners: computation.partners.map((partner) => ({
        userId: partner.userId,
        name: partner.name,
        received: toRupees(partner.received),
        expense: toRupees(partner.expense),
        net: toRupees(partner.net),
        shareBalance: toRupees(partner.shareBalance),
      })),
      transactions: rows.map((row) => serializeTransaction(row, names)),
      transactionCount: rows.length,
      roundingResidualPaise: Number(computation.roundingResidual),
      groupCode,
      closedByName,
    },
  };
}

function figures(computation: SettlementComputation) {
  return {
    totalReceived: paiseToDecimalString(computation.totalReceived),
    totalExpense: paiseToDecimalString(computation.totalExpense),
    totalProfit: paiseToDecimalString(computation.totalProfit),
    sharePerPartner: paiseToDecimalString(computation.sharePerPartner),
    fromUserId: computation.from?.userId ?? null,
    fromUserName: computation.from?.name ?? '',
    toUserId: computation.to?.userId ?? null,
    toUserName: computation.to?.name ?? '',
    amount: paiseToDecimalString(computation.amount),
  };
}

/// Locks the active session and captures what closing it now would settle.
export async function captureActiveSession(groupId: string, tx: Tx): Promise<CloseCapture> {
  const session = await lockActiveSession(tx, groupId);
  const { partners } = await loadPartners(groupId, tx);
  const rows = await transactionsRepo.listLive(groupId, session.id, tx);
  return {
    session,
    digest: await sessionDigest(tx, session.id),
    computation: computeSettlement(partners, rows),
    transactionCount: rows.length,
  };
}

/// Closes the live session, freezes its settlement, and opens the next one at zero.
///
/// The session row lock is taken first. From that moment no entry can be written to the session
/// (the database trigger needs the same lock), so the rows read, the digest and the figures all
/// describe one fixed state - and that state is what is stored.
export async function closeActiveSession(
  groupId: string,
  groupCode: string,
  actor: Actor,
  tx: Tx,
  binding?: { sessionId: string; digest: string },
): Promise<{ settlement: LedgerSettlement; next: LedgerSession }> {
  const active = await lockActiveSession(tx, groupId);
  const digest = await sessionDigest(tx, active.id);
  if (binding && (binding.sessionId !== active.id || binding.digest !== digest)) {
    throw new StaleStateError(
      'The entries in this session changed after the request to close it was made. Ask again so your partner approves the current figures.',
    );
  }

  const { computation, rows, summary } = await buildSummary(groupId, active, groupCode, actor.name, tx);
  if (rows.length === 0) {
    throw new HttpError(400, 'There is nothing to settle yet - add some entries first.', 'NOTHING_TO_SETTLE');
  }

  const closedAt = new Date();
  const stamped = figures(computation);
  const settlement = await settlementsRepo.create(
    {
      groupId,
      sessionId: active.id,
      seq: active.seq,
      startedAt: active.startedAt,
      closedAt,
      ...stamped,
      originalAmount: stamped.amount,
      summary: summary as unknown as Prisma.InputJsonValue,
      transactionDigest: digest,
      sessionVersion: active.version,
      createdById: actor.id,
    },
    tx,
  );

  await ledgerSessionsRepo.close(active.id, actor.id, closedAt, tx);
  const next = await ledgerSessionsRepo.create({ groupId, seq: active.seq + 1 }, tx);

  await auditLogsRepo.create(
    {
      groupId,
      sessionId: active.id,
      userId: actor.id,
      userName: actor.name,
      action: 'session.settled',
      entityId: settlement.id,
      details: {
        closedSessionSeq: active.seq,
        newSessionSeq: next.seq,
        sessionVersion: active.version,
        transactionDigest: digest,
        transactionCount: rows.length,
        amount: stamped.amount,
        from: computation.from?.name ?? null,
        to: computation.to?.name ?? null,
      },
    },
    tx,
  );

  return { settlement, next };
}

/// Records that the money actually changed hands.
export async function markSettlementPaid(
  groupId: string,
  settlementId: string,
  actor: Actor,
  tx: Tx,
  binding?: { version: number },
): Promise<LedgerSettlement> {
  const settlement = await lockSettlement(tx, groupId, settlementId);
  if (!settlement) throw new HttpError(404, 'Settlement not found');
  if (binding && binding.version !== settlement.version) throw new StaleStateError();
  if (settlement.paidAt) throw new HttpError(409, 'This settlement is already marked as paid.', 'ALREADY_PAID');
  if (settlement.amount.isZero()) {
    throw new HttpError(400, 'This settlement is already square - there is nothing to pay.', 'NOTHING_TO_PAY');
  }

  const updated = await settlementsRepo.setPaid(settlement.id, { paidAt: new Date(), paidById: actor.id }, tx);
  await auditLogsRepo.create(
    {
      groupId,
      sessionId: settlement.sessionId,
      userId: actor.id,
      userName: actor.name,
      action: 'settlement.marked_paid',
      entityId: settlement.id,
      details: {
        amount: settlement.amount.toFixed(2),
        from: settlement.fromUserName,
        to: settlement.toUserName,
        before: { paid: false, version: settlement.version },
        after: { paid: true, version: updated.version },
      },
    },
    tx,
  );
  return updated;
}

/// Withdraws a payment confirmation. A settlement's payment state is history both partners rely
/// on, so this is its own recorded transition with a reason - never a silent toggle.
export async function unmarkSettlementPaid(
  groupId: string,
  settlementId: string,
  actor: Actor,
  reason: string,
  tx: Tx,
  binding?: { version: number },
): Promise<LedgerSettlement> {
  const settlement = await lockSettlement(tx, groupId, settlementId);
  if (!settlement) throw new HttpError(404, 'Settlement not found');
  if (binding && binding.version !== settlement.version) throw new StaleStateError();
  if (!settlement.paidAt) throw new HttpError(409, 'This settlement is not marked as paid.', 'NOT_PAID');

  const updated = await settlementsRepo.setPaid(settlement.id, null, tx);
  await auditLogsRepo.create(
    {
      groupId,
      sessionId: settlement.sessionId,
      userId: actor.id,
      userName: actor.name,
      action: 'settlement.unmarked_paid',
      entityId: settlement.id,
      details: {
        reason,
        before: {
          paid: true,
          paidAt: settlement.paidAt.toISOString(),
          paidById: settlement.paidById,
          version: settlement.version,
        },
        after: { paid: false, version: updated.version },
      },
    },
    tx,
  );
  return updated;
}

/// Adds a forgotten entry to a settled, UNPAID session and restamps the settlement.
///
/// The superseded figures are preserved whole in LedgerSettlementRevision before anything is
/// rewritten (the database refuses the restamp otherwise), so every version either partner ever
/// agreed to can be reconstructed. A paid settlement is not amended: the payment was made against
/// its figures. A correction to a paid period goes into the current session instead.
export async function amendSettlement(
  groupId: string,
  groupCode: string,
  settlementId: string,
  entry: AmendEntry,
  actor: Actor,
  tx: Tx,
  binding?: { version: number },
): Promise<LedgerSettlement> {
  const settlement = await lockSettlement(tx, groupId, settlementId);
  if (!settlement) throw new HttpError(404, 'Settlement not found');
  if (binding && binding.version !== settlement.version) throw new StaleStateError();
  if (settlement.paidAt) {
    throw new HttpError(
      409,
      'This settlement is marked paid, so its figures cannot change. Record a correction in the current session instead.',
      'SETTLEMENT_PAID',
    );
  }

  const session = await lockSession(tx, groupId, settlement.sessionId);
  if (!session) throw new HttpError(404, 'The session behind this settlement is missing');

  await setWriteMode(tx, 'amend');
  const added = await transactionsRepo.create(
    {
      groupId,
      sessionId: session.id,
      ownerId: entry.ownerId,
      createdById: actor.id,
      type: entry.type,
      category: entry.category,
      amount: entry.amount,
      date: entry.date,
      notes: entry.notes,
    },
    tx,
  );

  const lockedSession = await tx.ledgerSession.findUniqueOrThrow({ where: { id: session.id } });
  const { computation, summary } = await buildSummary(groupId, lockedSession, groupCode, actor.name, tx);
  const digest = await sessionDigest(tx, session.id);

  await tx.ledgerSettlementRevision.create({
    data: {
      settlementId: settlement.id,
      groupId,
      version: settlement.version,
      totalReceived: settlement.totalReceived,
      totalExpense: settlement.totalExpense,
      totalProfit: settlement.totalProfit,
      sharePerPartner: settlement.sharePerPartner,
      fromUserId: settlement.fromUserId,
      fromUserName: settlement.fromUserName,
      toUserId: settlement.toUserId,
      toUserName: settlement.toUserName,
      amount: settlement.amount,
      summary: settlement.summary as Prisma.InputJsonValue,
      transactionDigest: settlement.transactionDigest,
      sessionVersion: settlement.sessionVersion,
      reason: `amendment: added entry ${added.id}`,
      supersededById: actor.id,
    },
  });

  const stamped = figures(computation);
  const updated = await settlementsRepo.restamp(
    settlement.id,
    {
      ...stamped,
      summary: summary as unknown as Prisma.InputJsonValue,
      transactionDigest: digest,
      sessionVersion: lockedSession.version,
      amendedAt: new Date(),
      amendmentCount: settlement.amendmentCount + 1,
      originalAmount: settlement.originalAmount ?? settlement.amount,
    },
    tx,
  );
  await setWriteMode(tx, '');

  await auditLogsRepo.create(
    {
      groupId,
      sessionId: session.id,
      userId: actor.id,
      userName: actor.name,
      action: 'settlement.amended',
      entityId: settlement.id,
      details: {
        added: {
          id: added.id,
          type: entry.type,
          category: entry.category,
          amount: entry.amount,
          date: formatDateOnly(entry.date),
          ownerId: entry.ownerId,
        },
        before: {
          version: settlement.version,
          totalProfit: settlement.totalProfit.toFixed(2),
          amount: settlement.amount.toFixed(2),
          from: settlement.fromUserName,
          to: settlement.toUserName,
          transactionDigest: settlement.transactionDigest,
        },
        after: {
          version: updated.version,
          totalProfit: stamped.totalProfit,
          amount: stamped.amount,
          from: stamped.fromUserName,
          to: stamped.toUserName,
          transactionDigest: digest,
        },
      },
    },
    tx,
  );

  return updated;
}
