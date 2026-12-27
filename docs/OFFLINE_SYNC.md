# Ledger types, individual records and offline sync

## Two ledger types, two trust models

| | Partnership ledger | Individual record |
|---|---|---|
| Parties | Two authenticated Ledger+ partners | One authenticated owner; the other person has **no account** |
| Stored as | `Ledger(type='partnership', groupId)` + `LedgerTransaction` | `Ledger(type='individual', ownerUserId, personId)` + `LedgerPerson` + `IndividualEntry` |
| Visible to | Both partners | The owner only — not even the owner's partner |
| Money model | Existing session equalization (`services/money.ts`) | Outstanding balance (below) |
| Consent | Approvals for closing, paying, amending, correcting, old edits/deletes | Owner decides; history is still append-only |
| History | Sessions, settlements, versions, reversals | Void (with reason) or correct (void + replacement); never edit or delete |

The database enforces the split: `Ledger_scope_matches_type` CHECK, and every entry carries a pinned
`ledgerType` with a composite foreign key `(ledgerId, ledgerType) → Ledger(id, type)`. An individual
ledger's owner must own its person (composite key), and an entry's `createdById` must equal its
owner (CHECK). No user, session or membership is ever created for an external person.

An account belongs to exactly one partnership (existing auth model), so "Add ledger → Partnership"
shows the account's partnership and invite code; "Individual record" creates a private record.

## Individual-record money model

`backend/src/domain/ledgerDomain.ts` is the single definition, imported by the server and the web
client. The database only sums amounts per kind.

| Kind | Shown as | Meaning | Effect on outstanding |
|---|---|---|---|
| `expense` | You paid for {name} | You spent money on their behalf / gave goods | + |
| `payment_made` | You paid {name} | You paid them (e.g. settling what you owe) | + |
| `incoming` | You received from {name} | They gave you money that is not repayment | − |
| `payment_received` | {name} paid you | They paid you toward what they owe | − |

```
OUTSTANDING = Σexpense + Σpayment_made − Σincoming − Σpayment_received      (voided entries excluded)

OUTSTANDING > 0  →  payer = person, payee = you     "Rahul owes you ₹2,500"
OUTSTANDING < 0  →  payer = you,    payee = person  "You owe Rahul ₹800"
OUTSTANDING = 0  →  settled                         "Settled — no outstanding amount"
```

All in BigInt paise from exact decimal strings; no rounding occurs (there is no division).

Partnership verdicts come from the unchanged settlement engine (`computeSettlement`: payer = higher
net, amount = roundHalfAwayFromZero(|netA − netB| / 2)); the server phrases it for the reader:
"You pay Rahul ₹1,250", "Rahul pays you ₹1,250", or "Settled — no payment required".

## Offline architecture

```
User taps Save
  → operation written to IndexedDB outbox (AES-GCM sealed, committed before the UI moves on)
  → UI shows it as "Pending sync" and, for individual records, a provisional expected balance
  → sync engine (on save, reconnect, foreground, startup, Android resume, every 30 s while pending, "Sync now")
  → POST with Idempotency-Key = op-<operationId>, X-Ledger-Operation-Id, X-Ledger-Source, X-Client-Created-At
  → server: authentication, owner/group scoping, validation, session lock + stale-session check,
            key + effect + audit committed in ONE database transaction
  → response stored on the operation ("Synced"); confirmed figures re-read from the server
```

**Queued offline:** new partnership entries, new individual records, new individual entries.
**Online only:** edits, deletions, voids, corrections, archiving, approvals and every settlement
action — each depends on current shared or settled state a device that was offline cannot know.

### Operation identity and duplicates
- One random id per operation, fixed for its life: it is the idempotency key, the operation id and
  the id of the created record/entry. Retries, restarts, reboots and reconnects never change it.
- Same key + same request → original response replayed. Same key + changed payload → 422 (the queue
  marks it `conflict`). Same operation/entry id under a *different* key → 409 via unique indexes
  `IndividualEntry_owner_operation_key`, the entry primary key, and
  `LedgerTransaction_group_client_transaction_key`.

### State machine
```
pending ──send──▶ syncing ──2xx──────────────▶ synced (pruned after 10 min)
   ▲                 │ ├─network error───────▶ pending   (queue pauses; attempt not counted)
   │                 │ ├─401────────────────▶ pending   (queue pauses until the same user signs in)
   │                 │ ├─408/429/5xx────────▶ retry_wait ──backoff due──▶ syncing
   │                 │ │                       (after 10 attempts → failed)
   │                 │ ├─409/422/423 conflict▶ conflict  (e.g. SESSION_CHANGED, PERSON_ARCHIVED)
   │                 │ └─400/403/404/428────▶ failed
   └──"Try again"────────────────────────────  failed / conflict   ("Discard" removes it)
killed while syncing → recovered to pending on next drain (safe: idempotent)
dependency (person) failed/conflict → dependent entries failed (DEPENDENCY_FAILED)
```

### Conflicts
- Independent appends from different devices never conflict; both are recorded.
- A partnership entry carries `expectedSessionId`. The server compares it with the open session
  **under the session row lock**; if that session was settled while the device was offline the entry
  is refused (409 `SESSION_CHANGED`) and shown as "Couldn't sync — review". It is never re-filed
  into the next session automatically, and it can never enter the closed session (database trigger).
- An entry for an individual record archived meanwhile is refused (`PERSON_ARCHIVED`).
- A pending close-session approval becomes stale if a synced entry changes the session digest.
- Nothing uses last-write-wins: offline devices never send edits or deletes.

### Clocks and attribution
The server records the authenticated actor, server receipt time (`createdAt`, set by a database
trigger), `source = offline-sync`, the operation id and request id. The device's `X-Client-Created-At`
is stored as `clientCreatedAt` — a labelled claim, never used for ordering or authorization.

## Platform behaviour and honest limits

| | Web (browser) | Android (Capacitor WebView) |
|---|---|---|
| Queue storage | IndexedDB, origin-scoped | WebView IndexedDB in app-private storage |
| Survives reload / app kill | Yes (tested in Chromium) | Expected (same storage), **not tested on a device** |
| Survives browser / device restart | Yes (tested with a persistent Chromium profile) | Expected, **not tested** |
| Background sync while closed | **No** | **No** — no native background worker is implemented |
| When a sync runs | On save, reconnect, tab foreground, start, every 30 s open, manual | Same, plus app resume |
| Cross-tab serialization | Web Locks API; server idempotency if unavailable | Single WebView |
| Encryption at rest | AES-GCM, non-extractable key in the same IndexedDB | Same |

The sealing key is non-extractable but lives beside the data: it defeats reading raw storage values,
not code running in the app's origin or full forensic access to the device. The session token
remains in `localStorage` as before; no PIN, password or token is stored in the offline database.
Offline unlock still uses the existing PBKDF2 verifier; signing out keeps unsynced operations
(warned first) and they sync only for the same user.

## Backup, export, restore
Export and backup include only the requesting user's own individual records, labelled
`ledgerType: 'individual'`, with authoritative verdicts. Restore does **not** import individual
records (it reports `individualRecordsNotRestored`); partnership restore is unchanged.

## Deployment compatibility
All changes are additive for existing clients: new endpoints, optional `expectedSessionId` /
`clientTransactionId`, new response fields. Migration 0008 must run before the new client is served.
No new `MIN_CLIENT_BUILD_TIME` is required by this change.
