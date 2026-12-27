-- Two kinds of ledger, stated in the schema: PARTNERSHIP (authenticated partners sharing a group
-- ledger) and INDIVIDUAL (one authenticated owner's private record about an external person who
-- has no Ledger+ account). Plus the columns offline synchronization needs for attribution.
--
-- Design:
--   * ledger."Ledger" is the registry. `type` decides the scope, and a CHECK makes the scope match
--     the type: a partnership ledger has a group and nothing else; an individual ledger has an
--     owner and a person and nothing else.
--   * Every entry row names its ledger AND carries a ledgerType pinned by CHECK, with a composite
--     foreign key (ledgerId, ledgerType) -> Ledger(id, type). A partnership entry cannot attach to
--     an individual ledger (or vice versa), even through direct SQL.
--   * External people are ledger."LedgerPerson" rows, never public."User" rows. They have no
--     credentials and no membership.
--   * Individual entries are append-only history: the only change ever allowed is voiding, once,
--     with a reason. A correction voids and writes a replacement that names what it replaces.
--   * Server receipt time is set by the database on insert; a device's own clock is kept only as a
--     labelled claim (clientCreatedAt) and never orders anything.
--
-- Existing partnership data is untouched in meaning: each group gets its partnership ledger row,
-- every existing entry is linked to it, and settlement digests are unaffected (the digest covers
-- financial fields only).

-- ── Ledger registry ─────────────────────────────────────────────────────────

CREATE TABLE "ledger"."Ledger" (
    "id"          TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    "type"        TEXT NOT NULL,
    "groupId"     TEXT,
    "ownerUserId" TEXT,
    "personId"    TEXT,
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Ledger_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Ledger_type_valid" CHECK ("type" IN ('partnership', 'individual')),
    CONSTRAINT "Ledger_scope_matches_type" CHECK (
        ("type" = 'partnership' AND "groupId" IS NOT NULL AND "ownerUserId" IS NULL AND "personId" IS NULL)
     OR ("type" = 'individual'  AND "groupId" IS NULL AND "ownerUserId" IS NOT NULL AND "personId" IS NOT NULL)
    )
);
CREATE UNIQUE INDEX "Ledger_id_type_key" ON "ledger"."Ledger"("id", "type");
CREATE UNIQUE INDEX "Ledger_id_owner_key" ON "ledger"."Ledger"("id", "ownerUserId");
CREATE UNIQUE INDEX "Ledger_one_partnership_per_group" ON "ledger"."Ledger"("groupId") WHERE "type" = 'partnership';
CREATE UNIQUE INDEX "Ledger_one_ledger_per_person" ON "ledger"."Ledger"("personId") WHERE "personId" IS NOT NULL;
CREATE INDEX "Ledger_ownerUserId_idx" ON "ledger"."Ledger"("ownerUserId") WHERE "ownerUserId" IS NOT NULL;

ALTER TABLE "ledger"."Ledger"
    ADD CONSTRAINT "Ledger_groupId_fkey" FOREIGN KEY ("groupId")
    REFERENCES "public"."Group"("id") ON DELETE CASCADE;
ALTER TABLE "ledger"."Ledger"
    ADD CONSTRAINT "Ledger_ownerUserId_fkey" FOREIGN KEY ("ownerUserId")
    REFERENCES "public"."User"("id") ON DELETE CASCADE;

-- ── External people ─────────────────────────────────────────────────────────

CREATE TABLE "ledger"."LedgerPerson" (
    "id"          TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "phone"       TEXT,
    "notes"       TEXT NOT NULL DEFAULT '',
    "archivedAt"  TIMESTAMP(3),
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerPerson_pkey" PRIMARY KEY ("id"),
    -- Client-generated ids are allowed (a person can be created offline), in a strict shape.
    CONSTRAINT "LedgerPerson_id_format" CHECK ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
    CONSTRAINT "LedgerPerson_name_length" CHECK (char_length(btrim("displayName")) BETWEEN 1 AND 60),
    CONSTRAINT "LedgerPerson_phone_format" CHECK ("phone" IS NULL OR "phone" ~ '^[0-9]{10,15}$'),
    CONSTRAINT "LedgerPerson_notes_length" CHECK (char_length("notes") <= 500)
);
CREATE UNIQUE INDEX "LedgerPerson_id_owner_key" ON "ledger"."LedgerPerson"("id", "ownerUserId");
CREATE INDEX "LedgerPerson_owner_idx" ON "ledger"."LedgerPerson"("ownerUserId", "archivedAt", "displayName");

-- Deleting a user (only ever done by the operator purge) takes their private records with them.
ALTER TABLE "ledger"."LedgerPerson"
    ADD CONSTRAINT "LedgerPerson_ownerUserId_fkey" FOREIGN KEY ("ownerUserId")
    REFERENCES "public"."User"("id") ON DELETE CASCADE;

-- An individual ledger's owner must be its person's owner: enforced by the key itself.
ALTER TABLE "ledger"."Ledger"
    ADD CONSTRAINT "Ledger_person_owner_fkey" FOREIGN KEY ("personId", "ownerUserId")
    REFERENCES "ledger"."LedgerPerson"("id", "ownerUserId") ON DELETE CASCADE;

-- ── Individual-record entries ───────────────────────────────────────────────

CREATE TABLE "ledger"."IndividualEntry" (
    "id"              TEXT NOT NULL,
    "ledgerId"        TEXT NOT NULL,
    "ledgerType"      TEXT NOT NULL DEFAULT 'individual',
    "ownerUserId"     TEXT NOT NULL,
    "kind"            TEXT NOT NULL,
    "amount"          DECIMAL(14,2) NOT NULL,
    "date"            DATE NOT NULL,
    "notes"           TEXT NOT NULL DEFAULT '',
    "category"        TEXT NOT NULL DEFAULT '',
    "createdById"     TEXT NOT NULL,
    "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "clientCreatedAt" TIMESTAMP(3),
    "source"          TEXT NOT NULL DEFAULT 'online',
    "operationId"     TEXT,
    "replacesEntryId" TEXT,
    "voidedAt"        TIMESTAMP(3),
    "voidedById"      TEXT,
    "voidReason"      TEXT,

    CONSTRAINT "IndividualEntry_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "IndividualEntry_id_format" CHECK ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
    CONSTRAINT "IndividualEntry_ledgerType_valid" CHECK ("ledgerType" = 'individual'),
    CONSTRAINT "IndividualEntry_kind_valid" CHECK ("kind" IN ('expense', 'payment_made', 'incoming', 'payment_received')),
    CONSTRAINT "IndividualEntry_amount_positive" CHECK ("amount" > 0),
    CONSTRAINT "IndividualEntry_notes_length" CHECK (char_length("notes") <= 500),
    CONSTRAINT "IndividualEntry_category_length" CHECK (char_length("category") <= 40),
    CONSTRAINT "IndividualEntry_only_owner_records" CHECK ("createdById" = "ownerUserId"),
    CONSTRAINT "IndividualEntry_source_valid" CHECK ("source" IN ('online', 'offline-sync')),
    CONSTRAINT "IndividualEntry_void_consistent" CHECK (
        ("voidedAt" IS NULL) = ("voidedById" IS NULL) AND ("voidedAt" IS NULL) = ("voidReason" IS NULL)
    ),
    CONSTRAINT "IndividualEntry_void_by_owner" CHECK ("voidedById" IS NULL OR "voidedById" = "ownerUserId"),
    CONSTRAINT "IndividualEntry_void_reason" CHECK ("voidReason" IS NULL OR char_length(btrim("voidReason")) >= 3),
    CONSTRAINT "IndividualEntry_not_self_replacing" CHECK ("replacesEntryId" IS NULL OR "replacesEntryId" <> "id")
);

ALTER TABLE "ledger"."IndividualEntry"
    ADD CONSTRAINT "IndividualEntry_ledger_type_fkey" FOREIGN KEY ("ledgerId", "ledgerType")
    REFERENCES "ledger"."Ledger"("id", "type") ON DELETE CASCADE;
ALTER TABLE "ledger"."IndividualEntry"
    ADD CONSTRAINT "IndividualEntry_ledger_owner_fkey" FOREIGN KEY ("ledgerId", "ownerUserId")
    REFERENCES "ledger"."Ledger"("id", "ownerUserId") ON DELETE CASCADE;
ALTER TABLE "ledger"."IndividualEntry"
    ADD CONSTRAINT "IndividualEntry_replaces_fkey" FOREIGN KEY ("replacesEntryId")
    REFERENCES "ledger"."IndividualEntry"("id") ON DELETE NO ACTION;

CREATE INDEX "IndividualEntry_history_idx" ON "ledger"."IndividualEntry"("ledgerId", "createdAt" DESC, "id" DESC);
CREATE INDEX "IndividualEntry_totals_idx" ON "ledger"."IndividualEntry"("ledgerId", "kind") WHERE "voidedAt" IS NULL;
-- One logical offline operation, one entry - enforced here as well as by the idempotency key.
CREATE UNIQUE INDEX "IndividualEntry_owner_operation_key" ON "ledger"."IndividualEntry"("ownerUserId", "operationId") WHERE "operationId" IS NOT NULL;
-- A voided entry is replaced at most once.
CREATE UNIQUE INDEX "IndividualEntry_one_replacement" ON "ledger"."IndividualEntry"("replacesEntryId") WHERE "replacesEntryId" IS NOT NULL;

-- ── Guards ──────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION "ledger"."guard_individual_entry_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_mode     text := "ledger"."write_mode"();
  v_archived timestamp(3);
  v_replaced "ledger"."IndividualEntry";
BEGIN
  IF v_mode = 'maintenance' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_HISTORY_IMMUTABLE: individual-record entries are voided, never deleted' USING ERRCODE = 'LP004';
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
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: the only permitted change is voiding a live entry, once.
  IF ROW(NEW."id", NEW."ledgerId", NEW."ledgerType", NEW."ownerUserId", NEW."kind", NEW."amount", NEW."date",
         NEW."notes", NEW."category", NEW."createdById", NEW."createdAt", NEW."clientCreatedAt", NEW."source",
         NEW."operationId", NEW."replacesEntryId")
     IS DISTINCT FROM
     ROW(OLD."id", OLD."ledgerId", OLD."ledgerType", OLD."ownerUserId", OLD."kind", OLD."amount", OLD."date",
         OLD."notes", OLD."category", OLD."createdById", OLD."createdAt", OLD."clientCreatedAt", OLD."source",
         OLD."operationId", OLD."replacesEntryId") THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: individual-record entries cannot be edited; void and replace instead' USING ERRCODE = 'LP002';
  END IF;
  IF OLD."voidedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: this entry is already voided' USING ERRCODE = 'LP002';
  END IF;
  IF NEW."voidedAt" IS NULL THEN
    RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: nothing to change' USING ERRCODE = 'LP002';
  END IF;
  NEW."voidedAt" := (now() AT TIME ZONE 'UTC');
  RETURN NEW;
END
$$;

CREATE TRIGGER "IndividualEntry_guard"
    BEFORE INSERT OR UPDATE OR DELETE ON "ledger"."IndividualEntry"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_individual_entry_write"();

CREATE OR REPLACE FUNCTION "ledger"."guard_person_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF "ledger"."write_mode"() = 'maintenance' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_HISTORY_IMMUTABLE: people are archived, never deleted' USING ERRCODE = 'LP004';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."ownerUserId" IS DISTINCT FROM OLD."ownerUserId"
       OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" THEN
      RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a person''s identity and owner cannot change' USING ERRCODE = 'LP002';
    END IF;
    NEW."updatedAt" := (now() AT TIME ZONE 'UTC');
  ELSE
    NEW."createdAt" := (now() AT TIME ZONE 'UTC');
    NEW."updatedAt" := (now() AT TIME ZONE 'UTC');
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "LedgerPerson_guard"
    BEFORE INSERT OR UPDATE OR DELETE ON "ledger"."LedgerPerson"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_person_write"();

CREATE OR REPLACE FUNCTION "ledger"."guard_ledger_registry_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF "ledger"."write_mode"() = 'maintenance' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_HISTORY_IMMUTABLE: ledgers are never deleted' USING ERRCODE = 'LP004';
  END IF;
  RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: a ledger''s type and scope cannot change' USING ERRCODE = 'LP002';
END
$$;

CREATE TRIGGER "Ledger_guard"
    BEFORE UPDATE OR DELETE ON "ledger"."Ledger"
    FOR EACH ROW EXECUTE FUNCTION "ledger"."guard_ledger_registry_write"();

-- ── Partnership entries: explicit ledger, offline attribution ──────────────

ALTER TABLE "ledger"."LedgerTransaction"
    ADD COLUMN "ledgerId"            TEXT,
    ADD COLUMN "ledgerType"          TEXT NOT NULL DEFAULT 'partnership',
    ADD COLUMN "clientTransactionId" TEXT,
    ADD COLUMN "source"              TEXT NOT NULL DEFAULT 'online',
    ADD COLUMN "operationId"         TEXT;

ALTER TABLE "ledger"."LedgerTransaction"
    ADD CONSTRAINT "LedgerTransaction_ledgerType_valid" CHECK ("ledgerType" = 'partnership');
ALTER TABLE "ledger"."LedgerTransaction"
    ADD CONSTRAINT "LedgerTransaction_source_valid" CHECK ("source" IN ('online', 'offline-sync'));
ALTER TABLE "ledger"."LedgerTransaction"
    ADD CONSTRAINT "LedgerTransaction_clientTransactionId_format"
    CHECK ("clientTransactionId" IS NULL OR "clientTransactionId" ~ '^[A-Za-z0-9_-]{8,64}$');

-- One partnership ledger per group that has ever had a partner or a session.
INSERT INTO "ledger"."Ledger" ("type", "groupId")
SELECT 'partnership', g."id" FROM "public"."Group" g
 WHERE EXISTS (SELECT 1 FROM "ledger"."LedgerMember" m WHERE m."groupId" = g."id")
    OR EXISTS (SELECT 1 FROM "ledger"."LedgerSession" s WHERE s."groupId" = g."id");

-- Link every existing entry, including those of closed sessions. Maintenance mode for this one
-- statement: it is a structural backfill, not a financial change - no financial column moves and
-- the settlement digest (which covers financial columns only) is unaffected.
SELECT set_config('ledger.write_mode', 'maintenance', true);
UPDATE "ledger"."LedgerTransaction" t
   SET "ledgerId" = l."id"
  FROM "ledger"."Ledger" l
 WHERE l."type" = 'partnership' AND l."groupId" = t."groupId";
SELECT set_config('ledger.write_mode', '', true);

ALTER TABLE "ledger"."LedgerTransaction" ALTER COLUMN "ledgerId" SET NOT NULL;
ALTER TABLE "ledger"."LedgerTransaction"
    ADD CONSTRAINT "LedgerTransaction_ledger_type_fkey" FOREIGN KEY ("ledgerId", "ledgerType")
    REFERENCES "ledger"."Ledger"("id", "type") ON DELETE NO ACTION;
CREATE INDEX "LedgerTransaction_ledgerId_idx" ON "ledger"."LedgerTransaction"("ledgerId");
CREATE UNIQUE INDEX "LedgerTransaction_group_client_transaction_key"
    ON "ledger"."LedgerTransaction"("groupId", "clientTransactionId") WHERE "clientTransactionId" IS NOT NULL;

-- The session gate from 0006, extended: resolves and pins the partnership ledger, sets server
-- receipt time, and adds the new columns to the immutable set. Everything else is unchanged.
CREATE OR REPLACE FUNCTION "ledger"."guard_transaction_write"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_mode      text := "ledger"."write_mode"();
  v_row       "ledger"."LedgerTransaction";
  v_session   "ledger"."LedgerSession";
  v_original  "ledger"."LedgerTransaction";
  v_ledger    text;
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
       OR NEW."reason" IS DISTINCT FROM OLD."reason"
       OR NEW."ledgerId" IS DISTINCT FROM OLD."ledgerId"
       OR NEW."ledgerType" IS DISTINCT FROM OLD."ledgerType"
       OR NEW."clientTransactionId" IS DISTINCT FROM OLD."clientTransactionId"
       OR NEW."source" IS DISTINCT FROM OLD."source"
       OR NEW."operationId" IS DISTINCT FROM OLD."operationId" THEN
      RAISE EXCEPTION 'LEDGER_IMMUTABLE_COLUMN: an entry''s identity, owner, ledger and lineage cannot change'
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

  SELECT * INTO v_session FROM "ledger"."LedgerSession" s WHERE s."id" = v_row."sessionId" FOR UPDATE;
  IF NOT FOUND OR v_session."groupId" <> v_row."groupId" THEN
    RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: session does not belong to this group' USING ERRCODE = 'LP003';
  END IF;
  IF v_session."status" <> 'active' AND NOT (TG_OP = 'INSERT' AND v_mode = 'amend') THEN
    RAISE EXCEPTION 'LEDGER_SESSION_CLOSED: session % is closed and its entries are immutable', v_session."seq"
      USING ERRCODE = 'LP001';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW."createdAt" := (now() AT TIME ZONE 'UTC');

    IF NOT EXISTS (SELECT 1 FROM "ledger"."LedgerMember" m WHERE m."groupId" = NEW."groupId" AND m."userId" = NEW."ownerId")
       OR NOT EXISTS (SELECT 1 FROM "ledger"."LedgerMember" m WHERE m."groupId" = NEW."groupId" AND m."userId" = NEW."createdById") THEN
      RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: owner and recorder must be partners in this group' USING ERRCODE = 'LP003';
    END IF;

    SELECT l."id" INTO v_ledger FROM "ledger"."Ledger" l WHERE l."type" = 'partnership' AND l."groupId" = NEW."groupId";
    IF NOT FOUND THEN
      INSERT INTO "ledger"."Ledger" ("type", "groupId") VALUES ('partnership', NEW."groupId")
      ON CONFLICT ("groupId") WHERE "type" = 'partnership' DO NOTHING;
      SELECT l."id" INTO v_ledger FROM "ledger"."Ledger" l WHERE l."type" = 'partnership' AND l."groupId" = NEW."groupId";
    END IF;
    IF NEW."ledgerId" IS NULL THEN
      NEW."ledgerId" := v_ledger;
    ELSIF NEW."ledgerId" <> v_ledger THEN
      RAISE EXCEPTION 'LEDGER_INVALID_REFERENCE: entry does not belong to this partnership''s ledger' USING ERRCODE = 'LP003';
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

-- ── Audit attribution for synchronized operations ───────────────────────────

ALTER TABLE "ledger"."LedgerAuditLog"
    ADD COLUMN "source"          TEXT,
    ADD COLUMN "operationId"     TEXT,
    ADD COLUMN "clientCreatedAt" TIMESTAMP(3);
ALTER TABLE "ledger"."LedgerAuditLog"
    ADD CONSTRAINT "LedgerAuditLog_source_valid" CHECK ("source" IS NULL OR "source" IN ('online', 'offline-sync'));

-- ── Constraint validation path ──────────────────────────────────────────────

-- Constraints added NOT VALID (0006) guard new writes only. Once legacy rows reported by
-- `npm run db:verify` are repaired, run: SELECT * FROM ledger.validate_pending_constraints();
CREATE OR REPLACE FUNCTION "ledger"."validate_pending_constraints"()
RETURNS TABLE ("table_name" text, "constraint_name" text, "validated" boolean, "error" text)
LANGUAGE plpgsql AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.conname, format('%I.%I', n.nspname, t.relname) AS tbl
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'ledger' AND NOT c.convalidated
  LOOP
    table_name := r.tbl;
    constraint_name := r.conname;
    BEGIN
      EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', r.tbl, r.conname);
      validated := true;
      error := NULL;
    EXCEPTION WHEN OTHERS THEN
      validated := false;
      error := SQLERRM;
    END;
    RETURN NEXT;
  END LOOP;
END
$$;
