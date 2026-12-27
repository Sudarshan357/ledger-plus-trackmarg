// The individual dashboard's figures, and the wall between them and anything partnership-shaped.
//
// The totals are the reason this suite exists: they are what the user reads first, they are
// computed by the database rather than the browser, and they must be built from this owner's
// live individual records and nothing else - not a partner's records, not a partnership's
// transactions, not an archived record they put away on purpose.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import { app, addEntryOk, authed, createPartnership, createSolo, key, purgeGroup, type Partner } from './test/helpers.js';

const groups: string[] = [];
let owner: Partner;

afterAll(async () => {
  for (const id of groups) await purgeGroup(id).catch(() => undefined);
  await prisma.$disconnect();
});

async function person(name: string, token = owner.token): Promise<string> {
  const res = await request(app).post('/api/individual/records').set(authed(token)).set('Idempotency-Key', key())
    .send({ displayName: name });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.record.id as string;
}

function entry(personId: string, amount: string, kind = 'expense', token = owner.token, date = '2026-09-19') {
  return request(app).post(`/api/individual/records/${personId}/entries`).set(authed(token))
    .set('Idempotency-Key', key()).send({ kind, amount, date });
}

const summary = (token = owner.token) => request(app).get('/api/individual/summary').set(authed(token));

beforeAll(async () => {
  const solo = await createSolo('Dashboard Owner');
  groups.push(solo.groupId);
  owner = solo.a;
});

describe('individual dashboard summary', () => {
  it('adds up what is owed to you, what you owe, and the net between them', async () => {
    // Sarthak owes ₹5,000, Rahul owes ₹2,000, and ₹1,500 is owed to Priya.
    const sarthak = await person('Sarthak');
    const rahul = await person('Rahul');
    const priya = await person('Priya');
    expect((await entry(sarthak, '5000')).status).toBe(201);
    expect((await entry(rahul, '2000')).status).toBe(201);
    expect((await entry(priya, '1500', 'incoming')).status).toBe(201);

    const res = await summary();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.totals).toEqual({ owedToYou: '7000.00', youOwe: '1500.00', net: '5500.00' });
    expect(res.body.counts).toMatchObject({ people: 3, owingYou: 2, youOwe: 1, settled: 0 });
  });

  it('names who owes the most first, and never mixes the two lists', async () => {
    const top = res => res.body.topOwingYou.map((p: { displayName: string; amount: string }) => [p.displayName, p.amount]);
    const res = await summary();
    expect(top(res)).toEqual([['Sarthak', '5000.00'], ['Rahul', '2000.00']]);
    expect(res.body.topYouOwe.map((p: { displayName: string }) => p.displayName)).toEqual(['Priya']);
    // Nobody appears in both.
    const owing = new Set(res.body.topOwingYou.map((p: { personId: string }) => p.personId));
    expect(res.body.topYouOwe.some((p: { personId: string }) => owing.has(p.personId))).toBe(false);
    // Each entry carries the id its row needs to open the record.
    expect(res.body.topOwingYou[0].personId).toBeTruthy();
  });

  it('names at most five, biggest first, however many people there are', async () => {
    const solo = await createSolo('Many People');
    groups.push(solo.groupId);
    const amounts = ['800', '1200', '300', '2500', '1900', '600', '4100'];
    for (const [i, amount] of amounts.entries()) {
      const id = await person(`Person ${i}`, solo.a.token);
      expect((await entry(id, amount, 'expense', solo.a.token)).status).toBe(201);
    }
    const res = await summary(solo.a.token);
    expect(res.body.counts.owingYou).toBe(7);
    expect(res.body.topOwingYou).toHaveLength(5);
    expect(res.body.topOwingYou.map((p: { amount: string }) => p.amount)).toEqual([
      '4100.00', '2500.00', '1900.00', '1200.00', '800.00',
    ]);
  });

  it('leaves settled people out of both lists and out of both totals', async () => {
    const solo = await createSolo('Settled People');
    groups.push(solo.groupId);
    const square = await person('Square', solo.a.token);
    await entry(square, '900', 'expense', solo.a.token);
    await entry(square, '900', 'payment_received', solo.a.token);

    const res = await summary(solo.a.token);
    expect(res.body.totals).toEqual({ owedToYou: '0.00', youOwe: '0.00', net: '0.00' });
    expect(res.body.topOwingYou).toEqual([]);
    expect(res.body.topYouOwe).toEqual([]);
    expect(res.body.counts).toMatchObject({ people: 1, settled: 1 });
  });

  it('counts the open session only, so settling a record clears it from the totals', async () => {
    const solo = await createSolo('Settling Owner');
    groups.push(solo.groupId);
    const id = await person('Closes Up', solo.a.token);
    await entry(id, '1200', 'expense', solo.a.token);
    expect((await summary(solo.a.token)).body.totals.owedToYou).toBe('1200.00');

    // Confirming the figures on screen, as the record screen does.
    const shown = (await request(app).get(`/api/individual/records/${id}/sessions`).set(authed(solo.a.token))).body.current;
    const settled = await request(app).post(`/api/individual/records/${id}/settle`).set(authed(solo.a.token))
      .set('Idempotency-Key', key()).send({ expectedSessionId: shown.id, expectedDigest: shown.digest });
    expect(settled.status, JSON.stringify(settled.body)).toBe(201);

    const after = await summary(solo.a.token);
    expect(after.body.totals).toEqual({ owedToYou: '0.00', youOwe: '0.00', net: '0.00' });
    expect(after.body.counts).toMatchObject({ people: 1, owingYou: 0 });
  });

  it('leaves archived records out', async () => {
    const solo = await createSolo('Archiving Owner');
    groups.push(solo.groupId);
    const kept = await person('Kept', solo.a.token);
    const putAway = await person('Put Away', solo.a.token);
    await entry(kept, '400', 'expense', solo.a.token);
    await entry(putAway, '999', 'expense', solo.a.token);
    expect((await summary(solo.a.token)).body.totals.owedToYou).toBe('1399.00');

    await request(app).post(`/api/individual/records/${putAway}/archive`).set(authed(solo.a.token))
      .set('Idempotency-Key', key()).send({});
    const after = await summary(solo.a.token);
    expect(after.body.totals.owedToYou).toBe('400.00');
    expect(after.body.counts.people).toBe(1);
  });

  it('never lets a partnership contribute to the figures, in either direction', async () => {
    // A real partnership with real money in it, whose members also keep private records.
    const p = await createPartnership(['Books A', 'Books B']);
    groups.push(p.groupId);
    await addEntryOk(p.a.token, { type: 'received', amount: '250000.00' });
    await addEntryOk(p.b.token, { type: 'expense', amount: '90000.00' });

    const mine = await person('Client', p.a.token);
    await entry(mine, '700', 'expense', p.a.token);

    const res = await summary(p.a.token);
    // ₹700, not ₹700 plus a share of a quarter-million.
    expect(res.body.totals).toEqual({ owedToYou: '700.00', youOwe: '0.00', net: '700.00' });
    expect(res.body.counts.people).toBe(1);

    // And the partner sees their own (empty) individual position, not their partner's records.
    const theirs = await summary(p.b.token);
    expect(theirs.body.totals).toEqual({ owedToYou: '0.00', youOwe: '0.00', net: '0.00' });
    expect(theirs.body.counts.people).toBe(0);
  });
});

describe('individual export', () => {
  let exporter: Partner;
  let alpha = '';
  let beta = '';

  beforeAll(async () => {
    const solo = await createSolo('Export Owner');
    groups.push(solo.groupId);
    exporter = solo.a;
    alpha = await person('Alpha', exporter.token);
    beta = await person('Beta', exporter.token);
    await entry(alpha, '100', 'expense', exporter.token, '2026-01-10');
    await entry(alpha, '250', 'expense', exporter.token, '2026-06-15');
    await entry(beta, '900', 'expense', exporter.token, '2026-06-20');
  });

  const exportIt = (query = '', token = exporter.token) =>
    request(app).get(`/api/individual/export${query}`).set(authed(token));

  it('exports everyone, all history, when nothing is narrowed', async () => {
    const res = await exportIt();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.scope).toMatchObject({ personId: null, from: null, to: null, allHistory: true });
    expect(res.body.records.map((r: { displayName: string }) => r.displayName)).toEqual(['Alpha', 'Beta']);
    // All of it, not just the current month or the open session.
    expect(res.body.records[0].entries).toHaveLength(2);
    expect(res.body.records[0].sessions).toHaveLength(1);
  });

  it('exports one person, and only that person', async () => {
    const res = await exportIt(`?personId=${alpha}`);
    expect(res.body.scope.personId).toBe(alpha);
    expect(res.body.records).toHaveLength(1);
    expect(res.body.records[0].displayName).toBe('Alpha');
    expect(JSON.stringify(res.body)).not.toContain('Beta');
  });

  it('honours a date range', async () => {
    const res = await exportIt('?from=2026-06-01&to=2026-06-30');
    expect(res.body.scope).toMatchObject({ from: '2026-06-01', to: '2026-06-30', allHistory: false });
    const alphaRecord = res.body.records.find((r: { displayName: string }) => r.displayName === 'Alpha');
    expect(alphaRecord.entries.map((e: { amountExact: string }) => e.amountExact)).toEqual(['250.00']);
    expect((await exportIt('?from=2026-07-01')).body.records.every((r: { entries: unknown[] }) => r.entries.length === 0)).toBe(true);
    expect((await exportIt('?from=2026-06-30&to=2026-06-01')).status).toBe(400);
  });

  it('carries nothing partnership-shaped, whatever the partnership holds', async () => {
    const p = await createPartnership(['Exporter A', 'Exporter B']);
    groups.push(p.groupId);
    await addEntryOk(p.a.token, { type: 'received', category: 'Sales', amount: '4242.00', notes: 'PARTNERSHIP MARKER' });
    const mine = await person('Private Client', p.a.token);
    await entry(mine, '55', 'expense', p.a.token);

    const body = JSON.stringify((await exportIt('', p.a.token)).body);
    for (const leak of ['PARTNERSHIP MARKER', '4242', p.code, 'partner', 'settlement']) {
      expect(body.toLowerCase(), `individual export must not carry "${leak}"`).not.toContain(leak.toLowerCase());
    }
  });

  it("refuses another owner's person rather than returning an empty export", async () => {
    const stranger = await createSolo('Export Stranger');
    groups.push(stranger.groupId);
    expect((await exportIt(`?personId=${alpha}`, stranger.a.token)).status).toBe(404);
  });
});
