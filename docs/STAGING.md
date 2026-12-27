# Staging, then production

Every release, and every migration, runs on staging before production.

- Production no longer deploys on push (`render.yaml`: `autoDeploy: false`).
- Migrations no longer run in Render's build. They run as the database owner from the **Migrate database** GitHub workflow. The app connects as the least-privilege `ledger_app` role ([DATABASE_ROLES.md](DATABASE_ROLES.md)).
- **Nothing here deploys to production on its own.** Every production step is a person's decision.

## One-time setup (needs your accounts)

1. **Supabase:** create a separate staging project in the same region (ap-southeast-1). Note its owner direct connection (5432) and its pooler host (6543).
2. **GitHub**, once the code is in a repository:
   - protect `main`: require a pull request, require the `CI` workflow's jobs ("Typecheck, tests (real Postgres), browser E2E", "Dependency audit", "Secret scan") to pass, and allow no bypass;
   - turn on secret scanning and push protection;
   - create Environments `staging` and `production` (secrets and reviewers: [DATABASE_ROLES.md](DATABASE_ROLES.md)).
3. **Migrate staging and create its runtime role** ([DATABASE_ROLES.md](DATABASE_ROLES.md), steps 1–4).
4. **Render:** New → Blueprint → this repository, blueprint path `render.staging.yaml`. Fill in:
   - `DATABASE_URL`: staging's **`ledger_app`** pooled URL. There is no `DIRECT_URL` on the service.
   - Nothing else for sign-in: accounts use phone number + PIN ([AUTH_DESIGN.md](AUTH_DESIGN.md)). There is no account recovery.

## Rehearse this release on a copy of production

1. **Back up production** with `pg_dump` ([DATABASE_ROLES.md](DATABASE_ROLES.md) → Backup). Record the SHA-256 and the row count per table.
2. **Restore it into the staging project.** This is also the restore drill: record how long it took, and compare the counts.
3. **Pre-checks**, against the staging copy:

   ```sql
   -- Accounts already broken into the way the audit found (C-2): an individual-signup member
   -- sharing a group with someone else. Migration 0011 will SUSPEND the non-founders here.
   SELECT m."groupId", count(*) AS members, array_agg(m."mode" ORDER BY m."joinedAt") AS modes
     FROM ledger."LedgerMember" m
    GROUP BY m."groupId"
   HAVING count(*) > 1 AND bool_or(m."mode" = 'individual');

   -- Constraints still not validated (audit M-16/F8).
   SELECT conrelid::regclass, conname FROM pg_constraint
    WHERE NOT convalidated AND connamespace = 'ledger'::regnamespace;
   ```

   Decide what to do about any rows before continuing. A suspended member keeps their row, but loses access.
4. **Migrate staging:** Actions → Migrate database → `staging`. This applies every pending migration (up to 0016), then runs `db:verify-roles` as `ledger_app`. Then run `npm run db:provision-runtime-role` once (step 3 of the setup).
5. **Deploy staging:** Manual Deploy in Render.
6. **Verify on staging.** Every item must pass; record the evidence (a screenshot or the command output) next to it.
   - **Database:**
     - [ ] `npm run db:verify-roles` (as `ledger_app`): every line `PASS`.
     - [ ] `npm run db:verify`: every settlement reconciles.
     - [ ] Supabase dashboard → Advisors → Security: no "RLS disabled" and no "exposed" findings for `public`.
     - [ ] With the project's **anon** key, `GET https://<ref>.supabase.co/rest/v1/User?select=phone` returns no rows, or an error.
   - **Start-up gates:**
     - [ ] With `DATABASE_URL` temporarily set to the owner, the service refuses to start (the log says "more power than the runtime role").
   - **Existing users:**
     - [ ] Existing user (from the copy): Sign in → their phone number and the PIN they always had → the books look exactly as before.
     - [ ] A copy of a pre-migration token, taken before step 4: `GET /api/account/me` and `POST /api/account/unlock` → `401`. Nothing is counted against the account.
     - [ ] A wrong PIN and an unknown number get the same `401` answer; after 10 wrong PINs the account answers `429` until the lock passes.
   - **New accounts:**
     - [ ] New individual account: sign up (details, then a PIN twice) → private records work; no group code or partner is shown anywhere.
     - [ ] New partnership: create → "Create invite link" → open the link in another browser → join → both see one ledger.
     - [ ] A group code alone cannot join: the join screen asks for an invite link.
   - **Account management:**
     - [ ] Settings → Signed-in devices: sign out another device. Change PIN: needs the current PIN, signs out the other devices, and the new PIN signs in.
     - [ ] Individual record with money owed: "Start new session" is off; "Write off" needs a reason; "Settle" records how it was paid.
     - [ ] Restore shows "Paused". Recovery is not offered, and `POST /api/auth/recovery/start` → `410`.
     - [ ] Export (PDF and CSV) works; a note starting with `=` opens as text in a spreadsheet.
   - **Android** (reported separately from web):
     - [ ] A **signed** test build against staging, on real devices: sign-up, sign-out, sign-in with phone number + PIN, the lock screen, Change PIN.
     - [ ] Until this passes, the Android app is **unverified** (its passkey hook was removed and it has not been rebuilt since).
   - **Release gates**, confirmed in the accounts themselves rather than from these files:
     - [ ] GitHub → Settings → Branches shows the rule on `main` with the three required checks.
     - [ ] A pull request with a failing check cannot be merged.
     - [ ] Render → both services → Settings: Auto-Deploy **off**; no `DIRECT_URL`; the build command does not run `db:migrate`.
7. **Production** (a person's decision, never automatic):
   - Confirm `SESSION_SECRET` is 32+ characters.
   - Tell users that the release signs everyone out once (migration 0016), and that they sign back in with their phone number and PIN. A forgotten PIN has no recovery ([AUTH_DESIGN.md](AUTH_DESIGN.md) → trade-offs).
   - Back up again.
   - Run the same pre-checks on production.
   - Migrate production (the workflow, with its required reviewer).
   - Provision `ledger_app`, switch `DATABASE_URL`, and delete `DIRECT_URL` from the service.
   - Manual Deploy.
   - Repeat the existing-user check.

**A local stand-in for steps 1–6:** `npx tsx scripts/rehearse-local.ts` runs this whole procedure on a disposable PostgreSQL 17 copy, against the production build in Chromium. Its last run is [docs/audit/REHEARSAL_2026-10-13.md](audit/REHEARSAL_2026-10-13.md). It is **not** a substitute for the staging project: Supabase's pooler, its API roles, and Render's settings are only real there.

## Rolling back

- **Code:** redeploy the previous build in Render. Only valid while the schema still matches that build, i.e. before migrating.
- **Schema:** migrations are forward-only. A rollback is a restore of the pre-release backup ([DATABASE_ROLES.md](DATABASE_ROLES.md) → Restore and rollback).
- **Do not run the previous code against the new schema.** It would start, but:
  - its registration fails: every new membership needs a workspace row, which the old code never writes;
  - it does not know session scopes.
  - The narrow `Session` defaults, and the trigger that refuses a `full` session not opened by a sign-in, limit the damage during a deploy window. They are not a way to run it for long.
