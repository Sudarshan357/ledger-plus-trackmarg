import { Router } from 'express';
import type { Prisma } from '@prisma/client';
import * as transactionsRepo from '../db/repositories/transactions.repository.js';
import * as ledgerSessionsRepo from '../db/repositories/ledgerSessions.repository.js';
import * as membersRepo from '../db/repositories/members.repository.js';
import { transactionDigest } from '../db/ledgerLocks.js';
import { serializeSession, serializeTransaction, serializeSettlementComputation } from '../services/serializers.js';
import { loadActiveSnapshot, loadPartners } from '../services/ledgerQueries.js';
import {
  applyCorrection,
  applyTransactionEdit,
  assertCorrectable,
  assertNotAlreadyCorrected,
  createEntry,
  lockEntry,
  mayModify,
  snapshotOf,
  softDeleteEntry,
  withinFreeWindow,
  type EntryFields,
} from '../services/transactionActions.js';
import { createApprovalRequest } from '../services/approvalRequests.js';
import { runIdempotent, sendOutcome } from '../services/idempotency.js';
import {
  formatDateOnly,
  parseAmount,
  parseCategory,
  parseDate,
  parseNotes,
  parseOptionalId,
  parseReason,
  parseType,
} from '../services/validation.js';
import { HttpError } from '../middleware/errorHandler.js';
import { auth } from '../middleware/auth.js';
import { actorOf, broadcast } from '../services/sse.js';

export const transactionsRouter = Router();

type Tx = Prisma.TransactionClient;

/// Resolves whose entry this is. A partner may record on behalf of the other, but only for
/// someone who is actually a partner in THIS partnership. `createdById` is never negotiable: it
/// always comes from the verified token.
async function resolveOwner(
  tx: Tx,
  requested: string | undefined,
  self: { id: string; name: string },
  groupId: string,
): Promise<{ ownerId: string; ownerName: string }> {
  if (!requested || requested === self.id) return { ownerId: self.id, ownerName: self.name };
  const member = await membersRepo.findInGroup(groupId, requested, tx);
  if (!member) throw new HttpError(400, 'That partner is not part of this partnership', 'INVALID_OWNER');
  return { ownerId: member.userId, ownerName: member.user.name };
}

function parseEntry(body: Record<string, unknown>): EntryFields {
  const type = parseType(body.type);
  return {
    type,
    category: parseCategory(type, body.category),
    amount: parseAmount(body.amount).decimal,
    date: parseDate(body.date),
    notes: parseNotes(body.notes),
  };
}

function entryPayload(entry: EntryFields & { ownerId?: string }) {
  return { ...entry, date: formatDateOnly(entry.date) };
}

// ── LIST ────────────────────────────────────────────────────────────────────
// scope=session (default) is the current accounting session. scope=all spans every session and
// is paginated: ?limit (1-1000, default 500) and ?cursor (the previous page's nextCursor).
transactionsRouter.get('/', async (req, res, next) => {
  try {
    const { groupId } = auth(req);
    const scope = req.query.scope === 'all' ? 'all' : 'session';
    const { names } = await loadPartners(groupId);
    const session = await ledgerSessionsRepo.ensureActive(groupId);

    if (scope === 'all') {
      const limitRaw = Number(req.query.limit ?? 500);
      const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 1000 ? limitRaw : 500;
      const cursor = parseOptionalId(req.query.cursor, 'cursor');
      if (cursor && !(await transactionsRepo.findByIdAndGroup(cursor, groupId))) {
        throw new HttpError(400, 'Invalid cursor', 'INVALID_CURSOR');
      }
      const page = await transactionsRepo.listLiveByGroupPage(groupId, { limit, cursor });
      return res.json({
        session: serializeSession(session),
        transactions: page.rows.map((row) => serializeTransaction(row, names)),
        nextCursor: page.nextCursor,
      });
    }

    const rows = await transactionsRepo.listLive(groupId, session.id);
    res.json({
      session: serializeSession(session),
      transactions: rows.map((row) => serializeTransaction(row, names)),
      nextCursor: null,
    });
  } catch (err) {
    next(err);
  }
});

// ── OVERVIEW (Home screen) ──────────────────────────────────────────────────
transactionsRouter.get('/overview', async (req, res, next) => {
  try {
    const { groupId, user } = auth(req);
    const { session, computation } = await loadActiveSnapshot(groupId);
    const count = await transactionsRepo.countInSession(groupId, session.id);
    res.json({
      session: serializeSession(session),
      ...serializeSettlementComputation(computation, user.id),
      transactionCount: count,
    });
  } catch (err) {
    next(err);
  }
});

// ── ONE ENTRY, WITH ITS CORRECTION LINEAGE ──────────────────────────────────
transactionsRouter.get('/:id', async (req, res, next) => {
  try {
    const { groupId } = auth(req);
    const txn = await transactionsRepo.findByIdAndGroup(req.params.id, groupId);
    if (!txn) throw new HttpError(404, 'Transaction not found');
    const [{ names }, session, lineage, original] = await Promise.all([
      loadPartners(groupId),
      ledgerSessionsRepo.findByIdAndGroup(txn.sessionId, groupId),
      transactionsRepo.listLineage(groupId, txn.id),
      txn.reversalOfId || txn.correctionOfId
        ? transactionsRepo.findByIdAndGroup((txn.reversalOfId ?? txn.correctionOfId)!, groupId)
        : Promise.resolve(null),
    ]);
    res.json({
      transaction: serializeTransaction(txn, names),
      sessionStatus: session?.status ?? null,
      corrects: original ? serializeTransaction(original, names) : null,
      correctedBy: lineage.map((row) => serializeTransaction(row, names)),
    });
  } catch (err) {
    next(err);
  }
});

// ── CREATE ──────────────────────────────────────────────────────────────────
// Idempotency-Key is REQUIRED: a retried create must never become a second entry.
transactionsRouter.post('/', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const body = req.body ?? {};
    const entry = parseEntry(body);
    const requestedOwner = parseOptionalId(body.ownerId, 'partner');
    const expectedSessionId = parseOptionalId(body.expectedSessionId, 'session');
    const clientTransactionId = parseOptionalId(body.clientTransactionId, 'entry id');
    if (clientTransactionId && clientTransactionId.length < 8) throw new HttpError(400, 'Invalid entry id', 'INVALID_ID');
    const actor = { id: user.id, name: user.name };

    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'transactions.create', required: true },
      async (tx) => {
        const { ownerId, ownerName } = await resolveOwner(tx, requestedOwner, actor, groupId);
        const row = await createEntry(
          tx,
          { ...entry, groupId, ownerId, ownerName, expectedSessionId, clientTransactionId },
          actor,
        );
        const names = new Map([
          [user.id, user.name],
          [ownerId, ownerName],
        ]);
        return { status: 201, body: { transaction: serializeTransaction(row, names) } };
      },
    );

    sendOutcome(res, outcome);
    if (!outcome.replayed) {
      const id = (outcome.body as { transaction: { id: string } }).transaction.id;
      broadcast(groupId, 'ledger-changed', { reason: 'created', id, actor: actorOf(req) });
    }
  } catch (err) {
    next(err);
  }
});

// ── UPDATE ──────────────────────────────────────────────────────────────────
// Only entries in the OPEN session. Within EDIT_WINDOW_MS of being recorded, or with nobody else
// to ask, an edit applies immediately; past it, the change is held as a pending approval bound to
// the entry's current digest.
transactionsRouter.patch('/:id', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const body = req.body ?? {};
    const actor = { id: user.id, name: user.name };

    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'transactions.update', required: false },
      async (tx) => {
        const { txn, session } = await lockEntry(tx, groupId, req.params.id);
        if (!mayModify(txn, user.id)) {
          throw new HttpError(403, 'You can only change entries you recorded or that are yours', 'FORBIDDEN');
        }
        if (session.status !== 'active') {
          throw new HttpError(
            423,
            'This entry belongs to a settled session and can no longer be changed. Record a correction instead.',
            'SESSION_CLOSED',
          );
        }
        if (txn.deletedAt) throw new HttpError(409, 'This record is in Deleted Records and cannot be edited', 'DELETED');

        const type = body.type === undefined ? (txn.type as 'received' | 'expense') : parseType(body.type);
        const edit: EntryFields = {
          type,
          category: parseCategory(type, body.category === undefined ? txn.category : body.category),
          amount: body.amount === undefined ? txn.amount.toFixed(2) : parseAmount(body.amount).decimal,
          date: body.date === undefined ? txn.date : parseDate(body.date),
          notes: body.notes === undefined ? txn.notes : parseNotes(body.notes),
        };

        const memberCount = await membersRepo.countByGroup(groupId, tx);
        if (withinFreeWindow(txn) || memberCount < 2) {
          const updated = await applyTransactionEdit(groupId, txn.id, edit, actor, tx);
          const { names } = await loadPartners(groupId, tx);
          return { status: 200, body: { applied: true, transaction: serializeTransaction(updated, names) } };
        }

        const approval = await createApprovalRequest(tx, {
          groupId,
          kind: 'edit_transaction',
          requester: actor,
          sessionId: txn.sessionId,
          transactionId: txn.id,
          boundDigest: await transactionDigest(tx, txn.id),
          payload: { proposed: entryPayload(edit), original: snapshotOf(txn) },
        });
        return { status: 202, body: { applied: false, approvalId: approval.id } };
      },
    );

    sendOutcome(res, outcome);
    if (!outcome.replayed) {
      broadcast(groupId, 'ledger-changed', {
        reason: outcome.status === 202 ? 'approval-requested' : 'updated',
        id: req.params.id,
        actor: actorOf(req),
      });
    }
  } catch (err) {
    next(err);
  }
});

// ── DELETE (stage one: move to Deleted Records) ─────────────────────────────
// Deleting is the most drastic edit there is, so it follows the same consent rule as editing:
// direct within the free window or with nobody to ask, otherwise a request to the other partner.
// One exception, and it is the recourse the app promises: a partner may always remove an entry
// that the OTHER partner filed on their side of the books.
transactionsRouter.delete('/:id', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const actor = { id: user.id, name: user.name };

    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'transactions.delete', required: false },
      async (tx) => {
        const { txn, session } = await lockEntry(tx, groupId, req.params.id);
        if (!mayModify(txn, user.id)) {
          throw new HttpError(403, 'You can only delete entries you recorded or that are yours', 'FORBIDDEN');
        }
        if (session.status !== 'active') {
          throw new HttpError(
            423,
            'This entry belongs to a settled session and cannot be deleted. Record a correction instead.',
            'SESSION_CLOSED',
          );
        }
        if (txn.deletedAt) throw new HttpError(409, 'This record is already in Deleted Records', 'DELETED');

        const disputingEntryFiledForMe = txn.ownerId === user.id && txn.createdById !== user.id;
        const memberCount = await membersRepo.countByGroup(groupId, tx);
        if (withinFreeWindow(txn) || memberCount < 2 || disputingEntryFiledForMe) {
          await softDeleteEntry(groupId, txn.id, actor, tx);
          return { status: 200, body: { ok: true, applied: true } };
        }

        const approval = await createApprovalRequest(tx, {
          groupId,
          kind: 'delete_transaction',
          requester: actor,
          sessionId: txn.sessionId,
          transactionId: txn.id,
          boundDigest: await transactionDigest(tx, txn.id),
          payload: { original: snapshotOf(txn) },
        });
        return { status: 202, body: { ok: true, applied: false, approvalId: approval.id } };
      },
    );

    sendOutcome(res, outcome);
    if (!outcome.replayed) {
      broadcast(groupId, 'ledger-changed', {
        reason: outcome.status === 202 ? 'approval-requested' : 'deleted',
        id: req.params.id,
        actor: actorOf(req),
      });
    }
  } catch (err) {
    next(err);
  }
});

// ── CORRECT AN ENTRY IN A SETTLED SESSION ───────────────────────────────────
// Body: { reason, replacement?: { type, category, amount, date, notes?, ownerId? } }.
// Nothing about the settled session changes. A reversal (and optionally a replacement) is written
// into the open session - with the other partner's approval when there is one to ask.
transactionsRouter.post('/:id/corrections', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const body = req.body ?? {};
    const actor = { id: user.id, name: user.name };
    const reason = parseReason(body.reason);

    let replacementInput: (EntryFields & { ownerId?: string }) | undefined;
    if (body.replacement !== undefined && body.replacement !== null) {
      if (typeof body.replacement !== 'object' || Array.isArray(body.replacement)) {
        throw new HttpError(400, 'The corrected entry is malformed', 'INVALID_REPLACEMENT');
      }
      replacementInput = {
        ...parseEntry(body.replacement),
        ownerId: parseOptionalId(body.replacement.ownerId, 'partner'),
      };
    }

    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'transactions.correct', required: true },
      async (tx) => {
        const original = await transactionsRepo.findByIdAndGroup(req.params.id, groupId, tx);
        if (!original) throw new HttpError(404, 'Transaction not found');
        if (!mayModify(original, user.id)) {
          throw new HttpError(403, 'You can only correct entries you recorded or that are yours', 'FORBIDDEN');
        }
        const session = await ledgerSessionsRepo.findByIdAndGroup(original.sessionId, groupId, tx);
        if (!session) throw new HttpError(404, 'Transaction not found');
        assertCorrectable(original, session);
        await assertNotAlreadyCorrected(tx, groupId, original.id);

        const replacement = replacementInput
          ? { ...replacementInput, ownerId: replacementInput.ownerId ?? original.ownerId }
          : undefined;

        const memberCount = await membersRepo.countByGroup(groupId, tx);
        if (memberCount < 2) {
          const applied = await applyCorrection(groupId, original.id, { reason, replacement }, actor, tx);
          const { names } = await loadPartners(groupId, tx);
          return {
            status: 201,
            body: {
              applied: true,
              reversal: serializeTransaction(applied.reversal, names),
              replacement: applied.replacement ? serializeTransaction(applied.replacement, names) : null,
            },
          };
        }

        const approval = await createApprovalRequest(tx, {
          groupId,
          kind: 'correct_transaction',
          requester: actor,
          sessionId: original.sessionId,
          transactionId: original.id,
          boundDigest: await transactionDigest(tx, original.id),
          reason,
          payload: {
            original: snapshotOf(original),
            replacement: replacement ? entryPayload(replacement) : null,
            reason,
            settledSessionSeq: session.seq,
          },
        });
        return { status: 202, body: { applied: false, approvalId: approval.id } };
      },
    );

    sendOutcome(res, outcome);
    if (!outcome.replayed) {
      broadcast(groupId, 'ledger-changed', {
        reason: outcome.status === 202 ? 'approval-requested' : 'corrected',
        id: req.params.id,
        actor: actorOf(req),
      });
    }
  } catch (err) {
    next(err);
  }
});
