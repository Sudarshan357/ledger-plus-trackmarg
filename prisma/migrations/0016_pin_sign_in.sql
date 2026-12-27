-- Passkeys removed (owner's decision, 2026-10-17): an account signs in with its phone number and PIN.
-- See docs/AUTH_DESIGN.md.
--
--   * A session opened by a phone number + PIN ('pin') may see the books.
--   * Every session that could only set up a passkey ('enroll-passkey') is ended: there is nothing left
--     for it to do. Its holder signs in with phone number + PIN.
--
-- The passkey tables (Passkey, AuthChallenge, PhoneVerification, EnrollmentGrant) are left in place,
-- unused: nothing here deletes data.

ALTER TABLE "public"."Session" DROP CONSTRAINT "Session_authMethod_valid";
ALTER TABLE "public"."Session" ADD CONSTRAINT "Session_authMethod_valid"
    CHECK ("authMethod" IN ('legacy', 'passkey', 'register', 'legacy-pin', 'recovery', 'grant', 'impersonation', 'local-test', 'pin'));

CREATE OR REPLACE FUNCTION "ledger"."guard_auth_session_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF "ledger"."write_mode"() = 'maintenance' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- A session that can see the books is opened by a sign-in (phone + PIN), at registration, or
    -- for support (read-only). Nothing else creates one.
    IF NEW."scope" = 'full' AND NEW."authMethod" NOT IN ('pin', 'register', 'passkey', 'impersonation') THEN
      RAISE EXCEPTION 'LEDGER_SESSION_SCOPE: a session that can see the books is opened by signing in (got %)', NEW."authMethod" USING ERRCODE = 'LP013';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."userId" IS DISTINCT FROM OLD."userId"
     OR NEW."tokenHash" IS DISTINCT FROM OLD."tokenHash" OR NEW."authMethod" IS DISTINCT FROM OLD."authMethod"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'LEDGER_SESSION_SCOPE: a session''s owner, token and origin never change' USING ERRCODE = 'LP013';
  END IF;
  IF NEW."scope" IS DISTINCT FROM OLD."scope" AND NEW."scope" = 'full' THEN
    RAISE EXCEPTION 'LEDGER_SESSION_SCOPE: a session is never promoted; issue a new one' USING ERRCODE = 'LP013';
  END IF;
  IF OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS DISTINCT FROM OLD."revokedAt" THEN
    RAISE EXCEPTION 'LEDGER_SESSION_SCOPE: a revoked session stays revoked' USING ERRCODE = 'LP013';
  END IF;
  RETURN NEW;
END
$$;

-- Sessions that could only set up a passkey can do nothing now: end them.
UPDATE "public"."Session" SET "revokedAt" = (now() AT TIME ZONE 'UTC')
 WHERE "scope" = 'enroll-passkey' AND "revokedAt" IS NULL;
