import { Router } from 'express';
import * as settlementsRepo from '../db/repositories/settlements.repository.js';
import * as transactionsRepo from '../db/repositories/transactions.repository.js';
import * as membersRepo from '../db/repositories/members.repository.js';
import { sessionDigest } from '../db/ledgerLocks.js';
import { prisma } from '../db/prisma.js';
import {
  serializeRevision,
  serializeSession,
  serializeSettlement,
  serializeSettlementComputation,
} from '../services/serializers.js';
import { loadActiveSnapshot } from '../services/ledgerQueries.js';
import { closeActiveSession, markSettlementPaid, unmarkSettlementPaid } from '../services/settlementActions.js';
import { runIdempotent, sendOutcome } from '../services/idempotency.js';
import { parseReason } from '../services/validation.js';
import { HttpError } from '../middleware/errorHandler.js';
import { auth } from '../middleware/auth.js';
import { actorOf, broadcast } from '../services/sse.js';

export const settlementRouter = Router();

function needsApproval(action: string): HttpError {
  return new HttpError(409, `${action} needs your partner to approve it. Send the request instead.`, 'APPROVAL_REQUIRED');
}

// ── PREVIEW (the Record Settle screen) ──────────────────────────────────────
// Nothing is written. `transactionDigest` identifies exactly the state being previewed; a close
// approval is bound to it.
settlementRouter.get('/preview', async (req, res, next) => {
  try {
    const { groupId, user } = auth(req);
    const { session, computation } = await loadActiveSnapshot(groupId);
    const [count, digest] = await Promise.all([
      transactionsRepo.countInSession(groupId, session.id),
      sessionDigest(prisma, session.id),
    ]);
    res.json({
      session: serializeSession(session),
      ...serializeSettlementComputation(computation, user.id),
      transactionCount: count,
      transactionDigest: digest,
    });
  } catch (err) {
    next(err);
  }
});

// ── HISTORY ─────────────────────────────────────────────────────────────────
settlementRouter.get('/history', async (req, res, next) => {
  try {
    const { groupId } = auth(req);
    const rows = await settlementsRepo.listByGroup(groupId);
    res.json({ settlements: rows.map(serializeSettlement) });
  } catch (err) {
    next(err);
  }
});

/// A closed session's full, read-only report: the stored snapshot, never a recomputation, plus
/// every superseded version if it was ever amended.
settlementRouter.get('/history/:id', async (req, res, next) => {
  try {
    const { groupId } = auth(req);
    const settlement = await settlementsRepo.findByIdAndGroup(req.params.id, groupId);
    if (!settlement) throw new HttpError(404, 'Settlement not found');
    const revisions = await prisma.ledgerSettlementRevision.findMany({
      where: { settlementId: settlement.id, groupId },
      orderBy: { version: 'asc' },
    });
    res.json({ settlement: serializeSettlement(settlement), revisions: revisions.map(serializeRevision) });
  } catch (err) {
    next(err);
  }
});

// ── CLOSE / START FRESH SESSION ─────────────────────────────────────────────
// The direct path, for a partnership with one member. With two, closing goes through
// POST /api/approvals/close-session.
settlementRouter.post('/close', async (req, res, next) => {
  try {
    const { user, groupId, group } = auth(req);
    const groupCode = group.code;
    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'settlement.close', required: false },
      async (tx) => {
        if ((await membersRepo.countByGroup(groupId, tx)) >= 2) throw needsApproval('Starting a fresh session');
        const result = await closeActiveSession(groupId, groupCode, { id: user.id, name: user.name }, tx);
        return {
          status: 201,
          body: { settlement: serializeSettlement(result.settlement), session: serializeSession(result.next) },
        };
      },
    );
    sendOutcome(res, outcome);
    if (!outcome.replayed) broadcast(groupId, 'session-changed', { reason: 'settled', actor: actorOf(req) });
  } catch (err) {
    next(err);
  }
});

// ── MARK THE PAYMENT AS MADE ────────────────────────────────────────────────
settlementRouter.post('/history/:id/paid', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'settlement.mark_paid', required: false },
      async (tx) => {
        if ((await membersRepo.countByGroup(groupId, tx)) >= 2) throw needsApproval('Confirming a payment');
        const updated = await markSettlementPaid(groupId, req.params.id, { id: user.id, name: user.name }, tx);
        return { status: 200, body: { settlement: serializeSettlement(updated) } };
      },
    );
    sendOutcome(res, outcome);
    if (!outcome.replayed) broadcast(groupId, 'session-changed', { reason: 'settlement-paid', actor: actorOf(req) });
  } catch (err) {
    next(err);
  }
});

/// Withdrawing a payment confirmation changes settled history, so it needs a reason, and with two
/// partners it needs the other one's approval (POST /api/approvals/unmark-paid).
settlementRouter.delete('/history/:id/paid', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const reason = parseReason(req.body?.reason);
    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'settlement.unmark_paid', required: false },
      async (tx) => {
        if ((await membersRepo.countByGroup(groupId, tx)) >= 2) throw needsApproval('Undoing a payment confirmation');
        const updated = await unmarkSettlementPaid(groupId, req.params.id, { id: user.id, name: user.name }, reason, tx);
        return { status: 200, body: { settlement: serializeSettlement(updated) } };
      },
    );
    sendOutcome(res, outcome);
    if (!outcome.replayed) broadcast(groupId, 'session-changed', { reason: 'settlement-unpaid', actor: actorOf(req) });
  } catch (err) {
    next(err);
  }
});
