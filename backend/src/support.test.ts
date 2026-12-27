// Support console: a separate privileged boundary with MFA, operator attribution, an append-only
// access log, password-bound tokens and read-only impersonation.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import { config } from './env.js';
import { totpAt } from './services/supportTokens.js';
import { addEntryOk, app, authed, createPartnership, key, purgeGroup, type Partnership } from './test/helpers.js';

const PASSWORD = 'test-support-password-0123456789';
let p: Partnership;
const usedSteps = new Set<number>();

/// A never-used TOTP code. The server refuses to accept a step twice and accepts the previous,
/// current and next 30-second step, so this hands out an unused step from that window.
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

async function login(operator = 'Ravi Support'): Promise<string> {
  const res = await request(app).post('/api/support/login').send({ operator, password: PASSWORD, totp: freshCode() });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

beforeAll(async () => {
  p = await createPartnership(['Client One', 'Client Two']);
  await addEntryOk(p.a.token, { amount: '100.00' });
});

afterAll(async () => {
  await purgeGroup(p.groupId).catch(() => undefined);
  await prisma.$disconnect();
});

describe('support login', () => {
  it('requires operator, password AND a valid TOTP code, and logs every attempt', async () => {
    const before = await prisma.supportAccessLog.count({ where: { action: 'login', outcome: 'denied' } });
    const current = totpAt(config.supportTotpSecret, Math.floor(Date.now() / 30_000));
    const attempts = [
      { operator: 'Ravi Support', password: PASSWORD },
      { operator: 'Ravi Support', password: PASSWORD, totp: '000000' },
      { operator: 'Ravi Support', password: 'wrong-password-wrong-password', totp: current },
      { operator: '', password: PASSWORD, totp: current },
      { operator: "x'; DROP TABLE", password: PASSWORD, totp: current },
    ];
    for (const body of attempts) {
      const res = await request(app).post('/api/support/login').send(body);
      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Incorrect operator, password or code');
    }
    expect(await prisma.supportAccessLog.count({ where: { action: 'login', outcome: 'denied' } })).toBe(before + attempts.length);
  });

  it('refuses to replay a TOTP code that was already accepted', async () => {
    const code = freshCode();
    expect((await request(app).post('/api/support/login').send({ operator: 'Ravi Support', password: PASSWORD, totp: code })).status).toBe(200);
    expect((await request(app).post('/api/support/login').send({ operator: 'Ravi Support', password: PASSWORD, totp: code })).status).toBe(401);
  });

  it('refuses partner tokens and invalidates support tokens when the password rotates', async () => {
    const token = await login();
    expect((await request(app).get('/api/support/partnerships').set(authed(token))).status).toBe(200);
    expect((await request(app).get('/api/support/partnerships').set(authed(p.a.token))).status).toBe(401);
    expect((await request(app).get('/api/support/partnerships')).status).toBe(401);

    const original = config.supportPassword;
    try {
      config.supportPassword = 'a-rotated-support-password-98765';
      expect((await request(app).get('/api/support/partnerships').set(authed(token))).status).toBe(401);
    } finally {
      config.supportPassword = original;
    }
  });
});

describe('support impersonation is read-only and attributed', () => {
  let supportToken = '';
  let asPartner = '';

  beforeAll(async () => {
    supportToken = await login('Meera Ops');
  });

  it('requires a reason', async () => {
    const res = await request(app).post('/api/support/impersonate').set(authed(supportToken)).send({ userId: p.a.userId });
    expect(res.status).toBe(400);
  });

  it('issues a short, read-only session that can view but never write', async () => {
    const res = await request(app).post('/api/support/impersonate').set(authed(supportToken))
      .send({ userId: p.a.userId, reason: 'Ticket 4411: balance looks wrong' });
    expect(res.status).toBe(200);
    expect(res.body.readOnly).toBe(true);
    asPartner = res.body.token;

    const session = await prisma.session.findFirst({ where: { userId: p.a.userId }, orderBy: { createdAt: 'desc' }, include: { impersonation: true } });
    expect(session?.impersonation?.operator).toBe('Meera Ops');
    expect(session!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(30 * 60 * 1000);

    expect((await request(app).get('/api/bootstrap').set(authed(asPartner))).status).toBe(200);
    expect((await request(app).post('/api/events/ticket').set(authed(asPartner))).status).toBe(200);

    const before = await prisma.ledgerTransaction.count({ where: { groupId: p.groupId } });
    const writes = await Promise.all([
      request(app).post('/api/transactions').set(authed(asPartner)).set('Idempotency-Key', key())
        .send({ type: 'received', category: 'Sales', amount: '1.00', date: '2026-08-21' }),
      request(app).post('/api/approvals/close-session').set(authed(asPartner)),
      request(app).post('/api/backup/restore').set(authed(asPartner)).set('Idempotency-Key', key()).send({ format: 'ledger-plus-backup', transactions: [] }),
      request(app).post('/api/account/change-pin').set(authed(asPartner)).send({ currentPin: '4821', newPin: '1111', confirmPin: '1111' }),
    ]);
    for (const w of writes) {
      expect(w.status).toBe(403);
      // Backup is refused one step earlier, as private data (below); every other write as read-only.
      expect(['IMPERSONATION_READ_ONLY', 'IMPERSONATION_PRIVATE_DATA']).toContain(w.body.code);
    }
    expect(await prisma.ledgerTransaction.count({ where: { groupId: p.groupId } })).toBe(before);

    // Private records about third parties, and bulk copies of the books, are not support's to read
    // (audit H-7). Neither is the PIN check behind "unlock" (audit F-14).
    for (const path of ['/api/individual/records', '/api/individual/summary', '/api/export', '/api/backup']) {
      const read = await request(app).get(path).set(authed(asPartner));
      expect(read.status, path).toBe(403);
      expect(read.body.code, path).toBe('IMPERSONATION_PRIVATE_DATA');
    }
    const unlock = await request(app).post('/api/account/unlock').set(authed(asPartner)).send({ pin: '4821' });
    expect(unlock.status).toBe(403);
    // Every impersonated request is on the record - the reads as well as the refusals.
    const logged = await prisma.supportAccessLog.findMany({ where: { operator: 'Meera Ops', action: 'impersonated.request', targetUserId: p.a.userId } });
    expect(logged.some((row) => (row.details as { path: string }).path === '/bootstrap' && row.outcome === 'success')).toBe(true);
    expect(logged.some((row) => (row.details as { path: string }).path === '/individual/records' && row.outcome === 'denied')).toBe(true);

    const audit = await prisma.ledgerAuditLog.findFirst({ where: { groupId: p.groupId, action: 'support.impersonate' }, orderBy: { createdAt: 'desc' } });
    expect(audit?.actorType).toBe('support');
    expect((audit?.details as { operator: string; reason: string }).operator).toBe('Meera Ops');
    expect((audit?.details as { reason: string }).reason).toBe('Ticket 4411: balance looks wrong');
    expect(await prisma.supportAccessLog.count({ where: { operator: 'Meera Ops', action: 'impersonate', targetUserId: p.a.userId } })).toBe(1);

    expect((await request(app).post('/api/account/logout').set(authed(asPartner))).status).toBe(200);
  });

  it('attributes freezes and reads to the operator, and freezing holds against the API', async () => {
    const freeze = await request(app).patch(`/api/support/partnerships/${p.groupId}/frozen`).set(authed(supportToken)).send({ frozen: true });
    expect(freeze.status).toBe(200);
    expect((await request(app).get('/api/bootstrap').set(authed(p.a.token))).status).toBe(423);
    expect((await request(app).patch(`/api/support/partnerships/${p.groupId}/frozen`).set(authed(supportToken)).send({ frozen: false })).status).toBe(200);
    expect((await request(app).get('/api/bootstrap').set(authed(p.a.token))).status).toBe(200);

    await request(app).get(`/api/support/partnerships/${p.groupId}/audit`).set(authed(supportToken));
    expect(await prisma.supportAccessLog.count({ where: { operator: 'Meera Ops', action: 'partnership.audit_read' } })).toBe(1);
    const frozen = await prisma.ledgerAuditLog.findFirst({ where: { groupId: p.groupId, action: 'support.frozen' } });
    expect(frozen?.userName).toBe('Support: Meera Ops');

    // The access log is append-only for the application.
    const row = await prisma.supportAccessLog.findFirst({ where: { operator: 'Meera Ops' } });
    await expect(prisma.supportAccessLog.update({ where: { id: row!.id }, data: { operator: 'someone else' } })).rejects.toThrow();
  });
});
