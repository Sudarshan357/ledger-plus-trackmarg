-- The application's runtime database role, and what the database refuses it (audit M-3).
-- See docs/DATABASE_ROLES.md.
--
-- Until now the app connected as the owner of every table. An owner can ALTER or DROP a table,
-- DISABLE its triggers - and every financial guard from 0006 onwards is a trigger - or TRUNCATE
-- it. The guards held against the app's own bugs, but not against anyone holding its connection
-- string. On top of that, any role could set ledger.write_mode = 'maintenance' and walk past the
-- guards with a single SET.
--
-- From this migration:
--
--   ledger_runtime     a NOLOGIN group role with exactly what the running app needs: read, insert
--                      and update rows; DELETE on the two tables the app deletes from; never
--                      TRUNCATE, never change a table, nothing on the migration record. The login
--                      role the app connects as (ledger_app, created with its password by the
--                      operator - scripts/provisionRuntimeRole.ts) is a direct member of it.
--
--   write_mode()       the guards' two bypasses, 'maintenance' and 'audit_retention', are ignored
--                      for a session running as a member of ledger_runtime. Setting the GUC is not
--                      enough: the session must be an operator's. 'amend' - the app's own
--                      approved-amendment path - still works.
--
--   purge_group()      no longer executable by PUBLIC.
--
--   Supabase's API     the anon and authenticated roles (PostgREST, GraphQL) lose every privilege
--                      on these tables, and row-level security on the public identity tables admits
--                      the runtime role only. Without this, Supabase's default grants on schema
--                      public would let anyone holding the project's anon key read "User" -
--                      PIN hashes and phone numbers - through the Data API.
--
-- Migrations keep running as the owner, from outside the app's environment (docs/DATABASE_ROLES.md):
-- a runtime that holds the owner's connection string is not least privilege, whatever its role.

-- ── The role ────────────────────────────────────────────────────────────────
-- Roles are cluster-wide; a second database in the same cluster finds it already there.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'ledger_runtime') THEN
    CREATE ROLE "ledger_runtime" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA "public", "ledger" TO "ledger_runtime";
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA "public" TO "ledger_runtime";
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA "ledger" TO "ledger_runtime";
-- The two tables the app deletes rows from: an entry deleted inside its free-edit window (its
-- triggers still decide whether that is allowed), and a PIN throttle cleared by a correct PIN.
GRANT DELETE ON "ledger"."LedgerTransaction", "ledger"."LedgerPinThrottle" TO "ledger_runtime";
-- The migration record: the app may read it (it refuses to start on a schema that is behind its
-- code), and never write it.
REVOKE ALL ON "ledger"."_migrations" FROM "ledger_runtime";
GRANT SELECT ON "ledger"."_migrations" TO "ledger_runtime";

-- Tables later migrations create get the same row privileges. (DELETE stays explicit, table by
-- table, in the migration that needs it.)
ALTER DEFAULT PRIVILEGES IN SCHEMA "public" GRANT SELECT, INSERT, UPDATE ON TABLES TO "ledger_runtime";
ALTER DEFAULT PRIVILEGES IN SCHEMA "ledger" GRANT SELECT, INSERT, UPDATE ON TABLES TO "ledger_runtime";

-- Nobody but the owner creates anything in the app's schemas. (PostgreSQL 15+ already withholds
-- CREATE on public from PUBLIC; older clusters and some hosted defaults do not.)
REVOKE CREATE ON SCHEMA "public" FROM PUBLIC;
REVOKE CREATE ON SCHEMA "ledger" FROM PUBLIC;

-- ── The guards' bypasses are for operators only ─────────────────────────────

-- DIRECT membership on purpose: pg_has_role() counts a superuser as a member of every role, which
-- would switch maintenance mode off for the migrations themselves.
CREATE OR REPLACE FUNCTION "ledger"."is_runtime_role"() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT current_user = 'ledger_runtime' OR EXISTS (
    SELECT 1
      FROM pg_catalog.pg_auth_members am
      JOIN pg_catalog.pg_roles g ON g.oid = am.roleid
      JOIN pg_catalog.pg_roles m ON m.oid = am.member
     WHERE g.rolname = 'ledger_runtime' AND m.rolname = current_user)
$$;

CREATE OR REPLACE FUNCTION "ledger"."write_mode"() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE
           WHEN s.mode IN ('maintenance', 'audit_retention') AND "ledger"."is_runtime_role"() THEN ''
           ELSE s.mode
         END
    FROM (SELECT coalesce(current_setting('ledger.write_mode', true), '') AS mode) s
$$;

REVOKE EXECUTE ON FUNCTION "ledger"."purge_group"(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION "ledger"."_try_validate"(text, text) FROM PUBLIC;

-- ── Supabase's API roles get nothing ────────────────────────────────────────
-- Present on Supabase, absent elsewhere (and in the test cluster unless a test creates them).
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA "public" FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA "ledger" FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA "ledger" FROM %I', r);
      EXECUTE format('REVOKE ALL ON SCHEMA "ledger" FROM %I', r);
      EXECUTE format('REVOKE CREATE ON SCHEMA "public" FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA "public" REVOKE ALL ON TABLES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA "ledger" REVOKE ALL ON TABLES FROM %I', r);
    END IF;
  END LOOP;
END
$$;

-- Row-level security on the identity tables in the API-exposed schema: even if a grant comes back
-- (a dashboard click, a platform default), a role that is not the runtime sees no rows. The owner
-- (migrations) is not subject to it.
ALTER TABLE "public"."Group" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."User" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."Session" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Group_runtime" ON "public"."Group" FOR ALL TO "ledger_runtime" USING (true) WITH CHECK (true);
CREATE POLICY "User_runtime" ON "public"."User" FOR ALL TO "ledger_runtime" USING (true) WITH CHECK (true);
CREATE POLICY "Session_runtime" ON "public"."Session" FOR ALL TO "ledger_runtime" USING (true) WITH CHECK (true);
