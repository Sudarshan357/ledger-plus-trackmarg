# Ledger+ / TrackMarg: zero-trust audit, 2026-10-06

**Type:** audit and verification only. No application code was changed.
**Evidence base:**
- The actual repository in this working copy.
- The full test suite, run on a disposable embedded PostgreSQL 17.
- The browser E2E suite, run against the existing production `dist/` build.
- Three purpose-written red-team probe suites, run against their own disposable databases. The probe sources are not in the repo; the exact requests are reproduced in §3.
- Six parallel deep code reviews: auth, Individual, Partnership/DB, frontend/offline, export/privacy, and ops/supply-chain.

**Evidence labels:**
- **VERIFIED-LIVE:** reproduced against the running backend on a real Postgres database.
- **VERIFIED-CODE:** proven by reading the code path end to end.
- **INFERRED:** strongly implied by the code, not executed.
- **POSSIBLE:** plausible, not shown.

**The live Supabase database was never contacted.** No production data was read or written. No secret values appear in this report.

**Limits on what this audit covers. Do not read these areas as passed:**
- No git history (this copy has no `.git`), so secret-history scanning, branch protection and release provenance are unverifiable.
- No connection to production Supabase, so the actual NOT VALID constraint state, the applied-migration state, pooler/TLS behaviour and PITR backups are unverified.
- No rendered-UI review at the 320–1440 px breakpoints and no assistive-technology testing. Accessibility findings come from source only.
- No multi-instance deployment and no load test at 10k–1M rows. Scalability findings come from code.
- No Android device testing.

---

## 1. Verdict

The financial core is better than most systems of this size:
- Money is exact (BigInt paise, Decimal(14,2), strict canonical parsing; no float on any authoritative path).
- Closed-session immutability is enforced by database triggers, with session row locks proven under forced interleavings.
- Idempotency is atomic with its effect.
- Cross-tenant IDOR attempts failed everywhere they were tried.

**Neither gate (identity, nor what an individual account may do) is fit for real users yet:**
- **Any account can be taken over by someone who knows its phone number.** This was reproduced: the victim's PIN was found in 13 requests with zero lockout, followed by a full sign-in as the victim.
- **Anyone can attach themselves as "partner" to any one-member account.** That includes every Individual user, whose product silently flips to Partnership. The intruder can then file expenses that make the victim appear to owe them money.
- **Malformed request bodies are logged in full, PINs included.**

| Stage | Verdict |
|---|---|
| Development ready | **Yes** |
| Demo ready (controlled audience, disposable data) | **Yes** |
| Internal beta (known, trusted users) | **Not yet.** Fix C-1, C-2 and H-1 first. |
| Public beta | **No** |
| Production | **No** |
| Financial-critical production | **No** |

**Worst-case category score: 2/10 (Authentication).** A verified, unauthenticated, rate-limit-free account takeover outweighs every strength listed below.

The Cloudflare Quick Tunnel and laptop deploy paths are **demo infrastructure**. The Render free plan is a single instance that sleeps after 15 minutes, with in-memory rate limits and no CI gate; that is not production infrastructure either.

---

## 2. What was run

| Run | Result |
|---|---|
| `vitest run` (all suites except the browser one), embedded PG 17 | **26 files, 369 / 369 passed** |
| Browser E2E (`E2E=1`, Playwright Chromium, existing `dist/` newer than all `src/`) | See §2a |
| Probe 1: mode transition / group hijack (3 tests) | All attacks succeeded as described in §3 |
| Probe 2: Individual semantics, input abuse, idempotency, races, cross-domain IDs (5 tests) | Races and IDOR **held**; `new_session` balance loss confirmed |
| Probe 3: verification of reviewer claims (6 tests) | All 6 claims **confirmed** |
| `npm audit` (ops reviewer) | 17 vulnerable packages: 4 critical, 7 high, 5 moderate, 1 low |

**What the existing 369 tests prove:**
- Exact money arithmetic, with property tests over 2,000 ledgers.
- Trigger-level immutability.
- Real-Postgres races: entry vs. close (40 rounds), duplicate creates (25), close vs. close, archive vs. entry.
- Idempotency storms.
- Second-identity IDOR across groups.
- The offline outbox: dedupe across restarts, two workers, session closed while offline.

**What they do not cover:**
- The PIN-oracle path. `loginModes.test.ts:97-113` actually asserts the behaviour that enables it.
- Joining an Individual group, and concurrent joins.
- Server-side mode enforcement.
- Restoring a backup into its own group, and restoring reversals.
- Body-parser error paths.
- Anything running as a non-owner database role or through the pooler.
- Production-mode CORS, CSP and rate limits: tests run with `NODE_ENV=test`, which skips every limiter (`rateLimit.ts:14`).

### 2a. Browser E2E
Run with `E2E=1` against the existing `dist/` build (built 2026-09-20 01:05, newer than every `src/` file): **8 / 8 passed**, 608 s, Playwright Chromium, embedded PG.
- **What it covers:** offline save across a browser restart and network flapping, syncing exactly once; the welcome screen reaching Individual records without a code; correction; codeless sign-in; the session lifecycle with confirmation; Individual vs. Partnership surfaces; an offline Partnership entry for a since-settled session being flagged for review.
- **Caveat:** the server ran with `NODE_ENV=test`, so rate limits were off and CORS/CSP were relaxed. This proves the UI flows, not the production security configuration.

---

## 3. Critical and High findings, with reproduction

### C-1. Account takeover via a PIN oracle on the no-group-code login. CRITICAL. VERIFIED-LIVE
- **Path:**
  - `auth.routes.ts:193-197` collects every account on a phone.
  - `:216-220` records PIN failures **only if nothing matched**.
  - `:227-236` returns `409 GROUP_CODE_REQUIRED` when more than one account matched.
  - Register only checks a phone for duplicates within one group (`:93`), and there is no phone verification anywhere.
  - Change-pin and login limiters both `skipSuccessfulRequests`.
- **Reproduction (Probe 3):**
  1. Register the victim (phone P, PIN 7391).
  2. The attacker registers their own solo account on the **same phone P**.
  3. For each guess G: the attacker changes their own PIN to G (200), then logs in with `{phone:P, pin:G}`.
     - 200 means only the attacker's account matched; no failure is recorded against the victim.
     - 409 `GROUP_CODE_REQUIRED` means G is the victim's PIN.
- **Result:**
  - PIN found after **13 attempts**.
  - The victim's `LedgerPinThrottle` row: **empty** (no failures recorded).
  - The attacker changed their own PIN away, then logged in as `{P, 7391}`: **200, signed in as "Victim"**, with a full read-write session.
- **Cost:** about 4 PBKDF2-100k runs per guess, so under an hour for 4 digits and days for 6, with no lockout and no IP limit (every request in the loop "succeeds"). It also burns server CPU through `pbkdf2Sync` on the event loop (`passwords.ts:9,17`).
- **Fix:**
  - (a) Record a failure for **every** non-matching candidate, regardless of whether another candidate matched.
  - (b) Allow codeless login only when the phone has exactly one Ledger+ account. Otherwise return `GROUP_CODE_REQUIRED` *before* verifying any PIN.
  - (c) Phone verification (OTP) at registration.
  - (d) Use async PBKDF2.
- **Test:** rewrite `loginModes.test.ts:97-113`. Add the oracle loop above and assert that the victim ends up locked (429) and is never signed in.

### C-2. Joining any one-member group by its 4-digit code, including hijacking an Individual account. CRITICAL. VERIFIED-LIVE
- **Path:**
  - Group codes are `TM` + 4 digits, so there are **10,000** (`codes.ts:13-16`), in one space shared by Partnership and Individual.
  - Join only checks `memberCount < 2` (`auth.routes.ts:82-85`). It never checks the existing member's `mode`, and requires no owner consent and no invite token.
  - `modeOf()` (`serializers.ts:46-48`) flips the owner to `partnership` as soon as a second member exists.
- **Reproduction (Probe 1).** Starting from a victim registered as Individual, with one private person record:

| Step | Result |
|---|---|
| The victim's bootstrap | Already contains the hidden group code (`TM7072`) |
| A stranger joins with that code | **201** |
| The stranger's bootstrap | Shows the victim's **name and phone number** |
| The victim's `mode` | Flips from `individual` to **`partnership`** |
| The stranger files a ₹50,000 expense, then requests close-session | 201 / 202 |
| The victim's dashboard | Reads **"You pay Attacker ₹25,005"**, with a pending close approval |
| The stranger's view of the victim's private Individual records (list, by id, export) | **Not exposed:** empty / 404 / no data. Owner scoping held. |

- **Join responses are also an enumeration oracle:** a nonexistent code returns 404, a full group 409, a frozen group 423, a joinable group 201.
- **Client effect:** Partnership home, group code and the stranger as "partner" appear. The Individual export disappears from Settings. The People tab survives.
- **Fix:**
  - Refuse joins into groups whose member has `mode='individual'`, in the same transaction, under a lock on the group row.
  - Replace "code = authorization" with a high-entropy, expiring, single-use invite token, or owner-approved join requests.
  - Give one response for missing, full and frozen groups.
  - Stop sending `group.code` (and `user.groupCode`) to Individual clients.
  - Mode must never change as a side effect.
- **Test:**
  - Joining an Individual group fails.
  - Joining without an invite fails.
  - The join responses are indistinguishable.
  - The Individual bootstrap has no code.

### H-1. Malformed JSON bodies, including PINs, are logged in plaintext and returned as 500. HIGH. VERIFIED-LIVE
- **Path:**
  - body-parser attaches the raw body to `entity.parse.failed` errors.
  - `errorHandler.ts:118` runs `console.error('[id]', err)` on unmapped errors.
  - It does not honour `err.status` / `err.type`.
- **Reproduction (Probe 3):** a truncated `/api/auth/login` body gives **500**, and both the phone and the PIN appear in the log output.
- **Also:**
  - An oversized body gives 500, not 413 (Probe 2).
  - A deeply nested or unparseable body gives 500.
  - The offline outbox treats 5xx as retryable, so a permanently bad payload retries until attempts run out.
- **Fix:** map `err.type` beginning with `entity.` to its own status (400/413) with a generic message. Never log raw error objects; log `{name, code, message}` only.

### H-2. Server-side ledger mode is not enforced. HIGH. VERIFIED-LIVE
- `modeOf()` is used only in the bootstrap response. `requireAuth` admits any member to every router.
- An Individual-mode token got:
  - `POST /api/transactions` → **201**
  - `GET /api/export`, `/api/backup`, `/api/deleted` → **200**
- Restore and approvals are reachable the same way.
- Today's isolation between the two products is UI routing only.
- **Fix:** a middleware that returns 403 for the Partnership routers (`/transactions`, `/settlement`, `/approvals`, `/reports`, `/export`, `/backup`, `/deleted`) when the effective mode is `individual`. Decide explicitly whether Partnership users may use `/individual`; today they can, and tests rely on it.

### H-3. "Start new session" erases an unsettled balance from every live figure. HIGH (financial truth). VERIFIED-LIVE
- **Path:**
  - `individualSessions.ts:144-168`: `new_session` freezes the outstanding as `settled=false`, then opens the next session **at zero**.
  - `loadTotals` and the `/summary` SQL read only the active session (`individualRecords.ts:67-73`, `individual.routes.ts:533-536`).
- **Reproduction (Probe 2):**
  - Before: Owed to you ₹5,000.
  - Start new session.
  - After: Owed to you **₹0**, and the person's verdict reads "Settled — no outstanding amount".
  - The ₹5,000 survives only as `outstanding:"5000.00", settled:false` on a historical row.
- `individualSessions.test.ts:116-130` asserts this behaviour as correct.
- **Fix:**
  - Either carry an `openingBalance` into the next session, included in the totals, the summary SQL and the digest.
  - Or refuse `new_session` while the outstanding is non-zero unless the owner records an explicit, reasoned write-off.
  - The current behaviour is a silent write-off.

### H-4. Restoring a backup into its own partnership duplicates the books. HIGH. VERIFIED-LIVE
- **Path:** dedupe uses `sourceId` only (`backup.routes.ts:150-159`). Native rows have `sourceId = NULL`, and the backup carries native ids.
- **Reproduction:** restoring a partnership's own backup gave `imported: 2`, and profit went from **800 to 1600**.
- One partner can do this alone. Restored rows are indistinguishable in the UI (`source` stays `online`, and `sourceId` is not serialized).
- The confirm sheet text claims the opposite (`SettingsScreen.tsx:348-350`).
- **Fix:**
  - Also skip any candidate whose native id already exists in the group.
  - Refuse same-group restores, or require partner approval for them.
  - Mark restored rows.

### H-5. Restore turns reversals positive and drops correction lineage. HIGH. VERIFIED-LIVE
- **Path:** `prepare()` and the insert in `backup.routes.ts:86-108, 176-187` drop `reversalOfId` / `correctionOfId` / `reason`.
- **Reproduction:**
  1. Settle ₹1,000.
  2. Correct it to ₹900 (approved). The source's open-session `totalReceived` is **−100**.
  3. Restore into a fresh partnership: `totalReceived` is **2900**.
- That is off by ₹3,000.
- **Fix:** remap lineage within the file, or reject reversal and correction rows.

### H-6. A support PIN reset produces full write access as the partner. HIGH. VERIFIED-CODE
- **Path:**
  - Support sets an operator-chosen PIN (`support.routes.ts:290-312`).
  - Support also sees the phone and group code.
  - A normal `/auth/login` then issues a session that is **not** read-only.
  - This contradicts the stated invariant in `middleware/auth.ts:66-69`.
- **Fix:** a random one-time PIN plus a server-enforced `mustChangePin`, notification of the user, and dual control.

### H-7. Support can read third parties' private Individual data. HIGH (privacy). VERIFIED-CODE
- **Path:**
  - Individual actions write the person's name, phone, notes and amounts into `LedgerAuditLog.details` under the user's `groupId`, permanently (append-only).
  - `GET /support/partnerships/:groupId/audit` returns the raw details.
  - A read-only impersonation can also GET `/api/individual/*`, `/api/export` and `/api/backup`, which include all Individual records.
  - Reads during impersonation are not logged.
- **Fix:**
  - Store ids and changed-field flags rather than values.
  - Block those routes for `readOnly` sessions.
  - Log every impersonated request to `SupportAccessLog`.

### H-8. Concurrent joins create 3+ partners. HIGH (integrity). VERIFIED-LIVE
- **Reproduction:** 6 parallel joins into a solo group gave statuses `[201,201,201,409,409,409]` and **4 members**.
- With 3 or more members, `computeSettlement` returns amount 0 with no payer or payee: the settlement logic stops working.
- The same check-then-act skew affects every "single member, act directly" shortcut (`settlement.routes.ts:88,112,135`; `approvals.routes.ts:88,169,228`; `transactions.routes.ts:228,290,364`).
- **Fix:** `SELECT … FROM "Group" WHERE id=$1 FOR UPDATE` before counting, plus a DB trigger capping `LedgerMember` at 2 per group.

### H-9. Deployment and supply chain. HIGH. VERIFIED-CODE (ops reviewer)
- **No CI of any kind.** Render deploys on push and migrates production in the build step with no test gate. `watch-deploy.mjs` auto-pulls and runs `npm install` + `db:migrate` + restart every 60 s.
- **The laptop start paths run without `NODE_ENV=production`.** As a result:
  - CORS reflects any origin;
  - CSP allows `connect-src *`;
  - the support console accepts logins without TOTP.
- **TLS to Postgres is not configured client-side.** The connection strings have no `sslmode`, and neither `PrismaPg` nor the migrator sets `ssl`. INFERRED to be plaintext unless Supabase enforces TLS.
- **`@capacitor/android` 8.5.0 has a critical advisory and ships in the APK.** The fix is 8.5.1.
- **`apkUrl` accepts any https host**, and the hash check is skipped when the hash is absent.
- **Android `allowBackup="true"`** exports the localStorage bearer token, the plaintext snapshot and the IndexedDB vault together with its key.

---

## 4. Medium and Low findings

### Medium
**Security and authentication**
- **M-1 PIN spraying.** There is no defence across accounts. Login timing reveals registered phones: an unknown phone answers in about 4 ms, a known one in about 45 ms (VERIFIED-LIVE in the test environment).
- **M-2 In-memory state breaks with more than one instance.** This covers the IP rate limits, SSE ticket single-use, the TOTP replay cache and SSE fan-out; Render sleeping resets all of it. `trust proxy` is fixed at 1 hop.
- **M-3 Trigger guards trust a client-settable setting.** The `ledger.write_mode` GUC can be set by any role. The app connects as the table owner, so it can `DISABLE TRIGGER` and TRUNCATE the financial tables (no guard), and `purge_group` is executable by PUBLIC. The audit log has no hash chain.
- **M-6 Frontend PIN-lock bypass.** When a forced update is pending, the update screen renders ahead of the lock screen (`App.tsx:135` vs. `:148`). "Update" calls `grantUnlock()` (`version.ts:157`) and reloads straight into the app.

**Individual records**
- **M-4 The server does not require the session binding.**
  - `expectedSessionId` is optional on entries. An unstamped offline entry was re-filed into session 2 after session 1 was settled (VERIFIED-LIVE).
  - The client omits it when the session isn't cached yet (`AddIndividualEntryScreen.tsx:26`).
  - The settle/close `expectedDigest` is also optional.
- **M-5 Settle ignores pending offline entries.** The confirm sheet shows confirmed plus pending, but the server freezes the confirmed figure only (`PersonScreen.tsx:163-164, 247-288`).
- **M-9 Individual export is unbounded and its figures are misleading.** It has no row cap. The verdict shown beside a date-range export is the open-session balance, and the CSV "Amount" sum includes voided rows.
- **M-10 Closing a session above the Decimal(14,2) limit returns 500.** Two max-value entries, then settle, gave a 500 (VERIFIED-LIVE). The 22003 error is unmapped.

**Offline client**
- **M-7 The outbox can send A's operations with B's token** if B signs in mid-drain (INFERRED race). `apiSend` has no timeout. 409 `IDEMPOTENCY_IN_PROGRESS` is classified as a conflict (and `Retry-After` is ignored). One corrupt row hides the whole queue, which then shows "Everything is synced". The sync engine is rebuilt on every context change. The IndexedDB cache is not cleared on logout, and the localStorage snapshot is plaintext.

**Exports and backup**
- **M-8 CSV formula injection.** Neither CSV exporter neutralises a leading `= + - @ \t \r`. A partner's note can therefore execute in the other partner's spreadsheet. A formula-shaped name was accepted (VERIFIED-LIVE); escaping was VERIFIED-CODE.
- **M-11 The partnership CSV/PDF signs reversals wrong and does not label them.**
- **M-12 Restore is not disaster recovery.** History is flattened into one open session, and restore is effectively capped at about 1 MB of JSON. There is no checksum or signature, and `version` is never checked. No RPO, RTO or restore drill exists in the repo.

**Privacy and data**
- **M-13 No account deletion or erasure path, and no retention job.** Covers Session IP/UA, idempotency keys, access logs and PIN throttle rows. Partners (and anyone who joins) see each other's phone numbers.

**Operations**
- **M-14 Observability is absent.** No access log, metrics, tracing or error monitoring; mapped 503s are never logged. There is no readiness endpoint and no graceful shutdown.
- **M-15 Unbounded responses.** These have no cap: `/bootstrap` (the whole open session), `/settlement/history` (every summary, with every entry), `/deleted`, export, backup and the support list (N+1).
- **M-16 Migrations.** There is no advisory lock and no `lock_timeout`. 0008 does a full-table update plus `SET NOT NULL` inside one transaction. NOT VALID constraints from 0006 are validated "best effort" (a warning on failure); the production state was not checked.
- **M-17 The database pool has no timeouts.** No `statement_timeout`, `lock_timeout` or `idle_in_transaction_session_timeout`, and the pool is 5 connections against 20 s transaction timeouts.

### Low
- Top-5 tie-breaking depends on the locale and does not break ties between identical names.
- The `/records` list stops at 500 with no cursor, and the status filter is applied after that cut.
- Void is allowed on an archived record but correction is not.
- An identical correction is accepted.
- No future-date guard (dates up to 2999 are accepted).
- Concurrent settles return `400 NOTHING_TO_CLOSE` where it should be 409.
- 30-day sessions with no idle timeout, no session list and no "sign out everywhere".
- Client `X-Request-Id` is trusted verbatim.
- Login checks transport-app (non-Ledger) accounts too.
- Accessibility (from source only):
  - zoom is disabled (`user-scalable=no`), which fails WCAG 1.4.4;
  - `--text-faint` contrast is about 2.5:1 and green about 3.3:1;
  - ConfirmSheet has no focus trap and no Escape handling;
  - the PIN digit count is not announced.
- The logout sheet tells Individual users they need a "group code".
- Docs and comments describe the old shared-Trackmarg database (`schema.prisma` header, `env.ts`, `db/prisma.ts`, `0010` comment, `package.json`). `SECURITY_AUDIT.md` test counts are stale.
- `DIRECT_URL` is actually the session pooler, not a direct connection.
- The local `.env` support password is 6 characters, which keeps the console safely disabled locally. If copied to Render as RENDER.md instructs, it would also be rejected.
- A real `.env`, holding the DB URLs and `SESSION_SECRET`, is in this copy. If this copy has left the machine, rotate them.

---

## 5. Verified strengths
These are not hand-waved; each was demonstrated live or in the suite.

- **Exact money.** Canonical strings only:
  - Rejected: `"1.005"`, `"1e3"`, `"-5"`, `" 10"`, JSON numbers, NaN, Infinity and full-width digits.
  - Accepted: `"0.01"` and `"999999999999.99"`.
  - A DB CHECK requires `amount > 0`. BigInt paise are used end to end, and SQL sums return `::text`.
- **Closed-session immutability in the database.**
  - Triggers lock the session row and refuse writes to non-active sessions.
  - Identity, owner and lineage columns cannot be changed.
  - Individual entries are append-only except for a single server-stamped void.
- **Race safety (VERIFIED-LIVE):**
  - 10 entries racing a settle: 8 landed in the closing session and were **included** in its frozen ₹58; 2 were refused with `SESSION_CHANGED`; none were re-filed.
  - 6 concurrent settles: exactly one closed.
  - Void × correct × correct: exactly one won.
  - Partnership entry vs. close was proven under forced interleavings.
- **Idempotency (VERIFIED-LIVE):**
  - Same key with a different payload, or a different operation: 422.
  - The same key on another account is independent.
  - 8 concurrent identical requests: 8 × 201 replays and **one** row.
  - The key and its effect commit atomically.
- **Tenant isolation (VERIFIED-LIVE):**
  - A partner reading or exporting the other partner's private records: 404.
  - A Partnership id used on an Individual route, and vice versa: 400/404.
  - The summary never leaks across owners.
  - Forged `ownerUserId`, `sessionId`, `createdById` and `voidedAt` in a body are ignored.
- **Approvals** are bound to a digest or version, stale ones are superseded, only one can be pending per group, and settlement revisions are kept.
- **Sessions are never opened automatically** on load, login, reconnect or sync. Settle and close are only ever triggered by a confirmed button press.
- **Tokens.**
  - HMAC with a domain-separated key and audience. Every request is checked against a DB `Session` row, and revocation works.
  - The PIN hash uses a per-user salt with `timingSafeEqual`.
  - The per-account PIN throttle is atomic in the DB.
  - SSE uses 60 s single-use tickets, not tokens in URLs.
- **Offline outbox.**
  - Permanent op ids, with `op-<id>` used as the idempotency key.
  - Dependency ordering, exponential backoff with jitter and a 10-attempt cap.
  - Web Locks across tabs.
  - Payloads sealed with AES-GCM.
  - Only creates are queued.
- **Other:** Helmet CSP with `script-src 'self'`; `/api` is `no-store`; no XSS sinks in the frontend; no demo data or default PINs in production UI; the lockfile is registry-only with integrity hashes.

---

## 6. Domain model, stated precisely

**Partnership** is **single-entry, two-party cash equalization, not double-entry accounting**.
- Each partner's `net = Σ received − Σ expense`, with reversals counted negatively.
- `profit = Σ net`. `share = round(profit / n)`.
- For n = 2, the transfer is `round(|netA − netB| / 2)` from the higher net to the lower. The payer absorbs the half-paisa. Conservation holds: the transfer out equals the transfer in, and the share balances sum to 0.
- The equal split is hard-coded; there is no ratio. For n ≠ 2, which H-8 can produce, there is no transfer.

**Individual** is **bilateral IOU tracking** with one authenticated party:
- `outstanding = Σ expense + Σ payment_made − Σ incoming − Σ payment_received` over the **active session's** non-voided entries.
- Positive means the person owes the owner; negative means the owner owes the person.
- The labels and verdict strings match this convention in the backend and the shared `ledgerDomain.ts`.
- **Settle:** the owner asserts the money was squared. No settling payment entry is written; the frozen figure is recorded with `settled=true`.
- **New session:** see H-3.

---

## 7. Scores (0–10, independent; not averaged)

| # | Category | Score | Why |
|---|---|---|---|
| 1 | Financial correctness | 5 | Exact core arithmetic, but H-3, H-4, H-5 and the CSV sums misstate money |
| 2 | Domain model | 6 | Coherent, but there is no opening balance and "settle" has no payment record |
| 3 | Partnership isolation | 4 | Cross-group isolation is strong; join-by-code and 3-partner races break it |
| 4 | Individual isolation | 6 | Private records never leaked, but the account can be hijacked and its mode flipped, and support can read it |
| 5 | Authentication | **2** | C-1: verified takeover. 4-digit PINs. No phone verification |
| 6 | Authorization | 5 | Object-level checks are excellent; function-level (mode) is absent; support reset escalates |
| 7 | API security | 5 | Strict schemas, but 500s on parser errors, enumeration oracles, unbounded responses |
| 8 | Session integrity | 7 | DB-enforced; optional bindings |
| 9 | Settlement integrity | 7 | Locked, bound and revisioned; settle ignores pending entries |
| 10 | Correction / void integrity | 7 | Strong in the database; lineage lost on restore |
| 11 | Idempotency | 8 | Atomic and scoped; optional on some writes; no retention |
| 12 | Concurrency | 6 | Ledger races are excellent; membership races are not |
| 13 | Offline reliability | 6 | Solid outbox; corrupt-row, timeout and classification gaps |
| 14 | Offline security | 4 | Plaintext snapshot, cache kept after logout, token-switch race, Android backup |
| 15 | Database integrity | 6 | Strong triggers, but they trust a GUC under an owner role; best-effort validation |
| 16 | Auditability | 5 | Thorough append-only trail, not tamper-evident; impersonated reads not logged |
| 17 | Privacy | 3 | PINs in logs, third-party data in permanent logs, no erasure, phones shown to joiners |
| 18 | Export security | 4 | Owner-scoped, but CSV injection and misleading figures |
| 19 | Backup / restore | 2 | Self-restore duplicates, reversals inverted, not DR, no RPO/RTO |
| 20 | Observability | 2 | Request IDs only |
| 21 | Reliability | 4 | No graceful shutdown, readiness endpoint or DB timeouts; free-tier sleep |
| 22 | Performance | 5 | SQL aggregates and indexes; several unbounded payloads |
| 23 | Scalability | 3 | Single-instance by design |
| 24 | Frontend quality | 6 | Well-structured; stale-state and timeout gaps |
| 25 | Accessibility | 4 | Source review only; zoom disabled, contrast and focus issues |
| 26 | UX consistency | 5 | Not visually reviewed; wording leaks for Individual users; mode flip |
| 27 | Supply chain | 3 | 4 critical advisories, one shipped in the APK; unrestricted install scripts in a build that has production secrets |
| 28 | CI/CD | 1 | None; push-to-prod migrations |
| 29 | Documentation | 4 | Candid security doc, but much describes the old architecture |
| 30 | Operational maturity | 2 | Laptop and free-tier deploys, no monitoring, no rollback |

**Worst-case score: 2** (Authentication; Backup/restore and Observability also at 2, CI/CD at 1).

---

## 8. Remediation order

1. **C-1.** Count failures for every non-matching candidate. Refuse codeless login when a phone has more than one account. Use async PBKDF2.
2. **C-2 and H-8.** Refuse joins into Individual groups. Use invite tokens. Lock the group row and cap members at 2 with a trigger. Remove the group code from Individual responses.
3. **H-1.** Map body-parser errors to 400/413 and stop logging raw errors.
4. **H-2.** Server-side mode middleware.
5. **H-4 and H-5.** Fix restore dedupe and lineage, or disable restore until it is fixed.
6. **H-3.** Opening balance, or an explicit write-off.
7. **H-6 and H-7.** Support PIN reset hygiene, redaction, and per-request impersonation logging.
8. **H-9.** CI with tests, audit and secret scanning, gating deploys. `NODE_ENV` defaulting to production. TLS to Postgres. Capacitor 8.5.1. `allowBackup=false`. Pin `apkUrl`.
9. **Remaining Mediums**, in the order of §4.

Every fix above needs the regression test named in its finding. Several existing tests currently **assert the vulnerable behaviour**: `loginModes.test.ts:97-113`, `individualSessions.test.ts:116-130` and `:228-232`. They must be changed, not merely joined by new tests.
