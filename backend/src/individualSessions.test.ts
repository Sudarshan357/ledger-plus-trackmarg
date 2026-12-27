// Sessions and settlement for individual records: the same safety the partnership session model
// has, on a private record with one owner.
//
// What is being proved here is not "the endpoint returns 201". It is that a period can be closed
// exactly once, that closing freezes a result nothing can later move, that a new period starts at
// zero without touching what came before, and that an entry meant for a period which has since
// closed is refused rather than quietly re-filed into the next one.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import { app, asOwner, authed, createSolo, key, purgeGroup, type Partner } from './test/helpers.js';

const groups: string[] = [];
let owner: Partner;
let personId: string;

afterAll(async () => {
  for (const id of groups) await purgeGroup(id).catch(() => undefined);
  await prisma.$disconnect();
});

async function newRecord(name = 'Meena'): Promise<string> {
  const res = await request(app)
    .post('/api/individual/records')
    .set(authed(owner.token))
    .set('Idempotency-Key', key())
    .send({ displayName: name });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.record.id as string;
}

function addEntry(person: string, amount: string, kind = 'expense', extra: Record<string, unknown> = {}) {
  return request(app)
    .post(`/api/individual/records/${person}/entries`)
    .set(authed(owner.token))
    .set('Idempotency-Key', key())
    .send({ kind, amount, date: '2026-09-19', ...extra });
}

const sessions = (person: string) =>
  request(app).get(`/api/individual/records/${person}/sessions`).set(authed(owner.token));

const record = (person: string) =>
  request(app).get(`/api/individual/records/${person}`).set(authed(owner.token));

/// What the owner confirms: the session and the digest of the entries on their screen. Every close
/// must carry it (audit M-4/F3); this reads it the way the record screen does.
async function onScreen(person: string): Promise<{ expectedSessionId: string; expectedDigest: string }> {
  const current = (await sessions(person)).body.current;
  return { expectedSessionId: current.id, expectedDigest: current.digest };
}

/// Closes as the owner would: confirming what is on screen now, unless `body` says otherwise.
async function close(
  person: string,
  what: 'settle' | 'write-off' | 'sessions/close',
  body: Record<string, unknown> = {},
  idempotencyKey = key(),
) {
  const binding = 'expectedSessionId' in body ? {} : await onScreen(person);
  return request(app)
    .post(`/api/individual/records/${person}/${what}`)
    .set(authed(owner.token))
    .set('Idempotency-Key', idempotencyKey)
    .send({ ...binding, ...body });
}

beforeEach(async () => {
  if (!owner) {
    const solo = await createSolo('Session Owner');
    groups.push(solo.groupId);
    owner = solo.a;
  }
  personId = await newRecord();
});

describe('individual sessions', () => {
  it('opens a record with one live session, and entries belong to it', async () => {
    const opened = await sessions(personId);
    expect(opened.status).toBe(200);
    expect(opened.body.current).toMatchObject({ seq: 1, status: 'active', settled: false, entryCount: 0 });
    expect(opened.body.past).toEqual([]);

    const created = await addEntry(personId, '1500');
    expect(created.status).toBe(201);
    // The record names the session its figures belong to, which is what a client stamps on the
    // entries it saves.
    expect(created.body.record.session).toMatchObject({ seq: 1 });
    expect(created.body.record.session.id).toBe(opened.body.current.id);

    const after = await sessions(personId);
    // The open session reports its LIVE outstanding; a closed one reports the figure frozen at
    // close. Same field, and in both cases it means "what this period comes to".
    expect(after.body.current).toMatchObject({ seq: 1, entryCount: 1, outstanding: '1500.00' });
    expect(after.body.current.verdict.summary).toBe('Meena owes you ₹1,500');
  });

  it('settles: records the settlement, freezes the result, starts the next period at zero, and keeps every entry', async () => {
    await addEntry(personId, '1500');
    const settled = await close(personId, 'settle', {}, key());
    expect(settled.status, JSON.stringify(settled.body)).toBe(201);
    expect(settled.body.closed).toMatchObject({
      seq: 1,
      status: 'closed',
      settled: true,
      closeReason: 'settled',
      outstanding: '1500.00',
      result: 'Meena owes you ₹1,500',
    });
    // A first-class event, not a flag: what was paid, which way, and how.
    const withMethod = await newRecord('Asha');
    // They gave the owner ₹250 that was not a repayment, so the owner owes them.
    await addEntry(withMethod, '250', 'incoming');
    const paid = await close(withMethod, 'settle', { method: 'upi', reference: 'UPI 4421', note: 'paid back at the shop' });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(paid.body.closed.closingEvent).toMatchObject({
      kind: 'settled', amount: '250.00', direction: 'owner_to_person', method: 'upi', reference: 'UPI 4421',
    });
    expect(settled.body.session).toMatchObject({ seq: 2, status: 'active', settled: false });

    // The live record is square again, and says so.
    expect(settled.body.record.outstanding).toBe('0.00');
    expect(settled.body.record.verdict.status).toBe('settled');
    expect((await record(personId)).body.record.verdict.summary).toBe('Settled — no outstanding amount');

    // Nothing was erased: the entry is still there, still live, still in session 1.
    const entries = await request(app)
      .get(`/api/individual/records/${personId}/entries`)
      .set(authed(owner.token));
    expect(entries.body.entries).toHaveLength(1);
    expect(entries.body.entries[0]).toMatchObject({ amountExact: '1500.00', voided: false });

    const history = await sessions(personId);
    expect(history.body.current).toMatchObject({ seq: 2, entryCount: 0 });
    expect(history.body.past).toHaveLength(1);
    expect(history.body.past[0]).toMatchObject({ seq: 1, settled: true, outstanding: '1500.00' });
  });

  it('never lets a balance disappear by starting a new session', async () => {
    // Audit H-3, reproduced live: a "new session" over an unsettled ₹5,000 left the dashboard at ₹0.
    await addEntry(personId, '800');
    const refused = await close(personId, 'sessions/close');
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('OUTSTANDING_UNRESOLVED');
    expect(refused.body.message).toContain('Meena owes you ₹800');
    // Nothing moved: still one open session, still owed, still on the dashboard.
    expect((await sessions(personId)).body.past).toEqual([]);
    expect((await record(personId)).body.record.outstanding).toBe('800.00');
    const dashboard = await request(app).get('/api/individual/summary').set(authed(owner.token));
    expect(dashboard.body.topOwingYou.some((p: { personId: string; amount: string }) => p.personId === personId && p.amount === '800.00')).toBe(true);
  });

  it('writes off a balance only as an explicit, reasoned event', async () => {
    await addEntry(personId, '800');
    const noReason = await close(personId, 'write-off');
    expect(noReason.status).toBe(400);

    const written = await close(personId, 'write-off', { reason: 'Moved abroad, unreachable', note: 'tried twice' });
    expect(written.status, JSON.stringify(written.body)).toBe(201);
    expect(written.body.closed).toMatchObject({ seq: 1, settled: false, closeReason: 'written_off', outstanding: '800.00' });
    expect(written.body.closed.closingEvent).toMatchObject({
      kind: 'written_off', amount: '800.00', direction: 'person_to_owner', reason: 'Moved abroad, unreachable', method: null,
    });
    expect(written.body.session.seq).toBe(2);

    // Entries recorded now belong only to the new period.
    await addEntry(personId, '200');
    const history = await sessions(personId);
    expect(history.body.current).toMatchObject({ seq: 2, entryCount: 1, outstanding: '200.00' });
    expect(history.body.current.verdict.summary).toBe('Meena owes you ₹200');
    expect(history.body.past[0]).toMatchObject({ seq: 1, outstanding: '800.00', settled: false, closeReason: 'written_off' });
    expect(history.body.past[0].closingEvent).toMatchObject({ kind: 'written_off', amount: '800.00' });
  });

  it('refuses any close the owner has not confirmed against the figures on screen', async () => {
    await addEntry(personId, '300');
    for (const what of ['settle', 'write-off', 'sessions/close'] as const) {
      const unconfirmed = await request(app)
        .post(`/api/individual/records/${personId}/${what}`)
        .set(authed(owner.token))
        .set('Idempotency-Key', key())
        .send({ reason: 'whatever it is' });
      expect(unconfirmed.status, what).toBe(400);
      expect(unconfirmed.body.code, what).toBe('CONFIRMATION_REQUIRED');
    }
    expect((await sessions(personId)).body.past).toEqual([]);
  });

  it('refuses to settle a record with nothing outstanding, and to close an empty session', async () => {
    const empty = await close(personId, 'sessions/close');
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe('NOTHING_TO_CLOSE');

    // Square: an expense and a payment of the same size cancel out.
    await addEntry(personId, '500');
    await addEntry(personId, '500', 'payment_received');
    const square = await close(personId, 'settle');
    expect(square.status).toBe(400);
    expect(square.body.code).toBe('NOTHING_TO_SETTLE');

    // ...but starting fresh from a square record is fine.
    expect((await close(personId, 'sessions/close')).status).toBe(201);
  });

  it('never closes a session as a side effect of reading, adding or syncing', async () => {
    await addEntry(personId, '100');
    const before = (await sessions(personId)).body.current.id;
    await record(personId);
    await sessions(personId);
    await addEntry(personId, '50');
    await request(app).get('/api/individual/records').set(authed(owner.token));
    await request(app).get(`/api/individual/records/${personId}/entries`).set(authed(owner.token));
    const after = await sessions(personId);
    expect(after.body.current.id).toBe(before);
    expect(after.body.past).toEqual([]);
    expect(await prisma.individualSession.count({ where: { ownerUserId: owner.userId } })).toBeGreaterThan(0);
  });

  it('closes exactly once when two requests race', async () => {
    await addEntry(personId, '900');
    // All three confirmed the same screen, then raced.
    const shown = await onScreen(personId);
    const results = await Promise.all([
      close(personId, 'settle', shown),
      close(personId, 'settle', shown),
      close(personId, 'write-off', { ...shown, reason: 'racing write-off' }),
    ]);
    const ok = results.filter((r) => r.status === 201);
    expect(ok).toHaveLength(1);
    // The losers were refused on the merits, not by a crash.
    for (const loser of results.filter((r) => r.status !== 201)) {
      expect([400, 409]).toContain(loser.status);
    }
    const closedSessions = await prisma.individualSession.findMany({
      where: { ownerUserId: owner.userId, status: 'closed' },
    });
    expect(closedSessions.filter((s) => s.id === ok[0].body.closed.id)).toHaveLength(1);
  });

  it('replays a settle sent twice with the same key instead of closing twice', async () => {
    await addEntry(personId, '700');
    const idempotencyKey = key();
    const shown = await onScreen(personId);
    const send = () =>
      request(app)
        .post(`/api/individual/records/${personId}/settle`)
        .set(authed(owner.token))
        .set('Idempotency-Key', idempotencyKey)
        .send(shown);
    const first = await send();
    const second = await send();
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body.closed.id).toBe(first.body.closed.id);
    // One close, not two: the replay returned the stored response rather than acting again.
    expect((await sessions(personId)).body.past).toHaveLength(1);
  });

  it('refuses a close whose figures moved after the screen was drawn', async () => {
    await addEntry(personId, '300');
    const shown = (await sessions(personId)).body.current;
    await addEntry(personId, '400');
    const stale = await close(personId, 'settle', { expectedSessionId: shown.id, expectedDigest: shown.digest });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('SESSION_STALE');

    // With the figures as they now stand, it goes through.
    const fresh = (await sessions(personId)).body.current;
    const ok = await close(personId, 'settle', { expectedSessionId: fresh.id, expectedDigest: fresh.digest });
    expect(ok.status).toBe(201);
    expect(ok.body.closed.outstanding).toBe('700.00');
  });
});

describe('closed sessions are history', () => {
  it('refuses an entry saved for a session that has since closed', async () => {
    const created = await addEntry(personId, '250');
    const staleSessionId = created.body.record.session.id as string;
    expect((await close(personId, 'settle')).status).toBe(201);

    const late = await addEntry(personId, '99', 'expense', { expectedSessionId: staleSessionId });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('SESSION_CHANGED');
    // Refused, not re-filed: the new session is still empty.
    expect((await sessions(personId)).body.current.entryCount).toBe(0);

    // Without the stale stamp it is an ordinary entry in the new session, which is what the
    // owner gets if they decide it still belongs.
    const refiled = await addEntry(personId, '99');
    expect(refiled.status).toBe(201);
    expect((await sessions(personId)).body.current.entryCount).toBe(1);
  });

  it('refuses to void or correct an entry of a closed session', async () => {
    const created = await addEntry(personId, '600');
    const entryId = created.body.entry.id as string;
    expect((await close(personId, 'settle')).status).toBe(201);

    const voided = await request(app)
      .post(`/api/individual/records/${personId}/entries/${entryId}/void`)
      .set(authed(owner.token))
      .set('Idempotency-Key', key())
      .send({ reason: 'changed my mind' });
    expect(voided.status).toBe(423);
    expect(voided.body.code).toBe('SESSION_CLOSED');

    const corrected = await request(app)
      .post(`/api/individual/records/${personId}/entries/${entryId}/correct`)
      .set(authed(owner.token))
      .set('Idempotency-Key', key())
      .send({ reason: 'wrong amount', replacement: { kind: 'expense', amount: '650', date: '2026-09-19' } });
    expect(corrected.status).toBe(423);
    expect(corrected.body.code).toBe('SESSION_CLOSED');

    // The frozen result is untouched by either attempt.
    const past = (await sessions(personId)).body.past[0];
    expect(past).toMatchObject({ outstanding: '600.00', settled: true });
  });

  it('keeps a closed session immutable in the database itself', async () => {
    await addEntry(personId, '450');
    const settled = await close(personId, 'settle');
    const closedId = settled.body.closed.id as string;

    // Not "the API refuses it" - the DATABASE refuses it, to anything holding a connection.
    await expect(
      prisma.$executeRaw`UPDATE "ledger"."IndividualSession" SET "outstanding" = 1 WHERE "id" = ${closedId}`,
    ).rejects.toThrow(/LEDGER_SESSION_CLOSED/);
    await expect(
      prisma.$executeRaw`UPDATE "ledger"."IndividualSession" SET "status" = 'active' WHERE "id" = ${closedId}`,
    ).rejects.toThrow(/LEDGER_SESSION_CLOSED/);
    await expect(
      prisma.$executeRaw`UPDATE "ledger"."IndividualSession" SET "settled" = false WHERE "id" = ${closedId}`,
    ).rejects.toThrow(/LEDGER_SESSION_CLOSED/);
    // Deleting it: the runtime role (0013) has no DELETE on this table at all; the owner - who has -
    // is still stopped by the trigger.
    await expect(
      prisma.$executeRaw`DELETE FROM "ledger"."IndividualSession" WHERE "id" = ${closedId}`,
    ).rejects.toThrow(process.env.TEST_AS_RUNTIME_ROLE === '1' ? /permission denied/ : /LEDGER_HISTORY_IMMUTABLE/);
    await expect(asOwner([[`DELETE FROM "ledger"."IndividualSession" WHERE "id" = $1`, [closedId]]])).rejects.toThrow(/LEDGER_HISTORY_IMMUTABLE/);
  });

  it('keeps another owner out of these sessions entirely', async () => {
    const stranger = await createSolo('Stranger');
    groups.push(stranger.groupId);
    await addEntry(personId, '120');
    expect(
      (await request(app).get(`/api/individual/records/${personId}/sessions`).set(authed(stranger.a.token))).status,
    ).toBe(404);
    // Even with a confirmation that looks complete, someone else's record is simply not found.
    const shown = await onScreen(personId);
    expect(
      (await request(app)
        .post(`/api/individual/records/${personId}/settle`)
        .set(authed(stranger.a.token))
        .set('Idempotency-Key', key())
        .send(shown)).status,
    ).toBe(404);
  });
});
