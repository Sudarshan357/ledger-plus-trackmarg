import crypto from 'node:crypto';
import { config } from '../env.js';

// The support console's credentials: a shared password, a TOTP second factor, and a named
// operator. See docs/SECURITY_AUDIT.md for what this does and does not protect against - in
// particular, the password is still shared, so "operator" is a claimed identity backed by the
// second factor's device, not by an individual account.

/// Short-lived on purpose. This token is cross-tenant access; one left in a browser is a standing
/// liability in a way a partner's own session is not.
const ONE_HOUR_MS = 60 * 60 * 1000;

export const MIN_SUPPORT_PASSWORD_LENGTH = 16;

export interface SupportConsoleStatus {
  enabled: boolean;
  /// Why it is disabled, for the startup log. Never sent to a client.
  reason?: string;
}

/// The console is enabled only when it is configured safely. A weak configuration disables it
/// rather than running it weakly.
export function supportConsoleStatus(): SupportConsoleStatus {
  if (!config.supportPassword) return { enabled: false, reason: 'LEDGER_SUPPORT_PASSWORD is not set' };
  if (config.supportPassword.length < MIN_SUPPORT_PASSWORD_LENGTH) {
    return { enabled: false, reason: `LEDGER_SUPPORT_PASSWORD must be at least ${MIN_SUPPORT_PASSWORD_LENGTH} characters` };
  }
  if (config.isProduction && !config.supportTotpSecret) {
    return { enabled: false, reason: 'LEDGER_SUPPORT_TOTP_SECRET is required in production' };
  }
  if (config.supportTotpSecret && base32Decode(config.supportTotpSecret).length < 10) {
    return { enabled: false, reason: 'LEDGER_SUPPORT_TOTP_SECRET must be base32 and at least 80 bits' };
  }
  return { enabled: true };
}

/// Derived from SESSION_SECRET with its own label AND from the current password, so rotating the
/// password immediately invalidates every support token already issued.
function supportSecret(): string {
  const passwordFingerprint = crypto.createHash('sha256').update(config.supportPassword).digest('hex');
  return crypto
    .createHmac('sha256', config.sessionSecret)
    .update(`ledger-plus/support/v2/${passwordFingerprint}`)
    .digest('hex');
}

interface SupportPayload {
  support: 'ledger';
  op: string;
  iat: number;
  exp: number;
}

export function isValidOperatorName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9 ._-]{1,39}$/.test(value);
}

export function createSupportToken(operator: string): string {
  const now = Date.now();
  const payload: SupportPayload = { support: 'ledger', op: operator, iat: now, exp: now + ONE_HOUR_MS };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', supportSecret()).update(`ledger-support:${encoded}`).digest('base64url');
  return `${encoded}.${sig}`;
}

/// Returns the operator the token was issued to, or null.
export function verifySupportToken(token: string): { operator: string } | null {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    const expected = crypto.createHmac('sha256', supportSecret()).update(`ledger-support:${encoded}`).digest('base64url');
    if (expected.length !== sig.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) return null;
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SupportPayload;
    if (payload.support !== 'ledger' || !(payload.exp > Date.now()) || !isValidOperatorName(payload.op)) return null;
    return { operator: payload.op };
  } catch {
    return null;
  }
}

/// Constant-time password check (the length is compared after the constant-time buffer compare,
/// so a mismatch in length does not return early).
export function matchesSupportPassword(provided: string): boolean {
  const expected = config.supportPassword;
  if (!expected) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b) && provided.length === expected.length;
}

// ── TOTP (RFC 6238, SHA-1, 30 s, 6 digits) ─────────────────────────────────

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(input: string): Buffer {
  const clean = input.replace(/=+$/, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) return Buffer.alloc(0);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totpAt(secretBase32: string, counter: number): string {
  const key = base32Decode(secretBase32);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(message).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, '0');
}

/// Counters already accepted, so a code observed over someone's shoulder cannot be replayed within
/// its validity window (per process).
const usedCounters = new Map<number, number>();

export function verifyTotp(code: unknown, now = Date.now()): boolean {
  const secret = config.supportTotpSecret;
  if (!secret) return !config.isProduction; // development without MFA configured
  if (typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) return false;
  const current = Math.floor(now / 30_000);
  for (const [counter, expires] of usedCounters) if (expires < now) usedCounters.delete(counter);
  for (const counter of [current - 1, current, current + 1]) {
    const expected = totpAt(secret, counter);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(code))) {
      if (usedCounters.has(counter)) return false;
      usedCounters.set(counter, (counter + 2) * 30_000);
      return true;
    }
  }
  return false;
}
