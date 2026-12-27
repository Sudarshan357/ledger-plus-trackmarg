-- Workspace type, owner-approved invitations, first-class individual settlement events, and
-- support credential resets. Remediates audit findings C-2, H-3, H-6 and H-8 (see
-- docs/audit/FINAL_AUDIT_2026-10-06.md).
--
-- 1. WORKSPACE TYPE. What kind of account a group is was previously INFERRED: 'individual' on the
--    membership, overridden to 'partnership' the moment a second member existed. Combined with a
--    4-digit group code that authorized joining, anyone could attach themselves to a stranger's
--    private records account and turn it into a partnership. The type is now a fact recorded once,
--    when the account is created, and it never changes.
--
-- 2. MEMBERSHIP. Enforced here, under a lock on the workspace row, so no interleaving of requests
--    can get past it: an individual workspace has exactly one member and can never be joined; a
--    partnership has at most two.
--
-- 3. INVITES. Joining a partnership needs a single-use, expiring, revocable invite created by a
--    member. Only a SHA-256 of the token is stored. The group code no longer authorizes anything.
--
-- 4. INDIVIDUAL SETTLEMENT EVENTS. Closing an individual session with money outstanding used to be
--    possible as a "new session", which froze the balance on a historical row and opened the next
--    period at zero - silently writing the debt off. Now a period with a balance can only close by
--    an explicit event: a settlement (the money changed hands) or a write-off (it never will), each
--    with its amount, direction, actor and time, and for a write-off a reason. The database checks
--    the event against the entries themselves.
--
-- 5. CREDENTIAL RESETS. A support PIN reset is a temporary credential that must be replaced at the
--    next sign-in, and that expires.

-- ── 1. Workspace type ───────────────────────────────────────────────────────

CREATE TABLE "ledger"."Workspace" (
    "groupId"   TEXT NOT NULL,
    "type"      TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Workspace_pkey" PRIMARY KEY ("groupId"),
    CONSTRAINT "Workspace_type_valid" CHECK ("type" IN ('individual', 'partnership')),
    CONSTRAINT "Workspace_group_fkey" FOREIGN KEY ("groupId") REFERENCES "public"."Group"("id") ON DELETE CASCADE
);

-- Every group that has Ledger+ members gets the type its FOUNDING member signed up for. The
-- founder is the 'owner' membership, or failing that the earliest one.
INSERT INTO "ledger"."Workspace" ("groupId", "type")
SELECT g."groupId",
       CASE WHEN (
         SELECT m."mode" FROM "ledger"."LedgerMember" m
          WHERE m."groupId" = g."groupId"
          ORDER BY (m."role" = 'owner') DESC, m."joinedAt" ASC, m."id" ASC
          LIMIT 1
       ) = 'individual' THEN 'individual' ELSE 'partnership' END
  FROM (SELECT DISTINCT "groupId" FROM "ledger"."LedgerMember") g;

CREATE OR REPLACE FUNCTION "ledger"."guard_workspace_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF "ledger"."write_mode"() = 'maintenance' THEN RETURN NEW; END IF;
  IF NEW."groupId" IS DISTINCT FROM OLD."groupId" OR NEW."type" IS DISTINCT FROM OLD."type"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a workspace''s type never changes' USING ERRCODE = 'LP002';
  END IF;
  RETURN NEW;
END
$$;

-- UPDATE only. Deletion happens only through the Group cascade (the operator purge).
CREATE TRIGGER "Workspace_guard"
    BEFORE UPDATE ON "ledger"."Workspace"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_workspace_write"();

-- ── 2. Membership ───────────────────────────────────────────────────────────

-- A member who is in a workspace they should never have been able to join. Their access is
-- refused at authentication; the row is kept, not deleted, because it is evidence.
ALTER TABLE "ledger"."LedgerMember" ADD COLUMN "suspendedAt" TIMESTAMP(3);
ALTER TABLE "ledger"."LedgerMember" ADD COLUMN "suspendedReason" TEXT;

-- Anyone who already got into an individual workspace other than its founder.
UPDATE "ledger"."LedgerMember" m
   SET "suspendedAt" = CURRENT_TIMESTAMP,
       "suspendedReason" = 'joined an individual account, which can never be joined'
  FROM "ledger"."Workspace" w
 WHERE w."groupId" = m."groupId"
   AND w."type" = 'individual'
   AND m."id" <> (
     SELECT f."id" FROM "ledger"."LedgerMember" f
      WHERE f."groupId" = m."groupId"
      ORDER BY (f."role" = 'owner') DESC, f."joinedAt" ASC, f."id" ASC
      LIMIT 1
   );

CREATE OR REPLACE FUNCTION "ledger"."guard_ledger_member_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_workspace "ledger"."Workspace";
  v_members   integer;
BEGIN
  IF "ledger"."write_mode"() = 'maintenance' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW."groupId" IS DISTINCT FROM OLD."groupId" OR NEW."userId" IS DISTINCT FROM OLD."userId"
       OR NEW."mode" IS DISTINCT FROM OLD."mode" OR NEW."role" IS DISTINCT FROM OLD."role"
       OR NEW."joinedAt" IS DISTINCT FROM OLD."joinedAt" THEN
      RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a membership cannot be moved or retyped' USING ERRCODE = 'LP002';
    END IF;
    RETURN NEW;
  END IF;

  -- INSERT. The workspace row lock serializes every join into this workspace; the count below is
  -- a fresh statement, so under READ COMMITTED it sees any join that committed while this waited.
  SELECT * INTO v_workspace FROM "ledger"."Workspace" w WHERE w."groupId" = NEW."groupId" FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: no workspace for this group' USING ERRCODE = 'LP003';
  END IF;

  SELECT count(*) INTO v_members FROM "ledger"."LedgerMember" m WHERE m."groupId" = NEW."groupId";

  IF v_workspace."type" = 'individual' AND v_members >= 1 THEN
    RAISE EXCEPTION 'LEDGER_WORKSPACE_NOT_JOINABLE: an individual account has exactly one member'
      USING ERRCODE = 'LP009';
  END IF;
  IF v_workspace."type" = 'partnership' AND v_members >= 2 THEN
    RAISE EXCEPTION 'LEDGER_MEMBER_LIMIT: a partnership has at most two partners' USING ERRCODE = 'LP010';
  END IF;

  -- The membership's mode is the workspace's type. It is not the client's to choose.
  NEW."mode" := v_workspace."type";
  NEW."joinedAt" := (now() AT TIME ZONE 'UTC');
  RETURN NEW;
END
$$;

CREATE TRIGGER "LedgerMember_guard"
    BEFORE INSERT OR UPDATE OR DELETE ON "ledger"."LedgerMember"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_ledger_member_write"();

-- ── 3. Invites ──────────────────────────────────────────────────────────────

CREATE TABLE "ledger"."LedgerInvite" (
    "id"          TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    "groupId"     TEXT NOT NULL,
    -- hex SHA-256 of the token. The token itself is shown once, to its creator, and never stored.
    "tokenHash"   TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt"   TIMESTAMP(3) NOT NULL,
    "usedAt"      TIMESTAMP(3),
    "usedById"    TEXT,
    "revokedAt"   TIMESTAMP(3),
    "revokedById" TEXT,

    CONSTRAINT "LedgerInvite_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LedgerInvite_group_fkey" FOREIGN KEY ("groupId") REFERENCES "public"."Group"("id") ON DELETE CASCADE,
    CONSTRAINT "LedgerInvite_hash_shape" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "LedgerInvite_used_consistent" CHECK (("usedAt" IS NULL) = ("usedById" IS NULL)),
    CONSTRAINT "LedgerInvite_revoked_consistent" CHECK (("revokedAt" IS NULL) = ("revokedById" IS NULL)),
    CONSTRAINT "LedgerInvite_used_or_revoked" CHECK ("usedAt" IS NULL OR "revokedAt" IS NULL),
    CONSTRAINT "LedgerInvite_expiry_after_creation" CHECK ("expiresAt" > "createdAt")
);

CREATE UNIQUE INDEX "LedgerInvite_tokenHash_key" ON "ledger"."LedgerInvite"("tokenHash");
-- At most one outstanding invite per partnership. Creating a new one revokes the old one first.
CREATE UNIQUE INDEX "LedgerInvite_one_open_per_group"
    ON "ledger"."LedgerInvite"("groupId") WHERE "usedAt" IS NULL AND "revokedAt" IS NULL;

CREATE OR REPLACE FUNCTION "ledger"."guard_invite_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_type text;
BEGIN
  IF "ledger"."write_mode"() = 'maintenance' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_HISTORY_IMMUTABLE: invites are revoked, never deleted' USING ERRCODE = 'LP004';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT w."type" INTO v_type FROM "ledger"."Workspace" w WHERE w."groupId" = NEW."groupId";
    IF v_type IS DISTINCT FROM 'partnership' THEN
      RAISE EXCEPTION 'LEDGER_WORKSPACE_NOT_JOINABLE: only a partnership can invite' USING ERRCODE = 'LP009';
    END IF;
    NEW."createdAt" := (now() AT TIME ZONE 'UTC');
    IF NEW."usedAt" IS NOT NULL OR NEW."revokedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: an invite is created open' USING ERRCODE = 'LP002';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE: an open invite may be used once or revoked once. Nothing else moves.
  IF ROW(NEW."id", NEW."groupId", NEW."tokenHash", NEW."createdById", NEW."createdAt", NEW."expiresAt")
     IS DISTINCT FROM ROW(OLD."id", OLD."groupId", OLD."tokenHash", OLD."createdById", OLD."createdAt", OLD."expiresAt") THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: an invite cannot be edited' USING ERRCODE = 'LP002';
  END IF;
  IF OLD."usedAt" IS NOT NULL OR OLD."revokedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: this invite is already closed' USING ERRCODE = 'LP002';
  END IF;
  IF NEW."usedAt" IS NOT NULL THEN NEW."usedAt" := (now() AT TIME ZONE 'UTC'); END IF;
  IF NEW."revokedAt" IS NOT NULL THEN NEW."revokedAt" := (now() AT TIME ZONE 'UTC'); END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "LedgerInvite_guard"
    BEFORE INSERT OR UPDATE OR DELETE ON "ledger"."LedgerInvite"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_invite_write"();

-- ── 4. Individual settlement events ─────────────────────────────────────────

-- A session total can exceed what one entry may hold. Widened so the frozen figure always fits.
ALTER TABLE "ledger"."IndividualSession" ALTER COLUMN "outstanding" TYPE DECIMAL(18,2);

ALTER TABLE "ledger"."IndividualSession" DROP CONSTRAINT "IndividualSession_closeReason_valid";
ALTER TABLE "ledger"."IndividualSession" ADD CONSTRAINT "IndividualSession_closeReason_valid"
    CHECK ("closeReason" IS NULL OR "closeReason" IN ('settled', 'written_off', 'new_session'));

CREATE TABLE "ledger"."IndividualSettlement" (
    "id"          TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    "sessionId"   TEXT NOT NULL,
    "ledgerId"    TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    -- 'settlement': the money changed hands. 'write_off': it never will, and the owner says why.
    "kind"        TEXT NOT NULL,
    -- Always positive: the size of the balance this event closes. Direction says which way.
    "amount"      DECIMAL(18,2) NOT NULL,
    -- 'person_to_owner': the person owed the owner. 'owner_to_person': the owner owed the person.
    "direction"   TEXT NOT NULL,
    "method"      TEXT,
    "reference"   TEXT NOT NULL DEFAULT '',
    "note"        TEXT NOT NULL DEFAULT '',
    "reason"      TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IndividualSettlement_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "IndividualSettlement_kind_valid" CHECK ("kind" IN ('settlement', 'write_off')),
    CONSTRAINT "IndividualSettlement_amount_positive" CHECK ("amount" > 0),
    CONSTRAINT "IndividualSettlement_direction_valid" CHECK ("direction" IN ('person_to_owner', 'owner_to_person')),
    CONSTRAINT "IndividualSettlement_method_valid"
        CHECK ("method" IS NULL OR "method" IN ('cash', 'upi', 'bank_transfer', 'cheque', 'other')),
    CONSTRAINT "IndividualSettlement_reference_length" CHECK (char_length("reference") <= 120),
    CONSTRAINT "IndividualSettlement_note_length" CHECK (char_length("note") <= 500),
    CONSTRAINT "IndividualSettlement_writeoff_has_reason"
        CHECK ("kind" <> 'write_off' OR char_length(btrim(coalesce("reason", ''))) >= 3),
    CONSTRAINT "IndividualSettlement_reason_length" CHECK ("reason" IS NULL OR char_length("reason") <= 500),
    CONSTRAINT "IndividualSettlement_by_owner" CHECK ("createdById" = "ownerUserId"),
    CONSTRAINT "IndividualSettlement_session_fkey" FOREIGN KEY ("sessionId", "ledgerId")
        REFERENCES "ledger"."IndividualSession"("id", "ledgerId") ON DELETE CASCADE
);

-- One closing event per session.
CREATE UNIQUE INDEX "IndividualSettlement_sessionId_key" ON "ledger"."IndividualSettlement"("sessionId");
CREATE INDEX "IndividualSettlement_ledger_idx" ON "ledger"."IndividualSettlement"("ledgerId", "createdAt" DESC);

-- The live outstanding of a session, in exactly the sense every screen uses: the signed sum of
-- its non-voided entries. The SQL statement of the signs, kept beside the check that uses it.
CREATE OR REPLACE FUNCTION "ledger"."individual_session_outstanding"(p_session_id text) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(CASE WHEN e."kind" IN ('expense', 'payment_made') THEN e."amount"
                           WHEN e."kind" IN ('incoming', 'payment_received') THEN -e."amount" END), 0)
    FROM "ledger"."IndividualEntry" e
   WHERE e."sessionId" = p_session_id AND e."voidedAt" IS NULL
$$;

CREATE OR REPLACE FUNCTION "ledger"."guard_individual_settlement_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_session     "ledger"."IndividualSession";
  v_outstanding numeric;
BEGIN
  IF "ledger"."write_mode"() = 'maintenance' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'LEDGER_HISTORY_IMMUTABLE: a settlement or write-off is final' USING ERRCODE = 'LP004';
  END IF;

  -- Same lock order as every entry write: session first.
  SELECT * INTO v_session FROM "ledger"."IndividualSession" s WHERE s."id" = NEW."sessionId" FOR UPDATE;
  IF NOT FOUND OR v_session."ledgerId" <> NEW."ledgerId" OR v_session."ownerUserId" <> NEW."ownerUserId" THEN
    RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: settlement does not match its session' USING ERRCODE = 'LP003';
  END IF;
  IF v_session."status" <> 'active' THEN
    RAISE EXCEPTION 'LEDGER_SESSION_CLOSED: session % is already closed', v_session."seq" USING ERRCODE = 'LP001';
  END IF;

  v_outstanding := "ledger"."individual_session_outstanding"(NEW."sessionId");
  IF v_outstanding = 0 THEN
    RAISE EXCEPTION 'LEDGER_SETTLEMENT_MISMATCH: there is nothing outstanding to settle' USING ERRCODE = 'LP011';
  END IF;
  -- The event must close exactly what is owed, in the direction it is owed.
  IF NEW."amount" <> abs(v_outstanding)
     OR NEW."direction" <> (CASE WHEN v_outstanding > 0 THEN 'person_to_owner' ELSE 'owner_to_person' END) THEN
    RAISE EXCEPTION 'LEDGER_SETTLEMENT_MISMATCH: the event does not match the outstanding balance' USING ERRCODE = 'LP011';
  END IF;

  NEW."createdAt" := (now() AT TIME ZONE 'UTC');
  RETURN NEW;
END
$$;

CREATE TRIGGER "IndividualSettlement_guard"
    BEFORE INSERT OR UPDATE OR DELETE ON "ledger"."IndividualSettlement"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_individual_settlement_write"();
CREATE TRIGGER "IndividualSettlement_no_truncate"
    BEFORE TRUNCATE ON "ledger"."IndividualSettlement"
    FOR EACH STATEMENT EXECUTE FUNCTION "ledger"."guard_append_only"('maintenance');

-- The session guard, extended: closing now has to account for every rupee. Unchanged from 0009
-- except for the block marked NEW.
CREATE OR REPLACE FUNCTION "ledger"."guard_individual_session_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_outstanding numeric;
  v_event       "ledger"."IndividualSettlement";
BEGIN
  IF "ledger"."write_mode"() = 'maintenance' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_HISTORY_IMMUTABLE: sessions are closed, never deleted' USING ERRCODE = 'LP004';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW."startedAt" := (now() AT TIME ZONE 'UTC');
    IF NEW."status" <> 'active' THEN
      RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a session is opened active' USING ERRCODE = 'LP002';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."ledgerId" IS DISTINCT FROM OLD."ledgerId"
     OR NEW."ownerUserId" IS DISTINCT FROM OLD."ownerUserId"
     OR NEW."seq" IS DISTINCT FROM OLD."seq"
     OR NEW."startedAt" IS DISTINCT FROM OLD."startedAt" THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a session''s identity cannot change' USING ERRCODE = 'LP002';
  END IF;

  IF OLD."status" = 'closed' THEN
    IF NEW."status" IS DISTINCT FROM OLD."status"
       OR NEW."closedAt" IS DISTINCT FROM OLD."closedAt"
       OR NEW."closedById" IS DISTINCT FROM OLD."closedById"
       OR NEW."closeReason" IS DISTINCT FROM OLD."closeReason"
       OR NEW."settled" IS DISTINCT FROM OLD."settled"
       OR NEW."outstanding" IS DISTINCT FROM OLD."outstanding"
       OR NEW."summary" IS DISTINCT FROM OLD."summary" THEN
      RAISE EXCEPTION 'LEDGER_SESSION_CLOSED: session % is closed and its result is final', OLD."seq"
        USING ERRCODE = 'LP001';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW."status" = 'closed' THEN
    NEW."closedAt" := (now() AT TIME ZONE 'UTC');

    -- NEW: the frozen figure is the entries' own total, never a number the caller supplies, and a
    -- balance can only be closed by an event that accounts for it.
    v_outstanding := "ledger"."individual_session_outstanding"(OLD."id");
    IF NEW."outstanding" IS DISTINCT FROM v_outstanding THEN
      RAISE EXCEPTION 'LEDGER_SETTLEMENT_MISMATCH: the frozen outstanding does not match the entries' USING ERRCODE = 'LP011';
    END IF;
    SELECT * INTO v_event FROM "ledger"."IndividualSettlement" x WHERE x."sessionId" = OLD."id";
    IF v_outstanding = 0 THEN
      IF NEW."closeReason" <> 'new_session' OR FOUND THEN
        RAISE EXCEPTION 'LEDGER_SETTLEMENT_MISMATCH: a square session closes as a new session, with no settlement'
          USING ERRCODE = 'LP011';
      END IF;
    ELSE
      IF NOT FOUND THEN
        RAISE EXCEPTION 'LEDGER_OUTSTANDING_UNRESOLVED: settle or write off the outstanding balance before closing'
          USING ERRCODE = 'LP012';
      END IF;
      IF NEW."closeReason" IS DISTINCT FROM (CASE v_event."kind" WHEN 'settlement' THEN 'settled' ELSE 'written_off' END) THEN
        RAISE EXCEPTION 'LEDGER_SETTLEMENT_MISMATCH: the close reason does not match its settlement event'
          USING ERRCODE = 'LP011';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END
$$;

-- ── 5. Credential resets ────────────────────────────────────────────────────

-- Present while an account is signing in with a support-issued temporary PIN. Every session it
-- opens can do nothing but change the PIN; the row is removed when it is changed.
CREATE TABLE "ledger"."LedgerCredentialReset" (
    "userId"    TEXT NOT NULL,
    "resetById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LedgerCredentialReset_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "LedgerCredentialReset_user_fkey" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE CASCADE,
    CONSTRAINT "LedgerCredentialReset_expiry" CHECK ("expiresAt" > "createdAt")
);

-- ── TRUNCATE guards on the financial tables ────────────────────────────────
-- Row triggers do not fire on TRUNCATE, so until now a single statement could empty the books
-- without touching any guard above.

CREATE TRIGGER "LedgerTransaction_no_truncate" BEFORE TRUNCATE ON "ledger"."LedgerTransaction"
    FOR EACH STATEMENT EXECUTE FUNCTION "ledger"."guard_append_only"('maintenance');
CREATE TRIGGER "LedgerSession_no_truncate" BEFORE TRUNCATE ON "ledger"."LedgerSession"
    FOR EACH STATEMENT EXECUTE FUNCTION "ledger"."guard_append_only"('maintenance');
CREATE TRIGGER "LedgerSettlement_no_truncate" BEFORE TRUNCATE ON "ledger"."LedgerSettlement"
    FOR EACH STATEMENT EXECUTE FUNCTION "ledger"."guard_append_only"('maintenance');
CREATE TRIGGER "LedgerSettlementRevision_no_truncate" BEFORE TRUNCATE ON "ledger"."LedgerSettlementRevision"
    FOR EACH STATEMENT EXECUTE FUNCTION "ledger"."guard_append_only"('maintenance');
CREATE TRIGGER "IndividualEntry_no_truncate" BEFORE TRUNCATE ON "ledger"."IndividualEntry"
    FOR EACH STATEMENT EXECUTE FUNCTION "ledger"."guard_append_only"('maintenance');
CREATE TRIGGER "IndividualSession_no_truncate" BEFORE TRUNCATE ON "ledger"."IndividualSession"
    FOR EACH STATEMENT EXECUTE FUNCTION "ledger"."guard_append_only"('maintenance');
CREATE TRIGGER "LedgerMember_no_truncate" BEFORE TRUNCATE ON "ledger"."LedgerMember"
    FOR EACH STATEMENT EXECUTE FUNCTION "ledger"."guard_append_only"('maintenance');
