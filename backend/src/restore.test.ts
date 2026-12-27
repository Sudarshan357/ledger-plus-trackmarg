// O. Backup and restore cannot bypass financial controls.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import { verifyGroupIntegrity } from './services/integrity.js';
import { addEntryOk, app, authed, closeWithApproval, createPartnership, createSolo, key, purgeGroup } from './test/helpers.js';

const groups: string[] = [];
// Restore is switched off unless deliberately enabled (audit H-4/H-5). This suite enables it to
// prove the hardened logic; the first test proves the default.
beforeAll(() => {
  process.env.LEDGER_ENABLE_RESTORE = '1';
});
afterAll(async () => {
  delete process.env.LEDGER_ENABLE_RESTORE;
  for (const id of groups) await purgeGroup(id).catch(() => undefined);
  await prisma.$disconnect();
});

describe('O0. restore is off by default, and refuses what the audit broke it with', () => {
  it('is switched off unless deliberately enabled', async () => {
    const solo = await createSolo();
    groups.push(solo.groupId);
    delete process.env.LEDGER_ENABLE_RESTORE;
    try {
      const res = await restore(solo.a.token, { format: 'ledger-plus-backup', transactions: [{ id: 'z1' }] });
      expect(res.status).toBe(410);
      expect(res.body.code).toBe('RESTORE_DISABLED');
    } finally {
      process.env.LEDGER_ENABLE_RESTORE = '1';
    }
  });

  it('refuses a partnership\'s own backup restored into itself, instead of doubling its books (H-4)', async () => {
    const p = await createPartnership(['Self A', 'Self B']);
    groups.push(p.groupId);
    await addEntryOk(p.a.token, { amount: '1000.00' });
    await addEntryOk(p.b.token, { type: 'expense', amount: '200.00' });
    const profitBefore = (await request(app).get('/api/bootstrap').set(authed(p.a.token))).body.overview.totalProfit;
    const backup = (await request(app).get('/api/backup').set(authed(p.a.token))).body;

    const res = await restore(p.a.token, backup);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SAME_GROUP_RESTORE');
    // Even with the group stripped from the file, its native ids are recognised.
    const disguised = await restore(p.a.token, { ...backup, group: undefined });
    expect(disguised.status).toBe(200);
    expect(disguised.body.imported).toBe(0);
    expect((await request(app).get('/api/bootstrap').set(authed(p.a.token))).body.overview.totalProfit).toBe(profitBefore);
  });

  it('never restores a correction as plain entries, which inverted reversals (H-5)', async () => {
    const src = await createPartnership(['Src A', 'Src B']);
    groups.push(src.groupId);
    const original = await addEntryOk(src.a.token, { amount: '1000.00' });
    await closeWithApproval(src.a, src.b);
    const corr = await request(app).post(`/api/transactions/${original.id}/corrections`).set(authed(src.a.token)).set('Idempotency-Key', key())
      .send({ reason: 'was 900 really', replacement: { type: 'received', category: 'Sales', amount: '900.00', date: '2026-08-21' } });
    expect((await request(app).post(`/api/approvals/${corr.body.approvalId}/approve`).set(authed(src.b.token))).status).toBe(200);
    const backup = (await request(app).get('/api/backup').set(authed(src.a.token))).body;

    const target = await createPartnership(['Src A', 'Src B']);
    groups.push(target.groupId);
    const res = await restore(target.a.token, backup);
    expect(res.status).toBe(200);
    // The original, its reversal and its replacement are all refused and reported - nothing is
    // imported with a meaning it did not have. (Before: +2,900 imported where the truth was 900.)
    expect(res.body.imported).toBe(0);
    expect(res.body.rejected).toBe(3);
    expect((await request(app).get('/api/bootstrap').set(authed(target.a.token))).body.overview.totalReceived).toBe(0);
  });
});

const restore = (token: string, body: unknown, k = key()) =>
  request(app).post('/api/backup/restore').set(authed(token)).set('Idempotency-Key', k).send(body as object);

describe('O. restore', () => {
  it('imports a real backup into the open session only, leaving settled history and its digest untouched', async () => {
    const source = await createPartnership(['Source One', 'Source Two']);
    const target = await createPartnership(['Target One', 'Source Two']);
    groups.push(source.groupId, target.groupId);

    await addEntryOk(source.a.token, { amount: '1234.56', notes: 'from source' });
    await addEntryOk(source.b.token, { type: 'expense', amount: '0.07' });
    const backup = (await request(app).get('/api/backup').set(authed(source.a.token))).body;
    expect(backup.transactions.every((t: { amount: unknown }) => typeof t.amount === 'string')).toBe(true);

    await addEntryOk(target.a.token, { amount: '10.00' });
    const settled = (await closeWithApproval(target.a, target.b)).body.settlement;

    const res = await restore(target.a.token, backup);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ imported: 2, skipped: 0, rejected: 0 });

    const rows = await prisma.ledgerTransaction.findMany({ where: { groupId: target.groupId, sourceId: { not: null } } });
    const active = await prisma.ledgerSession.findFirst({ where: { groupId: target.groupId, status: 'active' } });
    expect(rows.every((r) => r.sessionId === active!.id)).toBe(true);
    expect(rows.every((r) => r.createdById === target.a.userId)).toBe(true);
    // Owners resolve by name within the target; never a foreign user id.
    const members = new Set([target.a.userId, target.b.userId]);
    expect(rows.every((r) => members.has(r.ownerId))).toBe(true);
    expect(rows.find((r) => r.notes === 'from source')?.amount.toFixed(2)).toBe('1234.56');

    const after = await prisma.ledgerSettlement.findUnique({ where: { id: settled.id } });
    expect(after?.transactionDigest).toBe(settled.transactionDigest);
    expect(await verifyGroupIntegrity(target.groupId)).toEqual([]);

    // Restoring the same file again, under a new key, is a no-op.
    const again = await restore(target.a.token, backup);
    expect(again.body).toMatchObject({ imported: 0, skipped: 2 });

    const audit = await prisma.ledgerAuditLog.findFirst({ where: { groupId: target.groupId, action: 'data.restored' } });
    expect((audit?.details as { imported: number }).imported).toBe(2);
  });

  it('rejects malformed entries instead of coercing them, and reports which', async () => {
    const solo = await createSolo();
    groups.push(solo.groupId);
    const res = await restore(solo.a.token, {
      format: 'ledger-plus-backup',
      transactions: [
        { id: 'ok-1', type: 'received', category: 'Sales', amount: '10.50', date: '2026-08-01' },
        { id: 'legacy-number', type: 'received', category: 'Sales', amount: 250.5, date: '2026-08-01' },
        { id: 'bad-precision', type: 'received', category: 'Sales', amount: '1.005', date: '2026-08-01' },
        { id: 'bad-float', type: 'received', category: 'Sales', amount: 1.005, date: '2026-08-01' },
        { id: 'bad-hex', type: 'received', category: 'Sales', amount: '0x10', date: '2026-08-01' },
        { id: 'bad-date', type: 'received', category: 'Sales', amount: '5.00', date: '2026-02-31' },
        { id: 'bad-category', type: 'received', category: 'Labour', amount: '5.00', date: '2026-08-01' },
        { id: 'bad-notes', type: 'received', category: 'Sales', amount: '5.00', date: '2026-08-01', notes: { x: 1 } },
        { id: 'ok-1', type: 'received', category: 'Sales', amount: '99.00', date: '2026-08-01' },
        { type: 'received', category: 'Sales', amount: '5.00', date: '2026-08-01' },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(2);
    expect(res.body.rejected).toBe(8);
    expect(res.body.rejectedIds).toEqual(
      expect.arrayContaining(['bad-precision', 'bad-float', 'bad-hex', 'bad-date', 'bad-category', 'bad-notes', 'ok-1 (duplicated in file)']),
    );
    const amounts = (await prisma.ledgerTransaction.findMany({ where: { groupId: solo.groupId } })).map((r) => r.amount.toFixed(2)).sort();
    expect(amounts).toEqual(['10.50', '250.50']);
  });

  it('refuses bad files outright and requires an idempotency key', async () => {
    const solo = await createSolo();
    groups.push(solo.groupId);
    expect((await restore(solo.a.token, { format: 'something-else', transactions: [] })).status).toBe(400);
    expect((await restore(solo.a.token, { format: 'ledger-plus-backup', transactions: [] })).status).toBe(400);
    const huge = { format: 'ledger-plus-backup', transactions: Array.from({ length: 5001 }, (_, i) => ({ id: `x${i}` })) };
    expect((await restore(solo.a.token, huge)).status).toBe(400);
    const noKey = await request(app).post('/api/backup/restore').set(authed(solo.a.token))
      .send({ format: 'ledger-plus-backup', transactions: [{ id: 'k1', type: 'received', category: 'Sales', amount: '1.00', date: '2026-08-01' }] });
    expect(noKey.status).toBe(428);
  });

  it('cannot race a close into an inconsistent settlement', async () => {
    const solo = await createSolo();
    groups.push(solo.groupId);
    for (let i = 0; i < 8; i++) {
      await addEntryOk(solo.a.token, { amount: '5.00' });
      const file = {
        format: 'ledger-plus-backup',
        transactions: Array.from({ length: 20 }, (_, j) => ({ id: `race-${i}-${j}`, type: 'expense', category: 'Other', amount: '1.25', date: '2026-08-02' })),
      };
      const [close, restored] = await Promise.all([
        request(app).post('/api/settlement/close').set(authed(solo.a.token)),
        restore(solo.a.token, file),
      ]);
      expect([201, 400]).toContain(close.status);
      expect(restored.status).toBe(200);
    }
    expect(await verifyGroupIntegrity(solo.groupId)).toEqual([]);
  });
});
