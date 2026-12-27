// Signing up and signing in with a phone number and a PIN (passkeys removed, 2026-10-17). What the
// sign-in must never do: say whether a number has an account, let one account test another's PIN
// (audit C-1), or open a suspended or frozen account. The attempt budget itself is in
// pinAttempts.test.ts.
import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import {
  addEntryOk,
  ageReauth,
  app,
  authed,
  createIndividual,
  createPartnership,
  createSolo,
  purgeGroup,
  reauth,
  signIn,
  signUp,
  TEST_PIN,
  uniquePhone,
} from './test/helpers.js';

const groups: string[] = [];
afterAll(async () => {
  for (const id of groups) await purgeGroup(id).catch(() => undefined);
  await prisma.$disconnect();
});

const throttleRow = async (userId: string) =>
  (await prisma.$queryRaw<Array<{ failures: number }>>`SELECT "failures" FROM "ledger"."LedgerPinThrottle" WHERE "userId" = ${userId}`)[0];

describe('signing up', () => {
  it('takes details and a PIN in one step, and opens a session that can see the books', async () => {
    const phone = uniquePhone();
    const { res } = await signUp({ mode: 'create', name: 'One Step', phone });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    groups.push(res.body.group.id);
    expect(res.body.scope).toBe('full');
    expect((await request(app).get('/api/bootstrap').set(authed(res.body.token))).status).toBe(200);
    const session = await prisma.session.findFirstOrThrow({ where: { userId: res.body.user.id } });
    expect(session).toMatchObject({ authMethod: 'register', scope: 'full' });
    expect(session.reauthAt).not.toBeNull();
  });

  it('refuses a bad PIN, two PINs that differ, and a missing name or phone - creating nothing', async () => {
    const phone = uniquePhone();
    const bodies = [
      { mode: 'create', name: 'X', phone, pin: '12', confirmPin: '12' },
      { mode: 'create', name: 'X', phone, pin: '1234567', confirmPin: '1234567' },
      { mode: 'create', name: 'X', phone, pin: 'abcd', confirmPin: 'abcd' },
      { mode: 'create', name: 'X', phone, pin: '1234', confirmPin: '4321' },
      { mode: 'create', name: '', phone, pin: '1234', confirmPin: '1234' },
      { mode: 'create', name: 'X', phone: '12', pin: '1234', confirmPin: '1234' },
    ];
    for (const body of bodies) {
      const res = await request(app).post('/api/auth/register').send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await prisma.user.count({ where: { phone } })).toBe(0);
  });

  it('joining needs a usable invite, checked before anything is created', async () => {
    const phone = uniquePhone('8');
    const res = await request(app).post('/api/auth/register').send({ mode: 'join', name: 'No Invite', phone, inviteToken: 'x'.repeat(40), pin: '1234', confirmPin: '1234' });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('INVITE_INVALID');
    expect(await prisma.user.count({ where: { phone } })).toBe(0);
  });
});

describe('signing in', () => {
  it('phone number + PIN opens a full session for that account', async () => {
    const solo = await createSolo('Phone Signer');
    groups.push(solo.groupId);
    const res = await signIn(solo.a);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.user.id).toBe(solo.a.userId);
    expect(res.body.scope).toBe('full');
    expect((await request(app).get('/api/bootstrap').set(authed(res.body.token))).status).toBe(200);
    const session = await prisma.session.findFirstOrThrow({ where: { userId: solo.a.userId }, orderBy: { createdAt: 'desc' } });
    expect(session).toMatchObject({ authMethod: 'pin', scope: 'full' });
  });

  it('gives a wrong PIN, an unknown number and a suspended account the same answer', async () => {
    const p = await createPartnership(['Kept Partner', 'Suspended Partner']);
    groups.push(p.groupId);
    await prisma.ledgerMember.update({ where: { userId: p.b.userId }, data: { suspendedAt: new Date(), suspendedReason: 'test' } });
    const answers = [
      await signIn({ phone: p.a.phone, pin: '0000' }),
      await signIn({ phone: uniquePhone(), pin: TEST_PIN }),
      await signIn(p.b),
    ];
    for (const res of answers) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual(answers[0].body);
      expect(res.body.token).toBeUndefined();
    }
  });

  it('a frozen partnership is refused, and says so', async () => {
    const solo = await createSolo('Frozen Signer');
    groups.push(solo.groupId);
    await prisma.group.update({ where: { id: solo.groupId }, data: { frozen: true } });
    const res = await signIn(solo.a);
    expect(res.status).toBe(423);
    expect(res.body.token).toBeUndefined();
  });

  it('a group code narrows the search to one partnership', async () => {
    const solo = await createSolo('Coded Signer');
    groups.push(solo.groupId);
    expect((await signIn(solo.a, { groupCode: solo.code })).status).toBe(200);
    expect((await signIn(solo.a, { groupCode: 'TM-000000' })).status).toBe(401);
  });

  it('the passkey ceremonies, recovery, support links and local testing mode are retired', async () => {
    for (const path of ['/register/options', '/register/verify', '/login/options', '/login/verify', '/legacy-pin', '/recovery/start', '/recovery/verify', '/grant/start', '/test/register', '/test/login']) {
      const res = await request(app).post(`/api/auth${path}`).send({});
      expect(res.status, path).toBe(410);
      expect(res.body.code, path).toBe('RETIRED');
    }
    expect((await request(app).get('/api/auth/config')).body).toEqual({ passkeys: false, pinSignIn: true, recoveryAvailable: false });
  });
});

describe('one phone number, more than one account', () => {
  /// Two accounts on one number. `samePin`: whether the second shares the first's PIN.
  async function twoAccounts(name: string, samePin: boolean) {
    const phone = uniquePhone();
    const first = (await signUp({ mode: 'create', ledgerMode: 'individual', name: `${name} One`, phone })).res;
    const second = (await signUp({ mode: 'create', ledgerMode: 'individual', name: `${name} Two`, phone }, samePin ? TEST_PIN : '9753')).res;
    expect([first.status, second.status]).toEqual([201, 201]);
    groups.push(first.body.group.id, second.body.group.id);
    return { phone, first: first.body, second: second.body };
  }

  it('when the PIN opens both, lists exactly those two - and either can then be opened by naming it', async () => {
    const { phone, first, second } = await twoAccounts('Twin', true);
    const asked = await signIn({ phone, pin: TEST_PIN });
    expect(asked.status).toBe(409);
    expect(asked.body.code).toBe('GROUP_CODE_REQUIRED');
    expect(asked.body.token).toBeUndefined();
    const listed = asked.body.accounts as Array<{ id: string; type: string; name: string }>;
    expect(listed.map((a) => a.id).sort()).toEqual([first.group.id, second.group.id].sort());
    expect(listed.every((a) => a.type === 'individual')).toBe(true);

    const opened = await signIn({ phone, pin: TEST_PIN }, { accountId: second.group.id });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(opened.body.user.id).toBe(second.user.id);
  });

  it('never lists an account the PIN does not open, and naming one does not skip its PIN', async () => {
    const { phone, first, second } = await twoAccounts('Distinct', false);
    // Only the first account's PIN: it opens straight away, and the second is never mentioned.
    const res = await signIn({ phone, pin: TEST_PIN });
    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(first.user.id);
    expect(JSON.stringify(res.body)).not.toContain(second.group.id);
    // The second account named, with the first account's PIN: refused like any wrong PIN.
    const named = await signIn({ phone, pin: TEST_PIN }, { accountId: second.group.id });
    expect(named.status).toBe(401);
    expect(named.body.code).toBe('INVALID_PIN');
  });

  it('a wrong PIN counts against every account it was tried on, even one it opened (audit C-1)', async () => {
    const { phone, first, second } = await twoAccounts('Oracle', false);
    // The first account's PIN opens it - and the attempt against the second still counts there.
    expect((await signIn({ phone, pin: TEST_PIN })).status).toBe(200);
    expect(await throttleRow(first.user.id)).toBeUndefined();
    expect((await throttleRow(second.user.id)).failures).toBe(1);
  });
});

describe('signed-in devices and the PIN', () => {
  it('lists signed-in devices and signs any or all of them out', async () => {
    const solo = await createSolo('Many Devices');
    groups.push(solo.groupId);
    const second = (await signIn(solo.a)).body.token as string;
    const third = (await signIn(solo.a)).body.token as string;
    const sessions = (await request(app).get('/api/account/sessions').set(authed(solo.a.token))).body.sessions;
    expect(sessions).toHaveLength(3);
    expect(sessions.filter((s: { current: boolean }) => s.current)).toHaveLength(1);

    const target = sessions.find((s: { current: boolean }) => !s.current);
    expect((await request(app).delete(`/api/account/sessions/${target.id}`).set(authed(solo.a.token))).status).toBe(200);
    expect((await request(app).post('/api/account/sessions/revoke-others').set(authed(solo.a.token))).status).toBe(200);
    expect((await request(app).get('/api/account/me').set(authed(second))).status).toBe(401);
    expect((await request(app).get('/api/account/me').set(authed(third))).status).toBe(401);
    expect((await request(app).get('/api/account/me').set(authed(solo.a.token))).status).toBe(200);
  });

  it('changing the PIN needs the current one, and signs out every other device', async () => {
    const solo = await createSolo('Changing PIN');
    groups.push(solo.groupId);
    const other = (await signIn(solo.a)).body.token as string;

    const blind = await request(app).post('/api/account/change-pin').set(authed(solo.a.token)).send({ newPin: '9090', confirmPin: '9090' });
    expect(blind.status).toBe(400);
    const wrong = await request(app).post('/api/account/change-pin').set(authed(solo.a.token)).send({ currentPin: '0000', newPin: '9090', confirmPin: '9090' });
    expect([wrong.status, wrong.body.code]).toEqual([401, 'INVALID_PIN']);
    expect((await request(app).get('/api/account/me').set(authed(other))).status).toBe(200);

    const changed = await request(app).post('/api/account/change-pin').set(authed(solo.a.token)).send({ currentPin: TEST_PIN, newPin: '9090', confirmPin: '9090' });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    // The other device is out; this one carries on.
    expect((await request(app).get('/api/account/me').set(authed(other))).status).toBe(401);
    expect((await request(app).get('/api/account/me').set(authed(solo.a.token))).status).toBe(200);
    // The old PIN opens nothing; the new one signs in.
    expect((await signIn(solo.a)).status).toBe(401);
    expect((await signIn({ phone: solo.a.phone, pin: '9090' })).status).toBe(200);
  });

  it('asks for the PIN again before the books leave in bulk', async () => {
    const solo = await createSolo('Exporter');
    groups.push(solo.groupId);
    await addEntryOk(solo.a.token, { amount: '10.00' });
    // Signing up counts as entering the PIN.
    expect((await request(app).get('/api/export').set(authed(solo.a.token))).status).toBe(200);
    await ageReauth(solo.a.userId);
    for (const path of ['/api/export', '/api/backup']) {
      const res = await request(app).get(path).set(authed(solo.a.token));
      expect(res.status, path).toBe(401);
      expect(res.body.code, path).toBe('REAUTH_REQUIRED');
    }
    // Unlocking with the PIN is the fresh check.
    await reauth(solo.a);
    expect((await request(app).get('/api/backup').set(authed(solo.a.token))).status).toBe(200);
  });

  it('the same for an individual account exporting its records', async () => {
    const ind = await createIndividual('Individual Exporter');
    groups.push(ind.groupId);
    await ageReauth(ind.a.userId);
    const res = await request(app).get('/api/individual/export').set(authed(ind.a.token));
    expect(res.body.code).toBe('REAUTH_REQUIRED');
    await reauth(ind.a);
    expect((await request(app).get('/api/individual/export').set(authed(ind.a.token))).body.code).not.toBe('REAUTH_REQUIRED');
  });
});
