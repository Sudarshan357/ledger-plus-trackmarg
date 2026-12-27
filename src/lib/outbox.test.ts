// Offline outbox and sync engine (offline 3-17, idempotency 18-22, concurrency 25), exercised on
// an IndexedDB implementation in Node. "Restart" means closing the database connection and
// forgetting the in-memory key, exactly what a killed page loses.
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { closeOfflineDb, openOfflineDb, STORES } from './offlineDb';
import { classify, discardOp, enqueue, getOp, listOps, MAX_ATTEMPTS, requeueOp, updateOp, type OutboxOp } from './outbox';
import { createSyncEngine, type SendResult, type Transport } from './syncEngine';
import { decimalToPaise, outstandingOf, type IndividualEntryKind } from '../../backend/src/domain/ledgerDomain';

const USER = 'user-a';

async function wipe(): Promise<void> {
  await closeOfflineDb();
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase('ledgerplus-offline');
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}

beforeEach(wipe);

function entryOp(amount: string, kind: IndividualEntryKind = 'expense', extra: Partial<Parameters<typeof enqueue>[0]> = {}) {
  return enqueue({
    userId: USER,
    kind: 'individual.entry.create',
    path: '/individual/records/person-1/entries',
    body: { kind, amount, date: '2026-09-10' },
    display: { personId: 'person-1', kind, amount },
    savedOffline: true,
    ...extra,
  });
}

/// A fake server with real idempotency semantics: one effect per key, replay on repeat.
function fakeServer() {
  const effects = new Map<string, unknown>();
  const sends: string[] = [];
  const respond = (op: OutboxOp): SendResult => {
    sends.push(op.idempotencyKey);
    if (!effects.has(op.idempotencyKey)) effects.set(op.idempotencyKey, { id: op.id, amount: op.body.amount });
    return { status: 201, body: effects.get(op.idempotencyKey) };
  };
  return { effects, sends, respond };
}

describe('queue persistence and privacy', () => {
  it('3/15: survives an app restart, and a second restart before syncing', async () => {
    const op = await entryOp('500.00');
    await closeOfflineDb();
    let ops = await listOps(USER);
    expect(ops).toHaveLength(1);
    await closeOfflineDb();
    ops = await listOps(USER);
    expect(ops[0]).toMatchObject({ id: op.id, idempotencyKey: `op-${op.id}`, status: 'pending', body: { amount: '500.00' } });
  });

  it('stores financial details sealed, never in the clear', async () => {
    await entryOp('987654.32', 'expense', { display: { note: 'very private' } });
    const db = await openOfflineDb();
    const raw = await new Promise<unknown[]>((resolve) => {
      const req = db.transaction(STORES.outbox).objectStore(STORES.outbox).getAll();
      req.onsuccess = () => resolve(req.result);
    });
    const text = JSON.stringify(raw);
    expect(text).not.toContain('987654.32');
    expect(text).not.toContain('very private');
    expect((raw[0] as Record<string, unknown>).body).toBeUndefined();
    expect((raw[0] as Record<string, unknown>).sealed).toBeDefined();
  });

  it('keeps each user\'s operations separate on a shared device', async () => {
    await entryOp('1.00');
    await enqueue({ userId: 'user-b', kind: 'individual.entry.create', path: '/x', body: {}, display: {}, savedOffline: true });
    expect(await listOps(USER)).toHaveLength(1);
    expect(await listOps('user-b')).toHaveLength(1);
  });
});

describe('sync state machine', () => {
  it('classifies every response class deterministically', () => {
    expect(classify(201)).toBe('synced');
    expect(classify(0)).toBe('offline');
    expect(classify(401)).toBe('auth');
    for (const s of [408, 429, 500, 502, 503]) expect(classify(s)).toBe('retry');
    expect(classify(423, 'ACCOUNT_FROZEN')).toBe('retry');
    expect(classify(409, 'SESSION_CHANGED')).toBe('conflict');
    expect(classify(423, 'SESSION_CLOSED')).toBe('conflict');
    expect(classify(409, 'PERSON_ARCHIVED')).toBe('conflict');
    expect(classify(422, 'IDEMPOTENCY_KEY_REUSED')).toBe('conflict');
    for (const s of [400, 403, 404, 428]) expect(classify(s)).toBe('failed');
  });

  it('9/11: keeps the SAME key on every retry through failures, auth expiry and restart', async () => {
    const op = await entryOp('500.00');
    const responses: SendResult[] = [
      { status: 0, body: null },
      { status: 503, body: null, code: 'RETRY' },
      { status: 401, body: null },
      { status: 201, body: { ok: true } },
    ];
    const seen: string[] = [];
    let clock = 1_000;
    let authPrompts = 0;
    const engine = () =>
      createSyncEngine({
        getUserId: () => USER,
        now: () => clock,
        transport: async (o) => {
          seen.push(o.idempotencyKey);
          return responses.shift()!;
        },
        onAuthRequired: () => (authPrompts += 1),
      });

    expect((await engine().drain()).stoppedBecause).toBe('offline');
    expect((await getOp(op.id))!.status).toBe('pending');
    expect((await getOp(op.id))!.attempts).toBe(0);

    await engine().drain();
    const waiting = (await getOp(op.id))!;
    expect(waiting.status).toBe('retry_wait');
    expect(waiting.nextAttemptAt).toBeGreaterThan(clock);

    // Not due yet: nothing is sent.
    expect((await engine().drain()).sent).toBe(0);

    clock = waiting.nextAttemptAt + 1;
    await closeOfflineDb(); // app restart in the middle
    expect((await engine().drain()).stoppedBecause).toBe('auth');
    expect(authPrompts).toBe(1);
    expect((await getOp(op.id))!.status).toBe('pending');

    await engine().drain();
    expect((await getOp(op.id))!.status).toBe('synced');
    expect(new Set(seen)).toEqual(new Set([`op-${op.id}`]));
  });

  it('10: marks a permanent refusal failed and never retries it on its own', async () => {
    const op = await entryOp('500.00');
    let sends = 0;
    const engine = createSyncEngine({
      getUserId: () => USER,
      transport: async () => {
        sends += 1;
        return { status: 400, body: null, code: 'INVALID_AMOUNT', message: 'Enter an amount like 1250' };
      },
    });
    await engine.drain();
    await engine.drain();
    await engine.drain();
    expect(sends).toBe(1);
    expect(await getOp(op.id)).toMatchObject({ status: 'failed', lastErrorCode: 'INVALID_AMOUNT' });

    // A manual retry resends with the same identity.
    await requeueOp(op.id);
    expect((await getOp(op.id))!.idempotencyKey).toBe(`op-${op.id}`);
    expect((await getOp(op.id))!.status).toBe('pending');
  });

  it('marks a stale-session refusal as a conflict, and lets the user discard it', async () => {
    const op = await entryOp('500.00');
    const engine = createSyncEngine({ getUserId: () => USER, transport: async () => ({ status: 409, body: null, code: 'SESSION_CHANGED' }) });
    await engine.drain();
    expect((await getOp(op.id))!.status).toBe('conflict');
    expect(await discardOp(op.id)).toBe(true);
    expect(await getOp(op.id)).toBeNull();
  });

  it('refuses to discard an operation that may already have reached the server', async () => {
    const op = await entryOp('500.00');
    expect(await discardOp(op.id)).toBe(false);
    await updateOp(op.id, { status: 'syncing' });
    expect(await discardOp(op.id)).toBe(false);
  });

  it('gives up on endless temporary failures after MAX_ATTEMPTS', async () => {
    const op = await entryOp('500.00');
    let clock = 0;
    const engine = createSyncEngine({ getUserId: () => USER, now: () => clock, transport: async () => ({ status: 500, body: null }) });
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      clock += 10 * 60 * 1000;
      await engine.drain();
    }
    expect(await getOp(op.id)).toMatchObject({ status: 'failed', lastErrorCode: 'TOO_MANY_ATTEMPTS', attempts: MAX_ATTEMPTS });
  });

  it('resends an operation interrupted mid-send (killed while syncing)', async () => {
    const op = await entryOp('500.00');
    await updateOp(op.id, { status: 'syncing', attempts: 1 });
    await closeOfflineDb();
    const server = fakeServer();
    await createSyncEngine({ getUserId: () => USER, transport: async (o) => server.respond(o) }).drain();
    expect((await getOp(op.id))!.status).toBe('synced');
    expect(server.effects.size).toBe(1);
  });
});

describe('ordering and dependencies (14, 35-47 queue)', () => {
  it('sends a person before their entries, in save order, and fails entries whose person failed', async () => {
    const person = await enqueue({ userId: USER, kind: 'individual.record.create', path: '/individual/records', body: { displayName: 'Rahul' }, display: {}, savedOffline: true });
    const e1 = await entryOp('100.00', 'expense', { dependsOn: person.id });
    const e2 = await entryOp('200.00', 'expense', { dependsOn: person.id });
    const order: string[] = [];
    await createSyncEngine({ getUserId: () => USER, transport: async (o) => { order.push(o.id); return { status: 201, body: {} }; } }).drain();
    expect(order).toEqual([person.id, e1.id, e2.id]);

    await wipe();
    const bad = await enqueue({ userId: USER, kind: 'individual.record.create', path: '/individual/records', body: {}, display: {}, savedOffline: true });
    const orphan = await entryOp('100.00', 'expense', { dependsOn: bad.id });
    let sends = 0;
    await createSyncEngine({ getUserId: () => USER, transport: async () => { sends += 1; return { status: 400, body: null, code: 'INVALID_NAME' }; } }).drain();
    expect(sends).toBe(1);
    expect(await getOp(orphan.id)).toMatchObject({ status: 'failed', lastErrorCode: 'DEPENDENCY_FAILED' });
  });

  it('46: five offline operations, a restart, then exactly five effects', async () => {
    const amounts = ['100.00', '200.00', '500.00', '150.00', '300.00'];
    const kinds: IndividualEntryKind[] = ['expense', 'expense', 'expense', 'payment_received', 'incoming'];
    for (let i = 0; i < 5; i++) await entryOp(amounts[i], kinds[i]);
    await closeOfflineDb();
    expect(await listOps(USER)).toHaveLength(5);
    const server = fakeServer();
    const report = await createSyncEngine({ getUserId: () => USER, transport: async (o) => server.respond(o) }).drain();
    expect(report.synced).toBe(5);
    expect(server.effects.size).toBe(5);
    expect(server.sends).toHaveLength(5);
  });
});

describe('duplicates, concurrency and flapping networks (6, 12-13, 18-20, 25)', () => {
  it('coalesces repeated triggers into one serialized drain', async () => {
    for (let i = 0; i < 4; i++) await entryOp(`${i + 1}.00`);
    const server = fakeServer();
    const engine = createSyncEngine({
      getUserId: () => USER,
      transport: async (o) => {
        await new Promise((r) => setTimeout(r, 15));
        return server.respond(o);
      },
    });
    await Promise.all(Array.from({ length: 8 }, () => engine.drain()));
    expect(server.sends).toHaveLength(4);
    expect(server.effects.size).toBe(4);
  });

  it('two tabs sharing a lock send each operation once', async () => {
    for (let i = 0; i < 3; i++) await entryOp(`${i + 1}.00`);
    const server = fakeServer();
    let tail = Promise.resolve();
    const sharedLock = <T,>(fn: () => Promise<T>) => {
      const run = tail.then(fn);
      tail = run.then(() => undefined, () => undefined);
      return run;
    };
    const tab = () => createSyncEngine({ getUserId: () => USER, withLock: sharedLock, transport: async (o) => server.respond(o) });
    await Promise.all([tab().drain(), tab().drain()]);
    expect(server.sends).toHaveLength(3);
  });

  it('two tabs WITHOUT a lock may double-send, but the server key keeps it to one effect', async () => {
    await entryOp('9.00');
    const server = fakeServer();
    const slow: Transport = async (o) => {
      await new Promise((r) => setTimeout(r, 20));
      return server.respond(o);
    };
    await Promise.all([createSyncEngine({ getUserId: () => USER, transport: slow }).drain(), createSyncEngine({ getUserId: () => USER, transport: slow }).drain()]);
    expect(server.effects.size).toBe(1);
  });

  it('20/34: survives ONLINE-OFFLINE flapping and responses lost after commit with one effect per operation', async () => {
    for (let i = 0; i < 6; i++) await entryOp(`${i + 1}.00`);
    const server = fakeServer();
    let tick = 0;
    const flappy: Transport = async (o) => {
      tick += 1;
      if (tick % 3 === 0) return { status: 0, body: null }; // offline before reaching the server
      if (tick % 3 === 1) {
        server.respond(o); // the server commits...
        return { status: 0, body: null }; // ...but the response never arrives
      }
      return server.respond(o);
    };
    const engine = createSyncEngine({ getUserId: () => USER, transport: flappy });
    for (let round = 0; round < 40 && (await listOps(USER)).some((o) => o.status !== 'synced'); round++) {
      await engine.drain();
      if (round % 5 === 4) await closeOfflineDb();
    }
    const ops = await listOps(USER);
    expect(ops.every((o) => o.status === 'synced')).toBe(true);
    expect(server.effects.size).toBe(6);
  });
});

describe('provisional balance (16-17)', () => {
  it('shows confirmed + pending = expected with the one shared formula, then reconciles', async () => {
    const confirmed = '2000.00';
    await entryOp('500.00', 'expense');
    const pending = (await listOps(USER)).filter((o) => o.status !== 'synced');
    const pendingEffect = outstandingOf(pending.map((o) => ({ kind: o.body.kind as IndividualEntryKind, amount: String(o.body.amount) })));
    expect(decimalToPaise(confirmed)! + pendingEffect).toBe(250_000n);

    await createSyncEngine({ getUserId: () => USER, transport: async () => ({ status: 201, body: { record: { outstanding: '2500.00' } } }) }).drain();
    const after = (await listOps(USER)).filter((o) => o.status !== 'synced');
    expect(after).toHaveLength(0);
  });
});

describe('audit 2026-10-06 regressions (M-7, F5, F6)', () => {
  it('M-7: stops the moment the signed-in account changes, and never sends with another account\'s token', async () => {
    for (let i = 0; i < 4; i++) await entryOp(`${10 + i}.00`);
    let currentUser: string | null = USER;
    let currentToken: string | null = 'token-of-a';
    const sentWith: Array<string | null | undefined> = [];
    const transport: Transport = async (op, auth) => {
      sentWith.push(auth);
      // A sign-out and a different person signing in, while the first send is in flight.
      if (sentWith.length === 1) {
        currentUser = 'user-b';
        currentToken = 'token-of-b';
      }
      return { status: 201, body: { id: op.id } };
    };
    const engine = createSyncEngine({ getUserId: () => currentUser, getAuthKey: () => currentToken, transport });
    const report = await engine.drain();
    expect(report.stoppedBecause).toBe('no-user');
    expect(sentWith).toEqual(['token-of-a']);
    // The rest of A's queue is still there, untouched, for when A signs back in.
    const left = (await listOps(USER)).filter((o) => o.status === 'pending');
    expect(left).toHaveLength(3);
  });

  it('F5: treats "already being committed" as a retry, never as a conflict to discard', () => {
    expect(classify(409, 'IDEMPOTENCY_IN_PROGRESS')).toBe('retry');
    expect(classify(409, 'SESSION_CHANGED')).toBe('conflict');
  });

  it('F6: one unreadable row is reported on its own and hides nothing else', async () => {
    const good = await entryOp('25.00');
    const bad = await entryOp('30.00');
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORES.outbox, 'readwrite');
      const store = tx.objectStore(STORES.outbox);
      const req = store.get(bad.id);
      req.onsuccess = () => {
        store.put({ ...req.result, sealed: { iv: 'garbage', data: 'garbage' } });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    const ops = await listOps(USER);
    expect(ops).toHaveLength(2);
    expect(ops.find((o) => o.id === good.id)).toMatchObject({ status: 'pending', body: { amount: '25.00' } });
    expect(ops.find((o) => o.id === bad.id)).toMatchObject({ status: 'failed', lastErrorCode: 'UNREADABLE' });
    // And it is never sent.
    const server = fakeServer();
    await createSyncEngine({ getUserId: () => USER, transport: async (op) => server.respond(op) }).drain();
    expect(server.sends).toEqual([`op-${good.id}`]);
  });
});