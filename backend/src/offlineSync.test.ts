// Partnership entries replayed from a device's offline outbox.
// The server never trusts what the device believed about the session.
import { afterAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import { verifyGroupIntegrity } from './services/integrity.js';
import { app, authed, closeWithApproval, createPartnership, createSolo, key, purgeGroup } from './test/helpers.js';

const groups: string[] = [];
afterAll(async () => {
  for (const g of groups) await purgeGroup(g).catch(() => undefined);
  await prisma.$disconnect();
});

const uuid = () => crypto.randomUUID();

interface Op {
  operationId: string;
  clientTransactionId: string;
  expectedSessionId: string;
}

/// What the web client's outbox sends for a queued partnership entry.
function syncEntry(token: string, op: Op, amount = '500.00') {
  return request(app)
    .post('/api/transactions')
    .set(authed(token))
    .set('Idempotency-Key', `op-${op.operationId}`)
    .set('X-Ledger-Source', 'offline-sync')
    .set('X-Ledger-Operation-Id', op.operationId)
    .send({ type: 'expense', category: 'Materials', amount, date: '2026-09-10', expectedSessionId: op.expectedSessionId, clientTransactionId: op.clientTransactionId });
}

const activeSessionId = async (groupId: string) =>
  (await prisma.ledgerSession.findFirstOrThrow({ where: { groupId, status: 'active' } })).id;

const newOp = (expectedSessionId: string): Op => ({ operationId: uuid(), clientTransactionId: uuid(), expectedSessionId });

describe('offline partnership sync', () => {
  it('refuses an entry saved for a session that closed while the device was offline', async () => {
    const p = await createPartnership();
    groups.push(p.groupId);
    const op = newOp(await activeSessionId(p.groupId));

    await request(app).post('/api/transactions').set(authed(p.b.token)).set('Idempotency-Key', key())
      .send({ type: 'received', category: 'Sales', amount: '100.00', date: '2026-09-10' });
    await closeWithApproval(p.b, p.a);

    const res = await syncEntry(p.a.token, op);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SESSION_CHANGED');
    expect(await prisma.ledgerTransaction.count({ where: { clientTransactionId: op.clientTransactionId } })).toBe(0);
    expect(await verifyGroupIntegrity(p.groupId)).toEqual([]);

    // Re-adding it to the current session is a new, deliberate operation.
    const again = await syncEntry(p.a.token, newOp(await activeSessionId(p.groupId)));
    expect(again.status).toBe(201);
  });

  it('replays an entry whose response was lost, even after the session closed, without duplicating it', async () => {
    const solo = await createSolo();
    groups.push(solo.groupId);
    const op = newOp(await activeSessionId(solo.groupId));
    const first = await syncEntry(solo.a.token, op);
    expect(first.status).toBe(201);

    expect((await request(app).post('/api/settlement/close').set(authed(solo.a.token))).status).toBe(201);

    const retry = await syncEntry(solo.a.token, op);
    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.transaction.id).toBe(first.body.transaction.id);
    expect(await prisma.ledgerTransaction.count({ where: { clientTransactionId: op.clientTransactionId } })).toBe(1);
  });

  it('refuses the same client entry replayed under a different key', async () => {
    const solo = await createSolo();
    groups.push(solo.groupId);
    const op = newOp(await activeSessionId(solo.groupId));
    expect((await syncEntry(solo.a.token, op)).status).toBe(201);
    const forged = await syncEntry(solo.a.token, { ...op, operationId: uuid() });
    expect(forged.status).toBe(409);
    expect(await prisma.ledgerTransaction.count({ where: { clientTransactionId: op.clientTransactionId } })).toBe(1);
  });

  it('records attribution but never the device\'s actor or clock', async () => {
    const p = await createPartnership();
    groups.push(p.groupId);
    const op = newOp(await activeSessionId(p.groupId));
    const res = await syncEntry(p.a.token, op).set('X-Client-Created-At', '2026-09-10T08:00:00Z');
    expect(res.status).toBe(201);
    const row = await prisma.ledgerTransaction.findUniqueOrThrow({ where: { id: res.body.transaction.id } });
    expect(row).toMatchObject({ source: 'offline-sync', operationId: op.operationId, createdById: p.a.userId });
    expect(Math.abs(row.createdAt.getTime() - Date.now())).toBeLessThan(60_000);
    const audit = await prisma.ledgerAuditLog.findFirstOrThrow({ where: { entityId: row.id, action: 'transaction.created' } });
    expect(audit).toMatchObject({ source: 'offline-sync', operationId: op.operationId, userId: p.a.userId });
    expect(audit.clientCreatedAt?.toISOString()).toBe('2026-09-10T08:00:00.000Z');
  });

  it('keeps the partnership edit window on server time after the trigger stamps receipt time', async () => {
    const p = await createPartnership();
    groups.push(p.groupId);
    const res = await syncEntry(p.a.token, newOp(await activeSessionId(p.groupId)));
    const edit = await request(app).patch(`/api/transactions/${res.body.transaction.id}`).set(authed(p.a.token)).send({ amount: '501.00' });
    expect(edit.status).toBe(200);
    expect(edit.body.applied).toBe(true);
  });

  it('stays consistent when many offline syncs race a close (solo, 20 rounds)', async () => {
    const solo = await createSolo();
    groups.push(solo.groupId);
    for (let i = 0; i < 20; i++) {
      const sessionId = await activeSessionId(solo.groupId);
      await syncEntry(solo.a.token, newOp(sessionId), '10.00');
      const [close, a, b] = await Promise.all([
        request(app).post('/api/settlement/close').set(authed(solo.a.token)),
        syncEntry(solo.a.token, newOp(sessionId), '1.01'),
        syncEntry(solo.a.token, newOp(sessionId), '2.02'),
      ]);
      expect([201, 400]).toContain(close.status);
      for (const r of [a, b]) expect([201, 409]).toContain(r.status);
      if (close.status === 201) {
        // Anything accepted is in the settlement of the session it named.
        const settled = await prisma.ledgerSettlement.findUniqueOrThrow({ where: { sessionId } });
        const ids = (settled.summary as { transactions: Array<{ id: string }> }).transactions.map((t) => t.id);
        for (const r of [a, b]) if (r.status === 201) expect(ids).toContain(r.body.transaction.id);
      }
    }
    expect(await verifyGroupIntegrity(solo.groupId)).toEqual([]);
  });

  it('phrases the partnership verdict for each partner from the server settlement', async () => {
    const p = await createPartnership(['Asha Rao', 'Rahul Nair']);
    groups.push(p.groupId);
    await request(app).post('/api/transactions').set(authed(p.a.token)).set('Idempotency-Key', key())
      .send({ type: 'received', category: 'Sales', amount: '2500.00', date: '2026-09-10' });
    const forA = (await request(app).get('/api/bootstrap').set(authed(p.a.token))).body.overview.verdict;
    const forB = (await request(app).get('/api/transactions/overview').set(authed(p.b.token))).body.verdict;
    expect(forA).toMatchObject({ status: 'payment_due', amountExact: '1250.00', summary: 'You pay Rahul Nair ₹1,250' });
    expect(forB.summary).toBe('Asha Rao pays you ₹1,250');
  });
});
