// The product boundary, the way into a partnership, and support credential resets - enforced on
// the SERVER, proved through the API against real Postgres. Regression suite for audit findings
// C-2, H-2, H-6 and H-8 (docs/audit/FINAL_AUDIT_2026-10-06.md), each of which was reproduced live
// before it was fixed.
import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import { config } from './env.js';
import { totpAt } from './services/supportTokens.js';
import { hashInviteToken } from './services/invites.js';
import { addEntryOk, app, asOwner, authed, createIndividual, createInvite, createPartnership, createSolo, key, purgeGroup, uniquePhone, signIn, signUp } from './test/helpers.js';

const groups: string[] = [];
afterAll(async () => {
  for (const id of groups) await purgeGroup(id).catch(() => undefined);
  await prisma.$disconnect();
});

/// A join attempt, as far as it gets: the invite is checked before the PIN is hashed and again,
/// under lock, when the account is created.
const join = async (inviteToken: unknown, name = 'Joiner') =>
  (await signUp({ mode: 'join', name, phone: uniquePhone('7'), inviteToken: inviteToken as string }, '2468')).res;

describe('H-2. an individual account cannot reach the partnership product, however it asks', () => {
  const PARTNERSHIP_ROUTES: Array<['get' | 'post' | 'patch' | 'delete', string]> = [
    ['get', '/api/transactions'],
    ['post', '/api/transactions'],
    ['get', '/api/transactions/overview'],
    ['patch', '/api/transactions/x'],
    ['delete', '/api/transactions/x'],
    ['get', '/api/settlement/history'],
    ['post', '/api/settlement/close'],
    ['get', '/api/approvals/pending'],
    ['post', '/api/approvals/close-session'],
    ['get', '/api/reports?mode=monthly&period=2026-09'],
    ['get', '/api/export'],
    ['get', '/api/backup'],
    ['post', '/api/backup/restore'],
    ['get', '/api/deleted'],
    ['get', '/api/invites'],
    ['post', '/api/invites'],
  ];

  it('gets a 403 from every partnership route and method', async () => {
    const ind = await createIndividual('Boundary Owner');
    groups.push(ind.groupId);
    for (const [method, path] of PARTNERSHIP_ROUTES) {
      const res = await request(app)[method](path).set(authed(ind.a.token)).set('Idempotency-Key', key())
        .send({ type: 'received', category: 'Sales', amount: '10.00', date: '2026-08-21' });
      expect(res.status, `${method.toUpperCase()} ${path}`).toBe(403);
      expect(res.body.code, `${method.toUpperCase()} ${path}`).toBe('NOT_AVAILABLE_FOR_ACCOUNT');
    }
    // Nothing reached the partnership tables behind the account.
    expect(await prisma.ledgerTransaction.count({ where: { groupId: ind.groupId } })).toBe(0);
  });

  it('is never told a group code, a partner or anything partnership-shaped', async () => {
    const ind = await createIndividual('Codeless Owner');
    groups.push(ind.groupId);
    expect(ind.code).toBeUndefined(); // not even at registration
    for (const path of ['/api/bootstrap', '/api/account/me']) {
      const res = await request(app).get(path).set(authed(ind.a.token));
      expect(res.status, path).toBe(200);
      expect(res.body.mode, path).toBe('individual');
      expect(res.body.partners, path).toEqual([]);
      expect(res.body.group.code, path).toBeUndefined();
      expect(res.body.group.displayCode, path).toBeUndefined();
      expect(res.body.user.groupCode, path).toBeUndefined();
      const internal = (await prisma.group.findUniqueOrThrow({ where: { id: ind.groupId } })).code;
      expect(JSON.stringify(res.body), path).not.toContain(internal);
    }
  });

  it('leaves the partnership product whole for a partnership', async () => {
    const p = await createPartnership(['Whole A', 'Whole B']);
    groups.push(p.groupId);
    const boot = await request(app).get('/api/bootstrap').set(authed(p.a.token));
    expect(boot.body.mode).toBe('partnership');
    expect(boot.body.group.displayCode).toMatch(/^TM-\d{6}$/);
    expect(boot.body.partners).toHaveLength(2);
    for (const [method, path] of [['get', '/api/transactions'], ['get', '/api/settlement/history'], ['get', '/api/export'], ['get', '/api/invites']] as const) {
      expect((await request(app)[method](path).set(authed(p.a.token))).status, path).toBe(200);
    }
  });
});

describe('C-2 / H-8. joining needs an invite, and an individual account can never be joined', () => {
  it('cannot be joined by its code, its internal code, or anything else', async () => {
    const ind = await createIndividual('Private Owner');
    groups.push(ind.groupId);
    const internal = (await prisma.group.findUniqueOrThrow({ where: { id: ind.groupId } })).code;
    // The audit's attack: join with the code. No invite, no lookup, no answer about the account.
    const byCode = await request(app).post('/api/auth/register')
      .send({ mode: 'join', name: 'Stranger', phone: uniquePhone('7'), groupCode: internal, pin: '1234', confirmPin: '1234' });
    expect(byCode.status).toBe(400);
    expect(byCode.body.code).toBe('INVITE_REQUIRED');
    // An invite cannot even be created for it.
    expect((await request(app).post('/api/invites').set(authed(ind.a.token))).status).toBe(403);
    // And the account is exactly as it was.
    expect(await prisma.ledgerMember.count({ where: { groupId: ind.groupId } })).toBe(1);
    expect((await request(app).get('/api/bootstrap').set(authed(ind.a.token))).body.mode).toBe('individual');
  });

  it('answers every unusable invite the same way, so the endpoint reveals nothing', async () => {
    const solo = await createSolo('Inviter');
    groups.push(solo.groupId);

    const expired = await createInvite(solo.a.token);
    // Ageing an invite is not something the application can do (the trigger fixes its times), so
    // the fixture uses the operator maintenance mode, transaction-local.
    await asOwner([
      [`SELECT set_config('ledger.write_mode', 'maintenance', true)`],
      [
        `UPDATE "ledger"."LedgerInvite" SET "expiresAt" = (now() AT TIME ZONE 'UTC') - interval '1 second',
                "createdAt" = (now() AT TIME ZONE 'UTC') - interval '2 seconds' WHERE "tokenHash" = $1`,
        [hashInviteToken(expired)],
      ],
    ]);
    // A new invite revokes the open one; then this one is revoked by hand.
    const revoked = await createInvite(solo.a.token);
    const revokedRow = await prisma.ledgerInvite.findUniqueOrThrow({ where: { tokenHash: hashInviteToken(revoked) } });
    expect((await request(app).delete(`/api/invites/${revokedRow.id}`).set(authed(solo.a.token))).status).toBe(200);

    const frozenOwner = await createSolo('Frozen Inviter');
    groups.push(frozenOwner.groupId);
    const frozenInvite = await createInvite(frozenOwner.a.token);
    await prisma.group.update({ where: { id: frozenOwner.groupId }, data: { frozen: true } });

    const answers = await Promise.all([
      join('A'.repeat(43)), // well-formed, never issued
      join('not-a-token'),
      join(expired),
      join(revoked),
      join(frozenInvite),
    ]);
    for (const res of answers) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual(answers[0].body);
    }
    expect(answers[0].body.code).toBe('INVITE_INVALID');
  });

  it('admits exactly one partner when many race the same invite', async () => {
    const solo = await createSolo('Race Owner');
    groups.push(solo.groupId);
    const token = await createInvite(solo.a.token);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => join(token, `Racer ${i}`)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 201)) expect(r.body.code).toBe('INVITE_INVALID');
    expect(await prisma.ledgerMember.count({ where: { groupId: solo.groupId } })).toBe(2);
  });

  it('refuses a membership that should never have existed', async () => {
    const p = await createPartnership(['Kept', 'Suspended']);
    groups.push(p.groupId);
    await prisma.ledgerMember.update({ where: { userId: p.b.userId }, data: { suspendedAt: new Date(), suspendedReason: 'test' } });
    const res = await request(app).get('/api/bootstrap').set(authed(p.b.token));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ACCOUNT_SUSPENDED');
    // Not even its PIN opens it: the account is refused the same way as a wrong PIN.
    expect((await signIn(p.b)).status).toBe(401);
    expect((await request(app).get('/api/bootstrap').set(authed(p.a.token))).status).toBe(200);
  });
});

describe('H-6. support cannot get into anyone\'s account', () => {
  const usedSteps = new Set<number>();
  function freshCode(): string {
    const current = Math.floor(Date.now() / 30_000);
    for (const step of [current, current + 1, current - 1]) {
      if (!usedSteps.has(step)) {
        usedSteps.add(step);
        return totpAt(config.supportTotpSecret, step);
      }
    }
    throw new Error('test used every code in the current window');
  }

  it('can neither set a PIN nor hand out any way in, and leaves the account holder\'s devices alone', async () => {
    const p = await createPartnership(['Locked Out Owner', 'Their Partner']);
    groups.push(p.groupId);
    await addEntryOk(p.a.token, { amount: '75.00' });
    const support = (await request(app).post('/api/support/login').send({ operator: 'Asha Ops', password: 'test-support-password-0123456789', totp: freshCode() })).body.token;

    // There is no PIN for support to set, and no enrollment or reset link to issue.
    const pin = await request(app).patch(`/api/support/partners/${p.a.userId}/pin`).set(authed(support)).send({ pin: '1234' });
    expect([pin.status, pin.body.code]).toEqual([410, 'SUPPORT_CREDENTIALS_RETIRED']);
    const link = await request(app).post(`/api/support/partners/${p.a.userId}/enrollment-link`).set(authed(support)).send({});
    expect([link.status, link.body.code]).toEqual([410, 'SUPPORT_CREDENTIALS_RETIRED']);
    expect(link.body.path).toBeUndefined();

    // The account's PIN is unchanged: its own PIN still signs in, support's guess does not.
    expect((await signIn(p.a)).status).toBe(200);
    expect((await signIn({ phone: p.a.phone, pin: '1234' })).status).toBe(401);
    // The account holder's own devices were never touched by any of this.
    expect((await request(app).get('/api/bootstrap').set(authed(p.a.token))).status).toBe(200);
  });
});

describe('H-1. a malformed request is a 400, and its body is never logged', () => {
  it('maps parser errors to client errors and logs nothing from the body', async () => {
    const lines: string[] = [];
    const original = { error: console.error, warn: console.warn, log: console.log };
    console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
    console.warn = console.error;
    console.log = console.error;
    try {
      const broken = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{"phone":"9876543210","pin":"482915"');
      expect(broken.status).toBe(400);
      expect(broken.body.code).toBe('INVALID_JSON');
      const huge = await request(app).post('/api/auth/login').set('Content-Type', 'application/json')
        .send(JSON.stringify({ phone: '9876543210', pin: '482915', pad: 'x'.repeat(2_000_000) }));
      expect(huge.status).toBe(413);
      expect(huge.body.code).toBe('PAYLOAD_TOO_LARGE');
    } finally {
      Object.assign(console, original);
    }
    const logged = lines.join('\n');
    expect(logged).not.toContain('482915');
    expect(logged).not.toContain('9876543210');
  });
});
