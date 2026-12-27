// The PIN attempt budget. See docs/AUTH_DESIGN.md and migration 0014.
//
// The PIN is what signs an account in (phone number + PIN), and it also unlocks the app and confirms
// a PIN change. Every one of those draws from ONE budget per account:
//
//   - the attempt is RESERVED before the PIN is compared, in a single statement under the throttle
//     row's lock. Checking first and counting after let any number of parallel requests pass the
//     check before the first failure was written (39 of 40 parallel guesses got through);
//   - MAX_FAILURES attempts in a window, then the account refuses every PIN - the right one too -
//     until the lock passes. Each lock lasts twice the last (at most a day) until a correct PIN;
//   - a correct PIN clears the count.
//
// The trade-off, stated plainly: someone who knows an account's phone number can lock its PIN for a
// while. That is the price of making a 4-6 digit PIN expensive to guess.
import { prisma } from '../db/prisma.js';
import { HttpError } from '../middleware/errorHandler.js';

export const MAX_FAILURES = 10;
const WINDOW_MINUTES = 15;
const LOCK_MINUTES = 15;
const MAX_LOCK_MINUTES = 24 * 60;

const pinLocked = () => new HttpError(429, 'Too many attempts. Please try again later.', 'PIN_ATTEMPTS_EXCEEDED');

/// Reserves one PIN attempt for the account, or throws 429 if it is locked. Call BEFORE comparing.
/// The attempt counts as a failure until pinAttemptSucceeded() clears it.
export async function reservePinAttempt(userId: string): Promise<void> {
  // A lock that has run out starts a new window, but keeps its count for the next lock's length.
  const rows = await prisma.$queryRaw<Array<{ failures: number }>>`
    INSERT INTO "ledger"."LedgerPinThrottle" AS t ("userId", "failures", "windowStartedAt", "lockedUntil", "lockCount")
    VALUES (${userId}, 1, (now() AT TIME ZONE 'UTC'), NULL, 0)
    ON CONFLICT ("userId") DO UPDATE SET
      "failures" = CASE
        WHEN t."lockedUntil" IS NOT NULL OR t."windowStartedAt" < (now() AT TIME ZONE 'UTC') - make_interval(mins => ${WINDOW_MINUTES}) THEN 1
        ELSE t."failures" + 1
      END,
      "windowStartedAt" = CASE
        WHEN t."lockedUntil" IS NOT NULL OR t."windowStartedAt" < (now() AT TIME ZONE 'UTC') - make_interval(mins => ${WINDOW_MINUTES}) THEN (now() AT TIME ZONE 'UTC')
        ELSE t."windowStartedAt"
      END,
      "lockedUntil" = CASE
        WHEN (CASE
                WHEN t."lockedUntil" IS NOT NULL OR t."windowStartedAt" < (now() AT TIME ZONE 'UTC') - make_interval(mins => ${WINDOW_MINUTES}) THEN 1
                ELSE t."failures" + 1
              END) >= ${MAX_FAILURES}
        THEN (now() AT TIME ZONE 'UTC') + make_interval(mins => LEAST(${MAX_LOCK_MINUTES}, ${LOCK_MINUTES} * power(2, LEAST(t."lockCount", 10)))::int)
        ELSE NULL
      END,
      "lockCount" = CASE
        WHEN (CASE
                WHEN t."lockedUntil" IS NOT NULL OR t."windowStartedAt" < (now() AT TIME ZONE 'UTC') - make_interval(mins => ${WINDOW_MINUTES}) THEN 1
                ELSE t."failures" + 1
              END) >= ${MAX_FAILURES}
        THEN t."lockCount" + 1
        ELSE t."lockCount"
      END
    WHERE t."lockedUntil" IS NULL OR t."lockedUntil" <= (now() AT TIME ZONE 'UTC')
    RETURNING t."failures"`;
  if (rows.length === 0) throw pinLocked();
}

/// The PIN was right: the account's count, and its lock history, start again.
export async function pinAttemptSucceeded(userId: string): Promise<void> {
  await prisma.$executeRaw`DELETE FROM "ledger"."LedgerPinThrottle" WHERE "userId" = ${userId}`;
}

/// Checks a PIN against the account's budget. Throws 429 when locked, 401 INVALID_PIN when wrong.
export async function checkPin(userId: string, pin: string, passwordHash: string, verify: (pin: string, hash: string) => Promise<boolean>): Promise<void> {
  await reservePinAttempt(userId);
  if (!(await verify(pin, passwordHash))) throw new HttpError(401, 'Incorrect PIN', 'INVALID_PIN');
  await pinAttemptSucceeded(userId);
}
