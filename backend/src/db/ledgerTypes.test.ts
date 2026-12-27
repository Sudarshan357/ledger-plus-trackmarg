// The two ledger types at the database level: type pinning, owner-scoped keys, append-only
// individual history, archive serialization, and the partnership ledger link. Raw SQL on purpose -
// these are the guarantees that hold even if application code gets something wrong.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { Client } from 'pg';

const clients: Client[] = [];
async function connect(): Promise<Client> {
  const c = new Client({ connectionString: process.env.TEST_OWNER_DATABASE_URL ?? process.env.DATABASE_URL });
  await c.connect();
  clients.push(c);
  return c;
}
const id = () => crypto.randomUUID();

async function state(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? 'unknown';
  }
}

async function isBlocked(promise: Promise<unknown>, ms = 400): Promise<boolean> {
  let settled = false;
  promise.then(() => (settled = true), () => (settled = true));
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

let db: Client;

async function seedUser(): Promise<{ groupId: string; userId: string; sessionId: string }> {
  const groupId = id();
  const userId = id();
  const sessionId = id();
  await db.query(`INSERT INTO "public"."Group" ("id","code","name") VALUES ($1,$2,'Types test')`, [groupId, `T${crypto.randomInt(1e9)}`.slice(0, 12)]);
  await db.query(
    `INSERT INTO "public"."User" ("id","groupId","role","name","phone","passwordHash","updatedAt") VALUES ($1,$2,'admin','Owner',$3,'x:y',now())`,
    [userId, groupId, `9${crypto.randomInt(1e8, 1e9)}`],
  );
  // Membership requires a workspace whose type admits it (0011).
  await db.query(`INSERT INTO "ledger"."Workspace" ("groupId","type") VALUES ($1,'partnership')`, [groupId]);
  await db.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId") VALUES ($1,$2,$3)`, [id(), groupId, userId]);
  await db.query(`INSERT INTO "ledger"."LedgerSession" ("id","groupId","seq") VALUES ($1,$2,1)`, [sessionId, groupId]);
  return { groupId, userId, sessionId };
}

async function seedPerson(ownerUserId: string): Promise<{ personId: string; ledgerId: string }> {
  const personId = id();
  const ledgerId = id();
  await db.query(`INSERT INTO "ledger"."LedgerPerson" ("id","ownerUserId","displayName") VALUES ($1,$2,'Rahul')`, [personId, ownerUserId]);
  await db.query(`INSERT INTO "ledger"."Ledger" ("id","type","ownerUserId","personId") VALUES ($1,'individual',$2,$3)`, [ledgerId, ownerUserId, personId]);
  // A record opens with a live session, the way the API opens one alongside the person.
  await db.query(
    `INSERT INTO "ledger"."IndividualSession" ("ledgerId","ownerUserId","seq") VALUES ($1,$2,1)`,
    [ledgerId, ownerUserId],
  );
  return { personId, ledgerId };
}

/// `sessionId` is left out on purpose: the guard resolves and pins the record's open session,
/// which is what every caller through the API relies on. Pass one only to test what happens
/// when a row names a session it has no business naming.
function insertEntry(c: Client, ledgerId: string, ownerUserId: string, over: Record<string, unknown> = {}) {
  return c.query(
    `INSERT INTO "ledger"."IndividualEntry" ("id","ledgerId","ownerUserId","kind","amount","date","createdById","createdAt","replacesEntryId","ledgerType","sessionId")
     VALUES ($1,$2,$3,$4,$5,'2026-09-01',$6,$7,$8,$9,$10)`,
    [
      over.id ?? id(), ledgerId, ownerUserId, over.kind ?? 'expense', over.amount ?? '500.00',
      over.createdById ?? ownerUserId, over.createdAt ?? '2001-01-01T00:00:00Z', over.replacesEntryId ?? null,
      over.ledgerType ?? 'individual', over.sessionId ?? null,
    ],
  );
}

async function activeSession(c: Client, ledgerId: string): Promise<string> {
  const rows = await c.query(
    `SELECT "id" FROM "ledger"."IndividualSession" WHERE "ledgerId" = $1 AND "status" = 'active'`,
    [ledgerId],
  );
  return rows.rows[0].id as string;
}

beforeAll(async () => {
  db = await connect();
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.end().catch(() => undefined)));
});

describe('ledger registry', () => {
  it('makes a ledger\'s scope match its type', async () => {
    const u = await seedUser();
    const { personId } = await seedPerson(u.userId);
    // An "individual" ledger with a group, and a partnership with an owner, are both impossible.
    expect(await state(db.query(`INSERT INTO "ledger"."Ledger" ("type","groupId","ownerUserId","personId") VALUES ('individual',$1,$2,$3)`, [u.groupId, u.userId, personId]))).toBe('23514');
    expect(await state(db.query(`INSERT INTO "ledger"."Ledger" ("type","groupId","ownerUserId") VALUES ('partnership',$1,$2)`, [u.groupId, u.userId]))).toBe('23514');
    expect(await state(db.query(`INSERT INTO "ledger"."Ledger" ("type","groupId") VALUES ('private',$1)`, [u.groupId]))).toBe('23514');
  });

  it('refuses an individual ledger whose owner is not its person\'s owner', async () => {
    const a = await seedUser();
    const b = await seedUser();
    const personId = id();
    await db.query(`INSERT INTO "ledger"."LedgerPerson" ("id","ownerUserId","displayName") VALUES ($1,$2,'Rahul')`, [personId, a.userId]);
    expect(await state(db.query(`INSERT INTO "ledger"."Ledger" ("type","ownerUserId","personId") VALUES ('individual',$1,$2)`, [b.userId, personId]))).toBe('23503');
  });

  it('never lets a ledger change type or scope, or be deleted', async () => {
    const u = await seedUser();
    const { ledgerId } = await seedPerson(u.userId);
    expect(await state(db.query(`UPDATE "ledger"."Ledger" SET "createdAt" = now() WHERE "id" = $1`, [ledgerId]))).toBe('LP002');
    expect(await state(db.query(`DELETE FROM "ledger"."Ledger" WHERE "id" = $1`, [ledgerId]))).toBe('LP004');
  });
});

describe('individual entries', () => {
  it('cannot be attached to a partnership ledger, or recorded by anyone but the owner', async () => {
    const u = await seedUser();
    await db.query(
      `INSERT INTO "ledger"."LedgerTransaction" ("id","groupId","sessionId","ownerId","type","category","amount","date","createdById","updatedAt")
       VALUES ($1,$2,$3,$4,'received','Sales',10,'2026-09-01',$4,now())`,
      [id(), u.groupId, u.sessionId, u.userId],
    );
    const partnership = (await db.query(`SELECT "id" FROM "ledger"."Ledger" WHERE "groupId" = $1`, [u.groupId])).rows[0].id;
    // Refused by the guard trigger (no person behind a partnership ledger)...
    expect(await state(insertEntry(db, partnership, u.userId))).toBe('LP003');

    const other = await seedUser();
    const { ledgerId } = await seedPerson(u.userId);
    const session = await activeSession(db, ledgerId);

    // ...and, independently, by the composite foreign keys even with every trigger bypassed
    // through the operator maintenance mode - carrying a real session id from a record that
    // does exist, so nothing but those keys can be what refuses it.
    await db.query('BEGIN');
    await db.query(`SELECT set_config('ledger.write_mode','maintenance',true)`);
    const bypassed = await state(insertEntry(db, partnership, u.userId, { sessionId: session }));
    await db.query('ROLLBACK');
    expect(bypassed).toBe('23503');

    // A session belonging to somebody else's record: the guard names the problem...
    const strangerRecord = await seedPerson(other.userId);
    const strangerSession = await activeSession(db, strangerRecord.ledgerId);
    expect(await state(insertEntry(db, ledgerId, u.userId, { sessionId: strangerSession }))).toBe('LP003');
    // ...and the composite (sessionId, ledgerId) key refuses it anyway, guard or no guard.
    await db.query('BEGIN');
    await db.query(`SELECT set_config('ledger.write_mode','maintenance',true)`);
    const crossed = await state(insertEntry(db, ledgerId, u.userId, { sessionId: strangerSession }));
    await db.query('ROLLBACK');
    expect(crossed).toBe('23503');
    expect(await state(insertEntry(db, ledgerId, other.userId))).toBe('23503');
    expect(await state(insertEntry(db, ledgerId, u.userId, { createdById: other.userId }))).toBe('23514');
    expect(await state(insertEntry(db, ledgerId, u.userId, { ledgerType: 'partnership' }))).toBe('23514');
  });

  it('stamps server receipt time, ignoring the supplied one', async () => {
    const u = await seedUser();
    const { ledgerId } = await seedPerson(u.userId);
    const entryId = id();
    await insertEntry(db, ledgerId, u.userId, { id: entryId, createdAt: '1999-01-01T00:00:00Z' });
    // Compared in SQL: the column holds UTC without a zone, which the driver would read as local.
    const row = (await db.query(
      `SELECT abs(extract(epoch FROM ("createdAt" - (now() AT TIME ZONE 'UTC'))))::float AS drift FROM "ledger"."IndividualEntry" WHERE "id" = $1`,
      [entryId],
    )).rows[0];
    expect(row.drift).toBeLessThan(60);
  });

  it('is append-only: no edits, no deletes; voided once, with a reason, by the owner', async () => {
    const u = await seedUser();
    const { ledgerId } = await seedPerson(u.userId);
    const entryId = id();
    await insertEntry(db, ledgerId, u.userId, { id: entryId });

    expect(await state(db.query(`UPDATE "ledger"."IndividualEntry" SET "amount" = 1 WHERE "id" = $1`, [entryId]))).toBe('LP002');
    expect(await state(db.query(`DELETE FROM "ledger"."IndividualEntry" WHERE "id" = $1`, [entryId]))).toBe('LP004');
    expect(await state(db.query(`UPDATE "ledger"."IndividualEntry" SET "voidedAt" = now(), "voidedById" = $2, "voidReason" = 'x' WHERE "id" = $1`, [entryId, u.userId]))).toBe('23514');

    await db.query(`UPDATE "ledger"."IndividualEntry" SET "voidedAt" = now(), "voidedById" = $2, "voidReason" = 'duplicate' WHERE "id" = $1`, [entryId, u.userId]);
    expect(await state(db.query(`UPDATE "ledger"."IndividualEntry" SET "voidedAt" = now(), "voidedById" = $2, "voidReason" = 'again' WHERE "id" = $1`, [entryId, u.userId]))).toBe('LP002');

    // A replacement must name a voided entry of the same record, and only one replacement exists.
    await insertEntry(db, ledgerId, u.userId, { replacesEntryId: entryId });
    expect(await state(insertEntry(db, ledgerId, u.userId, { replacesEntryId: entryId }))).toBe('23505');
    const live = id();
    await insertEntry(db, ledgerId, u.userId, { id: live });
    expect(await state(insertEntry(db, ledgerId, u.userId, { replacesEntryId: live }))).toBe('LP003');
  });

  it('refuses entries for an archived person, and an archive waits for an in-flight entry', async () => {
    const u = await seedUser();
    const { personId, ledgerId } = await seedPerson(u.userId);
    const writer = await connect();
    const archiver = await connect();

    await writer.query('BEGIN');
    await insertEntry(writer, ledgerId, u.userId);
    await archiver.query('BEGIN');
    const archive = archiver.query(`UPDATE "ledger"."LedgerPerson" SET "archivedAt" = now() WHERE "id" = $1`, [personId]);
    expect(await isBlocked(archive)).toBe(true);
    await writer.query('COMMIT');
    await archive;
    await archiver.query('COMMIT');

    expect(await state(insertEntry(db, ledgerId, u.userId))).toBe('LP008');
    expect(await state(db.query(`DELETE FROM "ledger"."LedgerPerson" WHERE "id" = $1`, [personId]))).toBe('LP004');
    expect(await state(db.query(`UPDATE "ledger"."LedgerPerson" SET "ownerUserId" = $2 WHERE "id" = $1`, [personId, (await seedUser()).userId]))).toBe('LP002');
  });

  it('allows one entry per offline operation id per owner', async () => {
    const u = await seedUser();
    const { ledgerId } = await seedPerson(u.userId);
    const op = id();
    await db.query(`INSERT INTO "ledger"."IndividualEntry" ("id","ledgerId","ownerUserId","kind","amount","date","createdById","operationId") VALUES ($1,$2,$3,'expense',1,'2026-09-01',$3,$4)`, [id(), ledgerId, u.userId, op]);
    expect(await state(db.query(`INSERT INTO "ledger"."IndividualEntry" ("id","ledgerId","ownerUserId","kind","amount","date","createdById","operationId") VALUES ($1,$2,$3,'expense',1,'2026-09-01',$3,$4)`, [id(), ledgerId, u.userId, op]))).toBe('23505');
  });
});

describe('partnership entries and the ledger registry', () => {
  it('pins every partnership entry to its group\'s partnership ledger, immutably', async () => {
    const u = await seedUser();
    const txnId = id();
    await db.query(
      `INSERT INTO "ledger"."LedgerTransaction" ("id","groupId","sessionId","ownerId","type","category","amount","date","createdById","updatedAt","createdAt")
       VALUES ($1,$2,$3,$4,'received','Sales',10,'2026-09-01',$4,now(),'1999-01-01')`,
      [txnId, u.groupId, u.sessionId, u.userId],
    );
    const row = (await db.query(`SELECT t."ledgerId", t."createdAt", l."type", l."groupId" FROM "ledger"."LedgerTransaction" t JOIN "ledger"."Ledger" l ON l."id" = t."ledgerId" WHERE t."id" = $1`, [txnId])).rows[0];
    expect(row).toMatchObject({ type: 'partnership', groupId: u.groupId });
    expect(new Date(row.createdAt).getFullYear()).toBeGreaterThan(2020);

    const { ledgerId: individual } = await seedPerson(u.userId);
    expect(await state(db.query(`UPDATE "ledger"."LedgerTransaction" SET "ledgerId" = $2 WHERE "id" = $1`, [txnId, individual]))).toBe('LP002');

    const other = await seedUser();
    await db.query(
      `INSERT INTO "ledger"."LedgerTransaction" ("id","groupId","sessionId","ownerId","type","category","amount","date","createdById","updatedAt")
       VALUES ($1,$2,$3,$4,'received','Sales',10,'2026-09-01',$4,now())`,
      [id(), other.groupId, other.sessionId, other.userId],
    );
    const otherLedger = (await db.query(`SELECT "id" FROM "ledger"."Ledger" WHERE "groupId" = $1`, [other.groupId])).rows[0].id;
    expect(await state(db.query(
      `INSERT INTO "ledger"."LedgerTransaction" ("id","groupId","sessionId","ownerId","type","category","amount","date","createdById","updatedAt","ledgerId")
       VALUES ($1,$2,$3,$4,'received','Sales',10,'2026-09-01',$4,now(),$5)`,
      [id(), u.groupId, u.sessionId, u.userId, otherLedger],
    ))).toBe('LP003');
  });

  it('allows one partnership entry per client transaction id per group', async () => {
    const u = await seedUser();
    const clientId = id();
    const insert = () => db.query(
      `INSERT INTO "ledger"."LedgerTransaction" ("id","groupId","sessionId","ownerId","type","category","amount","date","createdById","updatedAt","clientTransactionId")
       VALUES ($1,$2,$3,$4,'received','Sales',10,'2026-09-01',$4,now(),$5)`,
      [id(), u.groupId, u.sessionId, u.userId, clientId],
    );
    await insert();
    expect(await state(insert())).toBe('23505');
  });

  it('purges private records with their owner only through the operator purge', async () => {
    const u = await seedUser();
    const { ledgerId } = await seedPerson(u.userId);
    await insertEntry(db, ledgerId, u.userId);
    expect(await state(db.query(`DELETE FROM "public"."User" WHERE "id" = $1`, [u.userId]))).not.toBeNull();
    await db.query(`SELECT "ledger"."purge_group"($1)`, [u.groupId]);
    expect((await db.query(`SELECT count(*)::int AS n FROM "ledger"."IndividualEntry" WHERE "ledgerId" = $1`, [ledgerId])).rows[0].n).toBe(0);
  });
});
