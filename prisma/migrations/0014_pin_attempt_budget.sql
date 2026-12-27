-- PIN attempts, after the decision of 2026-10-13 (docs/AUTH_DESIGN.md): the phone-and-PIN route
-- is retired; the PIN is checked only for a session that already exists (quick unlock, change PIN,
-- and moving a pre-passkey session onto a passkey).
--
--   LedgerPinThrottle.lockCount   how many times this account has been locked since its last
--                                 correct PIN. Each lock lasts twice the one before (15 minutes,
--                                 then 30, 60, ... at most a day), so the guesses an account can
--                                 take do not reset with the clock.
--   Session.pinAttempts           PIN checks made through THIS session. A session is a bearer
--                                 token, so a copy of one is as good as the original: a pre-passkey
--                                 session gets a handful of tries, then it is revoked.
--
-- Both are reserved BEFORE the PIN is compared, in one statement each (services/pinThrottle.ts),
-- so parallel requests cannot all slip past the limit while the first ones are still checking.

ALTER TABLE "ledger"."LedgerPinThrottle" ADD COLUMN "lockCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ledger"."LedgerPinThrottle" ADD CONSTRAINT "LedgerPinThrottle_lockCount_nonnegative" CHECK ("lockCount" >= 0);

ALTER TABLE "public"."Session" ADD COLUMN "pinAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "public"."Session" ADD CONSTRAINT "Session_pinAttempts_bounded" CHECK ("pinAttempts" BETWEEN 0 AND 100);
