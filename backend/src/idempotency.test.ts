// F. Idempotency: same key + same request = one financial effect and the original response;
// same key + different request = refused.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import { addEntry, addEntryOk, app, authed, closeWithApproval, createPartnership, key, purgeGroup, type Partnership } from './test/helpers.js';

let p: Partnership;
const count = (notes: string) => prisma.ledgerTransaction.count({ where: { groupId: p.groupId, notes } });

beforeAll(async () => {
  p = await createPartnership();
});

afterAll(async () => {
  await purgeGroup(p.groupId).catch(() => undefined);
  await prisma.$disconnect();
});

describe('F. idempotent transaction creation', () => {
  it('1. a normal request creates the entry and stores its response', async () => {
    const k = key();
    const res = await addEntry(p.a.token, { amount: '500.00', notes: 'case-1' }, k);
    expect(res.status).toBe(201);
    expect(res.headers['idempotent-replayed']).toBeUndefined();
    const stored = await prisma.ledgerIdempotencyKey.findFirst({ where: { groupId: p.groupId, actorId: p.a.userId, key: k } });
    expect(stored?.responseStatus).toBe(201);
    expect(stored?.operation).toBe('transactions.create');
  });

  it('2. an immediate duplicate returns the original result and creates nothing', async () => {
    const k = key();
    const first = await addEntry(p.a.token, { amount: '500.00', notes: 'case-2' }, k);
    const second = await addEntry(p.a.token, { amount: '500.00', notes: 'case-2' }, k);
    expect(second.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    expect(await count('case-2')).toBe(1);
  });

  it('3. concurrent duplicates produce one entry', async () => {
    const k = key();
    const all = await Promise.all(Array.from({ length: 10 }, () => addEntry(p.a.token, { amount: '500.00', notes: 'case-3' }, k)));
    expect(new Set(all.map((r) => r.body.transaction.id)).size).toBe(1);
    expect(await count('case-3')).toBe(1);
  });

  it('4. a retry long after the original (client timed out, server had committed) replays', async () => {
    const k = key();
    const first = await addEntry(p.a.token, { amount: '500.00', notes: 'case-4' }, k);
    // Other activity happens in between; the session version moves on.
    await addEntryOk(p.b.token, { type: 'expense', amount: '1.00' });
    await new Promise((r) => setTimeout(r, 1500));
    const retry = await addEntry(p.a.token, { amount: '500.00', notes: 'case-4' }, k);
    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.transaction.id).toBe(first.body.transaction.id);
    expect(await count('case-4')).toBe(1);
  });

  it('5. the same key with a changed payload is refused (500 then 700)', async () => {
    const k = key();
    expect((await addEntry(p.a.token, { amount: '500.00', notes: 'case-5' }, k)).status).toBe(201);
    const changed = await addEntry(p.a.token, { amount: '700.00', notes: 'case-5' }, k);
    expect(changed.status).toBe(422);
    expect(changed.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await count('case-5')).toBe(1);
    const row = await prisma.ledgerTransaction.findFirst({ where: { groupId: p.groupId, notes: 'case-5' } });
    expect(row?.amount.toFixed(2)).toBe('500.00');
  });

  it('6. a different key with the same payload is a different operation', async () => {
    await addEntry(p.a.token, { amount: '500.00', notes: 'case-6' }, key());
    await addEntry(p.a.token, { amount: '500.00', notes: 'case-6' }, key());
    expect(await count('case-6')).toBe(2);
  });

  it('requires a well-formed key on creates', async () => {
    const missing = await request(app).post('/api/transactions').set(authed(p.a.token))
      .send({ type: 'received', category: 'Sales', amount: '1.00', date: '2026-08-21' });
    expect(missing.status).toBe(428);
    expect(missing.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const bad = await addEntry(p.a.token, {}, 'short');
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('IDEMPOTENCY_KEY_INVALID');
  });

  it('scopes keys to the partner: the other partner reusing a key neither replays nor leaks the response', async () => {
    const k = key();
    const mine = await addEntry(p.a.token, { amount: '500.00', notes: 'case-scope' }, k);
    const theirs = await addEntry(p.b.token, { amount: '500.00', notes: 'case-scope' }, k);
    expect(theirs.status).toBe(201);
    expect(theirs.headers['idempotent-replayed']).toBeUndefined();
    expect(theirs.body.transaction.id).not.toBe(mine.body.transaction.id);
    expect(await count('case-scope')).toBe(2);
  });

  it('refuses a key reused for a different operation', async () => {
    const k = key();
    expect((await addEntry(p.a.token, { notes: 'case-op' }, k)).status).toBe(201);
    // Any other keyed operation by the same partner. (This used restore, which is switched off
    // until it is redesigned - audit H-4/H-5.)
    const other = await request(app).post('/api/individual/records').set(authed(p.a.token)).set('Idempotency-Key', k)
      .send({ displayName: 'Key reuse' });
    expect(other.status).toBe(422);
    expect(other.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('does not burn a key on a failed request: nothing committed, so a corrected retry proceeds', async () => {
    const k = key();
    const failed = await addEntry(p.a.token, { amount: '500.00', date: '2026-02-31', notes: 'case-fail' }, k);
    expect(failed.status).toBe(400);
    expect(await prisma.ledgerIdempotencyKey.count({ where: { key: k } })).toBe(0);
    const ok = await addEntry(p.a.token, { amount: '500.00', date: '2026-02-28', notes: 'case-fail' }, k);
    expect(ok.status).toBe(201);
    expect(await count('case-fail')).toBe(1);
  });
});

describe('F. idempotency on other financial mutations', () => {
  it('replays an approval decision instead of reporting a conflict', async () => {
    const q = await createPartnership();
    try {
      await addEntryOk(q.a.token);
      const req = await request(app).post('/api/approvals/close-session').set(authed(q.a.token));
      const k = key();
      const first = await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(q.b.token)).set('Idempotency-Key', k);
      const retry = await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(q.b.token)).set('Idempotency-Key', k);
      expect(first.status).toBe(200);
      expect(retry.status).toBe(200);
      expect(retry.headers['idempotent-replayed']).toBe('true');
      expect(retry.body.settlement.id).toBe(first.body.settlement.id);
      expect(await prisma.ledgerSettlement.count({ where: { groupId: q.groupId } })).toBe(1);
    } finally {
      await purgeGroup(q.groupId).catch(() => undefined);
    }
  });

  it('requires a key on corrections and amendments, and replays them', async () => {
    const q = await createPartnership();
    try {
      const t = await addEntryOk(q.a.token, { amount: '80.00' });
      const settled = await closeWithApproval(q.a, q.b);

      const noKey = await request(app).post(`/api/transactions/${t.id}/corrections`).set(authed(q.a.token)).send({ reason: 'wrong amount' });
      expect(noKey.status).toBe(428);

      const k = key();
      const body = { settlementId: settled.body.settlement.id, type: 'expense', category: 'Labour', amount: '5.00', date: '2026-08-21' };
      const first = await request(app).post('/api/approvals/amend-settlement').set(authed(q.a.token)).set('Idempotency-Key', k).send(body);
      const again = await request(app).post('/api/approvals/amend-settlement').set(authed(q.a.token)).set('Idempotency-Key', k).send(body);
      expect(first.status).toBe(202);
      expect(again.status).toBe(202);
      expect(again.body.approvalId).toBe(first.body.approvalId);
      expect(await prisma.ledgerApproval.count({ where: { groupId: q.groupId, kind: 'amend_settlement' } })).toBe(1);
    } finally {
      await purgeGroup(q.groupId).catch(() => undefined);
    }
  });
});
