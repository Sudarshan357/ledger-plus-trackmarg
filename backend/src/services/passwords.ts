import crypto from 'node:crypto';
import { promisify } from 'node:util';

// PBKDF2, 100k iterations, `salt:hash` hex encoding - the scheme every existing stored hash uses,
// so it must keep verifying them.
//
// Asynchronous on purpose: 100k iterations of SHA-512 is tens of milliseconds of CPU, and the
// synchronous form ran that on the event loop, so every sign-in attempt stalled every other request
// on the server. The async form runs on libuv's thread pool.
const pbkdf2 = promisify(crypto.pbkdf2);
const ITERATIONS = 100_000;

export async function hashPin(pin: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = (await pbkdf2(String(pin), salt, ITERATIONS, 64, 'sha512')).toString('hex');
  return `${salt}:${hash}`;
}

export async function verifyPin(pin: string, stored: string | undefined): Promise<boolean> {
  try {
    const [salt, hash] = String(stored || '').split(':');
    if (!salt || !hash) return false;
    const computed = await pbkdf2(String(pin), salt, ITERATIONS, 64, 'sha512');
    const expected = Buffer.from(hash, 'hex');
    return computed.length === expected.length && crypto.timingSafeEqual(computed, expected);
  } catch {
    return false;
  }
}

/// A hash of a random value nobody knows, computed once. Verifying against it costs exactly what a
/// real check costs and never succeeds - so "no such account" takes as long as "wrong PIN", and the
/// response time stops saying which one it was.
let decoy: Promise<string> | null = null;
export async function burnPinCheck(pin: string): Promise<void> {
  decoy ??= hashPin(crypto.randomBytes(16).toString('hex'));
  await verifyPin(pin, await decoy);
}

/// Numeric, 4-6 digits. Enforced here so registration, PIN change and unlock cannot drift
/// apart, and so the rule lives on the server rather than only in the input's maxlength.
export function isValidPin(pin: unknown): boolean {
  return /^[0-9]{4,6}$/.test(String(pin ?? ''));
}
