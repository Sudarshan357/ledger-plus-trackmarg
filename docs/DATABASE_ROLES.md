# Database roles, migrations, backup and restore

Migration `0013_runtime_role.sql` and this runbook close audit finding M-3: until now the app connected as the owner of every table.

## Who connects as what

| Role | Who uses it | Can |
|---|---|---|
| **owner** (`postgres` on Supabase) | Migrations only, run from the **Migrate database** GitHub workflow or an operator's machine. Uses the direct connection (port 5432) | Everything: DDL, `maintenance` mode, `purge_group()` |
| **`ledger_runtime`** | A `NOLOGIN` group role created by 0013. It holds the app's privileges | `SELECT`/`INSERT`/`UPDATE` on the app's tables. `DELETE` only on `LedgerTransaction` and `LedgerPinThrottle`. Read-only on `ledger._migrations` |
| **`ledger_app`** | The running app: Render's `DATABASE_URL`, through the pooler (port 6543), user `ledger_app.<project-ref>` | Whatever `ledger_runtime` can, and nothing more |
| `anon`, `authenticated` | Supabase's Data API (PostgREST/GraphQL) | **Nothing** on these tables. Row-level security on `public.Group`, `User`, `Session` admits `ledger_runtime` only |

What the database refuses `ledger_app` (each is checked by `npm run db:verify-roles` and by `backend/src/db/runtimeRole.test.ts`):

- `ALTER`, `DROP` and `DISABLE TRIGGER`. These need ownership, and the role owns nothing.
- `TRUNCATE`, `CREATE` in `public`/`ledger`, and writing the migration record.
- **The guard bypass.** `SET ledger.write_mode = 'maintenance'` (or `'audit_retention'`) is ignored for members of `ledger_runtime`, so every financial trigger still applies. `'amend'`, the app's approved-amendment path, still works.
- `purge_group()`, `SET session_replication_role`, and `SET ROLE` to anything else.

**Why migrations left Render.** Render's build and runtime share one set of environment variables. While the build ran `db:migrate`, the running app held the owner's connection string as well, so least privilege existed on paper only. Now:

- the Render services hold only `DATABASE_URL` (as `ledger_app`);
- the owner URL lives in a GitHub Environment secret;
- the server refuses to start if the schema is missing a migration its build ships;
- with `DATABASE_REQUIRE_RUNTIME_ROLE=1` (set in both blueprints), it also refuses to start if its connection is more powerful than the runtime role.

## One-time setup, per environment (staging first)

1. **Run the migrations** with **Actions → Migrate database → environment**. From an operator's machine the equivalent is `LEDGER_ALLOW_REMOTE_DB=1 DIRECT_URL=<owner> DATABASE_SSL=require npm run db:migrate`. That creates `ledger_runtime`.
2. **Create the login role** from a trusted machine:

   ```
   LEDGER_ALLOW_REMOTE_DB=1 DIRECT_URL=<owner, direct 5432> DATABASE_SSL=require LEDGER_APP_DB_PASSWORD=<new random password, 24+ chars, ASCII> npm run db:provision-runtime-role
   ```

   - The script computes the SCRAM-SHA-256 verifier locally and sends only that, so the password never reaches the server's statement log.
   - It creates or re-keys `ledger_app` and grants `ledger_runtime` directly. The membership must be direct: indirect membership does not count for the guard-bypass rule.
3. **Point the app at it.** On Render, set `DATABASE_URL` to `postgresql://ledger_app.<project-ref>:<password>@<pooler host>:6543/postgres`.
   - Delete any `DIRECT_URL` left on the service.
   - **To verify on staging:** that Supavisor accepts the custom role. Supabase documents `role.project_ref` usernames for the pooler.
4. **Verify, as the app connects:** `LEDGER_ALLOW_REMOTE_DB=1 DATABASE_URL=<that URL> DATABASE_SSL=require npm run db:verify-roles`. Every line must read `PASS`; it exits non-zero otherwise. The workflow runs this after every migration.
5. **GitHub Environments** (`staging`, `production`):
   - secrets `OWNER_DIRECT_URL` and `RUNTIME_DATABASE_URL`;
   - for production, required reviewers and "deployment branches: main".

## A release, in order

1. **Back up** (next section). Keep the file and its SHA-256.
2. **Pre-checks** (`docs/STAGING.md` step 3).
3. **Migrate** (workflow). Migrations are transactional per file and serialized by an advisory lock. A failing file rolls back alone and stops the run.
4. **Deploy** (Render Manual Deploy).
   - Until the new build is live, the previous release keeps serving on the new schema. The `Session` defaults are chosen for that window: any session the old code creates comes out `legacy` / `enroll-passkey`, which opens nothing, and the database refuses any `full` session that a sign-in did not open (0016).
   - Deploying *before* migrating fails safely: the new build refuses to start, and Render keeps the previous one serving.
5. **Verify** (STAGING.md step 5).

## Backup

Supabase backups depend on the plan: daily backups on Pro, PITR as an add-on. Restoring one replaces the whole project, and **neither has been verified for this project**. The backup this runbook relies on is one you take and hold yourself, immediately before every migration:

```
pg_dump --format=custom --no-owner --schema=public --schema=ledger --file=ledger-<env>-<UTC timestamp>.dump --dbname=<owner, direct 5432>
sha256sum ledger-<env>-<UTC timestamp>.dump
```

- Use a `pg_dump` at least as new as the server's major version.
- Keep grants in the dump (no `--no-privileges`), so a restore brings back what `ledger_runtime` may do.
- The file holds phone numbers and PIN hashes. Store it encrypted, outside the repository, and delete it on the retention date you set.

## Restoring a dump: leave out `CREATE SCHEMA public`

A dump taken with `--schema=public` contains `CREATE SCHEMA public`. Every database already has that schema (on Supabase it carries the platform's own grants), so a plain `pg_restore` stops at the first statement. Do not drop the target's `public` schema to make room. Restore from the dump's table of contents, minus that one entry:

```
pg_restore --list <file> | grep -v -E ' SCHEMA - public | COMMENT - SCHEMA public ' > restore.list
pg_restore --no-owner --exit-on-error --single-transaction --use-list=restore.list --dbname=<target, as the owner> <file>
```

The local drill found this. The first version of this runbook had the plain command.

## Restore and rollback

Migrations are forward-only. **A rollback is a restore of the pre-release backup.** The previous code must never run against the new schema: its sign-in would issue unrestricted sessions again.

### Into the same project (rollback after a bad release)

1. **Stop writes.** Suspend the Render service.
2. **Restore the pre-release dump into a NEW, empty database first, and check it there.**
   - Compare row counts per table against the counts recorded at backup time.
   - Run `npm run db:verify` against the restored copy.
3. **Swap.** Either restore into the project's database or point the app at the checked copy:
   - drop and recreate the `public`/`ledger` schemas, as the owner;
   - restore with the TOC list above (`--use-list`).
4. **Deploy the release that matches the restored schema.** For a pre-0011 backup, that is the previous release. The new build refuses to start on it.
5. **Re-run** `db:verify-roles`. A pre-0013 backup has no runtime role: the previous release connects as the owner, as it did before.

### Into a new project (disaster recovery)

1. Create the project. As the owner, create the group role:

   ```sql
   CREATE ROLE "ledger_runtime" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
   ```

   The grants in the dump name it, and roles are not inside a database dump.
2. Restore with the TOC list above (`--use-list`), as the owner.
3. Run `npm run db:provision-runtime-role`, then `npm run db:verify-roles` and `npm run db:verify`.
4. Point Render at the new project's `ledger_app` URL.
5. **Sign-in moves with the database.** Accounts sign in with phone number + PIN; the PIN hashes are in `public.User`, so a restored project needs nothing else. Sessions stay valid only if `SESSION_SECRET` is the same.

**Rehearsed locally** (see the latest rehearsal report in `docs/audit/`): pre-release dump → restore drill → migrate → post-release dump → restore into a new cluster → re-provision → verify → rollback restore. **Not yet rehearsed against Supabase:** the restore on Supabase itself, the Supavisor login of `ledger_app`, and Supabase's own backup and PITR restore.

**Every command above that names a shared database needs `LEDGER_ALLOW_REMOTE_DB=1`.** Without it, the scripts and the server refuse any database that is not on the machine running them (`backend/src/env.ts`), so local work can never reach production by accident. The Render services and the Migrate workflow set it.
