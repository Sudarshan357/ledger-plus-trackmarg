# Ledger+ remediation: first P0 batch, 2026-10-07

> **Superseded (2026-10-17):** passkeys were removed by the owner's decision. Accounts now sign in with phone number + PIN (migration `0016`). This file is kept as the record of what was done and tested at the time; the current design is [docs/AUTH_DESIGN.md](../AUTH_DESIGN.md).

This follows `FINAL_AUDIT_2026-10-06.md`. Each critical finding was reproduced live before it was fixed. The same attack scripts, unchanged, were then run against the fixed code.

**Not deployed.** Nothing here has been applied to the production Supabase database or to Render. Migration `0011` and the new code run only against disposable embedded PostgreSQL 17 databases.

## Evidence levels
- **E2:** test
- **E3:** real Postgres
- **E4:** real browser against the production build
- **E5:** adversarial or concurrent

## Final run
| Gate | Result |
|---|---|
| `npm run lint` (strict TypeScript, frontend and backend) | pass |
| `vitest run`: unit, integration, concurrency, migration, security suites on real PG 17 | **395 / 395** |
| Browser E2E (Playwright Chromium) against the rebuilt production `dist/` | **8 / 8** |
| Original attack probes, re-run unchanged | every attack now fails (table below) |
| `npm audit` | **0 critical** (was 4). 4 high and 3 moderate remain, all in build/dev tooling; see residual risks |

## Before → after (same attack scripts)
| Finding | Before | After | Evidence |
|---|---|---|---|
| C-1 PIN oracle via a sibling account | PIN found in 13 tries, victim signed in, 0 strikes recorded | Not found; the victim's lockout reaches 10 and holds | E5 |
| C-2 join an Individual account by code | 201; owner's mode flipped to partnership | 400 `INVITE_REQUIRED`; no code joins anything | E5, E4 |
| Join-response enumeration | 404 / 409 / 423 / 201 | One identical 404 `INVITE_INVALID` for every unusable invite | E3 |
| H-8 concurrent joins | 6 joins → 4 members | Database trigger caps membership; 10 racing joins → exactly 1 | E5 |
| H-2 Individual user on Partnership routes | 201 / 200 | 403 `NOT_AVAILABLE_FOR_ACCOUNT` on a 16-route × method matrix | E3 |
| H-3 "new session" wipes ₹5,000 | Dashboard showed ₹0 | Refused, 409 `OUTSTANDING_UNRESOLVED`; only "paid" or a reasoned write-off can close a balance | E5, E4 |
| H-1 malformed body | 500, with the PIN and phone in the logs | 400 / 413; neither value in the logs | E3 |
| Login timing (unknown vs. registered phone) | 4 ms vs. 45 ms | 39 ms vs. 40 ms | E3 |
| H-4 / H-5 restore | Profit doubled; a reversal restored as +₹3,000 | Off by default (410); same-group, native-id and correction-lineage restores refused when enabled | E3 |
| M-4 unstamped offline entry after settle | Re-filed into session 2 | 409 `SESSION_REQUIRED` | E3 |
| H-6 support PIN reset | Operator chose the PIN, giving full access | Random temporary PIN that can only be changed, expires in 24 h, and is never logged | E3 |
| H-7 support reads private records | Audit details carried name, phone, notes and amounts; impersonation could GET `/individual`, `/export`, `/backup` | Details are ids and field names only; old rows are redacted in the support view; those reads are refused; every impersonated request is logged | E3 |
| M-6 update button skips the PIN lock | Unlock was granted from the lock screen | Granted only when the app is already unlocked | E2 (code) |
| M-7 outbox sends A's queue under B's token | Possible mid-drain | Drain bound to user and token; stops on change | E2 |
| M-8 CSV formula injection | `=HYPERLINK(...)` passed through | Prefixed with `'`; amounts stay numeric | E2 |

## What changed, by finding

### C-1: account takeover (PIN oracle)
- **Root cause:** a wrong PIN was counted only when no candidate on that phone matched. An attacker-owned sibling account always matched, so the victim never accrued strikes.
- **Fix** (`routes/auth.routes.ts`, `services/passwords.ts`, `db/repositories/users.repository.ts`):
  - Every non-matching candidate records a failure.
  - A decoy PBKDF2 run equalizes timing.
  - The frozen state is revealed only after the PIN is verified.
  - Hashing is async, off the event loop.
  - Only Ledger+ members are candidates.
  - An optional `accountType` narrows the candidates.
- **Tests:** `loginModes.test.ts`. The old test that asserted the vulnerable behaviour was replaced with three: the oracle loop itself, sibling strike counting, and timing parity.
- **Rollback:** code only.
- **Residual risk:** this restores the per-account lockout. It does **not** make a 4–6 digit PIN a strong Internet credential. See "Remaining blockers".

### C-2 / H-8 / H-2: workspace type, invites, mode enforcement
- **Root cause:** the product type was *inferred* from member count, and a 4-digit public code authorized joining.
- **DB** (`0011_workspace_type_invites_settlement_events.sql`):
  - New `ledger.Workspace(type)`. It is immutable, enforced by trigger.
  - A `LedgerMember` trigger locks the workspace row: Individual workspaces get exactly 1 member, Partnerships at most 2. The membership's mode is copied from the workspace. A missing workspace fails closed.
  - New `LedgerInvite` table: SHA-256 hash only, single-use, expiring, revocable, one open invite per group.
  - The backfill classifies groups by their founding member. Any non-founder already inside an Individual workspace is **suspended, not promoted**.
- **App:**
  - `serializers.workspaceTypeOf` replaces `modeOf`.
  - `requireAuth` loads the workspace, refuses suspended members, and fails closed when there is no workspace.
  - `requirePartnership` gates `/transactions`, `/deleted`, `/settlement`, `/approvals`, `/reports`, `/export`, `/backup` and `/invites`.
  - New `/api/invites` endpoints. Join takes an `inviteToken`.
  - Individual responses carry no group code or partners.
  - New Individual accounts get a random, never-shown `IN…` code. New Partnership codes are `TM` + 6 digits.
- **UI:**
  - The welcome screen joins via an invite link (pre-filled when the link is opened).
  - A shared `InviteCard` (create / copy / share / cancel) replaces "share your group code" on Home, Manage Partners and Add Ledger.
- **Tests:** `workspaceBoundary.test.ts` (new), `db/migrations0011.test.ts` (new: upgrade, intruder suspension, DB refusals, a 10-way join race), and acceptance and E2E updates.
- **Migration notes:**
  - Forward-only.
  - The backfill touches only `LedgerMember`, which is small.
  - `ALTER COLUMN TYPE` on `IndividualSession.outstanding` is a rewrite of a small table.
  - **Before deploying, run** `SELECT g."groupId" FROM ledger."Workspace" g JOIN ledger."LedgerMember" m USING ("groupId") WHERE g.type='individual' GROUP BY 1 HAVING count(*)>1`. That lists accounts already broken into in production; the intruders there will be suspended.

### H-3 + first-class settlement: no silent write-offs
- **Root cause:** "new session" froze a balance on a historical row and opened the next period at zero.
- **Decision:** settle or write off, not carry-forward. Carry-forward would hide a period boundary inside an opening balance; an explicit event keeps every rupee's fate in history.
- **DB:** new `IndividualSettlement` event table (append-only, TRUNCATE-guarded). The trigger checks that the event amount equals the live outstanding, in the right direction. The session guard refuses to close a non-zero session without a matching event, and refuses a frozen `outstanding` that differs from the entries. `closeReason` gains `written_off`. Outstanding is widened to `DECIMAL(18,2)`; closing above the old limit returned 500 (M-10).
- **API:**
  - `POST /settle` takes method, reference and note.
  - New `POST /write-off` takes a reason, which is required.
  - `sessions/close` is allowed only at zero.
  - The confirmation binding (session id + digest) is required on all three.
  - The API names the event `closingEvent` (`settled` | `written_off`), keeping Partnership vocabulary out of Individual data.
- **App:** `lockActiveIndividualSession` can no longer open a later period as a side effect (F12).
- **UI:**
  - "Record this as paid?" captures method and reference.
  - "Write off this balance?" requires a reason.
  - "Start new session" is enabled only at zero.
  - Closing is blocked while entries are unsynced (M-5).
  - Sheets show the **confirmed** figure, not the provisional one.
  - Past sessions show how they closed.
- **Tests:** `individualSessions.test.ts` (rewritten for the new contract), `migrations0011.test.ts`, E2E lifecycle.

### H-1: request-body and error logging
- **Fix:**
  - New `services/logger.ts`: one JSON line per event, scrubbed (4+ digit runs and token-shaped strings masked), stack frames only.
  - `errorHandler` maps body-parser errors to 400/413/415, maps numeric overflow to 422, logs 503 RETRY at warn level, and never logs a raw error object.
- **Test:** `workspaceBoundary.test.ts`, H-1 block.

### H-4 / H-5: restore
- **Fix:**
  - Off unless `LEDGER_ENABLE_RESTORE=1` (410 `RESTORE_DISABLED`).
  - When enabled, it refuses:
    - a same-group file;
    - rows whose native id already exists in the group;
    - reversals, corrections, and entries a correction in the file refers to. These are reported, never imported with an inverted meaning.
  - The UI row reads "Paused".
- **Not done:** the archive-format redesign (versioned, signed, lineage-preserving, dry-run).

### H-6: support PIN reset
- **Fix:**
  - The server generates the PIN and returns it once.
  - The new `LedgerCredentialReset` table makes `requirePinChange` allow only change-PIN and logout.
  - The temporary PIN expires after 24 h, and every session is revoked.
  - The app shows a forced "Choose a new PIN" screen, reusing `ChangePinScreen`.

### H-7: support privacy
- **Fix:**
  - Individual audit details now hold ids, kinds and changed-field names only.
  - The support audit view redacts `individual.*` rows, including old ones.
  - `auditImpersonation` logs every impersonated request to `SupportAccessLog` and refuses `/individual`, `/export` and `/backup`.
  - `/account/unlock` was removed from what impersonation may call (F-14).

### Also fixed in this batch
- **M-5:** the settle sheet showed a figure that included unsynced entries.
- **M-6:** a forced update could bypass the PIN lock.
- **M-7, F4, F5, F6:**
  - The outbox is bound to the user and token.
  - `apiSend` times out after 30 s.
  - `IDEMPOTENCY_IN_PROGRESS` is retried.
  - Unreadable rows are isolated.
- **F7:** `refresh` is stable, so the sync engine is no longer rebuilt on every state change.
- **F8:** the cached private views are cleared on logout and account switch.
- **F9:** offline entries carry a session stamp (`initial` for offline-created records).
- **F13:** voiding is refused on an archived record.
- **M-8 / M-11:** CSV formula neutralization; Partnership CSV and PDF sign reversals correctly and label them; Individual CSV zeroes voided rows and uses exact strings.
- **M-9:** Individual export refuses more than 20,000 entries instead of truncating.
- **DEP-1 / DEP-7:**
  - A compiled build defaults to production mode.
  - Production refuses to start without `DATABASE_URL` and a 32+ character `SESSION_SECRET`.
- **SEC-3:** a `DATABASE_SSL` / `DATABASE_CA_CERT` policy. Defaults to TLS `require` for Supabase hosts in production.
- **DEP-4 / M-16:** the migrator takes an advisory lock, sets `lock_timeout` 15 s, and compares checksums ignoring CRLF/LF differences.
- **M-3 (partial):** TRUNCATE guards on every financial table.
- **F2:** Android `allowBackup="false"`.
- **Supply chain:**
  - `@capacitor/android` 8.5.0 → 8.5.2 (the critical advisory in the APK).
  - `proxy-addr`, `qs` and `dompurify` updated.
  - `shell-quote` pinned to 1.12.0 through `overrides`.
- **CI:**
  - `.github/workflows/ci.yml`: lint, the full suite on a Postgres 17 service, a production build, browser E2E, audit, gitleaks.
  - `codeql.yml`.
  - `dependabot.yml`.
- **Docs:** the `schema.prisma` header, `package.json` description and `0010`-era comments no longer describe the shared-Trackmarg database.

## Remaining blockers (production candidate not yet reached)
Critical and High findings still open, and why:

1. **The remote credential is still a 4–6 digit PIN.** C-1's oracle is closed, but a PIN is not an Internet-grade authenticator.
   - What's missing: OTP-verified phone and/or passkeys, rotating HttpOnly cookie sessions, and a session/device list with "sign out everywhere". A design decision is needed (see "Decisions needed").
   - **Severity: High.**
2. **Database least privilege (M-3).** The app still connects as the table owner, so it can set `ledger.write_mode`, `DISABLE TRIGGER`, and call `purge_group`.
   - Fix: separate migration and runtime roles, set up in the Supabase dashboard. This must be tested against Supabase, not embedded PG. **High.**
3. **Restore redesign (H-4/H-5).** Disabled, not redesigned. Disaster recovery depends entirely on Supabase PITR, which was not verified, and no restore drill has been run. **High for DR.**
4. **In-memory security state (M-2).** Rate limits, SSE ticket single-use and TOTP replay still live in-process, so the app is single-instance only. **Medium–High.**
5. **Deployment gating (H-9).**
   - The CI files exist, but GitHub branch protection, required checks and Render's `autoDeploy: false` or deploy hook are account settings only you can apply.
   - `watch-deploy.mjs` should be retired.
6. **APK update trust (DEP-8).** The `apkUrl` host is not pinned, and the hash is optional.
7. **Prisma CLI advisories.** 4 high, in build tooling only. The only fix on offer is a downgrade to Prisma 6. Risk-accepted until upstream fixes it.
8. **Not yet done:**
   - accessibility (zoom, contrast, focus traps);
   - observability (metrics, tracing, readiness endpoint, graceful shutdown);
   - account deletion and retention jobs;
   - audit hash chain;
   - per-operator support accounts;
   - Android device testing.

## Required before deploying this batch
1. Back up production (Supabase PITR or `pg_dump`).
2. Run the query under C-2 above against production. Know which accounts will have members suspended.
3. Set `DATABASE_SSL` (or confirm the Supabase default works) and make sure `SESSION_SECRET` is 32+ characters on Render.
4. Deploy to a staging copy first. `npm run db:migrate` there, then the browser suite.
5. Existing partnership invitations by code stop working the moment this ships. Partners who have not joined yet need a link.

---

# Batch 2: passkey-first authentication, 2026-10-12

**Decisions (account owner):**
- Passkeys are the primary sign-in.
- Phone OTP is used only for recovery, bootstrap and re-enrollment.
- The PIN is a quick unlock on a trusted device only.
- Existing accounts get "PIN once, until a cutoff date".
- SMS provider: decide later.
- Deploy: staging first.

**Design and endpoints:** [`docs/AUTH_DESIGN.md`](../AUTH_DESIGN.md). **Staging runbook:** [`docs/STAGING.md`](../STAGING.md). **Still not deployed anywhere.**

| Requirement | How it is met | Evidence |
|---|---|---|
| No 4-digit PIN account login | `POST /auth/login` returns `410`. A PIN only unlocks an existing session. The legacy door opens an `enroll-passkey` session only, until the cutoff | E3 `loginModes.test.ts` |
| No PIN oracle | The legacy door keeps the C-1 protections. The oracle loop is re-run with the attacker holding a full passkey session, and finds nothing | E5 |
| No account enumeration | Passkey sign-in is usernameless. Every ceremony failure answers alike. Recovery answers `202` identically for any number | E3/E5 `passkeys.test.ts` |
| Passkey-first | Registration requires a passkey (UV required). Sign-in is passkey only | E4 browser (virtual authenticator) |
| Recovery that cannot downgrade | Recovery opens `enroll-passkey` only and revokes every other session. Codes: hashed, 5 attempts, 3 per hour, single use. Fails closed (503) with no SMS provider | E3 |
| Session management, revoke all | `GET/DELETE /account/sessions`, `POST /revoke-others`. Settings → Passkeys & devices | E3 + UI |
| Device/passkey management | Add (re-auth), rename, remove (re-auth); the last passkey is protected | E3 |
| Audit of credential changes | `credential.*` audit actions: passkey added/removed, PIN changed, session(s) revoked, legacy PIN used, recovery verified | E3 |
| Re-auth for sensitive operations | `REAUTH_REQUIRED` covers passkey add/remove, PIN reset, export and backup. The client runs the check and retries automatically | E3 |
| Support holds no credential | PIN reset retired. Enrollment link + phone code; the link alone opens nothing; single-use; never logged | E3 |
| Single-use challenges across instances | DB-backed, atomic consume. 8-way race → exactly 1 succeeds | E5 |
| Cloned authenticator | Counter regression refused (app + trigger) | E3 |
| Android | WebView WebAuthn (app mode) + Digital Asset Links. The origin is derived from `ANDROID_CERT_SHA256` | E3 server side; **device: not run** |

**Migration `0012`:**
- New tables: `Passkey`, `AuthChallenge`, `PhoneVerification`, `EnrollmentGrant`.
- New session columns: `authMethod`, `scope`, `reauthAt`.
- New `User.phoneVerifiedAt`.
- All existing sessions are narrowed to `enroll-passkey`.
- Drops 0011's `LedgerCredentialReset`.
- Tested in the 0008 and 0011 upgrade paths on legacy data.

**Also:** production `render.yaml` no longer deploys on push. `render.staging.yaml` and `docs/STAGING.md` added.

**Gates at the end of batch 2:**

| Gate | Result |
|---|---|
| `npm run lint` | pass |
| Full suite | 415 / 415 |
| Browser E2E (production build) | 8 / 8 |
| `npm audit` critical | 0 |

**Remaining, beyond batch 1's list:**
1. SMS provider for recovery (decision pending). Until then, lost-passkey recovery and support links are unavailable.
2. Android build and real-device test. `ANDROID_CERT_SHA256` for the release certificate is needed.
3. The cutoff date for `LEGACY_PIN_ENROLL_UNTIL`.
4. HttpOnly cookie sessions for the web build. Not done: the bearer token remains in localStorage, shared with the Capacitor build. This is a design change to schedule.
5. Staging run per `docs/STAGING.md`. Needs your Supabase staging project and Render access.
---

# Batch 3: staging rehearsal and mandatory checks, 2026-10-13

Full record: [REHEARSAL_2026-10-13.md](REHEARSAL_2026-10-13.md). **Still not deployed anywhere. The real staging project has not been run**: no Supabase, Render or GitHub access from this machine.

| Check | Outcome | Evidence |
|---|---|---|
| 1. A pre-migration token cannot enroll an attacker's passkey and become full | Reproduced (it could), then fixed. The fix: `legacy` sessions need a PIN trade; enrollment sessions last 15 minutes; tokens rotate at enrollment; the `Session_guard` trigger; narrow column defaults for the deploy window | E3 upgrade-path test, E4 browser, E4 rehearsal |
| 2. WebAuthn counters | Spec rule (L3 §7.2, step 22) in the app. Zero, rising, regression and nonzero→0 cases tested | E3 |
| 3. Recovery off in production | `fake` refused at boot; anything else gives no provider (503) | E3, E4 rehearsal |
| 4. DB least privilege + restore | Migration 0013: `ledger_runtime`/`ledger_app`, guard bypass ignored for the runtime, API roles stripped, RLS on. Migrations moved out of Render. Restore runbook corrected and drilled | E3 (the full suite also passes as the runtime role), E4 rehearsal. **Supabase: blocked** |
| 5. Branch protection, CI, Render settings | **Blocked: no account access.** The repository gained an audit gate (the old audit step failed on every run), runtime-role CI, and the migrate workflow | E1 |
| 6. Platforms | Web E4 (virtual authenticator). **Android unverified** | — |

**Defects found and fixed:**
- the guard-function name collision in 0012;
- token collisions within one millisecond;
- the restore command;
- auth-screen heading contrast;
- an invite link opened while the Welcome screen was showing;
- the CI audit step.

**Open (needs the owner):**
- real staging access;
- the cutoff date and the PIN-door guessing risk;
- an SMS provider;
- `ANDROID_CERT_SHA256`;
- Android devices.

**Gates at the end of batch 3:**
- lint passes;
- full suite 435/435 as the owner, and 435/435 as the runtime role;
- browser E2E 9/9;
- local rehearsal 47/47;
- audit gate passes (0 critical).

---

# Batch 4: existing-session-only PIN migration, 2026-10-13

**Decision (account owner), verbatim in substance:**
- Retire the remote phone-number-plus-PIN migration route now.
- Existing sessions may enter a restricted passkey-enrollment flow after the user verifies their current PIN.
- Rotate credentials after enrollment, and require passkey authentication for normal access.
- Atomic, account-wide throttling on every PIN path.
- Do not claim device binding.
- Keep recovery closed.
- No production deploy before staging and the account-level checks pass.
- Document the usability trade-off; add no bypass.

| Requirement | How it is met | Evidence |
|---|---|---|
| Phone + PIN route retired | `/auth/legacy-pin` and `/auth/login` answer the same fixed `410` without reading the request. `LEGACY_PIN_ENROLL_UNTIL` is removed, the UI link is gone, and config says closed | E3 `pinAttempts`, `loginModes` |
| Existing sessions only, after a PIN | `legacy` session + `confirm-pin` → a 15-minute enrollment session; the old token is revoked | E3, E4 |
| The enrollment session reaches nothing else | Route matrix: books, transactions, exports, backup, invites, sessions, passkey list, change-PIN, unlock, events, reauth → `403` | E3 |
| Rotation; passkey auth for normal access | Enrollment revokes its session and opens none (`signIn: 'passkey'`). The client signs in with the new passkey. The DB trigger allows `full` only for passkey/register/impersonation | E3, E4 |
| Copied token alone | Options/verify `403 PIN_CONFIRMATION_REQUIRED`. With guesses: 5 per session, then revoked | E3 |
| Atomic account-wide throttling, every PIN path | One budget for unlock, change-PIN and confirm-PIN, reserved before comparison; escalating locks (15 min → 24 h); migration 0014 | E3 |
| Parallel attempts cannot bypass | 40 parallel → at most 10 compared. Mutation check: the previous check-compare-count order let **39 of 40** through | E5 |
| Token replay, concurrent enrollment, revocation | Replays at every step → `401`; two old sessions enrolling at once → one passkey; double submit → one passkey; revoke-others and mid-enrollment revocation | E3 |
| Not device-bound | Stated in AUTH_DESIGN ("Sessions are bearer tokens, not devices"); wording fixed in code comments and docs | E1 |
| Recovery closed | Unchanged: no provider, `503`, `fake` refused in production | E3/E4 |
| Usability trade-off | AUTH_DESIGN: who cannot get in until recovery exists, the query to count them before production, no bypass | E1 |