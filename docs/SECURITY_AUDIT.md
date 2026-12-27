# Ledger+ financial-integrity and security audit

Scope: the Express API, PostgreSQL schema and migrations, and the web/Android client, as of the
financial-integrity release (migrations `0006_financial_integrity.sql`, `0007_pin_attempt_throttle.sql`).
Every claim below is backed by a test in the repository, or it says that it is not.

Evidence: [`docs/audit/before-fix-probe.json`](audit/before-fix-probe.json) records the attacks that succeeded
against the original code on PostgreSQL 17.10. The test suites listed in §8 re-run each of them as assertions.

---

## 1. Invariants

| # | Invariant | Enforced by | Proven by |
|---|---|---|---|
| 1 | An entry in a CLOSED session cannot be modified or deleted through ordinary endpoints | Route check (423) **and** DB trigger `guard_transaction_write` | `integrity.test.ts` D, `db/triggers.test.ts` |
| 2 | A closed session's settlement stays consistent with the history that produced it | Session lock during close; digest stored on the settlement; settlement figures immutable (trigger) except via amendment with a preserved revision | `services/integrity.ts` verifier run after every storm |
| 3 | Transaction creation is idempotent | `Idempotency-Key` required; key row committed in the same DB transaction as the effect | `idempotency.test.ts` |
| 4 | A retry of a successful mutation creates nothing new | Same mechanism, available on every financial mutation | `idempotency.test.ts`, `concurrency.test.ts` G |
| 5 | No entry can commit into a session concurrently closed without being in its settlement | Both paths serialize on the session row lock; trigger re-checks status under the lock | `db/triggers.test.ts` (forced interleavings), `concurrency.test.ts` E |
| 6 | An approval refers to a specific version of the financial state | `boundDigest` / `boundVersion` captured at request | `integrity.test.ts` H |
| 7 | A changed state cannot be authorized by an old approval | Binding re-checked under lock at execution; stale requests become `superseded` | `integrity.test.ts` H, `concurrency.test.ts` E |
| 8 | Monetary calculations are exact to the paise | BigInt paise throughout; DB aggregation in `numeric` | `services/money.test.ts` A, S |
| 9 | Invalid money is rejected, never rounded or coerced | Canonical decimal-string parser; JSON numbers refused | `services/money.test.ts` B |
| 10 | A user cannot access or mutate another group's ledger | groupId from the token scopes every query; DB trigger rejects cross-group session/owner/lineage references | `authz.test.ts` K, `db/triggers.test.ts` |
| 11 | Audit history cannot be silently rewritten by the application | Append-only triggers (UPDATE/DELETE/TRUNCATE); no FK cascade from Group | `integrity.test.ts` N, `db/triggers.test.ts` |
| 12 | A correction preserves the original event | Reversal + replacement rows linked to the untouched original | `integrity.test.ts` I |

---

## 2. Concurrency strategy

**Isolation level:** PostgreSQL READ COMMITTED (the default), with explicit row locks. SERIALIZABLE was not
chosen: it would require a retry loop around every transaction, and a row lock gives a simpler, provable
ordering for the one conflict that matters.

**The session gate.** Every write to `LedgerTransaction` fires `guard_transaction_write`, which runs
`SELECT … FROM LedgerSession WHERE id = NEW.sessionId FOR UPDATE`, refuses the write unless the session is
`active`, and increments the session's `version`. Closing a session takes the same lock first
(`lockActiveSession`), then reads the entries, computes the digest and figures, writes the settlement and
closes the session — all while holding it.

Under READ COMMITTED a `SELECT … FOR UPDATE` that waited on another transaction returns that row's newest
committed version, and each later statement takes a fresh snapshot. Therefore:

```
insert locks session first          close locks session first
─────────────────────────────       ─────────────────────────────
insert commits                      close commits (status = closed)
close's lock is granted             insert's trigger lock is granted
close's next SELECT sees the entry  trigger sees status = 'closed'
→ entry is IN the settlement        → insert raises LP001, 423 to client
```

There is no third outcome. `db/triggers.test.ts` forces both orderings with two connections and asserts the
blocked side is genuinely blocked; `concurrency.test.ts` runs 40 unforced create-vs-close races, 20
approve-vs-write races and 25 edit/delete-vs-close races, then recomputes every settlement.

**Lock order** (why there are no deadlocks): approval row → settlement row → session row → entry rows. Every
application path takes the session lock *before* touching an entry, so no two paths ever wait on each other
in opposite orders. The concurrency suites assert no 500 and no 503 (deadlock/timeout) outcome.

**Other serialization points:** one pending approval per group (partial unique index); one live reversal per
original (partial unique index); `lockPendingApproval` for approve/reject/cancel; the settlement row lock for
payment and amendment.

**PgBouncer (Supabase port 6543, transaction mode):** compatible. Row locks, triggers and `set_config(…, true)`
all live inside a single transaction.

---

## 3. Idempotency

- Header `Idempotency-Key` (8–128 chars of `A-Za-z0-9_.:-`). **Required** on: `POST /api/transactions`,
  `POST /api/transactions/:id/corrections`, `POST /api/approvals/amend-settlement`, `POST /api/backup/restore`
  (428 without it). **Honoured** on every other financial mutation.
- Scope: `(groupId, actorId, key)`, unique index `LedgerIdempotencyKey_scope_key`.
- Fingerprint: SHA-256 over canonical JSON (keys sorted) of `{operation, route params, body}`.
- Execution, inside ONE database transaction:
  1. `INSERT … ON CONFLICT DO NOTHING RETURNING id` claims the key. A concurrent duplicate **waits** on the
     unique index until the first transaction ends.
  2. If claimed: run the operation, store `responseStatus` + `responseBody`, commit with the effect.
  3. If not claimed: read the stored row. Same operation + fingerprint → replay with `Idempotent-Replayed: true`.
     Different → **422 `IDEMPOTENCY_KEY_REUSED`**.
- A failed operation rolls back its key with it, so a corrected retry can proceed.
- `backup/restore` is additionally deduplicated per entry by `(groupId, sourceId)`.

Not yet done: a retention job for old key rows (operational; the table only grows).

---

## 4. Money

- Currency: INR, two decimal places. Range per entry `0.01`–`999,999,999,999.99` (`Decimal(14,2)`).
- Input: **strings only**, matching `^(0|[1-9][0-9]{0,11})(\.[0-9]{1,2})?$`, greater than zero. Converted digit
  by digit to BigInt paise. Rejected (never rounded): `"1.005"`, `"0.001"`, `"1e3"`, `"Infinity"`, `"NaN"`,
  `"-100"`, `"+100"`, whitespace, `"0x10"`, `"1,000"`, leading zeros, full-width digits, JSON numbers, booleans.
- Arithmetic: BigInt paise end to end, so aggregates beyond 2⁵³ stay exact. Reports aggregate in SQL `numeric`
  and read results as text.
- Settlement: `amount = roundHalfAwayFromZero(|netA − netB| / 2)`. When the difference is an odd number of paise,
  the one indivisible paise is reported as `roundingResidualPaise` (0 or 1), never hidden. Share balances always
  sum to exactly zero.
- JSON output keeps numeric rupee fields for compatibility (exact for every storable value) and adds
  `amountExact` strings.
- Dates: real calendar dates only (`2026-02-31`, `2025-02-29`, `1900-02-29` refused), years 1900–2999.

---

## 5. Corrections, versions and settled history

- **Closed sessions never change** through ordinary endpoints (423), and the database refuses it too.
- **Correcting an entry of a settled session** (`POST /api/transactions/:id/corrections`, reason required):
  with the other partner's approval, writes into the *open* session a **reversal** (mirrors the original; counts
  negatively) and optionally a **replacement** (`correctionOfId`). The original row, its session and its
  settlement are untouched; the next settlement carries the difference. One live correction per original.
- **Amending a settled, unpaid settlement** (adding a forgotten entry) remains available, approval-gated, and
  writes the complete superseded state to `LedgerSettlementRevision` first — the database refuses the restamp
  otherwise. A **paid** settlement cannot be amended.
- **Versions:** `LedgerSession.version` increments on every entry write (trigger). `LedgerSettlement.version`
  increments on every change (trigger). `transactionDigest` = SHA-256 over the session's live entries, computed
  by one SQL function used by requests, executions and the verifier.
- **Approvals bind** to: session id + digest (close); settlement version (mark paid, unmark paid, amend); entry
  digest (edit, delete, correct). A request made before this release has no binding and is treated as stale.
- **Payment state:** confirming *and* withdrawing a payment each need the other partner (withdrawal needs a
  reason). Both are versioned transitions with before/after in the audit log.

**Risk-based consent** (two-partner groups): edit or delete of an entry older than 10 minutes → request;
closing, paying, un-paying, amending, correcting → request. Direct: new entries (the other partner sees them and
approves the close), edits/deletes within 10 minutes, and removing an entry *the other partner filed on your
side* (the dispute path). A solo partnership applies everything directly — there is nobody to ask.

---

## 6. API contract

Auth: **B** = bearer session token; **T** = SSE ticket; **S** = support token; — = none.
Idem: **R** = key required, **O** = key honoured, — = not applicable.
All mutations below run inside one DB transaction unless noted. `423 frozen` applies to every B route after
`/account`; `403 IMPERSONATION_READ_ONLY` applies to every non-GET B route for support impersonation sessions
except logout, unlock and the ticket.

| Method | Endpoint | Auth | Authorization | Validation | Idem | Financial impact | Audit event | Errors |
|---|---|---|---|---|---|---|---|---|
| GET | /api/health, /api/version, /api/app-version | — | — | — | — | none | — | — |
| POST | /api/auth/register | — (8/h per IP) | — | name, phone, PIN pair, code | — | new group/partner/session | partnership.created, partner.joined | 400 404 409 423 |
| POST | /api/auth/login | — (5 fails/min per IP; 10 fails/15 min per account) | active partner | code, phone, PIN | — | none | — | 400 401 423 429 |
| POST | /api/events/ticket | B | partner | — | — | none | — | 401 |
| GET | /api/events?ticket= | T (60 s, single use) | session still active; group-scoped stream | ticket | — | none | — | 401 |
| GET | /api/account/me | B | self | — | — | none | — | 401 |
| POST | /api/account/unlock | B (+ per-account throttle) | self | PIN | — | none | — | 401 429 |
| POST | /api/account/change-pin | B (+ throttle) | self | PINs | — | revokes other sessions | pin.changed | 400 401 429 |
| POST | /api/account/logout | B | self | — | — | revokes session | — | 401 |
| GET | /api/bootstrap | B | group | — | — | none | — | 401 423 |
| GET | /api/transactions?scope&limit&cursor | B | group | cursor belongs to group | — | none | — | 400 |
| GET | /api/transactions/overview | B | group | — | — | none | — | — |
| GET | /api/transactions/:id | B | group (404 otherwise) | id | — | none | — | 404 |
| POST | /api/transactions | B | owner must be a group partner | type, category, amount string, date, notes | **R** | new entry in open session (session lock) | transaction.created[_on_behalf] | 400 422 423 428 |
| PATCH | /api/transactions/:id | B | owner or creator | as above | O | edit (open session only) or edit request | transaction.updated / approval.requested | 400 403 404 409 423 |
| DELETE | /api/transactions/:id | B | owner or creator | — | O | soft delete (open session only) or delete request | transaction.deleted / approval.requested | 403 404 409 423 |
| POST | /api/transactions/:id/corrections | B | owner or creator | reason, replacement entry | **R** | reversal + replacement in open session, or request | transaction.corrected / approval.requested | 400 403 404 409 428 |
| GET | /api/deleted | B | group | — | — | none | — | — |
| DELETE | /api/deleted/:id | B | not the partner who deleted it | — | O | destroys a soft-deleted entry of the OPEN session only | transaction.permanently_deleted (full snapshot, written first) | 403 404 409 423 |
| GET | /api/settlement/preview | B | group | — | — | none (returns digest) | — | — |
| GET | /api/settlement/history[/:id] | B | group | — | — | none (includes revisions) | — | 404 |
| POST | /api/settlement/close | B | solo partnership only | — | O | closes session | session.settled | 400 409 |
| POST | /api/settlement/history/:id/paid | B | solo only | — | O | marks paid | settlement.marked_paid | 400 404 409 |
| DELETE | /api/settlement/history/:id/paid | B | solo only | reason | O | unmarks paid | settlement.unmarked_paid | 400 404 409 |
| GET | /api/approvals/pending | B | group | — | — | none | — | — |
| POST | /api/approvals/close-session | B | partner | — | O | request bound to digest (solo: closes) | approval.requested | 400 409 |
| POST | /api/approvals/amend-settlement | B | owner is a partner; settlement unpaid | entry | **R** | request bound to version (solo: amends) | approval.requested | 400 404 409 428 |
| POST | /api/approvals/mark-paid | B | settlement in group, unpaid, non-zero | — | O | request bound to version | approval.requested | 400 404 409 |
| POST | /api/approvals/unmark-paid | B | settlement paid | reason | O | request bound to version | approval.requested | 400 404 409 |
| POST | /api/approvals/:id/approve | B | not the requester; still pending | binding re-checked under lock | O | executes the request | approval.approved (+ action event) / approval.superseded | 403 404 409 |
| POST | /api/approvals/:id/reject | B | not the requester | — | O | none | approval.rejected | 403 404 409 |
| POST | /api/approvals/:id/cancel | B | the requester | — | O | none | approval.cancelled | 403 404 409 |
| GET | /api/reports | B | group | period YYYY or YYYY-MM | — | none (SQL aggregation) | — | 400 |
| GET | /api/export, /api/backup | B | group | — | — | none | — | — |
| POST | /api/backup/restore | B | group; owners resolved to group partners | every entry with the live-request rules | **R** | entries into the OPEN session (session lock) | data.restored | 400 422 428 |
| POST | /api/support/login | — (5 fails/15 min per IP) | password + TOTP + operator name | — | — | none | SupportAccessLog | 401 404 |
| GET | /api/support/partnerships | S | operator | — | — | none | SupportAccessLog | 401 404 |
| POST | /api/support/impersonate | S | operator | reason | — | 30-min READ-ONLY session | support.impersonate + SupportAccessLog | 400 401 404 409 |
| PATCH | /api/support/partners/:userId/phone, /pin | S | operator | phone / PIN | — | credentials (PIN reset revokes sessions) | support.* + SupportAccessLog | 400 401 404 409 |
| PATCH | /api/support/partnerships/:groupId[/frozen] | S | operator | code/name / boolean | — | group metadata / freeze | support.* + SupportAccessLog | 400 401 404 409 |
| GET | /api/support/partnerships/:groupId/audit | S | operator | — | — | none | SupportAccessLog | 401 404 |

**Alternate mutation paths searched** (every `create/update/delete/createMany/$executeRaw/$queryRaw` in
non-test backend code): ledger entries are written only by `services/transactionActions.ts`,
`services/settlementActions.ts` (amendment) and `routes/backup.routes.ts`, each after taking the session lock;
settlements only by `settlementActions.ts`; sessions only by `settlementActions.ts`, `ledgerLocks.ts` and
`ledgerSessions.repository.ensureActive` (opens a first session; cannot reopen or close one). There are no
admin, debug or bulk routes. Anything else — including a future route that forgets a check, or a direct query
with the application's credentials — still meets the database triggers.

---

## 7. Trust boundaries and remaining risk

### What the database enforces, and what it does not
The triggers bind **anything using the application's connection**. They do **not** bind a database owner or
superuser, who can disable triggers, or anyone with Supabase dashboard access. The audit log is therefore
*application-append-only*, **not tamper-proof**. Tamper-evidence against a database administrator needs
shipping audit rows to storage the DBA cannot rewrite (WORM bucket, SIEM, pgaudit). **Outside current scope.**

### Remaining risks (none Critical; see severity)
| Risk | Severity | Notes |
|---|---|---|
| Support console uses ONE shared password and ONE shared TOTP secret | Medium | Operator name is claimed, not an individual account; revocation is all-or-nothing (rotate password → all support tokens die). Per-operator accounts, hardware keys and an approval flow for sensitive support actions are production prerequisites for a larger team. |
| In-memory per-process state: IP rate limits, SSE ticket single-use set, TOTP replay set | Medium (multi-instance only) | Correct on one instance (current Render setup). With several instances, a ticket or TOTP code could be replayed once per other instance within its validity window. Needs Redis or a DB-backed store before scaling out. |
| Web session token (30 days) and offline financial snapshot in `localStorage`; Android WebView storage is app-private but not Keystore-backed | Medium | Mitigated by CSP `script-src 'self'`, PIN lock, logout/401 wipes. Secure native storage needs a Capacitor plugin and device testing — not implemented, not verified. |
| Deliberate lockout: knowing a partner's group code + phone lets someone lock their login for 15 minutes | Low | Accepted trade-off against PIN brute force (§6 throttle). |
| Registration is not idempotent: a retried "create partnership" can create a second empty partnership | Low | No financial effect. |
| Idempotency key rows and SupportAccessLog grow without a retention job | Low | Operational. |
| Backup/export and the support partnership list load whole datasets into memory | Low at current scale | See §9. |
| Amendment still restamps a settled (unpaid) settlement's figures | Accepted design | Approval-gated, versioned, the superseded version preserved and the database refuses a restamp without it. |
| A partner joining at the exact moment a solo partner closes directly | Low | The close may apply without the new partner's approval. |
| Legacy settlements already inconsistent before this release | Detected, not repaired | `npm run db:verify` reports them; the migration never pretends they reconcile. |
| Older app builds send numeric amounts and no Idempotency-Key and are refused | Deployment step | Set `MIN_CLIENT_BUILD_TIME` when deploying so they are told to update. |

---

## 8. Tests

`npm test` starts a real, throwaway PostgreSQL 17 (`embedded-postgres`; or `TEST_DATABASE_URL`), migrates it with
the production migration runner, and runs the suites below. Last full run: **15 files, 258 tests, all passing**
(PostgreSQL 17.10, Windows, Node 24); `npm run lint` clean; `npm run build:web` and `npm run build:backend` succeed.

| Suite | Groups |
|---|---|
| `backend/src/services/money.test.ts` | A arithmetic, B money parsing, S property tests (2,000 random ledgers; 5,000 round-trips) |
| `backend/src/services/validation.test.ts` | P dates (400 years cross-checked), TOTP RFC 6238 vectors, SSE tickets, fingerprints |
| `backend/src/db/triggers.test.ts` | D/E/K/N at the database: forced interleavings, tenant integrity, immutability, audit |
| `backend/src/db/migrations.test.ts` | R clean database, upgraded legacy database with corrupted history, checksum guard |
| `backend/src/acceptance.test.ts` | C lifecycle, reference settlement figures, two-person delete, approvals |
| `backend/src/integrity.test.ts` | D closed sessions, I corrections, H approval versioning, J payment state, consent, N audit |
| `backend/src/concurrency.test.ts` | E create/close, approve/write, edit/delete/close races; G duplicate storms |
| `backend/src/idempotency.test.ts` | F the six required cases plus scoping, key reuse across operations, failure semantics |
| `backend/src/authz.test.ts` | K cross-tenant matrix, M in-group authorization, L tokens, SSE isolation over a real socket, headers, CORS |
| `backend/src/restore.test.ts` | O restore controls, malformed files, restore-vs-close race |
| `backend/src/support.test.ts` | MFA, replay, rotation, read-only impersonation, access log |
| `backend/src/pinThrottle.test.ts` | L per-account PIN throttle across addresses and under concurrency |

Not covered by automated tests: the React screens (typechecked and built, not exercised in a browser), the
Android build, and production-mode CORS through a live server (the policy function is unit-tested).

---

## 8a. Individual records and offline sync (migration 0008)

Design and platform limits: [OFFLINE_SYNC.md](OFFLINE_SYNC.md). Security-relevant additions:

| Boundary | Enforcement | Test |
|---|---|---|
| Ledger type cannot be confused | `Ledger_scope_matches_type` CHECK; entries carry a CHECK-pinned `ledgerType` and a composite FK `(ledgerId, ledgerType)`; holds with triggers bypassed | `db/ledgerTypes.test.ts` |
| Individual records private to their owner (not the group, not the partner) | Every query filters by the authenticated user; composite FKs tie ledger, person and entries to one owner; `createdById = ownerUserId` CHECK | `individual.test.ts` privacy (partner and stranger: 7 operations each 404; export/backup exclude) |
| Private record events not leaked to the partner | Per-user SSE channel `individual-changed` | `individual.test.ts` live updates (real socket) |
| Individual history append-only | Trigger: no edits, no deletes; one void with a reason; one replacement per voided entry | `db/ledgerTypes.test.ts`, `individual.test.ts` |
| Offline replay cannot duplicate | Existing idempotency (key + effect in one transaction) plus unique indexes on owner+operationId, entry id, group+clientTransactionId | `individual.test.ts`, `offlineSync.test.ts`, `outboxServer.test.ts` |
| Offline client cannot bypass closed sessions | `expectedSessionId` checked under the session row lock → 409 `SESSION_CHANGED`; the 0006 trigger still refuses closed-session writes | `offlineSync.test.ts` (20-round race), `outboxServer.test.ts`, browser test |
| Offline client cannot forge actor or server time | Actor from token; `createdAt` set by trigger (UTC); device time stored only as `clientCreatedAt` | `individual.test.ts`, `offlineSync.test.ts` |
| Tampered local queue | Same key + altered body → 422 → `conflict`; nothing written | `outboxServer.test.ts` |
| Read-only impersonation and freezes | Individual routes mounted under the existing `blockReadOnlyWrites` and `blockIfFrozen` | Existing support/authz suites (mount position) |

Regressions checked, not assumed: the session gate trigger was replaced (to pin the partnership ledger
and stamp receipt time) and the full earlier suite re-run on it; a real bug was caught and fixed on the
way — stamping `now()` into timestamp-without-zone columns stored local time on a non-UTC database, which
would have broken the 10-minute edit window; triggers now stamp UTC (`offlineSync.test.ts` covers the
window).

Verification after this change (PostgreSQL 17.10, Windows, Node 24, Chromium 1243): `npm run lint` clean;
`npm test` **23 files, 333 passed, 2 skipped** (the browser suite, skipped outside `test:e2e`);
`npm run test:e2e` **2 passed** against the freshly built bundle.

New residual risks: no background sync while the app is closed (documented, no native worker); Android
offline behaviour inferred from WebView IndexedDB and **not tested on a device**; outbox encryption key is
co-located with the data; support audit listings include audit rows for a partner's private-record
actions (support is already cross-tenant privileged); individual records are exported in backups but
not restorable.

## 9. Performance and scaling path

Done: SQL-side report aggregation (cost independent of ledger age); cursor pagination for all-sessions lists
(`limit` ≤ 1000, total ordering on `(date, createdAt, id)`); indexes for lineage, audit lookups and idempotency.
Session-scoped screens and settlements read one session's entries.

Current limits, stated honestly: per-group writes serialize on the session row (irrelevant for two partners,
the product's scope); backup, export and the support console's partnership list are unbounded in-memory reads;
the restore cap is 5,000 entries per file. The scaling path is streaming JSON for backup/export and paginating
the support list — not needed at current scale.
