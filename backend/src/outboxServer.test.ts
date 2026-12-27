// The real client outbox and sync engine against the real API and PostgreSQL.
// No mocks between the queue and the database: this is the whole offline path.
import 'fake-indexeddb/auto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import { verifyGroupIntegrity } from './services/integrity.js';
import { app, authed, closeWithApproval, createPartnership, createSolo, key, purgeGroup, signIn } from './test/helpers.js';
import { closeOfflineDb, idb, seal, STORES, withStore } from '../../src/lib/offlineDb';
import { enqueue, getOp, listOps, newOperationId, type OutboxOp } from '../../src/lib/outbox';
import { createSyncEngine, type Transport } from '../../src/lib/syncEngine';
import { outstandingOf, type IndividualEntryKind } from './domain/ledgerDomain.js';

const groups: string[] = [];

afterAll(async () => {
  for (const g of groups) await purgeGroup(g).catch(() => undefined);
  await prisma.$disconnect();
});

beforeEach(async () => {
  await closeOfflineDb();
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase('ledgerplus-offline');
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
});

/// The same headers the app sends (see src/lib/offlineSync.ts).
function httpTransport(getToken: () => string): Transport {
  return async (op: OutboxOp) => {
    const res = await request(app)
      .post(`/api${op.path}`)
      .set(authed(getToken()))
      .set('Idempotency-Key', op.idempotencyKey)
      .set('X-Ledger-Operation-Id', op.id)
      .set('X-Ledger-Source', op.savedOffline ? 'offline-sync' : 'online')
      .set('X-Client-Created-At', new Date(op.createdAt).toISOString())
      .send(op.body);
    return { status: res.status, body: res.body, code: res.body?.code, message: res.body?.message };
  };
}

/// Delivers every request, but loses the response of the first attempt of each operation.
function losingFirstResponse(inner: Transport): Transport {
  const lost = new Set<string>();
  return async (op) => {
    const result = await inner(op);
    if (!lost.has(op.id)) {
      lost.add(op.id);
      return { status: 0, body: null };
    }
    return result;
  };
}

function engineFor(userId: string, transport: Transport) {
  return createSyncEngine({ getUserId: () => userId, transport });
}

async function drainUntilSettled(userId: string, transport: Transport, rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    const ops = await listOps(userId);
    if (ops.every((o) => o.status === 'synced' || o.status === 'failed' || o.status === 'conflict')) return;
    await engineFor(userId, transport).drain();
  }
}

describe('individual record created and used entirely offline', () => {
  it('1/3/12/14/16/17/20/22/35-37: syncs a new person and four entries exactly once through restarts and lost responses', async () => {
    const owner = await createSolo('Offline Owner');
    groups.push(owner.groupId);
    const personId = newOperationId();

    const person = await enqueue({
      id: personId,
      userId: owner.a.userId,
      kind: 'individual.record.create',
      path: '/individual/records',
      body: { id: personId, displayName: 'Rahul' },
      display: { displayName: 'Rahul' },
      savedOffline: true,
    });
    const entries: Array<[IndividualEntryKind, string]> = [
      ['expense', '100.00'],
      ['expense', '200.00'],
      ['payment_received', '150.00'],
      ['incoming', '300.00'],
    ];
    for (const [kind, amount] of entries) {
      const id = newOperationId();
      await enqueue({
        id,
        userId: owner.a.userId,
        kind: 'individual.entry.create',
        path: `/individual/records/${personId}/entries`,
        // A record created on this device: its session is stamped 'initial' (see SyncContext).
        body: { id, kind, amount, date: '2026-09-10', expectedSessionId: 'initial' },
        display: { personId, kind, amount },
        dependsOn: person.id,
        savedOffline: true,
      });
    }

    // What the device shows while offline, from the shared formula.
    const provisional = outstandingOf(entries.map(([kind, amount]) => ({ kind, amount })));
    expect(provisional).toBe(-15_000n);

    await closeOfflineDb(); // app killed before any sync
    const transport = losingFirstResponse(httpTransport(() => owner.a.token));
    await drainUntilSettled(owner.a.userId, transport);
    await closeOfflineDb(); // and killed again
    await drainUntilSettled(owner.a.userId, transport);

    const ops = await listOps(owner.a.userId);
    expect(ops.every((o) => o.status === 'synced')).toBe(true);
    expect(await prisma.ledgerPerson.count({ where: { ownerUserId: owner.a.userId } })).toBe(1);
    expect(await prisma.individualEntry.count({ where: { ownerUserId: owner.a.userId } })).toBe(4);
    expect(await prisma.individualEntry.count({ where: { ownerUserId: owner.a.userId, source: 'offline-sync' } })).toBe(4);

    const record = (await request(app).get(`/api/individual/records/${personId}`).set(authed(owner.a.token))).body.record;
    expect(record.outstanding).toBe('-150.00');
    expect(record.verdict.summary).toBe('You owe Rahul ₹150');
  });

  it('marks an entry for a record archived meanwhile as a conflict, recording nothing', async () => {
    const owner = await createSolo();
    groups.push(owner.groupId);
    const created = await request(app).post('/api/individual/records').set(authed(owner.a.token)).set('Idempotency-Key', key()).send({ displayName: 'Soon archived' });
    const personId = created.body.record.id;
    const op = await enqueue({
      userId: owner.a.userId,
      kind: 'individual.entry.create',
      path: `/individual/records/${personId}/entries`,
      body: { kind: 'expense', amount: '10.00', date: '2026-09-10', expectedSessionId: created.body.record.session.id },
      display: {},
      savedOffline: true,
    });
    await request(app).post(`/api/individual/records/${personId}/archive`).set(authed(owner.a.token));
    await engineFor(owner.a.userId, httpTransport(() => owner.a.token)).drain();
    expect(await getOp(op.id)).toMatchObject({ status: 'conflict', lastErrorCode: 'PERSON_ARCHIVED' });
    expect(await prisma.individualEntry.count({ where: { ownerUserId: owner.a.userId } })).toBe(0);
  });
});

describe('partnership entries from the outbox', () => {
  function partnershipOp(userId: string, expectedSessionId: string, amount = '500.00') {
    const id = newOperationId();
    return enqueue({
      id,
      userId,
      kind: 'partnership.entry.create',
      path: '/transactions',
      body: { type: 'expense', category: 'Materials', amount, date: '2026-09-10', expectedSessionId, clientTransactionId: id },
      display: { amount },
      savedOffline: true,
    });
  }

  it('2/23/33/36: refuses an entry whose session was closed elsewhere while offline', async () => {
    const p = await createPartnership();
    groups.push(p.groupId);
    const session = await prisma.ledgerSession.findFirstOrThrow({ where: { groupId: p.groupId, status: 'active' } });
    const op = await partnershipOp(p.a.userId, session.id);

    await request(app).post('/api/transactions').set(authed(p.b.token)).set('Idempotency-Key', key())
      .send({ type: 'received', category: 'Sales', amount: '100.00', date: '2026-09-10' });
    await closeWithApproval(p.b, p.a);

    await closeOfflineDb();
    await engineFor(p.a.userId, httpTransport(() => p.a.token)).drain();
    expect(await getOp(op.id)).toMatchObject({ status: 'conflict', lastErrorCode: 'SESSION_CHANGED' });
    expect(await prisma.ledgerTransaction.count({ where: { clientTransactionId: op.id } })).toBe(0);
    expect(await verifyGroupIntegrity(p.groupId)).toEqual([]);
  });

  it('11/32: pauses on an expired session, then syncs once after signing in again', async () => {
    const p = await createPartnership();
    groups.push(p.groupId);
    const session = await prisma.ledgerSession.findFirstOrThrow({ where: { groupId: p.groupId, status: 'active' } });
    const op = await partnershipOp(p.a.userId, session.id);

    let token = p.a.token;
    await request(app).post('/api/account/logout').set(authed(token));
    let prompted = 0;
    const engine = createSyncEngine({ getUserId: () => p.a.userId, transport: httpTransport(() => token), onAuthRequired: () => (prompted += 1) });
    expect((await engine.drain()).stoppedBecause).toBe('auth');
    expect(prompted).toBe(1);
    expect((await getOp(op.id))!.status).toBe('pending');

    token = (await signIn(p.a)).body.token;
    await engine.drain();
    expect((await getOp(op.id))!.status).toBe('synced');
    expect(await prisma.ledgerTransaction.count({ where: { clientTransactionId: op.id } })).toBe(1);
  });

  it('13/25: two sync workers with no shared lock still produce one entry per operation', async () => {
    const p = await createPartnership();
    groups.push(p.groupId);
    const session = await prisma.ledgerSession.findFirstOrThrow({ where: { groupId: p.groupId, status: 'active' } });
    const ops = [await partnershipOp(p.a.userId, session.id, '1.00'), await partnershipOp(p.a.userId, session.id, '2.00'), await partnershipOp(p.a.userId, session.id, '3.00')];
    const transport = httpTransport(() => p.a.token);
    await Promise.all([engineFor(p.a.userId, transport).drain(), engineFor(p.a.userId, transport).drain(), engineFor(p.a.userId, transport).drain()]);
    await drainUntilSettled(p.a.userId, transport);
    for (const op of ops) expect(await prisma.ledgerTransaction.count({ where: { clientTransactionId: op.id } })).toBe(1);
  });

  it('24/26/27: another device\'s writes merge; a pending close approval becomes stale; a payment approval is unaffected', async () => {
    const p = await createPartnership();
    groups.push(p.groupId);
    await request(app).post('/api/transactions').set(authed(p.a.token)).set('Idempotency-Key', key())
      .send({ type: 'received', category: 'Sales', amount: '1000.00', date: '2026-09-10' });
    const settled = await closeWithApproval(p.a, p.b);

    const session = await prisma.ledgerSession.findFirstOrThrow({ where: { groupId: p.groupId, status: 'active' } });
    await request(app).post('/api/transactions').set(authed(p.b.token)).set('Idempotency-Key', key())
      .send({ type: 'received', category: 'Sales', amount: '300.00', date: '2026-09-10' });
    const closeRequest = await request(app).post('/api/approvals/close-session').set(authed(p.b.token));
    expect(closeRequest.status).toBe(202);

    const op = await partnershipOp(p.a.userId, session.id, '50.00');
    await engineFor(p.a.userId, httpTransport(() => p.a.token)).drain();
    expect((await getOp(op.id))!.status).toBe('synced');
    // Both devices' entries exist; neither replaced the other.
    expect(await prisma.ledgerTransaction.count({ where: { sessionId: session.id, deletedAt: null } })).toBe(2);

    // The close was requested before the synced entry arrived, so it no longer describes the state.
    const approve = await request(app).post(`/api/approvals/${closeRequest.body.approvalId}/approve`).set(authed(p.a.token));
    expect(approve.status).toBe(409);
    expect(approve.body.code).toBe('APPROVAL_STALE');

    // A settlement-payment approval binds to the settlement, which a new-session entry does not touch.
    const pay = await request(app).post('/api/approvals/mark-paid').set(authed(p.a.token)).send({ settlementId: settled.body.settlement.id });
    await partnershipOp(p.a.userId, session.id, '5.00');
    await engineFor(p.a.userId, httpTransport(() => p.a.token)).drain();
    expect((await request(app).post(`/api/approvals/${pay.body.approvalId}/approve`).set(authed(p.b.token))).status).toBe(200);
    expect(await verifyGroupIntegrity(p.groupId)).toEqual([]);
  });

  it('44: a tampered queue entry (same key, altered amount) is refused and changes nothing', async () => {
    const p = await createPartnership();
    groups.push(p.groupId);
    const session = await prisma.ledgerSession.findFirstOrThrow({ where: { groupId: p.groupId, status: 'active' } });
    const op = await partnershipOp(p.a.userId, session.id, '500.00');
    const transport = httpTransport(() => p.a.token);
    await engineFor(p.a.userId, transport).drain();
    expect((await getOp(op.id))!.status).toBe('synced');

    // An attacker with access to the device's storage rewrites the queued amount and re-arms it.
    const stored = await withStore(STORES.outbox, 'readonly', (s) => idb.get<Record<string, unknown>>(s, op.id));
    const forgedBody = { ...op.body, amount: '999999.00' };
    // Sealed first: an IndexedDB transaction auto-commits while awaiting non-database work.
    const forged = await seal({ path: op.path, body: forgedBody, display: {} });
    await withStore(STORES.outbox, 'readwrite', (s) => idb.put(s, { ...stored, status: 'pending', sealed: forged }));
    await engineFor(p.a.userId, transport).drain();
    expect((await getOp(op.id))!.status).toBe('conflict');
    const rows = await prisma.ledgerTransaction.findMany({ where: { clientTransactionId: op.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].amount.toFixed(2)).toBe('500.00');
  });
});
