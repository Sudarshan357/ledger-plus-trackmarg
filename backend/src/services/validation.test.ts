// P. Date validation, plus the pure security primitives: TOTP, SSE tickets, request fingerprints.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { daysInMonth, formatDateOnly, isLeapYear, parseDate, parseNotes, parseReason } from './validation.js';
import { HttpError } from '../middleware/errorHandler.js';
import { base32Decode, totpAt } from './supportTokens.js';
import { createSseTicket, redeemSseTicket } from './sseTickets.js';
import { createSessionToken, verifySessionToken } from './tokens.js';
import { canonicalJson, requestFingerprint } from './idempotency.js';

describe('P. calendar dates', () => {
  it.each(['2026-08-21', '2024-02-29', '2000-02-29', '2026-12-31', '2026-01-01', '1900-01-01', '2999-12-31'])(
    'accepts the real date %s and round-trips it',
    (value) => {
      expect(formatDateOnly(parseDate(value))).toBe(value);
    },
  );

  it.each([
    '2026-02-31',
    '2026-02-30',
    '2025-02-29',
    '1900-02-29',
    '2100-02-29',
    '2026-04-31',
    '2026-06-31',
    '2026-13-01',
    '2026-00-10',
    '2026-01-00',
    '2026-1-01',
    ' 2026-01-01',
    '2026-01-01T00:00:00Z',
    '21-08-2026',
    '0050-01-01',
    '1899-12-31',
    '3000-01-01',
    '',
  ])('rejects %j', (value) => {
    expect(() => parseDate(value)).toThrow(HttpError);
  });

  it.each([[20260101], [null], [undefined], [{}], [new Date()]])('rejects the non-string %j', (value) => {
    expect(() => parseDate(value)).toThrow(HttpError);
  });

  it('knows the leap-year rule and month lengths', () => {
    expect([2024, 2000, 2400].every(isLeapYear)).toBe(true);
    expect([2025, 1900, 2100].some(isLeapYear)).toBe(false);
    expect(daysInMonth(2024, 2)).toBe(29);
    expect(daysInMonth(2026, 2)).toBe(28);
    expect(daysInMonth(2026, 4)).toBe(30);
  });

  it('checks every day of four centuries against the platform calendar', () => {
    for (let year = 1900; year < 2300; year += 1) {
      for (let month = 1; month <= 12; month += 1) {
        const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
        expect(daysInMonth(year, month)).toBe(last);
      }
    }
  });
});

describe('text fields', () => {
  it('refuses to coerce non-string notes and requires a real reason', () => {
    expect(parseNotes(undefined)).toBe('');
    expect(parseNotes('  hi ')).toBe('hi');
    expect(() => parseNotes({ toString: () => 'x' })).toThrow(HttpError);
    expect(() => parseNotes('x'.repeat(501))).toThrow(HttpError);
    expect(() => parseReason('')).toThrow(HttpError);
    expect(() => parseReason('  a ')).toThrow(HttpError);
    expect(parseReason(' Duplicate entry ')).toBe('Duplicate entry');
  });
});

describe('TOTP (RFC 6238 test vectors, SHA-1)', () => {
  // RFC 6238 Appendix B secret "12345678901234567890", truncated to 6 digits.
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
  ])('at T=%is the code is %s', (seconds, code) => {
    expect(totpAt(secret, Math.floor(seconds / 30))).toBe(code);
  });

  it('decodes base32 and rejects invalid characters', () => {
    expect(base32Decode(secret).toString()).toBe('12345678901234567890');
    expect(base32Decode('not-base32!').length).toBe(0);
  });
});

describe('L. SSE tickets', () => {
  afterEach(() => vi.useRealTimers());

  it('is single-use', () => {
    const { ticket } = createSseTicket({ userId: 'u', groupId: 'g', sessionId: 's' });
    expect(redeemSseTicket(ticket)?.uid).toBe('u');
    expect(redeemSseTicket(ticket)).toBeNull();
  });

  it('expires after 60 seconds', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-14T10:00:00Z'));
    const { ticket } = createSseTicket({ userId: 'u', groupId: 'g', sessionId: 's' });
    vi.setSystemTime(new Date('2026-09-14T10:01:01Z'));
    expect(redeemSseTicket(ticket)).toBeNull();
  });

  it('rejects tampering, and is not usable as a session token (nor the reverse)', () => {
    const { ticket } = createSseTicket({ userId: 'u', groupId: 'g', sessionId: 's' });
    const [encoded, sig] = ticket.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(encoded, 'base64url').toString()), gid: 'other' })).toString('base64url');
    expect(redeemSseTicket(`${forged}.${sig}`)).toBeNull();
    expect(verifySessionToken(ticket)).toBeNull();
    expect(redeemSseTicket(createSessionToken({ userId: 'u', groupId: 'g' }))).toBeNull();
  });
});

describe('F. request fingerprints', () => {
  it('ignores key order but not values', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe('{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}');
    const one = requestFingerprint('op', { id: 'x' }, { amount: '500', type: 'expense' });
    expect(requestFingerprint('op', { id: 'x' }, { type: 'expense', amount: '500' })).toBe(one);
    expect(requestFingerprint('op', { id: 'x' }, { type: 'expense', amount: '700' })).not.toBe(one);
    expect(requestFingerprint('op', { id: 'y' }, { type: 'expense', amount: '500' })).not.toBe(one);
    expect(requestFingerprint('other', { id: 'x' }, { type: 'expense', amount: '500' })).not.toBe(one);
  });
});
