import { Router, type RequestHandler } from 'express';
import type { LedgerApproval } from '@prisma/client';
import { transaction } from '../db/prisma.js';
import * as approvalsRepo from '../db/repositories/approvals.repository.js';
import * as membersRepo from '../db/repositories/members.repository.js';
import * as settlementsRepo from '../db/repositories/settlements.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import { lockPendingApproval } from '../db/ledgerLocks.js';
import {
  amendSettlement,
  captureActiveSession,
  closeActiveSession,
  markSettlementPaid,
  StaleStateError,
  unmarkSettlementPaid,
  type AmendEntry,
} from '../services/settlementActions.js';
import { applyCorrection, applyTransactionEdit, softDeleteEntry } from '../services/transactionActions.js';
import { createApprovalRequest } from '../services/approvalRequests.js';
import { loadPartners } from '../services/ledgerQueries.js';
import { paiseToDecimalString } from '../services/money.js';
import { runIdempotent, sendOutcome } from '../services/idempotency.js';
import {
  formatDateOnly,
  parseAmount,
  parseCategory,
  parseDate,
  parseNotes,
  parseOptionalId,
  parseReason,
  parseRequiredId,
  parseType,
} from '../services/validation.js';
import {
  serializeApproval,
  serializeSession,
  serializeSettlement,
  serializeTransaction,
} from '../services/serializers.js';
import { HttpError } from '../middleware/errorHandler.js';
import { auth } from '../middleware/auth.js';
import { actorOf, broadcast } from '../services/sse.js';

export const approvalsRouter = Router();

// Closing a session, amending a settled one, confirming or withdrawing a payment, and changing or
// removing an entry the other partner may already rely on: none happens on one person's say-so.
// A request is recorded together with the exact state it concerns (boundDigest/boundVersion); the
// other partner decides; only then is anything written - and only if that state is unchanged.
//
// A partnership with a single member acts immediately: requiring a second person when there is
// no second person is not a safeguard, it is a deadlock.

function settlementLabel(seq: number): string {
  return `Settlement #${String(seq).padStart(3, '0')}`;
}

// ── WHAT IS WAITING ─────────────────────────────────────────────────────────
approvalsRouter.get('/pending', async (req, res, next) => {
  try {
    const { groupId, user } = auth(req);
    const pending = await approvalsRepo.findPending(groupId);
    if (!pending) return res.json({ approval: null });
    const { names } = await loadPartners(groupId);
    res.json({ approval: serializeApproval(pending, names, user.id) });
  } catch (err) {
    next(err);
  }
});

// ── REQUEST: START A FRESH SESSION ──────────────────────────────────────────
approvalsRouter.post('/close-session', async (req, res, next) => {
  try {
    const { user, groupId, group } = auth(req);
    const groupCode = group.code;
    const actor = { id: user.id, name: user.name };

    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'approvals.close_session', required: false },
      async (tx) => {
        const capture = await captureActiveSession(groupId, tx);
        if (capture.transactionCount === 0) {
          throw new HttpError(400, 'There is nothing to settle yet - add some entries first.', 'NOTHING_TO_SETTLE');
        }
        const binding = { sessionId: capture.session.id, digest: capture.digest };

        if ((await membersRepo.countByGroup(groupId, tx)) < 2) {
          const result = await closeActiveSession(groupId, groupCode, actor, tx, binding);
          return {
            status: 201,
            body: { applied: true, settlement: serializeSettlement(result.settlement), session: serializeSession(result.next) },
          };
        }

        const c = capture.computation;
        const approval = await createApprovalRequest(tx, {
          groupId,
          kind: 'close_session',
          requester: actor,
          sessionId: capture.session.id,
          boundVersion: capture.session.version,
          boundDigest: capture.digest,
          payload: {
            sessionSeq: capture.session.seq,
            transactionCount: capture.transactionCount,
            amount: paiseToDecimalString(c.amount),
            totalProfit: paiseToDecimalString(c.totalProfit),
            fromUserName: c.from?.name ?? '',
            toUserName: c.to?.name ?? '',
          },
        });
        return { status: 202, body: { applied: false, approvalId: approval.id } };
      },
    );

    sendOutcome(res, outcome);
    if (!outcome.replayed) {
      broadcast(groupId, 'session-changed', {
        reason: outcome.status === 202 ? 'approval-requested' : 'settled',
        actor: actorOf(req),
      });
    }
  } catch (err) {
    next(err);
  }
});

// ── REQUEST: AMEND A SETTLED SESSION ────────────────────────────────────────
approvalsRouter.post('/amend-settlement', async (req, res, next) => {
  try {
    const { user, groupId, group } = auth(req);
    const groupCode = group.code;
    const body = req.body ?? {};
    const actor = { id: user.id, name: user.name };
    const settlementId = parseRequiredId(body.settlementId, 'settlement');
    const type = parseType(body.type);
    const entryFields = {
      type,
      category: parseCategory(type, body.category),
      amount: parseAmount(body.amount).decimal,
      date: parseDate(body.date),
      notes: parseNotes(body.notes),
    };
    const requestedOwner = parseOptionalId(body.ownerId, 'partner');

    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'approvals.amend_settlement', required: true },
      async (tx) => {
        const settlement = await settlementsRepo.findByIdAndGroup(settlementId, groupId, tx);
        if (!settlement) throw new HttpError(404, 'Settlement not found');
        if (settlement.paidAt) {
          throw new HttpError(
            409,
            'This settlement is marked paid, so its figures cannot change. Record a correction in the current session instead.',
            'SETTLEMENT_PAID',
          );
        }

        // The owner must be a partner here, and may be either of them; who requested it is
        // taken from the session and never from the body.
        const ownerId = requestedOwner ?? user.id;
        if (!(await membersRepo.findInGroup(groupId, ownerId, tx))) {
          throw new HttpError(400, 'That partner is not part of this partnership', 'INVALID_OWNER');
        }
        const entry: AmendEntry = { ...entryFields, ownerId };

        if ((await membersRepo.countByGroup(groupId, tx)) < 2) {
          const updated = await amendSettlement(groupId, groupCode, settlement.id, entry, actor, tx, {
            version: settlement.version,
          });
          return { status: 200, body: { applied: true, settlement: serializeSettlement(updated) } };
        }

        const approval = await createApprovalRequest(tx, {
          groupId,
          kind: 'amend_settlement',
          requester: actor,
          sessionId: settlement.sessionId,
          settlementId: settlement.id,
          boundVersion: settlement.version,
          boundDigest: settlement.transactionDigest,
          payload: { ...entry, date: formatDateOnly(entry.date), settlementLabel: settlementLabel(settlement.seq) },
        });
        return { status: 202, body: { applied: false, approvalId: approval.id } };
      },
    );

    sendOutcome(res, outcome);
    if (!outcome.replayed) {
      broadcast(groupId, 'ledger-changed', {
        reason: outcome.status === 202 ? 'approval-requested' : 'amended',
        actor: actorOf(req),
      });
    }
  } catch (err) {
    next(err);
  }
});

// ── REQUEST: CONFIRM / WITHDRAW A PAYMENT ───────────────────────────────────
function paymentRequestHandler(kind: 'mark_paid' | 'unmark_paid'): RequestHandler {
  return async (req, res, next) => {
    try {
      const { user, groupId } = auth(req);
      const actor = { id: user.id, name: user.name };
      const settlementId = parseRequiredId(req.body?.settlementId, 'settlement');
      const reason = kind === 'unmark_paid' ? parseReason(req.body?.reason) : null;

      const outcome = await runIdempotent(
        req,
        { groupId, actorId: user.id },
        { operation: `approvals.${kind}`, required: false },
        async (tx) => {
          const settlement = await settlementsRepo.findByIdAndGroup(settlementId, groupId, tx);
          if (!settlement) throw new HttpError(404, 'Settlement not found');
          if (kind === 'mark_paid') {
            if (settlement.paidAt) throw new HttpError(409, 'This settlement is already marked as paid.', 'ALREADY_PAID');
            if (settlement.amount.isZero()) {
              throw new HttpError(400, 'This settlement is already square - there is nothing to pay.', 'NOTHING_TO_PAY');
            }
          } else if (!settlement.paidAt) {
            throw new HttpError(409, 'This settlement is not marked as paid.', 'NOT_PAID');
          }

          const binding = { version: settlement.version };
          if ((await membersRepo.countByGroup(groupId, tx)) < 2) {
            const updated =
              kind === 'mark_paid'
                ? await markSettlementPaid(groupId, settlement.id, actor, tx, binding)
                : await unmarkSettlementPaid(groupId, settlement.id, actor, reason!, tx, binding);
            return { status: 200, body: { applied: true, settlement: serializeSettlement(updated) } };
          }

          const approval = await createApprovalRequest(tx, {
            groupId,
            kind,
            requester: actor,
            sessionId: settlement.sessionId,
            settlementId: settlement.id,
            boundVersion: settlement.version,
            boundDigest: settlement.transactionDigest,
            reason,
            payload: {
              settlementLabel: settlementLabel(settlement.seq),
              amount: settlement.amount.toFixed(2),
              fromUserName: settlement.fromUserName,
              toUserName: settlement.toUserName,
              ...(reason ? { reason } : {}),
            },
          });
          return { status: 202, body: { applied: false, approvalId: approval.id } };
        },
      );

      sendOutcome(res, outcome);
      if (!outcome.replayed) {
        broadcast(groupId, 'session-changed', {
          reason: outcome.status === 202 ? 'approval-requested' : kind === 'mark_paid' ? 'settlement-paid' : 'settlement-unpaid',
          actor: actorOf(req),
        });
      }
    } catch (err) {
      next(err);
    }
  };
}

approvalsRouter.post('/mark-paid', paymentRequestHandler('mark_paid'));
approvalsRouter.post('/unmark-paid', paymentRequestHandler('unmark_paid'));

// ── DECIDE ──────────────────────────────────────────────────────────────────

/// The stored proposal for an entry, re-validated with the same rules as a live request.
function entryFromPayload(value: unknown) {
  const p = (value ?? {}) as Record<string, unknown>;
  const type = parseType(p.type);
  return {
    type,
    category: parseCategory(type, p.category),
    amount: parseAmount(p.amount).decimal,
    date: parseDate(p.date),
    notes: parseNotes(p.notes),
  };
}

function requireBinding<T>(value: T | null): T {
  // A request made before approvals were version-bound carries no binding. It cannot prove what
  // it was approving, so it is treated as stale rather than trusted.
  if (value === null || value === undefined) throw new StaleStateError();
  return value;
}

async function execute(approval: LedgerApproval, groupId: string, groupCode: string, decider: { id: string; name: string }, tx: Parameters<Parameters<typeof transaction>[0]>[0]) {
  const requester = await membersRepo.findByUserId(approval.requestedById, tx);
  // Credited to the partner who asked: the audit trail shows who claimed or proposed the change,
  // and a separate approval.approved row shows who agreed.
  const actor = { id: approval.requestedById, name: requester?.user.name ?? 'Former partner' };
  const payload = (approval.payload ?? {}) as Record<string, unknown>;

  switch (approval.kind) {
    case 'close_session': {
      const closed = await closeActiveSession(groupId, groupCode, actor, tx, {
        sessionId: requireBinding(approval.sessionId),
        digest: requireBinding(approval.boundDigest),
      });
      return { settlement: serializeSettlement(closed.settlement), session: serializeSession(closed.next) };
    }
    case 'mark_paid': {
      const paid = await markSettlementPaid(groupId, requireBinding(approval.settlementId), actor, tx, {
        version: requireBinding(approval.boundVersion),
      });
      return { settlement: serializeSettlement(paid) };
    }
    case 'unmark_paid': {
      const unpaid = await unmarkSettlementPaid(
        groupId,
        requireBinding(approval.settlementId),
        actor,
        requireBinding(approval.reason),
        tx,
        { version: requireBinding(approval.boundVersion) },
      );
      return { settlement: serializeSettlement(unpaid) };
    }
    case 'amend_settlement': {
      const entry: AmendEntry = { ...entryFromPayload(payload), ownerId: String(payload.ownerId ?? '') };
      const amended = await amendSettlement(groupId, groupCode, requireBinding(approval.settlementId), entry, actor, tx, {
        version: requireBinding(approval.boundVersion),
      });
      return { settlement: serializeSettlement(amended) };
    }
    case 'edit_transaction': {
      const updated = await applyTransactionEdit(
        groupId,
        requireBinding(approval.transactionId),
        entryFromPayload(payload.proposed),
        actor,
        tx,
        { digest: requireBinding(approval.boundDigest) },
        approval.id,
      );
      const { names } = await loadPartners(groupId, tx);
      return { transaction: serializeTransaction(updated, names) };
    }
    case 'delete_transaction': {
      await softDeleteEntry(groupId, requireBinding(approval.transactionId), actor, tx, {
        digest: requireBinding(approval.boundDigest),
      }, approval.id);
      return { deletedTransactionId: approval.transactionId };
    }
    case 'correct_transaction': {
      const rawReplacement = payload.replacement as Record<string, unknown> | null | undefined;
      const replacement = rawReplacement
        ? { ...entryFromPayload(rawReplacement), ownerId: String(rawReplacement.ownerId ?? '') }
        : undefined;
      const corrected = await applyCorrection(
        groupId,
        requireBinding(approval.transactionId),
        { reason: requireBinding(approval.reason), replacement },
        actor,
        tx,
        { digest: requireBinding(approval.boundDigest) },
        approval.id,
      );
      const { names } = await loadPartners(groupId, tx);
      return {
        reversal: serializeTransaction(corrected.reversal, names),
        replacement: corrected.replacement ? serializeTransaction(corrected.replacement, names) : null,
      };
    }
    default:
      throw new HttpError(409, `Unknown request kind ${approval.kind}`, 'UNKNOWN_KIND');
  }
}

approvalsRouter.post('/:id/approve', async (req, res, next) => {
  const { user, groupId, group } = auth(req);
    const groupCode = group.code;
  const decider = { id: user.id, name: user.name };
  try {
    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'approvals.approve', required: false },
      async (tx) => {
        const approval = await approvalsRepo.findByIdAndGroup(req.params.id, groupId, tx);
        if (!approval) throw new HttpError(404, 'Request not found');
        // You cannot wave through your own request.
        if (approval.requestedById === user.id) {
          throw new HttpError(403, 'Your partner has to approve this, not you.', 'OWN_REQUEST');
        }
        // Serializes a double tap, or both devices tapping at once: the loser finds it decided.
        if (!(await lockPendingApproval(tx, groupId, approval.id))) {
          throw new HttpError(409, 'That request has already been decided.', 'ALREADY_DECIDED');
        }

        const result = await execute(approval, groupId, groupCode, decider, tx);
        await approvalsRepo.decide(approval.id, 'approved', user.id, tx);
        await auditLogsRepo.create(
          {
            groupId,
            sessionId: approval.sessionId,
            userId: user.id,
            userName: user.name,
            action: 'approval.approved',
            entityId: approval.id,
            details: {
              kind: approval.kind,
              requestedById: approval.requestedById,
              boundVersion: approval.boundVersion,
              boundDigest: approval.boundDigest,
            },
          },
          tx,
        );
        return { status: 200, body: { ok: true, kind: approval.kind, ...result } };
      },
    );

    sendOutcome(res, outcome);
    if (!outcome.replayed) {
      const kind = (outcome.body as { kind: string }).kind;
      broadcast(
        groupId,
        ['edit_transaction', 'delete_transaction', 'correct_transaction'].includes(kind) ? 'ledger-changed' : 'session-changed',
        { reason: 'approval-approved', actor: actorOf(req) },
      );
    }
  } catch (err) {
    if (!(err instanceof StaleStateError)) return next(err);
    // The approved state no longer exists. The approval transaction rolled back, so nothing was
    // applied; record the request as superseded so it cannot be approved later either.
    try {
      await transaction(async (tx) => {
        if (!(await lockPendingApproval(tx, groupId, req.params.id))) return;
        const approval = await approvalsRepo.findByIdAndGroup(req.params.id, groupId, tx);
        await approvalsRepo.decide(req.params.id, 'superseded', user.id, tx);
        await auditLogsRepo.create(
          {
            groupId,
            sessionId: approval?.sessionId ?? null,
            userId: user.id,
            userName: user.name,
            action: 'approval.superseded',
            entityId: req.params.id,
            details: { kind: approval?.kind ?? null, why: err.message },
          },
          tx,
        );
      });
      broadcast(groupId, 'session-changed', { reason: 'approval-superseded', actor: actorOf(req) });
      res.status(409).json({ message: err.message, code: 'APPROVAL_STALE' });
    } catch (inner) {
      next(inner);
    }
  }
});

function decisionHandler(decision: 'rejected' | 'cancelled'): RequestHandler {
  return async (req, res, next) => {
    try {
      const { user, groupId } = auth(req);
      const approvalId = String(req.params.id);
      const outcome = await runIdempotent(
        req,
        { groupId, actorId: user.id },
        { operation: `approvals.${decision}`, required: false },
        async (tx) => {
          const approval = await approvalsRepo.findByIdAndGroup(approvalId, groupId, tx);
          if (!approval) throw new HttpError(404, 'Request not found');
          if (decision === 'rejected' && approval.requestedById === user.id) {
            throw new HttpError(403, 'Cancel your own request instead of rejecting it.', 'OWN_REQUEST');
          }
          if (decision === 'cancelled' && approval.requestedById !== user.id) {
            throw new HttpError(403, 'Only the partner who asked can withdraw this request.', 'NOT_REQUESTER');
          }
          if (!(await lockPendingApproval(tx, groupId, approval.id))) {
            throw new HttpError(409, 'That request has already been decided.', 'ALREADY_DECIDED');
          }
          await approvalsRepo.decide(approval.id, decision, user.id, tx);
          await auditLogsRepo.create(
            {
              groupId,
              sessionId: approval.sessionId,
              userId: user.id,
              userName: user.name,
              action: decision === 'rejected' ? 'approval.rejected' : 'approval.cancelled',
              entityId: approval.id,
              details: { kind: approval.kind },
            },
            tx,
          );
          return { status: 200, body: { ok: true } };
        },
      );
      sendOutcome(res, outcome);
      if (!outcome.replayed) {
        broadcast(groupId, 'session-changed', {
          reason: decision === 'rejected' ? 'approval-rejected' : 'approval-cancelled',
          actor: actorOf(req),
        });
      }
    } catch (err) {
      next(err);
    }
  };
}

approvalsRouter.post('/:id/reject', decisionHandler('rejected'));
approvalsRouter.post('/:id/cancel', decisionHandler('cancelled'));
