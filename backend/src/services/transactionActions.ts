// Writes to ledger entries. Each function is the one copy of an operation that has two callers -
// direct, and executed later by an approval - and each takes the session lock before reading the
// row it decides on (see db/ledgerLocks.ts for why that order matters).
import type { LedgerSession, LedgerTransaction, Prisma } from '@prisma/client';
import * as transactionsRepo from '../db/repositories/transactions.repository.js';
import * as membersRepo from '../db/repositories/members.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import { lockActiveSession, lockSession, transactionDigest } from '../db/ledgerLocks.js';
import { HttpError } from '../middleware/errorHandler.js';
import { StaleStateError } from './settlementActions.js';
import { formatDateOnly } from './validation.js';
import { currentRequestContext } from './requestContext.js';

type Tx = Prisma.TransactionClient;

export interface Actor {
  id: string;
  name: string;
}

export interface EntryFields {
  type: 'received' | 'expense';
  category: string;
  /// Exact Decimal(14,2) string.
  amount: string;
  date: Date;
  notes: string;
}

/// An entry can be changed freely for a little while after it is typed - a wrong digit noticed a
/// moment later is not a dispute. Past this window, another partner may already rely on the
/// figure as recorded, so changing or removing it needs their agreement.
export const EDIT_WINDOW_MS = 10 * 60 * 1000;

/// Who may change an entry once it exists: the partner who recorded it, or whose entry it is.
export function mayModify(txn: { ownerId: string; createdById: string }, userId: string): boolean {
  return txn.createdById === userId || txn.ownerId === userId;
}

export function withinFreeWindow(txn: { createdAt: Date }, now = Date.now()): boolean {
  return now - txn.createdAt.getTime() < EDIT_WINDOW_MS;
}

export function snapshotOf(txn: LedgerTransaction) {
  return {
    type: txn.type,
    category: txn.category,
    amount: txn.amount.toFixed(2),
    date: formatDateOnly(txn.date),
    notes: txn.notes,
    ownerId: txn.ownerId,
  };
}

function sessionClosed(): HttpError {
  return new HttpError(
    423,
    'This entry belongs to a settled session and can no longer be changed. Record a correction instead.',
    'SESSION_CLOSED',
  );
}

/// Locks the entry's session and re-reads the entry under that lock, so every check below is
/// made against state no other request can change until this transaction ends.
export async function lockEntry(
  tx: Tx,
  groupId: string,
  transactionId: string,
): Promise<{ txn: LedgerTransaction; session: LedgerSession }> {
  const unlocked = await transactionsRepo.findByIdAndGroup(transactionId, groupId, tx);
  if (!unlocked) throw new HttpError(404, 'Transaction not found');
  const session = await lockSession(tx, groupId, unlocked.sessionId);
  if (!session) throw new HttpError(404, 'Transaction not found');
  const txn = await transactionsRepo.findByIdAndGroup(transactionId, groupId, tx);
  if (!txn) throw new HttpError(404, 'Transaction not found');
  return { txn, session };
}

export async function createEntry(
  tx: Tx,
  input: EntryFields & {
    groupId: string;
    ownerId: string;
    ownerName: string;
    /// The session the client believed was open when the entry was made (always sent by current
    /// clients; essential for entries saved offline). Checked under the session lock.
    expectedSessionId?: string;
    /// Client-generated id of the entry. Unique per group in the database.
    clientTransactionId?: string;
  },
  actor: Actor,
): Promise<LedgerTransaction> {
  const session = await lockActiveSession(tx, input.groupId);
  // A device that saved this entry while the session looked open must not have it silently
  // re-filed into a different session: the settlement it was meant for may already be agreed.
  // The client is told, and the partner decides what to do with it.
  if (input.expectedSessionId && input.expectedSessionId !== session.id) {
    throw new HttpError(
      409,
      'The session this entry was saved for has been settled since. Review it, and add it to the current session if it still belongs there.',
      'SESSION_CHANGED',
    );
  }
  const context = currentRequestContext();
  const onBehalf = input.ownerId !== actor.id;
  const row = await transactionsRepo.create(
    {
      groupId: input.groupId,
      sessionId: session.id,
      ownerId: input.ownerId,
      createdById: actor.id,
      type: input.type,
      category: input.category,
      amount: input.amount,
      date: input.date,
      notes: input.notes,
      clientTransactionId: input.clientTransactionId ?? null,
      source: context?.source ?? 'online',
      operationId: context?.operationId ?? null,
    },
    tx,
  );
  await auditLogsRepo.create(
    {
      groupId: input.groupId,
      sessionId: session.id,
      userId: actor.id,
      userName: actor.name,
      action: onBehalf ? 'transaction.created_on_behalf' : 'transaction.created',
      entityId: row.id,
      details: {
        after: snapshotOf(row),
        ownerName: input.ownerName,
        ...(onBehalf ? { recordedBy: actor.name } : {}),
      },
    },
    tx,
  );
  return row;
}

export async function applyTransactionEdit(
  groupId: string,
  transactionId: string,
  edit: EntryFields,
  actor: Actor,
  tx: Tx,
  binding?: { digest: string },
  approvalId?: string,
): Promise<LedgerTransaction> {
  const { txn, session } = await lockEntry(tx, groupId, transactionId);
  if (session.status !== 'active') throw sessionClosed();
  if (txn.deletedAt) throw new HttpError(409, 'This record is in Deleted Records and cannot be edited', 'DELETED');
  if (binding && binding.digest !== (await transactionDigest(tx, txn.id))) {
    throw new StaleStateError('This entry changed after the edit was requested. Ask again.');
  }

  const row = await transactionsRepo.update(txn.id, { ...edit, updatedById: actor.id }, tx);
  await auditLogsRepo.create(
    {
      groupId,
      sessionId: txn.sessionId,
      userId: actor.id,
      userName: actor.name,
      action: 'transaction.updated',
      entityId: row.id,
      details: { before: snapshotOf(txn), after: snapshotOf(row), ...(approvalId ? { approvalId } : {}) },
    },
    tx,
  );
  return row;
}

export async function softDeleteEntry(
  groupId: string,
  transactionId: string,
  actor: Actor,
  tx: Tx,
  binding?: { digest: string },
  approvalId?: string,
): Promise<LedgerTransaction> {
  const { txn, session } = await lockEntry(tx, groupId, transactionId);
  if (session.status !== 'active') throw sessionClosed();
  if (txn.deletedAt) throw new HttpError(409, 'This record is already in Deleted Records', 'DELETED');
  if (binding && binding.digest !== (await transactionDigest(tx, txn.id))) {
    throw new StaleStateError('This entry changed after the deletion was requested. Ask again.');
  }

  const row = await transactionsRepo.softDelete(txn.id, actor.id, tx);
  await auditLogsRepo.create(
    {
      groupId,
      sessionId: txn.sessionId,
      userId: actor.id,
      userName: actor.name,
      action: 'transaction.deleted',
      entityId: txn.id,
      details: { before: snapshotOf(txn), ...(approvalId ? { approvalId } : {}) },
    },
    tx,
  );
  return row;
}

export interface CorrectionRequest {
  reason: string;
  /// The corrected entry. Omitted for a plain reversal (the original should not have existed).
  replacement?: EntryFields & { ownerId: string };
}

/// Checks that an entry is something that can be corrected at all, without writing anything.
export function assertCorrectable(original: LedgerTransaction, session: LedgerSession): void {
  if (session.status === 'active') {
    throw new HttpError(
      409,
      'This entry is in the open session - edit or delete it directly instead of correcting it.',
      'NOT_SETTLED',
    );
  }
  if (original.deletedAt) {
    throw new HttpError(409, 'This entry was deleted before the session was settled, so it counts for nothing.', 'DELETED');
  }
  if (original.reversalOfId) {
    throw new HttpError(409, 'A reversal cannot itself be reversed. Correct the original entry instead.', 'IS_REVERSAL');
  }
}

/// At most one live correction per original. Checked when the request is made - so a partner is
/// never asked to approve something that cannot apply - and again under lock when it is applied.
export async function assertNotAlreadyCorrected(tx: Tx, groupId: string, originalId: string): Promise<void> {
  const existing = await tx.ledgerTransaction.findFirst({
    where: { groupId, reversalOfId: originalId, deletedAt: null },
    select: { id: true },
  });
  if (existing) throw new HttpError(409, 'This entry has already been corrected.', 'ALREADY_CORRECTED');
}

/// Corrects an entry in a SETTLED session without touching it.
///
/// Writes, into the currently active session: a reversal (same owner, type, category, amount and
/// date as the original; it counts negatively) and, optionally, a replacement entry. The settled
/// session, its settlement and the original row are unchanged; the next settlement carries the
/// difference. Both new rows name the original and carry the reason.
export async function applyCorrection(
  groupId: string,
  originalId: string,
  request: CorrectionRequest,
  actor: Actor,
  tx: Tx,
  binding?: { digest: string },
  approvalId?: string,
): Promise<{ reversal: LedgerTransaction; replacement: LedgerTransaction | null }> {
  const active = await lockActiveSession(tx, groupId);

  const original = await transactionsRepo.findByIdAndGroup(originalId, groupId, tx);
  if (!original) throw new HttpError(404, 'Transaction not found');
  const originalSession = await tx.ledgerSession.findFirst({ where: { id: original.sessionId, groupId } });
  if (!originalSession) throw new HttpError(404, 'Transaction not found');
  assertCorrectable(original, originalSession);

  if (binding && binding.digest !== (await transactionDigest(tx, original.id))) {
    throw new StaleStateError('This entry changed after the correction was requested. Ask again.');
  }

  await assertNotAlreadyCorrected(tx, groupId, original.id);

  if (request.replacement && !(await membersRepo.findInGroup(groupId, request.replacement.ownerId, tx))) {
    throw new HttpError(400, 'That partner is not part of this partnership', 'INVALID_OWNER');
  }

  const reversal = await tx.ledgerTransaction.create({
    data: {
      groupId,
      sessionId: active.id,
      ownerId: original.ownerId,
      createdById: actor.id,
      type: original.type,
      category: original.category,
      amount: original.amount,
      date: original.date,
      notes: original.notes,
      reversalOfId: original.id,
      reason: request.reason,
    },
  });

  const replacement = request.replacement
    ? await tx.ledgerTransaction.create({
        data: {
          groupId,
          sessionId: active.id,
          ownerId: request.replacement.ownerId,
          createdById: actor.id,
          type: request.replacement.type,
          category: request.replacement.category,
          amount: request.replacement.amount,
          date: request.replacement.date,
          notes: request.replacement.notes,
          correctionOfId: original.id,
          reason: request.reason,
        },
      })
    : null;

  await auditLogsRepo.create(
    {
      groupId,
      sessionId: active.id,
      userId: actor.id,
      userName: actor.name,
      action: 'transaction.corrected',
      entityId: original.id,
      details: {
        reason: request.reason,
        original: { id: original.id, sessionId: original.sessionId, ...snapshotOf(original) },
        reversalId: reversal.id,
        replacement: replacement ? { id: replacement.id, ...snapshotOf(replacement) } : null,
        ...(approvalId ? { approvalId } : {}),
      },
    },
    tx,
  );

  return { reversal, replacement };
}
