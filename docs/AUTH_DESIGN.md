# Ledger+ authentication: phone number + PIN

Status: **passkeys removed** by the owner's decision of 2026-10-17. An account signs up and signs in with its phone number and a 4–6 digit PIN. Migration `0016`.

Verified:
- server and database: the test suite on real Postgres;
- web client: a real-browser E2E suite;
- the live build: through the Cloudflare tunnel against Supabase.

The Android app's passkey hook and its `androidx.webkit` dependency are removed. **The app has not been rebuilt or run on a device since.**

The passkey design this replaces (migrations `0012`–`0015`) is described in `docs/audit/REMEDIATION_2026-10-07.md` and `docs/audit/REHEARSAL_2026-10-13.md`. Those are historical records.

## The rules

1. **Sign up in one step:** `POST /auth/register`.
   - It takes a name, a phone number, a 4–6 digit PIN typed twice, and, to join a partnership, an invite link.
   - The account and its first session (`authMethod = 'register'`) are created in one transaction.
   - Joining still needs a single-use invite. A group code alone joins nothing (audit C-2).
2. **Sign in with phone number + PIN:** `POST /auth/login`. It opens a session with `authMethod = 'pin'`.
   - **Uniform failure.** An unknown number, a wrong PIN and a suspended account all get the same `401 INVALID_PIN` body, after the same work. For an unknown number, `burnPinCheck` runs a hash comparison anyway. Only a frozen partnership is told so (`423`).
   - **One number, several accounts.** Phone numbers are unique per group, not globally.
     - When the PIN opens more than one account, the answer is `409 GROUP_CODE_REQUIRED` with the list of those accounts (id, type, name, created date).
     - The client asks which one and repeats the sign-in with `accountId`. A `groupCode` also works.
     - Only accounts the PIN actually opened are listed. The caller has just proved the PIN for each, so the list reveals nothing they could not open anyway.
     - Naming an account does not skip its PIN check.
   - **No cross-account oracle (audit C-1).** Every account the PIN is tried against is charged one attempt *before* the comparison. A wrong PIN therefore counts against an account even when the same PIN opened another account on that number.
3. **The PIN budget covers every path that checks a PIN** (below): sign-in, unlock and change-PIN.
4. **Bulk export needs the PIN entered within the last 30 minutes.** This covers `/export`, `/backup` and `/individual/export`.
   - Signing in, registering and unlocking all set `Session.reauthAt`.
   - When the server answers `401 REAUTH_REQUIRED`, the web client locks the app. Unlocking records a fresh PIN entry, and the user then runs the export again.
5. **Changing the PIN needs the current PIN, and signs out every other device.** A session opened with the old PIN does not outlive it.
6. **Support never holds a credential.**
   - `PATCH /support/partners/:id/pin` and `POST /support/partners/:id/enrollment-link` answer `410 SUPPORT_CREDENTIALS_RETIRED`.
   - Support can change an account's phone number and view an account read-only. It cannot set a PIN.
7. **There is no account recovery.** See the trade-offs below.

## Sessions are bearer tokens, not devices

A Ledger+ session is a signed bearer token held in the browser's (or the app's) storage. Nothing binds it to the device: a copy works anywhere, exactly like the original. The app must not claim that sessions are device-bound.

What limits the damage:
- a session lasts 30 days;
- signing out revokes it on the server;
- "Sign out every other device" and changing the PIN revoke all the others;
- the `Session_guard` trigger keeps a revoked session revoked.

## The PIN attempt budget (one per account, every path)

`services/pinThrottle.ts`, migration `0014`. Three paths draw on one budget per account: `POST /auth/login`, `POST /account/unlock` and `POST /account/change-pin`.

- **Reserved before the PIN is compared.** One `INSERT … ON CONFLICT DO UPDATE … WHERE not locked RETURNING` runs under the throttle row's lock. Parallel requests therefore cannot outrun it: of 40 simultaneous guesses, at most 10 are compared (tested, for sign-in and for unlock).
- **10 attempts per 15-minute window.** After that, every PIN is refused, including the right one, until the lock passes. The answer is `429 PIN_ATTEMPTS_EXCEEDED`.
- **Each lock lasts twice the last:** 15 minutes, 30, 60, and so on, up to 24 hours. A correct PIN resets the count and the lock history.
- **Per-address rate limits** sit on top (`middleware/rateLimit.ts`).
- **Not in this budget: the offline quick unlock.** It is used when the server cannot be reached. It compares the PIN against a verifier stored on the device, has its own local attempt limit, and shows only what that device already cached. It reaches no server data.

## The trade-offs, stated plainly

- **A PIN is a remote sign-in again.** Anyone who knows a phone number can try PINs from anywhere.
  - The budget lets about 80 guesses through in the first ~32 hours, then 10 per day.
  - That makes guessing a random 4-digit PIN slow, but not impossible over months.
  - It does nothing for an obvious PIN (`1234`, a birth year). Longer PINs (6 digits) are worth recommending.
- **Anyone who knows a phone number can lock that account's sign-in.** The lock is up to 24 hours at a time, and grows the longer it is pressed. Devices already signed in keep working: unlock shares the budget, but a signed-in device still shows its cached figures offline.
- **A forgotten PIN means no way back in.**
  - There is no SMS provider, so there is no recovery code.
  - Support cannot reset a PIN, and must not be able to: a reset by an operator is a sign-in by that operator.
  - A device that is still signed in can change the PIN (it needs the current one).
  - Once recovery exists (a real SMS provider, or an independently reviewed mechanism), it must issue a session only after the account holder proves possession of the phone.
- **Phone numbers are not verified.** Someone can register an account under a number that is not theirs. That does not let them into the real owner's account: accounts are separate, and each has its own PIN. It does mean a phone number does not identify a person.

## Migration 0016 and existing accounts

- Every account keeps the PIN it already had, and signs in with its phone number and that PIN.
- Sessions that could only set up a passkey (`scope = 'enroll-passkey'`) are ended. These are every session from before the passkey release, and any half-finished passkey set-up. Their holders sign in again.
- Sessions a passkey sign-in opened while passkeys existed (`authMethod = 'passkey'`, `scope = 'full'`) keep working until they expire. No code issues new ones.
- `Session_guard` (`ledger.guard_auth_session_write`) now allows a `full` session only for `pin`, `register`, `passkey` (the existing ones above) and `impersonation` (support, read-only). Anything else gets `LP013`.
  - A session is never promoted, and a revoked session stays revoked.
  - The `Session.scope` column still defaults to `enroll-passkey`, which the API refuses. A session inserted without a scope therefore opens nothing.
- The passkey tables (`Passkey`, `AuthChallenge`, `PhoneVerification`, `EnrollmentGrant`) are left in place, unused. Nothing deletes data.

Applied to Supabase on 2026-10-18:
- backup `backend/data/backups/supabase-before-0016-20261018-225905.dump`, sha256 `E248AC30…1C59`, restore-drilled locally first;
- money fingerprints, row counts and settlements unchanged; `db:verify` passes;
- 0016 revoked 57 enrollment-only sessions: 25 still within their expiry, 32 already expired.

## Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /auth/config` | `{ passkeys: false, pinSignIn: true, recoveryAvailable: false }` |
| `POST /auth/register` | Sign-up: details + PIN → `201` with a session |
| `POST /auth/login` | Phone number + PIN (+ `accountId` or `groupCode`) → a session; `409 GROUP_CODE_REQUIRED` lists accounts to choose from |
| `POST /auth/register/options`, `register/verify`, `login/options`, `login/verify`, `legacy-pin`, `recovery/start`, `recovery/verify`, `grant/start`, `test/register`, `test/login` | Retired: `410 RETIRED` |
| `GET /account/me` | Who this session belongs to |
| `POST /account/unlock` | PIN check on the budget; sets `reauthAt` |
| `POST /account/change-pin` | Current PIN + new PIN twice; revokes every other session |
| `GET /account/sessions`, `DELETE /account/sessions/:id`, `POST /account/sessions/revoke-others` | Signed-in devices |
| `POST /account/logout` | Revokes this session |

## Configuration

Nothing authentication-specific. `WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGINS`, `ANDROID_CERT_SHA256`, `SMS_PROVIDER` and `LEDGER_LOCAL_TEST_LOGIN` are no longer read; a stale value is ignored. `/.well-known/assetlinks.json` is no longer served.

## Tests

- **`backend/src/loginModes.test.ts`:**
  - sign-up in one step;
  - bad PINs refused;
  - joining needs an invite;
  - sign-in opens a `pin` session;
  - wrong PIN, unknown number and suspended account answer alike;
  - frozen → `423`;
  - group code;
  - the retired endpoints;
  - two accounts on one number (listing, choosing, never listing an account the PIN does not open, C-1);
  - signed-in devices;
  - change-PIN rules;
  - recent-PIN check for exports.
- **`backend/src/pinAttempts.test.ts`:**
  - one budget across sign-in, unlock and change-PIN;
  - a locked account;
  - escalating locks;
  - 40 parallel guesses at sign-in and at unlock → at most 10 compared;
  - an unknown number answers like a wrong PIN.
- **`backend/src/db/migrations0012.test.ts`:** the upgrade path 0010 → 0015 → 0016 with real sessions of every kind:
  - which sessions end and which survive;
  - pre-release tokens open nothing;
  - every account signs in with its existing PIN;
  - the books are unchanged;
  - support stays read-only;
  - what the trigger allows and refuses.
- **`backend/src/workspaceBoundary.test.ts`:** support cannot set a PIN or issue a link, and the account's PIN still works.
- **`backend/src/acceptance.test.ts`:** the two-partner flow, including a PIN change and signing in with the new PIN.
- **`backend/src/e2e.browser.test.ts`** (real Chromium, `npm run test:e2e`):
  - sign-up;
  - sign-out;
  - a wrong PIN;
  - sign-in with phone number and PIN;
  - joining by invite link;
  - the lock screen.
