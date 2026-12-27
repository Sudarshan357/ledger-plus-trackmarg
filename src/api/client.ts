import { isNative } from '../lib/native';

const TOKEN_KEY = 'ledgerplus.token';

/// Where the API lives when this build cannot just ask its own origin.
///
/// The Android build is packaged, not served: it runs from a local file origin, so a relative
/// "/api" would resolve against the app itself and reach nothing. It has to name the deployed
/// API outright. Overridable at build time for a LAN address or a test tunnel.
const NATIVE_API = (import.meta.env.VITE_NATIVE_API_URL || 'https://ledger.trackmarg.in').replace(/\/$/, '');

// Empty in both dev (Vite proxies /api to the API process) and production on the web (Express
// serves the built app from the same origin), so requests stay same-origin and relative.
const BASE = isNative() ? NATIVE_API : (import.meta.env.VITE_API_URL || '').replace(/\/$/, '');

/// The address a person outside this device can open - for a link that is sent to someone, such as
/// a partnership invite. The packaged app's own origin (capacitor://localhost) means nothing to the
/// person receiving it, so it names the deployed web app instead.
export function publicWebOrigin(): string {
  return BASE || window.location.origin;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  /// The server's whole error body, for refusals that carry more than a message (e.g. the accounts
  /// to choose between at sign-in).
  body?: Record<string, unknown>;
  constructor(status: number, message: string, code?: string, body?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

function randomId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    // randomUUID needs a secure context; fall back to getRandomValues, which does not.
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
}

/// Identifies this browser tab for the lifetime of the page, so it can ignore the echo of its own
/// change in the event stream.
export const CLIENT_ID = randomId();

/// A key for one logical financial action. Create it when the user starts the action (opens the
/// form, taps the button) and reuse it for every retry of that same action, so a request that
/// timed out after the server committed it is replayed rather than applied twice.
export function newIdempotencyKey(): string {
  return `web-${randomId()}`;
}

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    // Private-mode Safari throws on localStorage access rather than returning null.
    return null;
  }
}

export function setToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable - the session simply will not survive a reload */
  }
}

export interface ApiOptions {
  method?: string;
  body?: unknown;
  idempotencyKey?: string;
  /// Override the default cut-off. Only worth setting for a request known to be slow.
  timeoutMs?: number;
  /// Internal: this is the retry after the PIN was asked for again, so it is not asked a second time.
  reauthRetried?: boolean;
}

/// A request that neither answers nor fails leaves the screen that made it waiting forever -
/// a spinner or a disabled button with nothing behind it. fetch has no timeout of its own, and
/// a connection that stalls mid-flight (a tunnel that accepted the bytes and went quiet, a
/// sleeping phone's radio) never reaches the catch below. 30 seconds is far longer than any
/// endpoint here takes and short enough that the user gets an error they can act on. Giving up
/// on the RESPONSE does not undo the request, which is why financial actions carry an
/// idempotency key: retrying replays the committed result rather than applying it twice.
const DEFAULT_TIMEOUT_MS = 30_000;

export async function api<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const token = getToken();
  let response: Response;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    response = await fetch(`${BASE}/api${path}`, {
      method: options.method || 'GET',
      headers: {
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
        'X-Ledger-Client': CLIENT_ID,
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
  } catch {
    // fetch only rejects on a network-level failure (or the abort above). The request may or may
    // not have reached the server - which is exactly why financial actions carry an idempotency
    // key.
    clearTimeout(timer);
    throw new ApiError(0, 'Cannot reach the server. Check your connection and try again.');
  }

  if (response.status === 204) {
    clearTimeout(timer);
    return undefined as T;
  }

  // The clock keeps running until the body is in hand: headers can arrive promptly and the body
  // then stall, which strands the caller just as thoroughly. The abort tears the body read down
  // too, so this rejects rather than hanging.
  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check your connection and try again.');
  } finally {
    clearTimeout(timer);
  }

  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const body = (payload ?? {}) as { message?: string; code?: string };
    // A sensitive request the server wants the PIN entered recently for: hand it to the handler,
    // then retry once.
    if (body.code === 'REAUTH_REQUIRED' && reauthHandler && !options.reauthRetried) {
      await reauthHandler();
      return api<T>(path, { ...options, reauthRetried: true });
    }
    throw new ApiError(response.status, body.message || 'Something went wrong.', body.code, body as Record<string, unknown>);
  }

  return payload as T;
}

let reauthHandler: (() => Promise<void>) | null = null;

/// Set by state/AppContext.tsx: what to do when the server wants the PIN again (REAUTH_REQUIRED).
export function setReauthHandler(handler: (() => Promise<void>) | null): void {
  reauthHandler = handler;
}

/// Like `api`, but never throws: returns the HTTP status (0 when the network failed) and the parsed
/// body, so the offline sync engine can decide what the result means. Extra headers let it send
/// the operation's permanent idempotency key and attribution.
///
/// `token`, when given, is the credential to send - the one the sync engine bound its drain to -
/// instead of whatever this device holds by the time the request goes out. A queue belonging to
/// one account must never be sent under another's sign-in (audit M-7).
///
/// Bounded like `api`: a send that never answers would otherwise hold the outbox lock for every
/// tab indefinitely.
export async function apiSend(
  path: string,
  options: { method: string; body?: unknown; headers?: Record<string, string>; token?: string | null; timeoutMs?: number },
): Promise<{ status: number; body: unknown; code?: string; message?: string }> {
  const token = options.token !== undefined ? options.token : getToken();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(`${BASE}/api${path}`, {
      method: options.method,
      headers: {
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'X-Ledger-Client': CLIENT_ID,
        ...options.headers,
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    const detail = (body ?? {}) as { code?: string; message?: string };
    return { status: response.status, body, code: detail.code, message: detail.message };
  } catch {
    return { status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
}

// ── Money input ───────────────────────────────────────────────────────────

/// The server's canonical amount format: up to 12 integer digits without leading zeros, and at
/// most two decimals. Amounts are sent as this string, never as a JS number.
export const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,2})?$/;

export function isValidAmount(value: string): boolean {
  return AMOUNT_PATTERN.test(value) && !/^0(\.0{1,2})?$/.test(value);
}

/// Tidies what a partner typed into the canonical form without changing its value:
/// "0100" -> "100", "12." -> "12". Returns null if it is not an amount.
export function normalizeAmountInput(value: string): string | null {
  const trimmed = value.trim().replace(/\.$/, '');
  const match = /^([0-9]+)(\.[0-9]{1,2})?$/.exec(trimmed);
  if (!match) return null;
  const integer = match[1].replace(/^0+(?=[0-9])/, '');
  const candidate = `${integer}${match[2] ?? ''}`;
  return isValidAmount(candidate) ? candidate : null;
}

// ── Support console ───────────────────────────────────────────────────────

const SUPPORT_KEY = 'ledgerplus.support';

// sessionStorage, not localStorage. A support token is cross-tenant access to every client's
// books; it should die with the tab rather than sit on disk until it expires.
export function getSupportToken(): string | null {
  try {
    return sessionStorage.getItem(SUPPORT_KEY);
  } catch {
    return null;
  }
}

export function setSupportToken(token: string | null): void {
  try {
    if (token) sessionStorage.setItem(SUPPORT_KEY, token);
    else sessionStorage.removeItem(SUPPORT_KEY);
  } catch {
    /* storage unavailable */
  }
}

/// Same transport as `api`, but carrying the support token instead of a partner session.
export async function supportApi<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  const token = getSupportToken();
  let response: Response;
  try {
    response = await fetch(`${BASE}/api/support${path}`, {
      method: options.method || 'GET',
      headers: {
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check your connection and try again.');
  }

  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const body = (payload ?? {}) as { message?: string; code?: string };
    throw new ApiError(response.status, body.message || 'Something went wrong.', body.code);
  }
  return payload as T;
}

// ── Impersonation hand-off ────────────────────────────────────────────────

const UNLOCK_GRANT_KEY = 'ledgerplus.unlockGrant';

/// Lets support drop straight into a client's account without that client's PIN. One-shot and
/// per-tab, and the session support receives is read-only on the server.
export function grantUnlock(): void {
  try {
    sessionStorage.setItem(UNLOCK_GRANT_KEY, '1');
  } catch {
    /* storage unavailable */
  }
}

export function takeUnlockGrant(): boolean {
  try {
    const had = sessionStorage.getItem(UNLOCK_GRANT_KEY) === '1';
    sessionStorage.removeItem(UNLOCK_GRANT_KEY);
    return had;
  } catch {
    return false;
  }
}

/// The event-stream URL. EventSource cannot set an Authorization header, so the stream is opened
/// with a 60-second, single-use ticket exchanged for the session token over a normal request -
/// the long-lived token itself never appears in a URL.
export async function eventsUrl(): Promise<string | null> {
  if (!getToken()) return null;
  const { ticket } = await api<{ ticket: string }>('/events/ticket', { method: 'POST' });
  return `${BASE}/api/events?ticket=${encodeURIComponent(ticket)}`;
}
