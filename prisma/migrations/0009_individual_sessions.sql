-- Sessions for individual records: the same session-safety model partnerships have had since
-- 0006, applied to one owner's private record about an external person.
--
-- Why a second table rather than reusing ledger."LedgerSession": that table is keyed on a GROUP
-- and its settlement machinery is about splitting profit between partners and getting a second
-- partner's agreement. An individual record has neither. What it shares is the LIFECYCLE - one
-- live session at a time, entries belong to exactly one session, closing freezes a final figure,
-- and a closed session is immutable - so that is what is copied here, deliberately and in the
-- same shape, so the two read alike to anyone who has understood one of them.
--
-- The rules, all enforced here rather than only in the application:
--   * Exactly one active session per individual ledger (partial unique index).
--   * Every entry names its session; the composite key (sessionId, ledgerId) makes it impossible
--     for an entry to sit in a session belonging to a different record.
--   * Writing to, voiding in, or correcting an entry of a CLOSED session raises LP001, exactly as
--     the partnership gate does. An entry saved offline for a session that has since closed is
--     therefore refused rather than silently re-filed into the new one.
--   * Closing stores the final outstanding and a full summary on the session row, and those
--     columns can never change afterwards. `settled` records whether the money was actually
--     squared up (the individual counterpart of a settlement's paidAt).
--   * The session row is locked FOR UPDATE by the entry trigger before any entry is written, so
--     an entry and a close can never interleave. Lock order is session-then-entry everywhere,
--     which is what rules out deadlocks.
--
-- Existing data keeps its meaning: every individual ledger gets session 1, every existing entry
-- is linked to it, and no financial column moves.

-- ── Sessions ────────────────────────────────────────────────────────────────

CREATE TABLE "ledger"."IndividualSession" (
    "id"          TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    "ledgerId"    TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    -- 1, 2, 3... per record. Shown as "Session 2".
    "seq"         INTEGER NOT NULL,
    "status"      TEXT NOT NULL DEFAULT 'active',
    "startedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt"    TIMESTAMP(3),
    "closedById"  TEXT,
    -- Why it was closed: the balance was squared up, or the owner simply started fresh.
    "closeReason" TEXT,
    "settled"     BOOLEAN NOT NULL DEFAULT false,
    -- The outstanding balance frozen at close. Positive: the person owed the owner.
    "outstanding" DECIMAL(14,2),
    -- Totals, entry count and the verdict wording as they stood at close. Stored, never
    -- recomputed, so what the owner was shown is what history keeps saying.
    "summary"     JSONB,
    -- Bumped by the entry trigger on every write to one of this session's entries.
    "version"     INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "IndividualSession_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "IndividualSession_status_valid" CHECK ("status" IN ('active', 'closed')),
    CONSTRAINT "IndividualSession_seq_positive" CHECK ("seq" >= 1),
    CONSTRAINT "IndividualSession_closeReason_valid"
        CHECK ("closeReason" IS NULL OR "closeReason" IN ('settled', 'new_session')),
    -- An active session carries no closing figures; a closed one carries all of them. There is
    -- no half-closed state to interpret.
    CONSTRAINT "IndividualSession_close_consistent" CHECK (
        ("status" = 'active'
            AND "closedAt" IS NULL AND "closedById" IS NULL AND "closeReason" IS NULL
            AND "outstanding" IS NULL AND "summary" IS NULL AND "settled" = false)
     OR ("status" = 'closed'
            AND "closedAt" IS NOT NULL AND "closedById" IS NOT NULL AND "closeReason" IS NOT NULL
            AND "outstanding" IS NOT NULL AND "summary" IS NOT NULL)
    ),
    CONSTRAINT "IndividualSession_settled_matches_reason"
        CHECK ("settled" = ("closeReason" = 'settled') OR "closeReason" IS NULL AND "settled" = false),
    CONSTRAINT "IndividualSession_closed_by_owner"
        CHECK ("closedById" IS NULL OR "closedById" = "ownerUserId")
);

CREATE UNIQUE INDEX "IndividualSession_ledger_seq_key" ON "ledger"."IndividualSession"("ledgerId", "seq");
-- The one rule everything else depends on.
CREATE UNIQUE INDEX "IndividualSession_one_active_per_ledger"
    ON "ledger"."IndividualSession"("ledgerId") WHERE "status" = 'active';
CREATE UNIQUE INDEX "IndividualSession_id_ledger_key" ON "ledger"."IndividualSession"("id", "ledgerId");
CREATE INDEX "IndividualSession_history_idx" ON "ledger"."IndividualSession"("ledgerId", "seq" DESC);
CREATE INDEX "IndividualSession_owner_idx" ON "ledger"."IndividualSession"("ownerUserId");

-- A session's owner must be its ledger's owner: enforced by the key itself, not by a check the
-- application has to remember to make.
ALTER TABLE "ledger"."IndividualSession"
    ADD CONSTRAINT "IndividualSession_ledger_owner_fkey" FOREIGN KEY ("ledgerId", "ownerUserId")
    REFERENCES "ledger"."Ledger"("id", "ownerUserId") ON DELETE CASCADE;

-- ── Entries belong to a session ─────────────────────────────────────────────

ALTER TABLE "ledger"."IndividualEntry" ADD COLUMN "sessionId" TEXT;

-- Session 1 for every individual ledger that exists today.
INSERT INTO "ledger"."IndividualSession" ("ledgerId", "ownerUserId", "seq")
SELECT l."id", l."ownerUserId", 1 FROM "ledger"."Ledger" l WHERE l."type" = 'individual';

-- Structural backfill, not a financial change: maintenance mode for this one statement, because
-- the entry guard otherwise refuses every UPDATE that is not a void.
SELECT set_config('ledger.write_mode', 'maintenance', true);
UPDATE "ledger"."IndividualEntry" e
   SET "sessionId" = s."id"
  FROM "ledger"."IndividualSession" s
 WHERE s."ledgerId" = e."ledgerId" AND s."seq" = 1;
SELECT set_config('ledger.write_mode', '', true);

ALTER TABLE "ledger"."IndividualEntry" ALTER COLUMN "sessionId" SET NOT NULL;
ALTER TABLE "ledger"."IndividualEntry"
    ADD CONSTRAINT "IndividualEntry_session_ledger_fkey" FOREIGN KEY ("sessionId", "ledgerId")
    REFERENCES "ledger"."IndividualSession"("id", "ledgerId") ON DELETE CASCADE;

CREATE INDEX "IndividualEntry_session_totals_idx"
    ON "ledger"."IndividualEntry"("sessionId", "kind") WHERE "voidedAt" IS NULL;
CREATE INDEX "IndividualEntry_session_history_idx"
    ON "ledger"."IndividualEntry"("sessionId", "createdAt" DESC, "id" DESC);

-- ── Session guard ───────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION "ledger"."guard_individual_session_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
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

  -- UPDATE. Identity never moves.
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."ledgerId" IS DISTINCT FROM OLD."ledgerId"
     OR NEW."ownerUserId" IS DISTINCT FROM OLD."ownerUserId"
     OR NEW."seq" IS DISTINCT FROM OLD."seq"
     OR NEW."startedAt" IS DISTINCT FROM OLD."startedAt" THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a session''s identity cannot change' USING ERRCODE = 'LP002';
  END IF;

  IF OLD."status" = 'closed' THEN
    -- A closed session is history. Not its figures, not its reason, not its status.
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

  -- Active -> closed is the only status transition, and it must bring its figures with it.
  IF NEW."status" = 'closed' THEN
    NEW."closedAt" := (now() AT TIME ZONE 'UTC');
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "IndividualSession_guard"
    BEFORE INSERT OR UPDATE OR DELETE ON "ledger"."IndividualSession"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_individual_session_write"();

-- ── Entry guard, extended with the session gate ─────────────────────────────
-- Everything from 0008 is unchanged; what is added is the session: resolved and pinned on insert,
-- locked FOR UPDATE before the entry is touched, refused when closed, and version-bumped after.

CREATE OR REPLACE FUNCTION "ledger"."guard_individual_entry_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_mode     text := "ledger"."write_mode"();
  v_archived timestamp(3);
  v_replaced "ledger"."IndividualEntry";
  v_session  "ledger"."IndividualSession";
  v_row      "ledger"."IndividualEntry";
BEGIN
  IF v_mode = 'maintenance' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_HISTORY_IMMUTABLE: individual-record entries are voided, never deleted' USING ERRCODE = 'LP004';
  END IF;

  IF TG_OP = 'INSERT' THEN v_row := NEW; ELSE v_row := OLD; END IF;

  -- The session lock comes first, before anything is read or decided. From here until this
  -- transaction ends, this session cannot be closed by anyone else.
  IF v_row."sessionId" IS NULL THEN
    SELECT * INTO v_session FROM "ledger"."IndividualSession" s
     WHERE s."ledgerId" = v_row."ledgerId" AND s."status" = 'active' FOR UPDATE;
    IF NOT FOUND THEN
      -- A record that has NEVER had a session gets its first one here, the way the partnership
      -- gate creates a missing ledger row. This is not "start a new session": there is no period
      -- to close and nothing to lose, and the API opens session 1 with the record anyway, so
      -- this only catches rows created outside it.
      --
      -- A record whose sessions are all CLOSED is a different matter. Opening a fresh period
      -- there is exactly the act that must never happen as a side effect of saving an entry, so
      -- it is refused and the owner is asked.
      IF EXISTS (SELECT 1 FROM "ledger"."IndividualSession" s WHERE s."ledgerId" = v_row."ledgerId") THEN
        RAISE EXCEPTION 'LEDGER_SESSION_CLOSED: this record has no open session; start a new one first'
          USING ERRCODE = 'LP001';
      END IF;
      INSERT INTO "ledger"."IndividualSession" ("id", "ledgerId", "ownerUserId", "seq")
      SELECT gen_random_uuid()::text, l."id", l."ownerUserId", 1
        FROM "ledger"."Ledger" l WHERE l."id" = v_row."ledgerId" AND l."ownerUserId" IS NOT NULL
      ON CONFLICT DO NOTHING;
      SELECT * INTO v_session FROM "ledger"."IndividualSession" s
       WHERE s."ledgerId" = v_row."ledgerId" AND s."status" = 'active' FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: this record has no open session' USING ERRCODE = 'LP003';
      END IF;
    END IF;
    NEW."sessionId" := v_session."id";
  ELSE
    SELECT * INTO v_session FROM "ledger"."IndividualSession" s WHERE s."id" = v_row."sessionId" FOR UPDATE;
    IF NOT FOUND OR v_session."ledgerId" <> v_row."ledgerId" THEN
      RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: session does not belong to this record' USING ERRCODE = 'LP003';
    END IF;
  END IF;

  IF v_session."status" <> 'active' THEN
    RAISE EXCEPTION 'LEDGER_SESSION_CLOSED: session % is closed and its entries are immutable', v_session."seq"
      USING ERRCODE = 'LP001';
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- Server receipt time. A device clock cannot set it.
    NEW."createdAt" := (now() AT TIME ZONE 'UTC');
    IF NEW."voidedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: an entry cannot be created already voided' USING ERRCODE = 'LP002';
    END IF;

    -- Lock the person row shared: an archive serializes with this insert.
    SELECT p."archivedAt" INTO v_archived
      FROM "ledger"."Ledger" l JOIN "ledger"."LedgerPerson" p ON p."id" = l."personId"
     WHERE l."id" = NEW."ledgerId"
       FOR SHARE OF p;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: individual ledger not found' USING ERRCODE = 'LP003';
    END IF;
    IF v_archived IS NOT NULL THEN
      RAISE EXCEPTION 'LEDGER_PERSON_ARCHIVED: this record is archived' USING ERRCODE = 'LP008';
    END IF;

    IF NEW."replacesEntryId" IS NOT NULL THEN
      SELECT * INTO v_replaced FROM "ledger"."IndividualEntry" e WHERE e."id" = NEW."replacesEntryId";
      IF NOT FOUND OR v_replaced."ledgerId" <> NEW."ledgerId" OR v_replaced."voidedAt" IS NULL THEN
        RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: a replacement must name a voided entry of the same record' USING ERRCODE = 'LP003';
      END IF;
      -- A correction belongs to the same session as what it corrects, and that session is open
      -- (checked above), so a settled period can never be rewritten from the current one.
      IF v_replaced."sessionId" <> NEW."sessionId" THEN
        RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: a replacement must stay in its original session' USING ERRCODE = 'LP003';
      END IF;
    END IF;

    UPDATE "ledger"."IndividualSession" s SET "version" = s."version" + 1 WHERE s."id" = NEW."sessionId";
    RETURN NEW;
  END IF;

  -- UPDATE: the only permitted change is voiding a live entry, once.
  IF ROW(NEW."id", NEW."ledgerId", NEW."ledgerType", NEW."ownerUserId", NEW."kind", NEW."amount", NEW."date",
         NEW."notes", NEW."category", NEW."createdById", NEW."createdAt", NEW."clientCreatedAt", NEW."source",
         NEW."operationId", NEW."replacesEntryId", NEW."sessionId")
     IS DISTINCT FROM
     ROW(OLD."id", OLD."ledgerId", OLD."ledgerType", OLD."ownerUserId", OLD."kind", OLD."amount", OLD."date",
         OLD."notes", OLD."category", OLD."createdById", OLD."createdAt", OLD."clientCreatedAt", OLD."source",
         OLD."operationId", OLD."replacesEntryId", OLD."sessionId") THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: individual-record entries cannot be edited; void and replace instead' USING ERRCODE = 'LP002';
  END IF;
  IF OLD."voidedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: this entry is already voided' USING ERRCODE = 'LP002';
  END IF;
  IF NEW."voidedAt" IS NULL THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: nothing to change' USING ERRCODE = 'LP002';
  END IF;
  NEW."voidedAt" := (now() AT TIME ZONE 'UTC');
  UPDATE "ledger"."IndividualSession" s SET "version" = s."version" + 1 WHERE s."id" = NEW."sessionId";
  RETURN NEW;
END
$$;

-- ── Digest of a session's live entries ──────────────────────────────────────
-- The individual counterpart of ledger.session_transaction_digest(): a stable fingerprint of
-- exactly the rows a close would freeze, so a close can refuse if they moved underneath it.

CREATE OR REPLACE FUNCTION "ledger"."individual_entry_canonical"(e "ledger"."IndividualEntry") RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT concat_ws('|', e."id", e."kind", to_char(e."amount", 'FM9999999999990.00'), to_char(e."date", 'YYYY-MM-DD'))
$$;

CREATE OR REPLACE FUNCTION "ledger"."individual_session_digest"(p_session_id text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(
    p_session_id || ':' || coalesce(
      string_agg("ledger"."individual_entry_canonical"(e), E'\n' ORDER BY e."id" COLLATE "C"), ''),
    'UTF8')), 'hex')
  FROM "ledger"."IndividualEntry" e
  WHERE e."sessionId" = p_session_id AND e."voidedAt" IS NULL
$$;
