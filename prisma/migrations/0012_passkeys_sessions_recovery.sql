-- Passkey-first authentication. See docs/AUTH_DESIGN.md.
--
-- A 4-6 digit PIN stops being an Internet login. An account proves who it is with a passkey
-- (WebAuthn); the PIN survives only as a quick unlock for a session that already exists. Phone
-- OTP exists only to recover or bootstrap a passkey, never as an everyday login.
--
--   Passkey               one row per credential; never deleted, revoked with a reason
--   AuthChallenge         single-use, short-lived WebAuthn challenges, in the database so they hold
--                         across server instances (an in-memory set would not)
--   PhoneVerification     one-time codes for recovery; only a hash is stored, attempts are counted
--   EnrollmentGrant       a one-time right to add a passkey, e.g. issued by support - it lets the
--                         holder do nothing else, and redeeming it needs the phone code too
--   Session (extended)    what kind of sign-in opened it, what it may do, when it last proved the
--                         person was present
--
-- 0011's support "temporary PIN" (LedgerCredentialReset) is replaced: with passkeys there is no
-- PIN for support to reset into an account, and a credential support can see is the escalation
-- that design existed to contain. 0011 has never run anywhere but test databases.

-- ── Passkeys ────────────────────────────────────────────────────────────────

CREATE TABLE "ledger"."Passkey" (
    -- The credential id, base64url, exactly as the authenticator reports it.
    "id"            TEXT NOT NULL,
    "userId"        TEXT NOT NULL,
    "publicKey"     BYTEA NOT NULL,
    "counter"       BIGINT NOT NULL DEFAULT 0,
    "transports"    TEXT[] NOT NULL DEFAULT '{}',
    "deviceType"    TEXT NOT NULL,
    "backedUp"      BOOLEAN NOT NULL DEFAULT false,
    "aaguid"        TEXT NOT NULL DEFAULT '',
    "name"          TEXT NOT NULL DEFAULT 'Passkey',
    "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt"    TIMESTAMP(3),
    "revokedAt"     TIMESTAMP(3),
    "revokedReason" TEXT,

    CONSTRAINT "Passkey_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Passkey_user_fkey" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE CASCADE,
    -- (Postgres caps regex repetition at 255, so the upper bound is a separate length check.)
    CONSTRAINT "Passkey_id_shape" CHECK ("id" ~ '^[A-Za-z0-9_-]{16,}$' AND char_length("id") <= 1366),
    CONSTRAINT "Passkey_deviceType_valid" CHECK ("deviceType" IN ('singleDevice', 'multiDevice')),
    CONSTRAINT "Passkey_name_length" CHECK (char_length("name") BETWEEN 1 AND 60),
    CONSTRAINT "Passkey_counter_nonnegative" CHECK ("counter" >= 0),
    CONSTRAINT "Passkey_revoked_consistent" CHECK (("revokedAt" IS NULL) = ("revokedReason" IS NULL))
);

CREATE INDEX "Passkey_active_by_user" ON "ledger"."Passkey"("userId") WHERE "revokedAt" IS NULL;

CREATE OR REPLACE FUNCTION "ledger"."guard_passkey_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF "ledger"."write_mode"() = 'maintenance' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_HISTORY_IMMUTABLE: passkeys are revoked, never deleted' USING ERRCODE = 'LP004';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW."createdAt" := (now() AT TIME ZONE 'UTC');
    IF NEW."revokedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a passkey is created active' USING ERRCODE = 'LP002';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE: the key material and its owner never change. A revoked passkey stays revoked.
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."userId" IS DISTINCT FROM OLD."userId"
     OR NEW."publicKey" IS DISTINCT FROM OLD."publicKey" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."aaguid" IS DISTINCT FROM OLD."aaguid" THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a passkey''s key and owner never change' USING ERRCODE = 'LP002';
  END IF;
  IF OLD."revokedAt" IS NOT NULL AND (NEW."revokedAt" IS DISTINCT FROM OLD."revokedAt" OR NEW."counter" <> OLD."counter") THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a revoked passkey stays revoked' USING ERRCODE = 'LP002';
  END IF;
  -- A signature counter that goes backwards is a cloned authenticator; it is never accepted.
  IF NEW."counter" < OLD."counter" THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a passkey counter cannot go backwards' USING ERRCODE = 'LP002';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "Passkey_guard"
    BEFORE INSERT OR UPDATE OR DELETE ON "ledger"."Passkey"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_passkey_write"();

-- ── Challenges ──────────────────────────────────────────────────────────────

CREATE TABLE "ledger"."AuthChallenge" (
    "id"        TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    -- 'register'   creating an account with its first passkey
    -- 'login'      signing in (no user known yet: usernameless)
    -- 'add'        adding a passkey to a signed-in account
    -- 'reauth'     proving presence again before a sensitive change
    "purpose"   TEXT NOT NULL,
    "userId"    TEXT,
    "sessionId" TEXT,
    "challenge" TEXT NOT NULL,
    -- For 'register': the account details being created, held until the passkey is proven.
    "payload"   JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt"    TIMESTAMP(3),

    CONSTRAINT "AuthChallenge_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AuthChallenge_purpose_valid" CHECK ("purpose" IN ('register', 'login', 'add', 'reauth')),
    CONSTRAINT "AuthChallenge_expiry" CHECK ("expiresAt" > "createdAt")
);
CREATE INDEX "AuthChallenge_expiry_idx" ON "ledger"."AuthChallenge"("expiresAt");

-- ── Phone verification (recovery) ───────────────────────────────────────────

CREATE TABLE "ledger"."PhoneVerification" (
    "id"        TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    "userId"    TEXT NOT NULL,
    "purpose"   TEXT NOT NULL,
    -- hex SHA-256 of (id || code). The code itself is never stored.
    "codeHash"  TEXT NOT NULL,
    "attempts"  INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt"    TIMESTAMP(3),

    CONSTRAINT "PhoneVerification_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PhoneVerification_user_fkey" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE CASCADE,
    CONSTRAINT "PhoneVerification_purpose_valid" CHECK ("purpose" IN ('recovery', 'enrollment')),
    CONSTRAINT "PhoneVerification_attempts_bounded" CHECK ("attempts" BETWEEN 0 AND 10)
);
CREATE INDEX "PhoneVerification_user_recent" ON "ledger"."PhoneVerification"("userId", "createdAt" DESC);

-- ── Enrollment grants ───────────────────────────────────────────────────────

CREATE TABLE "ledger"."EnrollmentGrant" (
    "id"          TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    "userId"      TEXT NOT NULL,
    "tokenHash"   TEXT NOT NULL,
    -- 'support:<operator>' - who handed it out.
    "issuedBy"    TEXT NOT NULL,
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt"   TIMESTAMP(3) NOT NULL,
    "redeemedAt"  TIMESTAMP(3),

    CONSTRAINT "EnrollmentGrant_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EnrollmentGrant_user_fkey" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE CASCADE,
    CONSTRAINT "EnrollmentGrant_hash_shape" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$')
);
CREATE UNIQUE INDEX "EnrollmentGrant_tokenHash_key" ON "ledger"."EnrollmentGrant"("tokenHash");

-- ── Sessions ────────────────────────────────────────────────────────────────

-- authMethod: how the person proved who they are when this session was opened.
--   'legacy'        opened by the pre-passkey release (a PIN, at some point in the past). Never
--                   re-proven. Every session that exists when this migration runs is one of these,
--                   and so is any session the previous release creates while this one deploys.
--   'passkey', 'register'   a passkey, just now.
--   'legacy-pin'    a pre-passkey session whose holder just proved the PIN: enrollment only.
--   'recovery', 'grant'   a phone code, just now: enrollment only.
--   'impersonation' support, read-only.
-- Enrollment never opens the books: it ends the enrollment session, and the account then signs in
-- with the passkey it just created ('passkey').
--
-- The defaults are the NARROWEST values on purpose. The previous release keeps serving until this
-- one is live, and its sign-in inserts sessions without naming these columns: those rows must come
-- out unable to see the books, not able to.
ALTER TABLE "public"."Session" ADD COLUMN "authMethod" TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE "public"."Session" ADD COLUMN "scope" TEXT NOT NULL DEFAULT 'enroll-passkey';
ALTER TABLE "public"."Session" ADD COLUMN "reauthAt" TIMESTAMP(3);
ALTER TABLE "public"."Session" ADD CONSTRAINT "Session_scope_valid" CHECK ("scope" IN ('full', 'enroll-passkey'));
ALTER TABLE "public"."Session" ADD CONSTRAINT "Session_authMethod_valid"
    CHECK ("authMethod" IN ('legacy', 'passkey', 'register', 'legacy-pin', 'recovery', 'grant', 'impersonation'));

-- Every session that exists today was opened with a PIN, and the ADD COLUMN defaults above have
-- already narrowed each one to 'legacy' / 'enroll-passkey': nobody is signed out, and nobody keeps
-- PIN-derived access to the books. A 'legacy' session cannot even add a passkey until its holder
-- proves the PIN through it (POST /account/legacy/confirm-pin), which trades it for a fresh, short
-- enrollment session. The session is a bearer token, not a device: a copy of it is as good as the
-- original, which is why the token alone proves nothing and the PIN attempts behind it are few
-- (0014). Support impersonation sessions keep what they had: read-only, 30 minutes.
UPDATE "public"."Session" s SET "authMethod" = 'impersonation', "scope" = 'full'
  FROM "ledger"."LedgerImpersonation" i WHERE i."sessionId" = s."id";

-- From here on the database itself holds the line:
--   * a session that may see the books is only ever CREATED by a passkey (or for support);
--   * no session is ever PROMOTED: enrollment ends the enrollment session, and full access then
--     takes a passkey sign-in, so a copy of any earlier token stays exactly as weak as it was;
--   * who it belongs to, how it was opened and its token never change, and a revoked session
--     stays revoked.
CREATE OR REPLACE FUNCTION "ledger"."guard_auth_session_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF "ledger"."write_mode"() = 'maintenance' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."scope" = 'full' AND NEW."authMethod" NOT IN ('passkey', 'register', 'impersonation') THEN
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

CREATE TRIGGER "Session_guard"
    BEFORE INSERT OR UPDATE ON "public"."Session"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_auth_session_write"();

-- ── Phone verified ──────────────────────────────────────────────────────────

ALTER TABLE "public"."User" ADD COLUMN "phoneVerifiedAt" TIMESTAMP(3);

-- ── Retire 0011's temporary-PIN reset ───────────────────────────────────────

DROP TABLE "ledger"."LedgerCredentialReset";
