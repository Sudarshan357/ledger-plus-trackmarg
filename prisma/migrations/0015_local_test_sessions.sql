-- Local testing without passkeys: accounts created and signed in with a phone number and PIN, on a
-- developer's local database only. See README "Local testing mode".
--
-- Two locks, either of which keeps it out of production:
--   * the server offers it only when started by `npm run dev` on a local database
--     (LEDGER_LOCAL_TEST_LOGIN=1, refused at start in production, on Render, or against a shared
--     database - backend/src/env.ts);
--   * the database itself accepts a 'local-test' session that can see the books only when it has been
--     marked for local testing (ALTER DATABASE ... SET ledger.local_test = 'on'), which scripts/dev-local.ts
--     does to the local database and nothing does to any other. Everywhere else such a session is
--     refused (LP013), exactly as before.

ALTER TABLE "public"."Session" DROP CONSTRAINT "Session_authMethod_valid";
ALTER TABLE "public"."Session" ADD CONSTRAINT "Session_authMethod_valid"
    CHECK ("authMethod" IN ('legacy', 'passkey', 'register', 'legacy-pin', 'recovery', 'grant', 'impersonation', 'local-test'));

CREATE OR REPLACE FUNCTION "ledger"."guard_auth_session_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF "ledger"."write_mode"() = 'maintenance' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."scope" = 'full'
       AND NEW."authMethod" NOT IN ('passkey', 'register', 'impersonation')
       AND NOT (NEW."authMethod" = 'local-test' AND coalesce(current_setting('ledger.local_test', true), '') = 'on') THEN
      RAISE EXCEPTION 'LEDGER_SESSION_SCOPE: only a passkey opens a full session (got %)', NEW."authMethod" USING ERRCODE = 'LP013';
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
