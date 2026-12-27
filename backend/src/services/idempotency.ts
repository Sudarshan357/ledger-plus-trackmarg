// Idempotent execution of financial mutations.
//
// The guarantee: for one partnership, one partner and one Idempotency-Key, the operation's
// effect is applied at most once, and every retry with the same request gets the original
// response. A key reused with a DIFFERENT request is refused rather than silently matched.
//
// How: the key row is inserted in the same database transaction as the effect, before the effect
// runs, with ON CONFLICT DO NOTHING against a unique index.
//   * No conflict  -> this request owns the key; the effect runs and the response is stored in
//                     the same transaction. Key and effect commit together or not at all.
//   * Conflict with a committed row -> the insert does nothing; we read the stored response.
//   * Conflict with an in-flight row -> Postgres makes the insert WAIT for that transaction.
//                     If it commits we replay it; if it rolls back, our insert proceeds and this
//                     request performs the operation itself.
// There is no "in progress" state visible to anyone, so no window in which two requests both
// believe they own the key.
import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import type { Prisma } from '@prisma/client';
import { transaction } from '../db/prisma.js';
import { HttpError } from '../middleware/errorHandler.js';

export interface OperationResult<T = unknown> {
  status: number;
  body: T;
}

export interface IdempotentOutcome<T = unknown> extends OperationResult<T> {
  replayed: boolean;
}

const KEY_FORMAT = /^[A-Za-z0-9_.:-]{8,128}$/;

export function sendOutcome(res: Response, outcome: IdempotentOutcome): void {
  if (outcome.replayed) res.set('Idempotent-Replayed', 'true');
  res.status(outcome.status).json(outcome.body);
}

/// JSON with object keys sorted at every depth, so the fingerprint does not depend on the order
/// a client happened to serialize its fields in.
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function requestFingerprint(operation: string, params: unknown, body: unknown): string {
  return crypto
    .createHash('sha256')
    .update(canonicalJson({ operation, params: params ?? {}, body: body ?? null }))
    .digest('hex');
}

export async function runIdempotent<T = unknown>(
  req: Request,
  scope: { groupId: string; actorId: string },
  options: { operation: string; required: boolean },
  work: (tx: Prisma.TransactionClient) => Promise<OperationResult<NoInfer<T>>>,
): Promise<IdempotentOutcome<T>> {
  const key = req.get('idempotency-key');

  if (key === undefined || key === '') {
    if (options.required) {
      throw new HttpError(
        428,
        'This request needs an Idempotency-Key header, so that a retry cannot apply it twice.',
        'IDEMPOTENCY_KEY_REQUIRED',
      );
    }
    return { ...(await transaction(work)), replayed: false };
  }

  if (!KEY_FORMAT.test(key)) {
    throw new HttpError(400, 'Idempotency-Key must be 8-128 letters, digits or _ . : -', 'IDEMPOTENCY_KEY_INVALID');
  }

  const hash = requestFingerprint(options.operation, req.params, req.body);

  const outcome = await transaction(async (tx) => {
    const claimed = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "ledger"."LedgerIdempotencyKey" ("groupId", "actorId", "key", "operation", "requestHash")
      VALUES (${scope.groupId}, ${scope.actorId}, ${key}, ${options.operation}, ${hash})
      ON CONFLICT ("groupId", "actorId", "key") DO NOTHING
      RETURNING "id"
    `;

    if (claimed.length === 0) {
      const existing = await tx.ledgerIdempotencyKey.findUnique({
        where: { groupId_actorId_key: { groupId: scope.groupId, actorId: scope.actorId, key } },
      });
      return { fresh: false as const, existing };
    }

    const result = await work(tx);
    await tx.ledgerIdempotencyKey.update({
      where: { id: claimed[0].id },
      data: {
        responseStatus: result.status,
        responseBody: (result.body ?? null) as Prisma.InputJsonValue,
        completedAt: new Date(),
      },
    });
    return { fresh: true as const, result };
  });

  if (outcome.fresh) return { ...outcome.result, replayed: false };

  const existing = outcome.existing;
  if (!existing || existing.responseStatus === null) {
    // Unreachable while key and response are written in one transaction; kept so a future change
    // that breaks that cannot turn into a silent double-apply.
    throw new HttpError(409, 'That request is still being processed. Try again shortly.', 'IDEMPOTENCY_IN_PROGRESS');
  }
  if (existing.operation !== options.operation || existing.requestHash !== hash) {
    throw new HttpError(
      422,
      'This Idempotency-Key was already used for a different request.',
      'IDEMPOTENCY_KEY_REUSED',
    );
  }
  return { status: existing.responseStatus, body: existing.responseBody as T, replayed: true };
}
