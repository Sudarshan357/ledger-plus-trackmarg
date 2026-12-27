import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler } from 'express';

// Carries per-request attribution through everything a request does, so each audit row and each
// entry written while handling it can name the request - without threading extra arguments
// through every repository call.
//
// Three of these fields come from the client and are therefore CLAIMS, validated for shape and
// never used for authorization or ordering:
//   * source          - 'offline-sync' when a device's outbox is replaying a saved operation
//   * operationId     - the device's stable id for that logical operation
//   * clientCreatedAt - when the device says the operation was created (device clocks are wrong
//                       often enough that this is informational only; server time orders things)

export interface RequestContext {
  requestId: string;
  source: 'online' | 'offline-sync';
  operationId: string | null;
  clientCreatedAt: Date | null;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function currentRequestContext(): RequestContext | null {
  return storage.getStore() ?? null;
}

export function currentRequestId(): string | null {
  return storage.getStore()?.requestId ?? null;
}

const OPERATION_ID = /^[A-Za-z0-9_-]{8,64}$/;

/// A device's creation-time claim, kept only if it is a real instant within a plausible range.
function parseClientCreatedAt(value: string | undefined): Date | null {
  if (!value || value.length > 40) return null;
  const date = new Date(value);
  const time = date.getTime();
  if (Number.isNaN(time) || time < Date.UTC(2000, 0, 1) || time > Date.now() + 366 * 24 * 3600 * 1000) return null;
  return date;
}

export function requestIdMiddleware(): RequestHandler {
  return (req, res, next) => {
    const supplied = req.get('x-request-id');
    const requestId = supplied && /^[A-Za-z0-9._:-]{1,64}$/.test(supplied) ? supplied : crypto.randomUUID();
    const operationId = req.get('x-ledger-operation-id');
    res.set('X-Request-Id', requestId);
    storage.run(
      {
        requestId,
        source: req.get('x-ledger-source') === 'offline-sync' ? 'offline-sync' : 'online',
        operationId: operationId && OPERATION_ID.test(operationId) ? operationId : null,
        clientCreatedAt: parseClientCreatedAt(req.get('x-client-created-at')),
      },
      () => next(),
    );
  };
}
