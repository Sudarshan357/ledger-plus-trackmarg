// Individual records through the public API: privacy, financial semantics, idempotency,
// offline attribution, history, and live-update isolation. Real PostgreSQL.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import { outstandingOf, type IndividualEntryKind } from './domain/ledgerDomain.js';
import { app, authed, createPartnership, createSolo, key, purgeGroup, type Partnership } from './test/helpers.js';

let p: Partnership; // p.a owns records; p.b is their PARTNER and must see none of them
let stranger: { groupId: string; a: { token: string; userId: string } };
const groups: string[] = [];

const uuid = () => crypto.randomUUID();

function createRecord(token: string, body: Record<string, unknown>, k = key()) {
  return request(app).post('/api/individual/records').set(authed(token)).set('Idempotency-Key', k).send(body);
}

function addEntry(token: string, personId: string, body: Record<string, unknown>, k = key()) {
  return request(app)
    .post(`/api/individual/records/${personId}/entries`)
    .set(authed(token))
    .set('Idempotency-Key', k)
    .send({ date: '2026-09-10', ...body });
}

async function newRecord(token: string, displayName = 'Rahul'): Promise<string> {
  const res = await createRecord(token, { displayName });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.record.id;
}

beforeAll(async () => {
  p = await createPartnership(['Record Owner', 'Their Partner']);
  const s = await createSolo('Stranger');
  stranger = s;
  groups.push(p.groupId, s.groupId);
});

afterAll(async () => {
  for (const g of groups) await purgeGroup(g).catch(() => undefined);
  await prisma.$disconnect();
});

describe('creating a record for an external person', () => {
  it('creates a person with no Ledger+ account, owned by the caller only', async () => {
    const usersBefore = await prisma.user.count();
    const res = await createRecord(p.a.token, { displayName: '  Rahul  ', phone: '+91 98765 43210', notes: 'cousin', ownerUserId: p.b.userId });
    expect(res.status).toBe(201);
    expect(res.body.record).toMatchObject({ displayName: 'Rahul', phone: '919876543210', ledgerType: 'individual', outstanding: '0.00' });
    expect(res.body.record.verdict).toMatchObject({ status: 'settled', summary: 'Settled — no outstanding amount' });
    // No fake user was created, and the forged owner in the body was ignored.
    expect(await prisma.user.count()).toBe(usersBefore);
    const person = await prisma.ledgerPerson.findUnique({ where: { id: res.body.record.id } });
    expect(person?.ownerUserId).toBe(p.a.userId);
    const ledger = await prisma.ledger.findUnique({ where: { id: res.body.record.ledgerId } });
    expect(ledger).toMatchObject({ type: 'individual', ownerUserId: p.a.userId, groupId: null });
  });

  it('requires an Idempotency-Key and validates input', async () => {
    expect((await request(app).post('/api/individual/records').set(authed(p.a.token)).send({ displayName: 'X' })).status).toBe(428);
    expect((await createRecord(p.a.token, { displayName: '' })).status).toBe(400);
    expect((await createRecord(p.a.token, { displayName: 'X', phone: '123' })).status).toBe(400);
    expect((await createRecord(p.a.token, { displayName: 'X', id: 'bad id!' })).status).toBe(400);
  });
});

describe('privacy (28-31)', () => {
  let personId = '';
  let entryId = '';

  beforeAll(async () => {
    personId = await newRecord(p.a.token, 'Private Person');
    entryId = (await addEntry(p.a.token, personId, { kind: 'expense', amount: '750.00', notes: 'secret' })).body.entry.id;
  });

  it('is invisible to the owner\'s own partner and to strangers, for every operation', async () => {
    for (const token of [p.b.token, stranger.a.token]) {
      const list = await request(app).get('/api/individual/records').set(authed(token));
      expect(list.status).toBe(200);
      expect(JSON.stringify(list.body)).not.toContain(personId);

      const attempts = await Promise.all([
        request(app).get(`/api/individual/records/${personId}`).set(authed(token)),
        request(app).get(`/api/individual/records/${personId}/entries`).set(authed(token)),
        request(app).patch(`/api/individual/records/${personId}`).set(authed(token)).send({ displayName: 'Hijacked' }),
        request(app).post(`/api/individual/records/${personId}/archive`).set(authed(token)),
        addEntry(token, personId, { kind: 'payment_received', amount: '750.00' }),
        request(app).post(`/api/individual/records/${personId}/entries/${entryId}/void`).set(authed(token)).send({ reason: 'hostile' }),
        request(app).post(`/api/individual/records/${personId}/entries/${entryId}/correct`).set(authed(token)).set('Idempotency-Key', key())
          .send({ reason: 'hostile', replacement: { kind: 'expense', amount: '1.00', date: '2026-09-10' } }),
      ]);
      for (const res of attempts) {
        expect(res.status, `${res.req.method} ${res.req.path}`).toBe(404);
        expect(JSON.stringify(res.body)).not.toContain('secret');
      }

      const exported = await request(app).get('/api/export').set(authed(token));
      const backup = await request(app).get('/api/backup').set(authed(token));
      expect(JSON.stringify(exported.body)).not.toContain(personId);
      expect(JSON.stringify(backup.body)).not.toContain(personId);
    }

    const person = await prisma.ledgerPerson.findUnique({ where: { id: personId } });
    expect(person?.displayName).toBe('Private Person');
    expect(person?.archivedAt).toBeNull();
    expect(await prisma.individualEntry.count({ where: { ledgerId: (await prisma.ledger.findFirst({ where: { personId } }))!.id } })).toBe(1);
  });

  it('includes the owner\'s own records in their export and backup', async () => {
    const exported = await request(app).get('/api/export').set(authed(p.a.token));
    const mine = exported.body.individualRecords.find((r: { id: string }) => r.id === personId);
    expect(mine.ledgerType).toBe('individual');
    expect(mine.verdict.summary).toBe('Private Person owes you ₹750');
    expect(mine.entries).toHaveLength(1);
    const backup = await request(app).get('/api/backup').set(authed(p.a.token));
    expect(backup.body.individualRecords.map((r: { id: string }) => r.id)).toContain(personId);
  });

  it('refuses a person or entry id that collides with another owner\'s, without revealing it', async () => {
    const collide = await createRecord(stranger.a.token, { id: personId, displayName: 'Squatter' });
    expect(collide.status).toBe(409);
    const theirs = await newRecord(stranger.a.token, 'Theirs');
    const entryCollide = await addEntry(stranger.a.token, theirs, { id: entryId, kind: 'expense', amount: '1.00' });
    expect(entryCollide.status).toBe(409);
    expect(JSON.stringify(entryCollide.body)).not.toContain('secret');
  });
});

describe('financial semantics and verdict (35-44)', () => {
  it('turns entries into one outstanding figure and a who-pays-whom verdict', async () => {
    const personId = await newRecord(p.a.token, 'Rahul');
    const steps: Array<[IndividualEntryKind, string, string, string]> = [
      ['expense', '3000.00', 'person_owes_you', 'Rahul owes you ₹3,000'],
      ['payment_received', '500.00', 'person_owes_you', 'Rahul owes you ₹2,500'],
      ['incoming', '3300.00', 'you_owe_person', 'You owe Rahul ₹800'],
      ['payment_made', '800.00', 'settled', 'Settled — no outstanding amount'],
      ['expense', '0.01', 'person_owes_you', 'Rahul owes you ₹0.01'],
    ];
    for (const [kind, amount, status, summary] of steps) {
      const res = await addEntry(p.a.token, personId, { kind, amount });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.record.verdict).toMatchObject({ status, summary });
    }
    const record = (await request(app).get(`/api/individual/records/${personId}`).set(authed(p.a.token))).body.record;
    expect(record.outstanding).toBe('0.01');
    expect(record.verdict).toMatchObject({ payer: 'person', payee: 'you', amount: '0.01' });
  });

  it('keeps large totals exact', async () => {
    const personId = await newRecord(p.a.token, 'Big');
    for (let i = 0; i < 3; i++) expect((await addEntry(p.a.token, personId, { kind: 'expense', amount: '999999999999.99' })).status).toBe(201);
    const record = (await request(app).get(`/api/individual/records/${personId}`).set(authed(p.a.token))).body.record;
    expect(record.outstanding).toBe('2999999999999.97');
    expect(record.verdict.summary).toBe('Big owes you ₹29,99,99,99,99,999.97');
  });

  it('rejects invalid amounts, dates and kinds without recording anything', async () => {
    const personId = await newRecord(p.a.token, 'Invalid');
    const bad = [
      { kind: 'expense', amount: 500 },
      { kind: 'expense', amount: '1.005' },
      { kind: 'expense', amount: '1e3' },
      { kind: 'expense', amount: '-5' },
      { kind: 'expense', amount: '0' },
      { kind: 'expense', amount: '10', date: '2026-02-31' },
      { kind: 'credit', amount: '10' },
      { kind: 'expense', amount: '10', category: 'x'.repeat(41) },
    ];
    for (const body of bad) expect((await addEntry(p.a.token, personId, body)).status, JSON.stringify(body)).toBe(400);
    const ledger = await prisma.ledger.findFirst({ where: { personId } });
    expect(await prisma.individualEntry.count({ where: { ledgerId: ledger!.id } })).toBe(0);
  });

  it('property: the server balance always equals the aggregation of the returned entries', async () => {
    const personId = await newRecord(p.a.token, 'Property');
    const kinds: IndividualEntryKind[] = ['expense', 'payment_made', 'incoming', 'payment_received'];
    for (let i = 0; i < 24; i++) {
      const kind = kinds[crypto.randomInt(4)];
      const amount = `${crypto.randomInt(1, 100000)}.${String(crypto.randomInt(0, 100)).padStart(2, '0')}`;
      expect((await addEntry(p.a.token, personId, { kind, amount })).status).toBe(201);
    }
    const entries = (await request(app).get(`/api/individual/records/${personId}/entries?limit=200`).set(authed(p.a.token))).body.entries;
    const record = (await request(app).get(`/api/individual/records/${personId}`).set(authed(p.a.token))).body.record;
    const expected = outstandingOf(entries.filter((e: { voided: boolean }) => !e.voided).map((e: { kind: IndividualEntryKind; amountExact: string }) => ({ kind: e.kind, amount: e.amountExact })));
    expect(record.outstanding).toBe(`${expected < 0n ? '-' : ''}${(expected < 0n ? -expected : expected) / 100n}.${String((expected < 0n ? -expected : expected) % 100n).padStart(2, '0')}`);
  });
});

describe('idempotency and duplicate operations (18-22)', () => {
  it('replays the same key, refuses a changed payload, and yields one entry under concurrency', async () => {
    const personId = await newRecord(p.a.token, 'Idem');
    const k = key();
    const first = await addEntry(p.a.token, personId, { id: uuid(), kind: 'expense', amount: '500.00' }, k);
    const again = await addEntry(p.a.token, personId, { id: first.body.entry.id, kind: 'expense', amount: '500.00' }, k);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.entry.id).toBe(first.body.entry.id);

    const changed = await addEntry(p.a.token, personId, { id: first.body.entry.id, kind: 'expense', amount: '700.00' }, k);
    expect(changed.status).toBe(422);

    const k2 = key();
    const body = { id: uuid(), kind: 'payment_received', amount: '100.00' };
    const storm = await Promise.all(Array.from({ length: 12 }, () => addEntry(p.a.token, personId, body, k2)));
    expect(storm.every((r) => r.status === 201)).toBe(true);

    const ledger = await prisma.ledger.findFirst({ where: { personId } });
    expect(await prisma.individualEntry.count({ where: { ledgerId: ledger!.id } })).toBe(2);
  });

  it('refuses the same logical operation replayed under a different key (modified queue)', async () => {
    const personId = await newRecord(p.a.token, 'Queue');
    const entryId = uuid();
    const operationId = uuid();
    const send = (k: string) =>
      addEntry(p.a.token, personId, { id: entryId, kind: 'expense', amount: '50.00' }, k).set('X-Ledger-Operation-Id', operationId);
    expect((await send(key())).status).toBe(201);
    const replayedWithNewKey = await send(key());
    expect(replayedWithNewKey.status).toBe(409);
    expect(replayedWithNewKey.body.code).toBe('DUPLICATE_OPERATION');
    // Same operation id with a new entry id is refused too.
    const newId = await addEntry(p.a.token, personId, { id: uuid(), kind: 'expense', amount: '50.00' }, key()).set('X-Ledger-Operation-Id', operationId);
    expect(newId.status).toBe(409);
    const ledger = await prisma.ledger.findFirst({ where: { personId } });
    expect(await prisma.individualEntry.count({ where: { ledgerId: ledger!.id } })).toBe(1);
  });
});

describe('offline attribution and timestamps (28-29 audit)', () => {
  it('records source and operation id, keeps server receipt time, and ignores a forged clock and actor', async () => {
    const personId = await newRecord(p.a.token, 'Offline');
    // An offline replay that does not say which session it was saved for is refused, never filed
    // into whatever session happens to be open (audit M-4).
    const unstamped = await addEntry(p.a.token, personId, { id: uuid(), kind: 'expense', amount: '1.00' }).set('X-Ledger-Source', 'offline-sync');
    expect(unstamped.status).toBe(409);
    expect(unstamped.body.code).toBe('SESSION_REQUIRED');

    const operationId = uuid();
    const res = await addEntry(p.a.token, personId, { id: uuid(), kind: 'expense', amount: '500.00', expectedSessionId: 'initial', createdById: p.b.userId, ownerUserId: p.b.userId, createdAt: '1999-01-01T00:00:00Z' })
      .set('X-Ledger-Source', 'offline-sync')
      .set('X-Ledger-Operation-Id', operationId)
      .set('X-Client-Created-At', '2026-09-10T08:00:00.000Z');
    expect(res.status).toBe(201);
    const row = await prisma.individualEntry.findUnique({ where: { id: res.body.entry.id } });
    expect(row).toMatchObject({ source: 'offline-sync', operationId, ownerUserId: p.a.userId, createdById: p.a.userId });
    expect(row!.clientCreatedAt?.toISOString()).toBe('2026-09-10T08:00:00.000Z');
    expect(Math.abs(row!.createdAt.getTime() - Date.now())).toBeLessThan(60_000);

    const audit = await prisma.ledgerAuditLog.findFirst({ where: { action: 'individual.entry_created', entityId: row!.id } });
    expect(audit).toMatchObject({ userId: p.a.userId, source: 'offline-sync', operationId, actorType: 'partner' });

    const absurdClock = await addEntry(p.a.token, personId, { kind: 'expense', amount: '1.00' }).set('X-Client-Created-At', '1970-01-01T00:00:00Z');
    expect((await prisma.individualEntry.findUnique({ where: { id: absurdClock.body.entry.id } }))!.clientCreatedAt).toBeNull();
  });
});

describe('history: void, correct, archive, pagination (45-46)', () => {
  it('voids with a reason, corrects by replacement, and never loses the original', async () => {
    const personId = await newRecord(p.a.token, 'Correct');
    const wrong = (await addEntry(p.a.token, personId, { kind: 'expense', amount: '1000.00' })).body.entry.id;
    await addEntry(p.a.token, personId, { kind: 'payment_received', amount: '200.00' });

    expect((await request(app).post(`/api/individual/records/${personId}/entries/${wrong}/void`).set(authed(p.a.token)).send({})).status).toBe(400);

    const corrected = await request(app).post(`/api/individual/records/${personId}/entries/${wrong}/correct`).set(authed(p.a.token)).set('Idempotency-Key', key())
      .send({ reason: 'Was 900, not 1000', replacement: { kind: 'expense', amount: '900.00', date: '2026-09-10' } });
    expect(corrected.status, JSON.stringify(corrected.body)).toBe(201);
    expect(corrected.body.replacement.replacesEntryId).toBe(wrong);
    expect(corrected.body.record.verdict.summary).toBe('Correct owes you ₹700');

    const original = await prisma.individualEntry.findUnique({ where: { id: wrong } });
    expect(original).toMatchObject({ voidReason: 'Was 900, not 1000', amount: expect.anything() });
    expect(original!.amount.toFixed(2)).toBe('1000.00');

    expect((await request(app).post(`/api/individual/records/${personId}/entries/${wrong}/void`).set(authed(p.a.token)).send({ reason: 'again' })).status).toBe(409);
    const recorrect = await request(app).post(`/api/individual/records/${personId}/entries/${wrong}/correct`).set(authed(p.a.token)).set('Idempotency-Key', key())
      .send({ reason: 'again please', replacement: { kind: 'expense', amount: '1.00', date: '2026-09-10' } });
    expect(recorrect.status).toBe(409);

    const history = (await request(app).get(`/api/individual/records/${personId}/entries`).set(authed(p.a.token))).body.entries;
    expect(history).toHaveLength(3);
    expect(history.find((e: { id: string }) => e.id === wrong).voided).toBe(true);
  });

  it('refuses entries for an archived record until it is unarchived', async () => {
    const personId = await newRecord(p.a.token, 'Archive');
    await addEntry(p.a.token, personId, { kind: 'expense', amount: '10.00' });
    expect((await request(app).post(`/api/individual/records/${personId}/archive`).set(authed(p.a.token))).status).toBe(200);
    const blocked = await addEntry(p.a.token, personId, { kind: 'expense', amount: '10.00' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('PERSON_ARCHIVED');
    expect((await request(app).get('/api/individual/records').set(authed(p.a.token))).body.records.some((r: { id: string }) => r.id === personId)).toBe(false);
    expect((await request(app).get('/api/individual/records?archived=true').set(authed(p.a.token))).body.records.some((r: { id: string }) => r.id === personId)).toBe(true);
    expect((await request(app).post(`/api/individual/records/${personId}/unarchive`).set(authed(p.a.token))).status).toBe(200);
    expect((await addEntry(p.a.token, personId, { kind: 'expense', amount: '10.00' })).status).toBe(201);
  });

  it('pages history by cursor and filters by kind, date and voided state', async () => {
    const personId = await newRecord(p.a.token, 'Pages');
    for (let i = 0; i < 7; i++) {
      await addEntry(p.a.token, personId, { kind: i % 2 ? 'incoming' : 'expense', amount: `${i + 1}.00`, date: `2026-09-0${i + 1}` });
    }
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url: string = `/api/individual/records/${personId}/entries?limit=3${cursor ? `&cursor=${cursor}` : ''}`;
      const page = (await request(app).get(url).set(authed(p.a.token))).body;
      for (const e of page.entries) seen.add(e.id);
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor);
    expect(seen.size).toBe(7);
    expect(pages).toBe(3);

    const incoming = (await request(app).get(`/api/individual/records/${personId}/entries?kind=incoming`).set(authed(p.a.token))).body.entries;
    expect(incoming).toHaveLength(3);
    const dated = (await request(app).get(`/api/individual/records/${personId}/entries?from=2026-09-03&to=2026-09-05`).set(authed(p.a.token))).body.entries;
    expect(dated).toHaveLength(3);
    expect((await request(app).get(`/api/individual/records/${personId}/entries?kind=credit`).set(authed(p.a.token))).status).toBe(400);

    const filtered = (await request(app).get('/api/individual/records?status=owes_you').set(authed(p.a.token))).body.records;
    expect(filtered.every((r: { verdict: { status: string } }) => r.verdict.status === 'person_owes_you')).toBe(true);
  });
});

describe('live updates (34)', () => {
  let server: Server;
  let base = '';

  beforeAll(() => {
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  async function open(token: string) {
    const ticket = (await request(app).post('/api/events/ticket').set(authed(token))).body.ticket;
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events?ticket=${encodeURIComponent(ticket)}`, { signal: controller.signal });
    const chunks: string[] = [];
    void (async () => {
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          chunks.push(decoder.decode(value));
        }
      } catch {
        /* aborted */
      }
    })();
    return { text: () => chunks.join(''), close: () => controller.abort() };
  }

  it('tells only the owner\'s own devices about private record changes, never their partner', async () => {
    const owner = await open(p.a.token);
    const partner = await open(p.b.token);
    await new Promise((r) => setTimeout(r, 300));
    await newRecord(p.a.token, 'Live');
    await new Promise((r) => setTimeout(r, 400));
    expect(owner.text()).toContain('event: individual-changed');
    expect(partner.text()).not.toContain('individual-changed');
    owner.close();
    partner.close();
  });
});
