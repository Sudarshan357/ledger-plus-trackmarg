# Release rehearsal and mandatory checks, 2026-10-13

> **Superseded (2026-10-17):** passkeys were removed by the owner's decision. Accounts now sign in with phone number + PIN (migration `0016`). This file is kept as the record of what was done and tested at the time; the current design is [docs/AUTH_DESIGN.md](../AUTH_DESIGN.md).

**Status: NOT DEPLOYED, and not run on the real staging project.**
- No Supabase staging project, Render service or GitHub repository was reachable from this machine: no `gh`, no Render API key, no Supabase CLI, and no `.git` in this copy.
- Every staging gate below was therefore run locally, against a disposable copy, in production mode.
- The gates that only the real accounts can answer are listed as **blocked**, not passed.
- Nothing was deployed. The production database in `.env` was never contacted: the rehearsal's processes run from an empty directory with explicit loopback URLs, and refuse any other host.

Evidence levels: E1 code, E2 test, E3 real Postgres, E4 browser against the production build, E5 adversarial/concurrency.

## The six mandatory checks

### 1. Migration-session security — **fixed; E3 + E4**

**Reproduced first, on the unfixed code** (E3, `backend/src/db/migrations0012.test.ts`):
- Setup: a database at 0010 with a live session row and its real token, then migrated through 0012.
- That pre-migration token got passkey options (`200`) and registered an *attacker's* passkey (`201`).
- Its own row became `scope='full'`, and `/api/bootstrap` returned the books (`200`).
- A second hole: a session inserted the way the previous release inserts them (no method, no scope) came out `full`. That is the deploy window.

**Fixed:**
- **Migrated sessions are marked.** 0012 marks every pre-existing session `legacy` / `enroll-passkey`, and those are now also the column defaults. A `legacy` session cannot start passkey registration (`403 PIN_CONFIRMATION_REQUIRED`).
- **The PIN trade.** Its holder proves the PIN through that session (`POST /account/legacy/confirm-pin`; the app uses the PIN typed at the lock screen). The session is a bearer token, not a device. That trades the old session for a **new**, 15-minute enrollment session. The old token is revoked, and failures count against the account lockout.
- **No promotion in place.** Enrollment ends the enrollment session and opens none; full access is a passkey sign-in. (The first version issued an `enrolled` full session at enrollment; the update below replaced that.) A copy of any earlier token stays as weak as it was.
- **The database enforces it.** `Session_guard` refuses a `full` session that a passkey did not open, any promotion, any change of owner/token/method, and un-revoking.
- **Passkey count.** A PIN gives an account its *first* passkey only.

**Tests:**
- `migrations0012.test.ts`, 9 tests: the upgrade path, the attack, a wrong PIN, the owner's full journey with the books unchanged, PIN-once, two racing doors, stale sessions, the deploy window, and the cutoff.
- `passkeys.test.ts`, `loginModes.test.ts`.
- Browser E2E `a device signed in before passkeys …`.
- In the rehearsal, against the production build: the tablet's pre-migration token → `403 PIN_CONFIRMATION_REQUIRED` / books `403`.

### 2. WebAuthn counter compatibility — **E3**

The rule implemented is WebAuthn L3 §7.2 step 22, in the app regardless of library version:
- if either the stored or the presented counter is non-zero, the presented one must be greater;
- both zero is accepted every time.

Backstop: `Passkey_guard` refuses a counter moved backwards.

| Case | Result |
|---|---|
| Constant 0 (synced passkeys), 4 sign-ins and a re-check | accepted; stored stays 0 |
| 1 → 2 → 9 → 4000 | accepted; stored 4000 |
| 9 then 9, 4, 1 | refused, with the uniform `PASSKEY_FAILED`; stored stays 9; 10 is then accepted |
| 0 → 3 → 0 | 0 and 3 accepted; the second 0 refused |
| Direct UPDATE of the counter backwards | refused by the trigger |

Note: SimpleWebAuthn 14 already applies this rule. The app's own check was weaker (it allowed a stored value above 0 followed by 0) and now matches the spec. Because the library catches the case first, the tests cannot tell the two checks apart.

### 3. Recovery stays off in production — **E3 + E4**

- `SMS_PROVIDER=fake` is refused at boot in production. Rehearsal: the production build exits with "SMS_PROVIDER=fake is for tests only".
- Any provider other than `fake` outside production yields no provider: recovery and support links answer `503 RECOVERY_UNAVAILABLE`.
- `/auth/config` says `recoveryAvailable: false`, and the welcome screen offers no recovery. Both are rehearsal gates.
- Both blueprints pin `SMS_PROVIDER=none`.
- No real provider is implemented.

### 4. Production database, least privilege, restore — **E3 locally; staging blocked**

**Finding confirmed (M-3).** The app connected as the owner. Run against the owner, `db:verify-roles` fails 10 of 13 checks: superuser attributes; owns every table (so ALTER, DROP and DISABLE TRIGGER are possible); TRUNCATE; DELETE everywhere; writes to the migration record; the `maintenance` bypass; `purge_group`; `session_replication_role`.

**New finding (POSSIBLE on the real project, E0):** Supabase's default grants give `anon`/`authenticated` access to tables created in `public`. With RLS off, the project's anon key could read `public."User"` (phone numbers, PIN hashes) through the Data API.
- Reproduced on a simulated Supabase grant set (E3).
- **Not verified against the real project.** The staging checklist has the check.

**Fixed: migration 0013 plus [DATABASE_ROLES.md](../DATABASE_ROLES.md).**
- **`ledger_runtime`:** row privileges only, DELETE on two tables only.
- **`ledger_app`:** a login member, provisioned with a SCRAM verifier, never the plaintext password.
- **The guard bypass:** ignored for runtime members.
- **`purge_group`:** no longer executable by PUBLIC.
- **The API roles:** stripped of access, with RLS on `public.Group`, `User` and `Session`.
- **Migrations:** moved out of Render's build into a reviewed GitHub workflow, so the runtime never holds the owner credential.
- **Start-up gates:** the server refuses to start on a schema missing migrations, and with `DATABASE_REQUIRE_RUNTIME_ROLE=1`, on an over-privileged connection.

**Evidence:**
- `db/runtimeRole.test.ts` (4 tests).
- The **entire suite re-run with the app connected as the runtime role** (proves the role is sufficient for every tested path).
- The rehearsal.

**Defect found by the drill and fixed:**
- A dump taken with `--schema=public` contains `CREATE SCHEMA public`, so a plain `pg_restore` into any new database fails at the first statement. The first draft of the runbook had exactly that command.
- Now: restore from the TOC list, minus that entry.

**Restore timings** (local; 2,000 entries; scale on Supabase is untested):

| | Size | Time |
|---|---|---|
| pg_dump, pre-release | 149 KB | 384 ms |
| Restore drill | | 591 ms |
| Post-release dump | 202 KB | 386 ms |
| Restore into a new cluster, then re-provision and verify | | 599 ms |
| Rollback restore | | 874 ms |

### 5. Release gates in the real accounts — **BLOCKED (no access)**

Not confirmed. Nothing here can see GitHub branch protection, required checks, or Render settings. What the repository now has:
- `ci.yml` with tests run twice (owner and runtime role) and E2E;
- an audit gate (`scripts/audit-gate.mjs`). Plain `npm audit --omit=dev --audit-level=high` **failed on the current tree**, because the Prisma CLI arrives as a peer of `@prisma/client`. The gate allows two dated, path-checked acceptances and fails on anything else;
- `migrate.yml`, behind environment approval;
- `autoDeploy: false` and no `db:migrate` in either blueprint.

The checks to perform in each account are listed in [STAGING.md](../STAGING.md) → "Release gates".

### 6. Platform status

| Platform | Status |
|---|---|
| **Web** | Verified at E4 on the production build in Chromium with a virtual authenticator: sign-up, sign-in, migration, devices, add/remove a passkey, exports. Real browsers on real phones (Chrome Android, Safari iOS) with platform authenticators: **not tested**. |
| **Android** | **Unverified.** The WebView WebAuthn integration is written but has not been compiled on this machine (no SDK). No signed build has been produced and none has run on a device. `ANDROID_CERT_SHA256` is not set. Android passkeys must not be described as working. |

## The staging checklist, rehearsed locally

`scripts/rehearse-local.ts`, run 5: **47 / 47 gates**, in 2 min 8 s.
- Two embedded PostgreSQL 17 clusters, scram-sha-256 auth.
- `pg_dump`/`pg_restore` 18.
- `backend/dist` with `NODE_ENV=production`, serving `dist/assets/index-BFfffapf.js` at `http://localhost:<port>`.
- Chromium (Playwright) with CDP virtual authenticators.

The seed is synthetic, shaped like production: 40 partnerships × 2 partners × 50 entries; 30 individual accounts, 10 with private records; one C-2 hijacked account; 111 live pre-passkey sessions.

| Phase | Gates |
|---|---|
| Backup and restore drill | pg_dump; restore into an empty database; row counts per table and money per group identical |
| Pre-checks | the C-2 account found; no unvalidated constraints |
| Migrate (owner) | 0011–0013 applied; no financial row moved; 111/111 sessions `legacy`/`enroll-passkey`; the intruder suspended, the victim kept |
| Runtime role | provisioned; wrong password refused (`28P01`); `db:verify-roles` 13/13 as `ledger_app`, 10 failures as the owner; `db:verify` reconciles |
| Start-up gates | refuses the owner connection; refuses `SMS_PROVIDER=fake`; refuses a schema missing 0011–0013; starts as `ledger_app` |
| Check 1 | the pre-migration token: options `403 PIN_CONFIRMATION_REQUIRED`, books `403` |
| Existing user (browser) | lock-screen PIN → "Set up a passkey" → passkey → 50 entries, ₹12,86,939.75, identical to before; the old token is dead |
| Devices | sign out the tablet (its token is dead); add a second passkey; remove one; the last cannot be removed |
| Settings and exports | Restore "Paused"; CSV with `=HYPERLINK(…)` neutralised to `'=`; PDF downloaded |
| Individual (browser) | no recovery offered; sign-up → passkey → PIN → record, no partner/group vocabulary; "Start new session" off while owed; write-off needs a reason; settle records UPI and its reference |
| Partnership (browser) | the join screen has no group-code field; group code only → `400 INVITE_REQUIRED`; create → invite link → join in a second browser → 2 members; the link replayed → `404 INVITE_INVALID` |
| After | `db:verify` reconciles; zero error-level server log lines; post-release dump restored into a **new cluster** with roles re-created → counts identical, `db:verify-roles` and `db:verify` pass; rollback restore → back at 0010, every row |

## Final gates (this code, 2026-10-13)

| Gate | Result |
|---|---|
| `npm run lint` | pass |
| Full suite, app as the owner | 435 passed, 0 failed (9 skipped: the browser suite, run separately) |
| Full suite, app as the **runtime role** (`TEST_AS_RUNTIME_ROLE=1`) | 435 passed, 0 failed |
| Browser E2E, production build `index-BFfffapf.js` | 9 / 9 |
| Local staging rehearsal (`scripts/rehearse-local.ts`) | 47 / 47 |
| Audit gate (`scripts/audit-gate.mjs`) | pass: 0 critical; 2 dated acceptances, CLI-only |

One E2E run failed 3 tests while unrelated processes held the machine at 100% CPU:
- two were timeouts; they passed on re-run;
- one exposed a race in the test. It read the URL before the router's redirect; it now waits for the redirect.

The full file then passed 9/9.

## Defects the rehearsal found (all fixed, each with a test)

1. **0012's session guard silently replaced the ledger's session guard.** Both were named `ledger.guard_session_write`, and `CREATE OR REPLACE` never fails, so every financial session update ran the wrong function.
   - Caught by the concurrency suite.
   - Renamed to `guard_auth_session_write`.
   - `db/migrationFunctions.test.ts` now fails on any unlisted redefinition, and checks that each trigger runs its own function.
2. **Two sign-ins in the same millisecond produced the same token** (no nonce), so the second hit `Session_tokenHash_key` with a 500. Tokens now carry a random `jti`.
3. **The restore command in the runbook could not work** (`CREATE SCHEMA public`). Fixed as described under check 4.
4. **Auth-screen headings were near-invisible**: dark text on the dark photo, in the light theme. That covered the Welcome and Lock logos and every enroll/PIN title. `.auth` set colour tokens but not `color`. E2E now asserts light headings.
5. **An invite link opened while the Welcome screen was showing left the join form empty**, because only the hash changed. The screen now listens for it.
6. **The CI audit job would have failed on every run** (see check 5).

## Residual risks and open items

- ~~**The PIN-once window.**~~ Resolved by the owner's decision of 2026-10-13: the phone-and-PIN route is retired. See "Update: existing-session-only migration" below.
- **Users without a live session cannot get in until recovery exists.** This is a deliberate trade-off, documented in [AUTH_DESIGN.md](../AUTH_DESIGN.md) with the query to count them before production. No bypass.
- **Real staging run**, which needs a Supabase staging project, the Render staging service and GitHub access. Specifically:
  - the Supavisor login of `ledger_app`;
  - the anon-key check;
  - the Security Advisor;
  - account-level release gates.
- **Supabase backups and PITR**: plan and restore not verified.
- Android signed build and device tests; an SMS provider; the `LEGACY_PIN_ENROLL_UNTIL` date; `ANDROID_CERT_SHA256`.
- Still open from earlier batches: HttpOnly cookie sessions; multi-instance shared state; restore redesign; observability; accessibility audit; account deletion and retention; audit hash chain; per-operator support accounts; APK update pinning; `AUDIT_BASELINE.md`.

---

## Update: existing-session-only migration (owner's decision, later on 2026-10-13)

**Decision:** retire the phone-and-PIN route now; existing sessions only; rotate at enrollment, then passkey sign-in; atomic account-wide PIN throttling on every path; no device-binding claims; recovery stays closed; no bypass. Design: [AUTH_DESIGN.md](../AUTH_DESIGN.md). Record: REMEDIATION batch 4.

**The PIN throttle bypass, demonstrated.**
- The previous throttle checked the lock, compared the PIN, then counted the failure.
- With that order restored temporarily as a mutation, **39 of 40** simultaneous guesses were compared against the real PIN, against a limit of 10.
- The new reservation-first budget allows at most 10. The test fails under the old order and passes under the new.

**Gates on this code:**

| Gate | Result |
|---|---|
| `npm run lint` | pass |
| Full suite, app as owner | 432 passed, 0 failed |
| Full suite, app as the runtime role | 432 passed, 0 failed |
| `pinAttempts.test.ts` (replay, guessing, parallel, concurrent enrollment, revocation, real PostgreSQL) | 12 / 12 |
| Browser E2E | 8 / 9 in the full run. The 9th ("individual mode …") timed out on a wait in the test itself. Its wait is now a poll on the URL; run alone it passes (1 / 1) |
| Local rehearsal (`scripts/rehearse-local.ts`) | 49 / 49, including: the phone-and-PIN route `410` with the right phone, code and PIN; the migrated user's full session came from a passkey sign-in |

**Still blocked, unchanged:**
- the real staging project;
- the account-level release gates;
- Android on signed builds and devices;
- an SMS provider.

Nothing is deployed.