// E. Transaction/session-close concurrency, G. concurrent duplicate requests.
//
// Real parallel HTTP requests against real PostgreSQL through a real connection pool. The
// forced-interleaving proofs live in db/triggers.test.ts; these storms show the application
// paths hold the same guarantees when the ordering is left to chance, many times over.
import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import { verifyGroupIntegrity } from './services/integrity.js';
import {
  addEntry,
  addEntryOk,
  app,
  authed,
  createPartnership,
  createSolo,
  key,
  purgeGroup,
} from './test/helpers.js';

const groups: string[] = [];

afterAll(async () => {
  for (const id of groups) await purgeGroup(id).catch(() => undefined);
  await prisma.$disconnect();
});

/// Every committed entry is either in the open session, or in a closed session whose settlement
/// snapshot lists it. Never a third state.
async function assertNoOrphanedEntries(groupId: string): Promise<void> {
  const settlements = await prisma.ledgerSettlement.findMany({ where: { groupId } });
  const settledIds = new Map(
    settlements.map((s) => [s.sessionId, new Set((s.summary as { transactions: Array<{ id: string }> }).transactions.map((t) => t.id))]),
  );
  const sessions = new Map((await prisma.ledgerSession.findMany({ where: { groupId } })).map((s) => [s.id, s]));
  const live = await prisma.ledgerTransaction.findMany({ where: { groupId, deletedAt: null } });
  for (const row of live) {
    const session = sessions.get(row.sessionId)!;
    if (session.status === 'closed') {
      expect(settledIds.get(session.id)?.has(row.id), `entry ${row.id} in closed session #${session.seq} missing from its settlement`).toBe(true);
    }
  }
}

describe('E. create vs close', () => {
  it('never commits an entry into a closed session outside its settlement (solo, 40 races)', async () => {
    const solo = await createSolo();
    groups.push(solo.groupId);
    const statuses = { close: new Map<number, number>(), create: new Map<number, number>() };
    const created: string[] = [];

    for (let i = 0; i < 40; i++) {
      await addEntryOk(solo.a.token, { amount: '10.00' });
      const [close, c1, c2] = await Promise.all([
        request(app).post('/api/settlement/close').set(authed(solo.a.token)),
        addEntry(solo.a.token, { amount: '1.01' }),
        addEntry(solo.a.token, { type: 'expense', amount: '0.99' }),
      ]);
      statuses.close.set(close.status, (statuses.close.get(close.status) ?? 0) + 1);
      for (const c of [c1, c2]) {
        statuses.create.set(c.status, (statuses.create.get(c.status) ?? 0) + 1);
        if (c.status === 201) created.push(c.body.transaction.id);
      }
    }

    // Deterministic outcomes only: no 500s, no deadlock/timeout 503s.
    expect([...statuses.close.keys()].every((s) => s === 201 || s === 400)).toBe(true);
    expect([...statuses.create.keys()]).toEqual([201]);
    expect(await prisma.ledgerTransaction.count({ where: { id: { in: created } } })).toBe(created.length);

    await assertNoOrphanedEntries(solo.groupId);
    expect(await verifyGroupIntegrity(solo.groupId)).toEqual([]);
    expect(statuses.close.get(201)).toBeGreaterThan(0);
  });

  it('keeps every approved close consistent while the other partner keeps writing (20 races)', async () => {
    const p = await createPartnership();
    groups.push(p.groupId);
    const outcomes = new Map<number, number>();

    for (let i = 0; i < 20; i++) {
      await addEntryOk(p.a.token, { amount: '25.00' });
      const req = await request(app).post('/api/approvals/close-session').set(authed(p.a.token));
      expect(req.status).toBe(202);
      const [approve, write] = await Promise.all([
        request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.b.token)),
        addEntry(p.a.token, { type: 'expense', amount: '3.33' }),
      ]);
      expect(write.status).toBe(201);
      expect([200, 409]).toContain(approve.status);
      if (approve.status === 409) expect(approve.body.code).toBe('APPROVAL_STALE');
      outcomes.set(approve.status, (outcomes.get(approve.status) ?? 0) + 1);
      // A stale request is superseded, never left blocking the queue.
      expect((await prisma.ledgerApproval.findUnique({ where: { id: req.body.approvalId } }))?.status).toMatch(/approved|superseded/);
    }

    await assertNoOrphanedEntries(p.groupId);
    expect(await verifyGroupIntegrity(p.groupId)).toEqual([]);
    // Every approved settlement froze exactly the state its request described.
    const approved = await prisma.ledgerApproval.findMany({ where: { groupId: p.groupId, kind: 'close_session', status: 'approved' } });
    for (const approval of approved) {
      const settlement = await prisma.ledgerSettlement.findUnique({ where: { sessionId: approval.sessionId! } });
      expect(settlement?.transactionDigest).toBe(approval.boundDigest);
    }
  });

  it('refuses edits and deletes that lose a race to a close, deterministically (solo, 25 races)', async () => {
    const solo = await createSolo();
    groups.push(solo.groupId);
    for (let i = 0; i < 25; i++) {
      const t = await addEntryOk(solo.a.token, { amount: '40.00' });
      const u = await addEntryOk(solo.a.token, { amount: '41.00' });
      const [close, patch, del] = await Promise.all([
        request(app).post('/api/settlement/close').set(authed(solo.a.token)),
        request(app).patch(`/api/transactions/${t.id}`).set(authed(solo.a.token)).send({ amount: '99.99' }),
        request(app).delete(`/api/transactions/${u.id}`).set(authed(solo.a.token)),
      ]);
      expect(close.status).toBe(201);
      expect([200, 423]).toContain(patch.status);
      expect([200, 423]).toContain(del.status);
    }
    expect(await verifyGroupIntegrity(solo.groupId)).toEqual([]);
  });
});

describe('G. concurrent duplicate requests', () => {
  it('turns 25 simultaneous retries of one create into exactly one entry', async () => {
    const solo = await createSolo();
    groups.push(solo.groupId);
    const idempotencyKey = key();
    const responses = await Promise.all(
      Array.from({ length: 25 }, () => addEntry(solo.a.token, { amount: '500.00', notes: 'retry storm' }, idempotencyKey)),
    );
    expect(responses.map((r) => r.status)).toEqual(Array(25).fill(201));
    const ids = new Set(responses.map((r) => r.body.transaction.id));
    expect(ids.size).toBe(1);
    expect(responses.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(24);
    expect(await prisma.ledgerTransaction.count({ where: { groupId: solo.groupId, notes: 'retry storm' } })).toBe(1);
    expect(await prisma.ledgerAuditLog.count({ where: { groupId: solo.groupId, action: 'transaction.created', entityId: [...ids][0] } })).toBe(1);
  });

  it('lets exactly one of two simultaneous approvals apply', async () => {
    const p = await createPartnership();
    groups.push(p.groupId);
    await addEntryOk(p.a.token);
    const req = await request(app).post('/api/approvals/close-session').set(authed(p.a.token));
    const results = await Promise.all([
      request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.b.token)),
      request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.b.token)),
      request(app).post(`/api/approvals/${req.body.approvalId}/reject`).set(authed(p.b.token)),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(2);
    expect(await prisma.ledgerSettlement.count({ where: { groupId: p.groupId } })).toBeLessThanOrEqual(1);
    expect(await verifyGroupIntegrity(p.groupId)).toEqual([]);
  });

  it('lets only one of two simultaneous approval requests exist', async () => {
    const p = await createPartnership();
    groups.push(p.groupId);
    await addEntryOk(p.a.token);
    const [one, two] = await Promise.all([
      request(app).post('/api/approvals/close-session').set(authed(p.a.token)),
      request(app).post('/api/approvals/close-session').set(authed(p.b.token)),
    ]);
    expect([one.status, two.status].sort()).toEqual([202, 409]);
    expect(await prisma.ledgerApproval.count({ where: { groupId: p.groupId, status: 'pending' } })).toBe(1);
  });

  it('applies a double-tapped correction once', async () => {
    const solo = await createSolo();
    groups.push(solo.groupId);
    const t = await addEntryOk(solo.a.token, { amount: '70.00' });
    expect((await request(app).post('/api/settlement/close').set(authed(solo.a.token))).status).toBe(201);
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app).post(`/api/transactions/${t.id}/corrections`).set(authed(solo.a.token)).set('Idempotency-Key', key()).send({ reason: 'double tap' }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);
    expect(await prisma.ledgerTransaction.count({ where: { reversalOfId: t.id } })).toBe(1);
  });
});
