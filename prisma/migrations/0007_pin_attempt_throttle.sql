-- Per-account PIN attempt throttling.
--
-- A PIN is 4-6 digits. The existing rate limits count failures per IP address, which does not
-- stop an attacker who spreads guesses for one account across many addresses. This counts
-- failures per ACCOUNT, in the database, so the limit holds across addresses and across server
-- instances. Kept in the ledger schema so nothing in `public` is altered.

CREATE TABLE "ledger"."LedgerPinThrottle" (
    "userId"          TEXT NOT NULL,
    "failures"        INTEGER NOT NULL DEFAULT 0,
    "windowStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedUntil"     TIMESTAMP(3),

    CONSTRAINT "LedgerPinThrottle_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "LedgerPinThrottle_failures_nonnegative" CHECK ("failures" >= 0)
);

ALTER TABLE "ledger"."LedgerPinThrottle"
    ADD CONSTRAINT "LedgerPinThrottle_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "public"."User"("id") ON DELETE CASCADE;
