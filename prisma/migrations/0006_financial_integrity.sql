-- Financial integrity, enforced by the database rather than only by the routes.
--
-- Before this migration a closed session's transactions could be edited, soft-deleted and
-- permanently deleted through the ordinary endpoints; a transaction could commit into a session
-- that a concurrent close had already settled; approvals were not bound to the state they
-- approved; and deleting a group erased its audit trail. See docs/SECURITY_AUDIT.md.
--
-- The design, in one paragraph. Every write to a transaction row passes a trigger that locks the
-- owning session row (SELECT ... FOR UPDATE), refuses the write unless the session is active, and
-- bumps the session's version. Closing a session takes the same row lock first. Under READ
-- COMMITTED the two therefore serialize on one row: if the close commits first, the insert's lock
-- returns the closed row and the insert is refused; if the insert commits first, the close's next
-- statement sees it and settles it. There is no third ordering. Settlement figures, closed
-- sessions and the audit trail can only change through narrowly-scoped, transaction-local write
-- modes that the application sets for exactly one operation.
--
-- Written to apply cleanly to an existing database: new constraints are added NOT VALID (enforced
-- for every new write) and then validated where the existing data allows, with a WARNING rather
-- than a failed deploy where it does not. `npm run db:verify` reports any such legacy rows.

-- ── Helpers ─────────────────────────────────────────────────────────────────

-- The transaction-local write mode. '' for ordinary requests; 'amend' while amending a settled
-- session; 'maintenance' for operator-run purges; 'audit_retention' for audit retention jobs.
CREATE OR REPLACE FUNCTION "ledger"."write_mode"() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('ledger.write_mode', true), '')
$$;

CREATE OR REPLACE FUNCTION "ledger"."_try_validate"(p_table text, p_constraint text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', p_table, p_constraint);
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Constraint % on % is enforced for new writes but existing rows violate it: %',
    p_constraint, p_table, SQLERRM;
END
$$;

-- ── Sessions ────────────────────────────────────────────────────────────────

ALTER TABLE "ledger"."LedgerSession" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "ledger"."LedgerSession"
    ADD CONSTRAINT "LedgerSession_status_valid" CHECK ("status" IN ('active', 'closed')) NOT VALID;
ALTER TABLE "ledger"."LedgerSession"
    ADD CONSTRAINT "LedgerSession_closed_iff_closedAt"
    CHECK (("status" = 'closed') = ("closedAt" IS NOT NULL)) NOT VALID;
ALTER TABLE "ledger"."LedgerSession"
    ADD CONSTRAINT "LedgerSession_closedById_fkey" FOREIGN KEY ("closedById")
    REFERENCES "public"."User"("id") ON DELETE NO ACTION NOT VALID;

SELECT "ledger"."_try_validate"('"ledger"."LedgerSession"', 'LedgerSession_status_valid');
SELECT "ledger"."_try_validate"('"ledger"."LedgerSession"', 'LedgerSession_closed_iff_closedAt');
SELECT "ledger"."_try_validate"('"ledger"."LedgerSession"', 'LedgerSession_closedById_fkey');

ALTER TABLE "ledger"."LedgerMember"
    ADD CONSTRAINT "LedgerMember_role_valid" CHECK ("role" IN ('owner', 'partner')) NOT VALID;
SELECT "ledger"."_try_validate"('"ledger"."LedgerMember"', 'LedgerMember_role_valid');

-- ── Transactions: correction lineage and actor integrity ───────────────────

-- A reversal cancels exactly one historical entry; a correction replaces one. Both carry a reason.
-- The original is never touched: its history is the point.
ALTER TABLE "ledger"."LedgerTransaction"
    ADD COLUMN "reversalOfId"   TEXT,
    ADD COLUMN "correctionOfId" TEXT,
    ADD COLUMN "reason"         TEXT;

ALTER TABLE "ledger"."LedgerTransaction"
    ADD CONSTRAINT "LedgerTransaction_reversalOfId_fkey" FOREIGN KEY ("reversalOfId")
    REFERENCES "ledger"."LedgerTransaction"("id") ON DELETE NO ACTION;
ALTER TABLE "ledger"."LedgerTransaction"
    ADD CONSTRAINT "LedgerTransaction_correctionOfId_fkey" FOREIGN KEY ("correctionOfId")
    REFERENCES "ledger"."LedgerTransaction"("id") ON DELETE NO ACTION;
ALTER TABLE "ledger"."LedgerTransaction"
    ADD CONSTRAINT "LedgerTransaction_single_lineage"
    CHECK ("reversalOfId" IS NULL OR "correctionOfId" IS NULL);
ALTER TABLE "ledger"."LedgerTransaction"
    ADD CONSTRAINT "LedgerTransaction_lineage_has_reason"
    CHECK (("reversalOfId" IS NULL AND "correctionOfId" IS NULL) OR char_length(btrim(coalesce("reason", ''))) >= 3);
ALTER TABLE "ledger"."LedgerTransaction"
    ADD CONSTRAINT "LedgerTransaction_notes_length" CHECK (char_length("notes") <= 500) NOT VALID;

-- At most one live reversal per original, so a correction cannot be applied twice.
CREATE UNIQUE INDEX "LedgerTransaction_one_live_reversal"
    ON "ledger"."LedgerTransaction"("reversalOfId")
    WHERE "reversalOfId" IS NOT NULL AND "deletedAt" IS NULL;
CREATE INDEX "LedgerTransaction_correctionOfId_idx"
    ON "ledger"."LedgerTransaction"("correctionOfId") WHERE "correctionOfId" IS NOT NULL;

-- Actor columns. NO ACTION (checked at end of statement) rather than RESTRICT, so an operator purge
-- that deletes a whole group - users and transactions together - still succeeds, while deleting a
-- single partner who has financial history fails. Partners are deactivated, never deleted.
ALTER TABLE "ledger"."LedgerTransaction"
    ADD CONSTRAINT "LedgerTransaction_ownerId_fkey" FOREIGN KEY ("ownerId")
    REFERENCES "public"."User"("id") ON DELETE NO ACTION NOT VALID;
ALTER TABLE "ledger"."LedgerTransaction"
    ADD CONSTRAINT "LedgerTransaction_createdById_fkey" FOREIGN KEY ("createdById")
    REFERENCES "public"."User"("id") ON DELETE NO ACTION NOT VALID;
ALTER TABLE "ledger"."LedgerTransaction"
    ADD CONSTRAINT "LedgerTransaction_updatedById_fkey" FOREIGN KEY ("updatedById")
    REFERENCES "public"."User"("id") ON DELETE NO ACTION NOT VALID;
ALTER TABLE "ledger"."LedgerTransaction"
    ADD CONSTRAINT "LedgerTransaction_deletedById_fkey" FOREIGN KEY ("deletedById")
    REFERENCES "public"."User"("id") ON DELETE NO ACTION NOT VALID;

SELECT "ledger"."_try_validate"('"ledger"."LedgerTransaction"', 'LedgerTransaction_notes_length');
SELECT "ledger"."_try_validate"('"ledger"."LedgerTransaction"', 'LedgerTransaction_ownerId_fkey');
SELECT "ledger"."_try_validate"('"ledger"."LedgerTransaction"', 'LedgerTransaction_createdById_fkey');
SELECT "ledger"."_try_validate"('"ledger"."LedgerTransaction"', 'LedgerTransaction_updatedById_fkey');
SELECT "ledger"."_try_validate"('"ledger"."LedgerTransaction"', 'LedgerTransaction_deletedById_fkey');

-- ── Deterministic digests ──────────────────────────────────────────────────
-- Computed in SQL so that the approval, the settlement and the verifier all use one definition.
-- jsonb_build_array gives unambiguous escaping; numeric(14,2)::text always renders two decimals.

CREATE OR REPLACE FUNCTION "ledger"."transaction_canonical"(t "ledger"."LedgerTransaction") RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_array(
    t."id", t."sessionId", t."ownerId", t."type", t."category", t."amount"::text,
    to_char(t."date", 'YYYY-MM-DD'), t."notes", t."reversalOfId", t."correctionOfId"
  )::text
$$;

-- One entry: its financial content plus whether it has been deleted.
CREATE OR REPLACE FUNCTION "ledger"."transaction_digest"(p_id text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(
    "ledger"."transaction_canonical"(t) || '|' || CASE WHEN t."deletedAt" IS NULL THEN 'live' ELSE 'deleted' END,
    'UTF8')), 'hex')
  FROM "ledger"."LedgerTransaction" t WHERE t."id" = p_id
$$;

-- A session's financial state: every live entry, in a collation-independent order.
CREATE OR REPLACE FUNCTION "ledger"."session_transaction_digest"(p_session_id text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(
    p_session_id || ':' || coalesce(
      string_agg("ledger"."transaction_canonical"(t), E'\n' ORDER BY t."id" COLLATE "C"), ''),
    'UTF8')), 'hex')
  FROM "ledger"."LedgerTransaction" t
  WHERE t."sessionId" = p_session_id AND t."deletedAt" IS NULL
$$;

-- ── The session gate ────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION "ledger"."guard_transaction_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_mode      text := "ledger"."write_mode"();
  v_row       "ledger"."LedgerTransaction";
  v_session   "ledger"."LedgerSession";
  v_original  "ledger"."LedgerTransaction";
BEGIN
  IF v_mode = 'maintenance' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN v_row := OLD; ELSE v_row := NEW; END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW."id" IS DISTINCT FROM OLD."id"
       OR NEW."groupId" IS DISTINCT FROM OLD."groupId"
       OR NEW."sessionId" IS DISTINCT FROM OLD."sessionId"
       OR NEW."ownerId" IS DISTINCT FROM OLD."ownerId"
       OR NEW."createdById" IS DISTINCT FROM OLD."createdById"
       OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
       OR NEW."sourceId" IS DISTINCT FROM OLD."sourceId"
       OR NEW."reversalOfId" IS DISTINCT FROM OLD."reversalOfId"
       OR NEW."correctionOfId" IS DISTINCT FROM OLD."correctionOfId"
       OR NEW."reason" IS DISTINCT FROM OLD."reason" THEN
      RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: an entry''s identity, owner and lineage cannot change'
        USING ERRCODE = 'LP002';
    END IF;
    IF OLD."deletedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a deleted entry cannot be edited or restored'
        USING ERRCODE = 'LP002';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' AND OLD."deletedAt" IS NULL THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: an entry must be moved to Deleted Records before it is destroyed'
      USING ERRCODE = 'LP002';
  END IF;

  -- Lock the session. Under READ COMMITTED this returns the newest committed version of the row
  -- once any concurrent close has finished, which is what makes the status check race-free.
  SELECT * INTO v_session FROM "ledger"."LedgerSession" s WHERE s."id" = v_row."sessionId" FOR UPDATE;
  IF NOT FOUND OR v_session."groupId" <> v_row."groupId" THEN
    RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: session does not belong to this group' USING ERRCODE = 'LP003';
  END IF;
  IF v_session."status" <> 'active' AND NOT (TG_OP = 'INSERT' AND v_mode = 'amend') THEN
    RAISE EXCEPTION 'LEDGER_SESSION_CLOSED: session % is closed and its entries are immutable', v_session."seq"
      USING ERRCODE = 'LP001';
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- Tenant integrity: the owner and the recorder are partners in this very group.
    IF NOT EXISTS (SELECT 1 FROM "ledger"."LedgerMember" m WHERE m."groupId" = NEW."groupId" AND m."userId" = NEW."ownerId")
       OR NOT EXISTS (SELECT 1 FROM "ledger"."LedgerMember" m WHERE m."groupId" = NEW."groupId" AND m."userId" = NEW."createdById") THEN
      RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: owner and recorder must be partners in this group' USING ERRCODE = 'LP003';
    END IF;

    IF NEW."reversalOfId" IS NOT NULL THEN
      SELECT * INTO v_original FROM "ledger"."LedgerTransaction" o WHERE o."id" = NEW."reversalOfId";
      IF NOT FOUND
         OR v_original."groupId" <> NEW."groupId"
         OR v_original."reversalOfId" IS NOT NULL
         OR v_original."deletedAt" IS NOT NULL
         OR v_original."type" <> NEW."type"
         OR v_original."category" <> NEW."category"
         OR v_original."amount" <> NEW."amount"
         OR v_original."ownerId" <> NEW."ownerId" THEN
        RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: a reversal must mirror a live, non-reversal entry of the same group'
          USING ERRCODE = 'LP003';
      END IF;
    END IF;

    IF NEW."correctionOfId" IS NOT NULL THEN
      SELECT * INTO v_original FROM "ledger"."LedgerTransaction" o WHERE o."id" = NEW."correctionOfId";
      IF NOT FOUND OR v_original."groupId" <> NEW."groupId" THEN
        RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: a correction must refer to an entry of the same group'
          USING ERRCODE = 'LP003';
      END IF;
    END IF;
  END IF;

  UPDATE "ledger"."LedgerSession" s SET "version" = s."version" + 1 WHERE s."id" = v_session."id";

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "LedgerTransaction_guard"
    BEFORE INSERT OR UPDATE OR DELETE ON "ledger"."LedgerTransaction"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_transaction_write"();

CREATE OR REPLACE FUNCTION "ledger"."guard_session_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_mode text := "ledger"."write_mode"();
BEGIN
  IF v_mode = 'maintenance' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_HISTORY_IMMUTABLE: accounting sessions are never deleted' USING ERRCODE = 'LP004';
  END IF;

  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."groupId" IS DISTINCT FROM OLD."groupId"
     OR NEW."seq" IS DISTINCT FROM OLD."seq" OR NEW."startedAt" IS DISTINCT FROM OLD."startedAt" THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a session''s identity cannot change' USING ERRCODE = 'LP002';
  END IF;

  IF OLD."status" = 'closed' THEN
    IF NEW."status" <> 'closed' OR NEW."closedAt" IS DISTINCT FROM OLD."closedAt"
       OR NEW."closedById" IS DISTINCT FROM OLD."closedById" THEN
      RAISE EXCEPTION 'LEDGER_SESSION_CLOSED: a closed session cannot be reopened or re-stamped' USING ERRCODE = 'LP001';
    END IF;
    IF NEW."version" <> OLD."version" AND v_mode <> 'amend' THEN
      RAISE EXCEPTION 'LEDGER_SESSION_CLOSED: a closed session only changes through an approved amendment'
        USING ERRCODE = 'LP001';
    END IF;
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER "LedgerSession_guard"
    BEFORE UPDATE OR DELETE ON "ledger"."LedgerSession"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_session_write"();

-- ── Settlements: version, digest, and immutable figures ────────────────────

ALTER TABLE "ledger"."LedgerSettlement"
    ADD COLUMN "version"           INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN "transactionDigest" TEXT,
    ADD COLUMN "sessionVersion"    INTEGER;

-- Legacy settlements are stamped with the digest of what their session holds today. If that
-- history was already altered before this migration the figures will not reconcile with it, and
-- `npm run db:verify` says so; the digest does not pretend otherwise.
UPDATE "ledger"."LedgerSettlement" st
   SET "transactionDigest" = "ledger"."session_transaction_digest"(st."sessionId"),
       "sessionVersion" = s."version"
  FROM "ledger"."LedgerSession" s
 WHERE s."id" = st."sessionId";

ALTER TABLE "ledger"."LedgerSettlement"
    ADD CONSTRAINT "LedgerSettlement_amount_nonnegative" CHECK ("amount" >= 0) NOT VALID;
ALTER TABLE "ledger"."LedgerSettlement"
    ADD CONSTRAINT "LedgerSettlement_parties_consistent"
    CHECK ((("fromUserId" IS NULL) = ("toUserId" IS NULL))
           AND ("fromUserId" IS NULL OR "fromUserId" <> "toUserId")) NOT VALID;
ALTER TABLE "ledger"."LedgerSettlement"
    ADD CONSTRAINT "LedgerSettlement_paid_consistent"
    CHECK (("paidAt" IS NULL) = ("paidById" IS NULL)) NOT VALID;
ALTER TABLE "ledger"."LedgerSettlement"
    ADD CONSTRAINT "LedgerSettlement_createdById_fkey" FOREIGN KEY ("createdById")
    REFERENCES "public"."User"("id") ON DELETE NO ACTION NOT VALID;
ALTER TABLE "ledger"."LedgerSettlement"
    ADD CONSTRAINT "LedgerSettlement_paidById_fkey" FOREIGN KEY ("paidById")
    REFERENCES "public"."User"("id") ON DELETE NO ACTION NOT VALID;
ALTER TABLE "ledger"."LedgerSettlement"
    ADD CONSTRAINT "LedgerSettlement_fromUserId_fkey" FOREIGN KEY ("fromUserId")
    REFERENCES "public"."User"("id") ON DELETE NO ACTION NOT VALID;
ALTER TABLE "ledger"."LedgerSettlement"
    ADD CONSTRAINT "LedgerSettlement_toUserId_fkey" FOREIGN KEY ("toUserId")
    REFERENCES "public"."User"("id") ON DELETE NO ACTION NOT VALID;

SELECT "ledger"."_try_validate"('"ledger"."LedgerSettlement"', 'LedgerSettlement_amount_nonnegative');
SELECT "ledger"."_try_validate"('"ledger"."LedgerSettlement"', 'LedgerSettlement_parties_consistent');
SELECT "ledger"."_try_validate"('"ledger"."LedgerSettlement"', 'LedgerSettlement_paid_consistent');
SELECT "ledger"."_try_validate"('"ledger"."LedgerSettlement"', 'LedgerSettlement_createdById_fkey');
SELECT "ledger"."_try_validate"('"ledger"."LedgerSettlement"', 'LedgerSettlement_paidById_fkey');
SELECT "ledger"."_try_validate"('"ledger"."LedgerSettlement"', 'LedgerSettlement_fromUserId_fkey');
SELECT "ledger"."_try_validate"('"ledger"."LedgerSettlement"', 'LedgerSettlement_toUserId_fkey');

-- Every superseded state of a settlement, kept whole. An amendment writes one of these before it
-- restamps the figures, so any version a partner ever agreed to can be reconstructed exactly.
CREATE TABLE "ledger"."LedgerSettlementRevision" (
    "id"                TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    "settlementId"      TEXT NOT NULL,
    "groupId"           TEXT NOT NULL,
    "version"           INTEGER NOT NULL,
    "totalReceived"     DECIMAL(14,2) NOT NULL,
    "totalExpense"      DECIMAL(14,2) NOT NULL,
    "totalProfit"       DECIMAL(14,2) NOT NULL,
    "sharePerPartner"   DECIMAL(14,2) NOT NULL,
    "fromUserId"        TEXT,
    "fromUserName"      TEXT NOT NULL,
    "toUserId"          TEXT,
    "toUserName"        TEXT NOT NULL,
    "amount"            DECIMAL(14,2) NOT NULL,
    "summary"           JSONB NOT NULL,
    "transactionDigest" TEXT,
    "sessionVersion"    INTEGER,
    "reason"            TEXT NOT NULL,
    "supersededById"    TEXT NOT NULL,
    "supersededAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerSettlementRevision_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LedgerSettlementRevision_settlementId_version_key"
    ON "ledger"."LedgerSettlementRevision"("settlementId", "version");
ALTER TABLE "ledger"."LedgerSettlementRevision"
    ADD CONSTRAINT "LedgerSettlementRevision_settlementId_fkey" FOREIGN KEY ("settlementId")
    REFERENCES "ledger"."LedgerSettlement"("id") ON DELETE NO ACTION;
ALTER TABLE "ledger"."LedgerSettlementRevision"
    ADD CONSTRAINT "LedgerSettlementRevision_groupId_fkey" FOREIGN KEY ("groupId")
    REFERENCES "public"."Group"("id") ON DELETE CASCADE;

CREATE OR REPLACE FUNCTION "ledger"."guard_settlement_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_mode    text := "ledger"."write_mode"();
  v_session "ledger"."LedgerSession";
  v_figures boolean;
BEGIN
  IF v_mode = 'maintenance' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_HISTORY_IMMUTABLE: settlements are never deleted' USING ERRCODE = 'LP004';
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT * INTO v_session FROM "ledger"."LedgerSession" s WHERE s."id" = NEW."sessionId";
    IF NOT FOUND OR v_session."groupId" <> NEW."groupId" OR v_session."seq" <> NEW."seq" THEN
      RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: settlement does not match its session' USING ERRCODE = 'LP003';
    END IF;
    NEW."version" := 1;
    RETURN NEW;
  END IF;

  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."groupId" IS DISTINCT FROM OLD."groupId"
     OR NEW."sessionId" IS DISTINCT FROM OLD."sessionId" OR NEW."seq" IS DISTINCT FROM OLD."seq"
     OR NEW."startedAt" IS DISTINCT FROM OLD."startedAt" OR NEW."closedAt" IS DISTINCT FROM OLD."closedAt"
     OR NEW."createdById" IS DISTINCT FROM OLD."createdById" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a settlement''s identity cannot change' USING ERRCODE = 'LP002';
  END IF;

  v_figures := ROW(NEW."totalReceived", NEW."totalExpense", NEW."totalProfit", NEW."sharePerPartner",
                   NEW."fromUserId", NEW."fromUserName", NEW."toUserId", NEW."toUserName", NEW."amount",
                   NEW."summary", NEW."transactionDigest", NEW."sessionVersion", NEW."amendedAt",
                   NEW."amendmentCount", NEW."originalAmount")
       IS DISTINCT FROM
               ROW(OLD."totalReceived", OLD."totalExpense", OLD."totalProfit", OLD."sharePerPartner",
                   OLD."fromUserId", OLD."fromUserName", OLD."toUserId", OLD."toUserName", OLD."amount",
                   OLD."summary", OLD."transactionDigest", OLD."sessionVersion", OLD."amendedAt",
                   OLD."amendmentCount", OLD."originalAmount");

  IF v_figures THEN
    IF v_mode <> 'amend' THEN
      RAISE EXCEPTION 'LEDGER_SETTLEMENT_IMMUTABLE: settlement figures only change through an approved amendment'
        USING ERRCODE = 'LP005';
    END IF;
    IF OLD."paidAt" IS NOT NULL OR NEW."paidAt" IS DISTINCT FROM OLD."paidAt" THEN
      RAISE EXCEPTION 'LEDGER_SETTLEMENT_PAID: a settlement marked paid cannot be amended' USING ERRCODE = 'LP006';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "ledger"."LedgerSettlementRevision" r
                    WHERE r."settlementId" = OLD."id" AND r."version" = OLD."version") THEN
      RAISE EXCEPTION 'LEDGER_SETTLEMENT_IMMUTABLE: the superseded version must be preserved first'
        USING ERRCODE = 'LP005';
    END IF;
  END IF;

  -- Every change to a settlement - figures or payment state - is a new version.
  NEW."version" := OLD."version" + 1;
  RETURN NEW;
END
$$;

CREATE TRIGGER "LedgerSettlement_guard"
    BEFORE INSERT OR UPDATE OR DELETE ON "ledger"."LedgerSettlement"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_settlement_write"();

-- ── Approvals: bound to a version of the state they authorize ──────────────

ALTER TABLE "ledger"."LedgerApproval"
    ADD COLUMN "boundVersion" INTEGER,
    ADD COLUMN "boundDigest"  TEXT,
    ADD COLUMN "reason"       TEXT;

ALTER TABLE "ledger"."LedgerApproval" DROP CONSTRAINT "LedgerApproval_kind_valid";
ALTER TABLE "ledger"."LedgerApproval"
    ADD CONSTRAINT "LedgerApproval_kind_valid"
    CHECK ("kind" IN ('close_session', 'amend_settlement', 'mark_paid', 'unmark_paid',
                      'edit_transaction', 'delete_transaction', 'correct_transaction'));
ALTER TABLE "ledger"."LedgerApproval" DROP CONSTRAINT "LedgerApproval_status_valid";
ALTER TABLE "ledger"."LedgerApproval"
    ADD CONSTRAINT "LedgerApproval_status_valid"
    CHECK ("status" IN ('pending', 'approved', 'rejected', 'cancelled', 'superseded'));
ALTER TABLE "ledger"."LedgerApproval"
    ADD CONSTRAINT "LedgerApproval_decision_consistent"
    CHECK (("status" = 'pending') = ("decidedAt" IS NULL)) NOT VALID;
ALTER TABLE "ledger"."LedgerApproval"
    ADD CONSTRAINT "LedgerApproval_requestedById_fkey" FOREIGN KEY ("requestedById")
    REFERENCES "public"."User"("id") ON DELETE NO ACTION NOT VALID;
ALTER TABLE "ledger"."LedgerApproval"
    ADD CONSTRAINT "LedgerApproval_decidedById_fkey" FOREIGN KEY ("decidedById")
    REFERENCES "public"."User"("id") ON DELETE NO ACTION NOT VALID;
ALTER TABLE "ledger"."LedgerApproval"
    ADD CONSTRAINT "LedgerApproval_sessionId_fkey" FOREIGN KEY ("sessionId")
    REFERENCES "ledger"."LedgerSession"("id") ON DELETE NO ACTION NOT VALID;
ALTER TABLE "ledger"."LedgerApproval"
    ADD CONSTRAINT "LedgerApproval_settlementId_fkey" FOREIGN KEY ("settlementId")
    REFERENCES "ledger"."LedgerSettlement"("id") ON DELETE NO ACTION NOT VALID;
ALTER TABLE "ledger"."LedgerApproval"
    ADD CONSTRAINT "LedgerApproval_transactionId_fkey" FOREIGN KEY ("transactionId")
    REFERENCES "ledger"."LedgerTransaction"("id") ON DELETE SET NULL NOT VALID;

SELECT "ledger"."_try_validate"('"ledger"."LedgerApproval"', 'LedgerApproval_decision_consistent');
SELECT "ledger"."_try_validate"('"ledger"."LedgerApproval"', 'LedgerApproval_requestedById_fkey');
SELECT "ledger"."_try_validate"('"ledger"."LedgerApproval"', 'LedgerApproval_decidedById_fkey');
SELECT "ledger"."_try_validate"('"ledger"."LedgerApproval"', 'LedgerApproval_sessionId_fkey');
SELECT "ledger"."_try_validate"('"ledger"."LedgerApproval"', 'LedgerApproval_settlementId_fkey');
SELECT "ledger"."_try_validate"('"ledger"."LedgerApproval"', 'LedgerApproval_transactionId_fkey');

-- ── Audit trail: append-only, and retained beyond the group ────────────────

-- The cascade from Group meant deleting a partnership deleted the evidence about it. The group id
-- stays as a plain, indexed column; the row outlives the group.
ALTER TABLE "ledger"."LedgerAuditLog" DROP CONSTRAINT "LedgerAuditLog_groupId_fkey";

ALTER TABLE "ledger"."LedgerAuditLog"
    ADD COLUMN "actorType" TEXT NOT NULL DEFAULT 'partner',
    ADD COLUMN "requestId" TEXT;
UPDATE "ledger"."LedgerAuditLog" SET "actorType" = 'support' WHERE "userId" = 'support';
ALTER TABLE "ledger"."LedgerAuditLog"
    ADD CONSTRAINT "LedgerAuditLog_actorType_valid" CHECK ("actorType" IN ('partner', 'support', 'system'));
CREATE INDEX "LedgerAuditLog_groupId_entityId_idx" ON "ledger"."LedgerAuditLog"("groupId", "entityId");

-- Refuses UPDATE always, and DELETE/TRUNCATE unless the transaction declared the one write mode
-- named in TG_ARGV[0]. This stops the application - and anything using its connection - from
-- rewriting history. It does NOT stop a database owner, who can disable triggers: see the trust
-- boundary in docs/SECURITY_AUDIT.md.
CREATE OR REPLACE FUNCTION "ledger"."guard_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') AND TG_NARGS > 0 AND "ledger"."write_mode"() = TG_ARGV[0] THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'LEDGER_APPEND_ONLY: rows in % cannot be %', TG_TABLE_NAME, lower(TG_OP)
    USING ERRCODE = 'LP007';
END
$$;

CREATE TRIGGER "LedgerAuditLog_append_only"
    BEFORE UPDATE OR DELETE ON "ledger"."LedgerAuditLog"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_append_only"('audit_retention');
CREATE TRIGGER "LedgerAuditLog_no_truncate"
    BEFORE TRUNCATE ON "ledger"."LedgerAuditLog"
    FOR EACH STATEMENT EXECUTE FUNCTION "ledger"."guard_append_only"('audit_retention');

CREATE TRIGGER "LedgerSettlementRevision_append_only"
    BEFORE UPDATE OR DELETE ON "ledger"."LedgerSettlementRevision"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_append_only"('maintenance');

-- ── Idempotency ─────────────────────────────────────────────────────────────

-- One row per (partnership, partner, key). Inserted in the SAME database transaction as the
-- financial effect it guards, so the key and the effect commit - or vanish - together. A
-- concurrent duplicate blocks on the unique index until the first finishes, then replays it.
CREATE TABLE "ledger"."LedgerIdempotencyKey" (
    "id"             TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    "groupId"        TEXT NOT NULL,
    "actorId"        TEXT NOT NULL,
    "key"            TEXT NOT NULL,
    "operation"      TEXT NOT NULL,
    "requestHash"    TEXT NOT NULL,
    "responseStatus" INTEGER,
    "responseBody"   JSONB,
    "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt"    TIMESTAMP(3),

    CONSTRAINT "LedgerIdempotencyKey_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LedgerIdempotencyKey_key_format" CHECK ("key" ~ '^[A-Za-z0-9_.:-]{8,128}$')
);
CREATE UNIQUE INDEX "LedgerIdempotencyKey_scope_key"
    ON "ledger"."LedgerIdempotencyKey"("groupId", "actorId", "key");
CREATE INDEX "LedgerIdempotencyKey_createdAt_idx" ON "ledger"."LedgerIdempotencyKey"("createdAt");
ALTER TABLE "ledger"."LedgerIdempotencyKey"
    ADD CONSTRAINT "LedgerIdempotencyKey_groupId_fkey" FOREIGN KEY ("groupId")
    REFERENCES "public"."Group"("id") ON DELETE CASCADE;
ALTER TABLE "ledger"."LedgerIdempotencyKey"
    ADD CONSTRAINT "LedgerIdempotencyKey_actorId_fkey" FOREIGN KEY ("actorId")
    REFERENCES "public"."User"("id") ON DELETE CASCADE;

-- ── Support console ─────────────────────────────────────────────────────────

-- Marks an auth session issued by support impersonation. Kept in the ledger schema so nothing in
-- `public` is altered. Its presence makes the session read-only - see middleware/auth.ts.
CREATE TABLE "ledger"."LedgerImpersonation" (
    "sessionId" TEXT NOT NULL,
    "operator"  TEXT NOT NULL,
    "readOnly"  BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerImpersonation_pkey" PRIMARY KEY ("sessionId")
);
ALTER TABLE "ledger"."LedgerImpersonation"
    ADD CONSTRAINT "LedgerImpersonation_sessionId_fkey" FOREIGN KEY ("sessionId")
    REFERENCES "public"."Session"("id") ON DELETE CASCADE;

-- Every privileged access, including failed logins and cross-tenant reads, independent of any
-- group so that it survives a purge.
CREATE TABLE "ledger"."SupportAccessLog" (
    "id"            TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    "operator"      TEXT NOT NULL,
    "action"        TEXT NOT NULL,
    "outcome"       TEXT NOT NULL,
    "targetGroupId" TEXT,
    "targetUserId"  TEXT,
    "ip"            TEXT,
    "userAgent"     TEXT,
    "requestId"     TEXT,
    "details"       JSONB,
    "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportAccessLog_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SupportAccessLog_outcome_valid" CHECK ("outcome" IN ('success', 'denied', 'error'))
);
CREATE INDEX "SupportAccessLog_createdAt_idx" ON "ledger"."SupportAccessLog"("createdAt");
CREATE TRIGGER "SupportAccessLog_append_only"
    BEFORE UPDATE OR DELETE ON "ledger"."SupportAccessLog"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_append_only"('audit_retention');
CREATE TRIGGER "SupportAccessLog_no_truncate"
    BEFORE TRUNCATE ON "ledger"."SupportAccessLog"
    FOR EACH STATEMENT EXECUTE FUNCTION "ledger"."guard_append_only"('audit_retention');

-- ── Operator purge ──────────────────────────────────────────────────────────

-- The only supported way to remove a partnership. Never called by the application. The audit
-- trail and support access log are deliberately left in place.
CREATE OR REPLACE FUNCTION "ledger"."purge_group"(p_group_id text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('ledger.write_mode', 'maintenance', true);
  DELETE FROM "public"."Group" WHERE "id" = p_group_id;
  PERFORM set_config('ledger.write_mode', '', true);
END
$$;
