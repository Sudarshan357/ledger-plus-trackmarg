import { Router } from 'express';
import * as transactionsRepo from '../db/repositories/transactions.repository.js';
import * as ledgerSessionsRepo from '../db/repositories/ledgerSessions.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import { lockEntry } from '../services/transactionActions.js';
import { serializeTransaction } from '../services/serializers.js';
import { loadPartners } from '../services/ledgerQueries.js';
import { runIdempotent, sendOutcome } from '../services/idempotency.js';
import { formatDateOnly } from '../services/validation.js';
import { HttpError } from '../middleware/errorHandler.js';
import { auth } from '../middleware/auth.js';
import { actorOf, broadcast } from '../services/sse.js';

export const deletedRouter = Router();

// The two-person rule, in one place:
//
//     A deletes  ->  only B can destroy it
//     B deletes  ->  only A can destroy it
//
// And one more: a record that belonged to a SETTLED session is never destroyed. Its settlement
// was agreed with that session's full history in view, and the history stays.
function canPermanentlyDelete(deletedById: string | null, viewerId: string): boolean {
  return deletedById !== null && deletedById !== viewerId;
}

// ── LIST ────────────────────────────────────────────────────────────────────
deletedRouter.get('/', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const [{ names }, rows, sessions] = await Promise.all([
      loadPartners(groupId),
      transactionsRepo.listDeleted(groupId),
      ledgerSessionsRepo.listByGroup(groupId),
    ]);
    const sessionById = new Map(sessions.map((s) => [s.id, s]));

    res.json({
      records: rows.map((row) => {
        const session = sessionById.get(row.sessionId);
        const settled = session?.status === 'closed';
        const destroyable = !settled && canPermanentlyDelete(row.deletedById, user.id);
        return {
          ...serializeTransaction(row, names),
          sessionSeq: session?.seq ?? null,
          sessionLabel: `Session #${String(session?.seq ?? 0).padStart(3, '0')}`,
          inSettledSession: settled,
          canPermanentlyDelete: destroyable,
          // Spelled out rather than inferred by the UI, so the reason a record is view-only is
          // always the server's answer.
          status: settled
            ? 'Kept permanently - this session has been settled'
            : row.deletedById === user.id
              ? 'Waiting for your partner to approve permanent deletion'
              : 'You can permanently delete this record',
        };
      }),
    });
  } catch (err) {
    next(err);
  }
});

// ── PERMANENT DELETE (stage two) ────────────────────────────────────────────
deletedRouter.delete('/:id', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);

    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'deleted.destroy', required: false },
      async (tx) => {
        const { txn, session } = await lockEntry(tx, groupId, req.params.id);
        if (!txn.deletedAt) {
          throw new HttpError(409, 'This record is still in the ledger. Delete it there first.', 'NOT_DELETED');
        }
        if (session.status !== 'active') {
          throw new HttpError(
            423,
            'This record belongs to a settled session, so it is kept permanently.',
            'SESSION_CLOSED',
          );
        }
        if (!canPermanentlyDelete(txn.deletedById, user.id)) {
          throw new HttpError(403, 'You deleted this record, so only your partner can permanently remove it.', 'FORBIDDEN');
        }

        const { names } = await loadPartners(groupId, tx);
        // Written BEFORE the row goes, with a full snapshot: once the delete lands this is the only
        // remaining trace that the money ever existed.
        await auditLogsRepo.create(
          {
            groupId,
            sessionId: txn.sessionId,
            userId: user.id,
            userName: user.name,
            action: 'transaction.permanently_deleted',
            entityId: txn.id,
            details: {
              originalTransactionId: txn.id,
              type: txn.type,
              category: txn.category,
              amount: txn.amount.toFixed(2),
              date: formatDateOnly(txn.date),
              notes: txn.notes,
              ownerId: txn.ownerId,
              ownerName: names.get(txn.ownerId) ?? 'Former partner',
              createdById: txn.createdById,
              createdAt: txn.createdAt.toISOString(),
              deletedById: txn.deletedById,
              deletedByName: txn.deletedById ? names.get(txn.deletedById) ?? 'Former partner' : null,
              deletedAt: txn.deletedAt.toISOString(),
              permanentlyDeletedById: user.id,
              permanentlyDeletedByName: user.name,
              permanentlyDeletedAt: new Date().toISOString(),
              reversalOfId: txn.reversalOfId,
              correctionOfId: txn.correctionOfId,
              reason: txn.reason,
              sessionId: txn.sessionId,
              groupId,
            },
          },
          tx,
        );
        await transactionsRepo.hardDelete(txn.id, tx);
        return { status: 200, body: { ok: true } };
      },
    );

    sendOutcome(res, outcome);
    if (!outcome.replayed) {
      broadcast(groupId, 'ledger-changed', { reason: 'permanently-deleted', id: req.params.id, actor: actorOf(req) });
    }
  } catch (err) {
    next(err);
  }
});
