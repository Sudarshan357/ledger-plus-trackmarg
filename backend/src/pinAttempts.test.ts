// The PIN signs an account in (phone number + PIN), unlocks the app, and confirms a PIN change. Every
// one of those draws from one account-wide budget, reserved atomically BEFORE the PIN is compared,
// so parallel guesses cannot outrun it - and each lock is longer than the last.
//
// Real PostgreSQL throughout; the per-IP limiters are off under NODE_ENV=test, so only the account
// budget stands between these requests and the PIN.
import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import { MAX_FAILURES } from './services/pinThrottle.js';
import { app, authed, createSolo, purgeGroup, signIn, TEST_PIN } from './test/helpers.js';

const groups: string[] = [];
afterAll(async () => {
  for (const g of groups) await purgeGroup(g).catch(() => undefined);
  await prisma.$disconnect();
});

const throttleRow = async (userId: string) =>
  (await prisma.$queryRaw<Array<{ failures: number; lockCount: number; locked: boolean }>>`
    SELECT "failures", "lockCount", ("lockedUntil" > (now() AT TIME ZONE 'UTC')) AS locked FROM "ledger"."LedgerPinThrottle" WHERE "userId" = ${userId}`)[0];

const unlock = (token: string, pin: string) => request(app).post('/api/account/unlock').set(authed(token)).send({ pin });
const changePin = (token: string, currentPin: string) =>
  request(app).post('/api/account/change-pin').set(authed(token)).send({ currentPin, newPin: '1357', confirmPin: '1357' });

describe('guessing the PIN', () => {
  it('one budget for the whole account, across every path that checks a PIN: sign-in, unlock, change-PIN', async () => {
    const solo = await createSolo('Shared Budget');
    groups.push(solo.groupId);
    const paths = [
      () => signIn({ phone: solo.a.phone, pin: '0000' }),
      () => unlock(solo.a.token, '0000'),
      () => changePin(solo.a.token, '0000'),
    ];
    for (let i = 0; i < MAX_FAILURES; i++) {
      const res = await paths[i % paths.length]();
      expect(res.status, `attempt ${i + 1}`).toBe(401);
    }
    // Locked: the right PIN is refused on every path, before it is compared.
    expect((await signIn(solo.a)).body.code).toBe('PIN_ATTEMPTS_EXCEEDED');
    expect((await unlock(solo.a.token, TEST_PIN)).body.code).toBe('PIN_ATTEMPTS_EXCEEDED');
    expect((await changePin(solo.a.token, TEST_PIN)).body.code).toBe('PIN_ATTEMPTS_EXCEEDED');
    expect(await throttleRow(solo.a.userId)).toMatchObject({ locked: true, lockCount: 1 });
  });

  it('a locked account answers sign-in with "too many attempts", and opens nothing', async () => {
    const solo = await createSolo('Locked Out');
    groups.push(solo.groupId);
    for (let i = 0; i < MAX_FAILURES; i++) await signIn({ phone: solo.a.phone, pin: '0000' });
    const res = await signIn(solo.a);
    expect(res.status).toBe(429);
    expect(res.body.token).toBeUndefined();
  });

  it('each lock is longer than the last: the guesses an account can take do not reset with time', async () => {
    const solo = await createSolo('Escalating');
    groups.push(solo.groupId);
    const lockMinutes = async () =>
      Number((await prisma.$queryRaw<Array<{ m: number }>>`
        SELECT EXTRACT(EPOCH FROM ("lockedUntil" - (now() AT TIME ZONE 'UTC'))) / 60 AS m FROM "ledger"."LedgerPinThrottle" WHERE "userId" = ${solo.a.userId}`)[0].m);
    const burn = async () => {
      for (let i = 0; i < MAX_FAILURES; i++) await signIn({ phone: solo.a.phone, pin: '0000' });
    };
    await burn();
    const first = await lockMinutes();
    // The lock runs out (moved into the past by hand); the next run of guesses locks for longer.
    await prisma.$executeRaw`UPDATE "ledger"."LedgerPinThrottle" SET "lockedUntil" = (now() AT TIME ZONE 'UTC') - interval '1 second' WHERE "userId" = ${solo.a.userId}`;
    await burn();
    const second = await lockMinutes();
    expect(first).toBeGreaterThan(14);
    expect(second).toBeGreaterThan(first * 1.9);
    // A correct PIN, once allowed, clears the count.
    await prisma.$executeRaw`UPDATE "ledger"."LedgerPinThrottle" SET "lockedUntil" = (now() AT TIME ZONE 'UTC') - interval '1 second' WHERE "userId" = ${solo.a.userId}`;
    expect((await signIn(solo.a)).status).toBe(200);
    expect(await throttleRow(solo.a.userId)).toBeUndefined();
  });

  it(`parallel sign-in guesses cannot outrun the budget: of 40 at once, at most ${MAX_FAILURES} are compared`, async () => {
    const solo = await createSolo('Parallel Sign-in');
    groups.push(solo.groupId);
    const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => signIn({ phone: solo.a.phone, pin: String(2000 + i) })));
    const compared = answers.filter((a) => a.body.code === 'INVALID_PIN').length;
    const refused = answers.filter((a) => a.body.code === 'PIN_ATTEMPTS_EXCEEDED').length;
    expect(compared + refused).toBe(40);
    expect(compared).toBeLessThanOrEqual(MAX_FAILURES);
    expect(compared).toBeGreaterThan(0);
  });

  it(`parallel unlock guesses: of 40 at once, at most ${MAX_FAILURES} are compared`, async () => {
    const solo = await createSolo('Parallel Unlock');
    groups.push(solo.groupId);
    const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => unlock(solo.a.token, String(3000 + i))));
    const compared = answers.filter((a) => a.body.code === 'INVALID_PIN').length;
    expect(compared + answers.filter((a) => a.body.code === 'PIN_ATTEMPTS_EXCEEDED').length).toBe(40);
    expect(compared).toBeLessThanOrEqual(MAX_FAILURES);
  });

  it('a number with no account gives the same answer as a wrong PIN', async () => {
    const solo = await createSolo('Known Number');
    groups.push(solo.groupId);
    const wrong = await signIn({ phone: solo.a.phone, pin: '0000' });
    const nobody = await signIn({ phone: '9000000001', pin: '0000' });
    expect([wrong.status, nobody.status]).toEqual([401, 401]);
    expect(nobody.body).toEqual(wrong.body);
  });
});
