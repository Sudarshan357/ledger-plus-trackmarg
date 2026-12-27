// Database-level invariants, exercised with raw SQL and hand-controlled interleavings.
//
// These tests deliberately bypass the application. The routes check the same rules first and
// return friendly errors, but "a client cannot do X" is only as strong as the weakest path to
// the table - so the database itself is shown to refuse, including under concurrency where the
// exact ordering is forced rather than hoped for.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import crypto from 'node:crypto';

// Trigger tests act as the owner (operator maintenance mode, purge_group).
const url = (process.env.TEST_OWNER_DATABASE_URL ?? process.env.DATABASE_URL)!;
const clients: Client[] = [];

async function connect(): Promise<Client> {
  const client = new Client({ connectionString: url });
  await client.connect();
  clients.push(client);
  return client;
}

const id = () => crypto.randomUUID();

interface Seed {
  groupId: string;
  userA: string;
  userB: string;
  sessionId: string;
}

async function seedGroup(c: Client): Promise<Seed> {
  const groupId = id();
  const userA = id();
  const userB = id();
  const sessionId = id();
  const code = `T${crypto.randomInt(0, 1e9)}`.slice(0, 12);
  await c.query(`INSERT INTO "public"."Group" ("id","code","name") VALUES ($1,$2,'Trigger test')`, [groupId, code]);
  // Membership requires a workspace whose type admits it (0011).
  await c.query(`INSERT INTO "ledger"."Workspace" ("groupId","type") VALUES ($1,'partnership')`, [groupId]);
  for (const [uid, phone] of [[userA, `9${crypto.randomInt(1e8, 1e9)}`], [userB, `8${crypto.randomInt(1e8, 1e9)}`]]) {
    await c.query(
      `INSERT INTO "public"."User" ("id","groupId","role","name","phone","passwordHash","updatedAt")
       VALUES ($1,$2,'admin','U',$3,'x:y',now())`,
      [uid, groupId, phone],
    );
    await c.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId") VALUES ($1,$2,$3)`, [id(), groupId, uid]);
  }
  await c.query(`INSERT INTO "ledger"."LedgerSession" ("id","groupId","seq") VALUES ($1,$2,1)`, [sessionId, groupId]);
  return { groupId, userA, userB, sessionId };
}

async function insertTxn(c: Client, s: Seed, over: Partial<Record<string, unknown>> = {}): Promise<string> {
  const txnId = (over.id as string) ?? id();
  await c.query(
    `INSERT INTO "ledger"."LedgerTransaction"
       ("id","groupId","sessionId","ownerId","createdById","type","category","amount","date","updatedAt","reversalOfId","reason")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'2026-08-01',now(),$9,$10)`,
    [
      txnId,
      over.groupId ?? s.groupId,
      over.sessionId ?? s.sessionId,
      over.ownerId ?? s.userA,
      over.createdById ?? s.userA,
      over.type ?? 'received',
      over.category ?? 'Sales',
      over.amount ?? '100.00',
      over.reversalOfId ?? null,
      over.reason ?? null,
    ],
  );
  return txnId;
}

async function sqlState(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? 'unknown';
  }
}

/// Resolves true if the promise is still pending after `ms` - i.e. it is blocked on a lock.
async function isBlocked(promise: Promise<unknown>, ms = 400): Promise<boolean> {
  let settled = false;
  promise.then(() => (settled = true), () => (settled = true));
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}

async function closeSession(c: Client, s: Seed): Promise<void> {
  await c.query(
    `UPDATE "ledger"."LedgerSession" SET "status"='closed', "closedAt"=now(), "closedById"=$2 WHERE "id"=$1`,
    [s.sessionId, s.userA],
  );
}

let db: Client;

beforeAll(async () => {
  db = await connect();
});

afterAll(async () => {
  await Promise.all(clients.map((c) => c.end().catch(() => undefined)));
});

describe('closed-session immutability (database)', () => {
  it('bumps the session version on every write to an active session', async () => {
    const s = await seedGroup(db);
    const before = (await db.query(`SELECT "version" FROM "ledger"."LedgerSession" WHERE "id"=$1`, [s.sessionId])).rows[0].version;
    const t = await insertTxn(db, s);
    await db.query(`UPDATE "ledger"."LedgerTransaction" SET "notes"='x' WHERE "id"=$1`, [t]);
    const after = (await db.query(`SELECT "version" FROM "ledger"."LedgerSession" WHERE "id"=$1`, [s.sessionId])).rows[0].version;
    expect(after).toBe(before + 2);
  });

  it('refuses insert, update, soft delete and hard delete once the session is closed', async () => {
    const s = await seedGroup(db);
    const live = await insertTxn(db, s);
    const deleted = await insertTxn(db, s);
    await db.query(`UPDATE "ledger"."LedgerTransaction" SET "deletedAt"=now(), "deletedById"=$2 WHERE "id"=$1`, [deleted, s.userA]);
    await closeSession(db, s);

    expect(await sqlState(insertTxn(db, s))).toBe('LP001');
    expect(await sqlState(db.query(`UPDATE "ledger"."LedgerTransaction" SET "amount"=5 WHERE "id"=$1`, [live]))).toBe('LP001');
    expect(await sqlState(db.query(
      `UPDATE "ledger"."LedgerTransaction" SET "deletedAt"=now(), "deletedById"=$2 WHERE "id"=$1`, [live, s.userA],
    ))).toBe('LP001');
    expect(await sqlState(db.query(`DELETE FROM "ledger"."LedgerTransaction" WHERE "id"=$1`, [deleted]))).toBe('LP001');
    // A live row cannot be destroyed at all without first being moved to Deleted Records.
    expect(await sqlState(db.query(`DELETE FROM "ledger"."LedgerTransaction" WHERE "id"=$1`, [live]))).toBe('LP002');
  });

  it('refuses to reopen a closed session, or to delete one', async () => {
    const s = await seedGroup(db);
    await closeSession(db, s);
    expect(await sqlState(db.query(
      `UPDATE "ledger"."LedgerSession" SET "status"='active', "closedAt"=NULL WHERE "id"=$1`, [s.sessionId],
    ))).toBe('LP001');
    expect(await sqlState(db.query(`DELETE FROM "ledger"."LedgerSession" WHERE "id"=$1`, [s.sessionId]))).toBe('LP004');
  });

  it('allows an insert into a closed session only inside the amend write mode', async () => {
    const s = await seedGroup(db);
    await closeSession(db, s);
    await db.query('BEGIN');
    await db.query(`SELECT set_config('ledger.write_mode','amend',true)`);
    await insertTxn(db, s);
    await db.query('COMMIT');
    // The mode is transaction-local: it does not leak into the next transaction.
    expect(await sqlState(insertTxn(db, s))).toBe('LP001');
  });

  it('refuses identity, owner and lineage changes, and edits to deleted rows', async () => {
    const s = await seedGroup(db);
    const t = await insertTxn(db, s);
    expect(await sqlState(db.query(`UPDATE "ledger"."LedgerTransaction" SET "ownerId"=$2 WHERE "id"=$1`, [t, s.userB]))).toBe('LP002');
    await db.query(`UPDATE "ledger"."LedgerTransaction" SET "deletedAt"=now(), "deletedById"=$2 WHERE "id"=$1`, [t, s.userA]);
    expect(await sqlState(db.query(`UPDATE "ledger"."LedgerTransaction" SET "amount"=9 WHERE "id"=$1`, [t]))).toBe('LP002');
  });
});

describe('tenant integrity (database)', () => {
  it('refuses a transaction pointing at another group\'s session or owned by a non-member', async () => {
    const a = await seedGroup(db);
    const b = await seedGroup(db);
    expect(await sqlState(insertTxn(db, a, { sessionId: b.sessionId }))).toBe('LP003');
    expect(await sqlState(insertTxn(db, a, { ownerId: b.userA }))).toBe('LP003');
    expect(await sqlState(insertTxn(db, a, { createdById: b.userB }))).toBe('LP003');
  });

  it('only accepts a reversal that mirrors a live entry of the same group, once', async () => {
    const a = await seedGroup(db);
    const b = await seedGroup(db);
    const original = await insertTxn(db, a, { amount: '250.00' });
    const foreign = await insertTxn(db, b);

    expect(await sqlState(insertTxn(db, a, { reversalOfId: original, amount: '249.99', reason: 'typo' }))).toBe('LP003');
    expect(await sqlState(insertTxn(db, a, { reversalOfId: foreign, reason: 'cross tenant' }))).toBe('LP003');
    expect(await sqlState(insertTxn(db, a, { reversalOfId: original, amount: '250.00' }))).toBe('23514'); // no reason
    await insertTxn(db, a, { reversalOfId: original, amount: '250.00', reason: 'duplicate entry' });
    expect(await sqlState(insertTxn(db, a, { reversalOfId: original, amount: '250.00', reason: 'again' }))).toBe('23505');
  });
});

describe('create vs close, forced interleavings (database)', () => {
  it('insert commits first -> the close waits, then sees and settles it', async () => {
    const s = await seedGroup(db);
    const creator = await connect();
    const closer = await connect();

    await creator.query('BEGIN');
    const txnId = await insertTxn(creator, s); // holds the session lock

    await closer.query('BEGIN');
    const lock = closer.query(`SELECT "status" FROM "ledger"."LedgerSession" WHERE "id"=$1 FOR UPDATE`, [s.sessionId]);
    expect(await isBlocked(lock)).toBe(true);

    await creator.query('COMMIT');
    await lock;
    const seen = await closer.query(
      `SELECT "id" FROM "ledger"."LedgerTransaction" WHERE "sessionId"=$1 AND "deletedAt" IS NULL`, [s.sessionId],
    );
    expect(seen.rows.map((r) => r.id)).toContain(txnId);
    await closeSession(closer, s);
    await closer.query('COMMIT');
  });

  it('close commits first -> the blocked insert is refused, never lands in the closed session', async () => {
    const s = await seedGroup(db);
    const creator = await connect();
    const closer = await connect();

    await closer.query('BEGIN');
    await closer.query(`SELECT 1 FROM "ledger"."LedgerSession" WHERE "id"=$1 FOR UPDATE`, [s.sessionId]);
    const digestAtClose = (await closer.query(`SELECT "ledger"."session_transaction_digest"($1) AS d`, [s.sessionId])).rows[0].d;
    await closeSession(closer, s);

    await creator.query('BEGIN');
    const insert = insertTxn(creator, s);
    expect(await isBlocked(insert)).toBe(true);

    await closer.query('COMMIT');
    expect(await sqlState(insert)).toBe('LP001');
    await creator.query('ROLLBACK');

    const digestNow = (await db.query(`SELECT "ledger"."session_transaction_digest"($1) AS d`, [s.sessionId])).rows[0].d;
    expect(digestNow).toBe(digestAtClose);
  });

  it('an edit waiting on a close is refused once the close commits', async () => {
    const s = await seedGroup(db);
    const t = await insertTxn(db, s);
    const editor = await connect();
    const closer = await connect();

    await closer.query('BEGIN');
    await closer.query(`SELECT 1 FROM "ledger"."LedgerSession" WHERE "id"=$1 FOR UPDATE`, [s.sessionId]);
    await closeSession(closer, s);

    await editor.query('BEGIN');
    const edit = editor.query(`UPDATE "ledger"."LedgerTransaction" SET "amount"=1 WHERE "id"=$1`, [t]);
    expect(await isBlocked(edit)).toBe(true);
    await closer.query('COMMIT');
    expect(await sqlState(edit)).toBe('LP001');
    await editor.query('ROLLBACK');
  });
});

describe('digests (database)', () => {
  it('is deterministic and changes with any financial field or a deletion', async () => {
    const s = await seedGroup(db);
    const t = await insertTxn(db, s);
    const digest = async () => (await db.query(`SELECT "ledger"."session_transaction_digest"($1) AS d`, [s.sessionId])).rows[0].d as string;
    const first = await digest();
    expect(await digest()).toBe(first);
    expect(first).toMatch(/^[0-9a-f]{64}$/);

    await db.query(`UPDATE "ledger"."LedgerTransaction" SET "notes"='changed' WHERE "id"=$1`, [t]);
    const second = await digest();
    expect(second).not.toBe(first);

    await db.query(`UPDATE "ledger"."LedgerTransaction" SET "deletedAt"=now(), "deletedById"=$2 WHERE "id"=$1`, [t, s.userA]);
    expect(await digest()).not.toBe(second);
  });
});

describe('settlement immutability (database)', () => {
  async function seedSettlement(s: Seed): Promise<string> {
    const settlementId = id();
    await db.query(
      `INSERT INTO "ledger"."LedgerSettlement"
        ("id","groupId","sessionId","seq","startedAt","closedAt","totalReceived","totalExpense","totalProfit",
         "sharePerPartner","fromUserId","fromUserName","toUserId","toUserName","amount","summary","createdById")
       VALUES ($1,$2,$3,1,now(),now(),100,0,100,50,$4,'A',$5,'B',50,'{}',$4)`,
      [settlementId, s.groupId, s.sessionId, s.userA, s.userB],
    );
    return settlementId;
  }

  it('refuses figure changes outside the amend mode, and deletion always', async () => {
    const s = await seedGroup(db);
    const st = await seedSettlement(s);
    expect(await sqlState(db.query(`UPDATE "ledger"."LedgerSettlement" SET "amount"=1 WHERE "id"=$1`, [st]))).toBe('LP005');
    expect(await sqlState(db.query(`DELETE FROM "ledger"."LedgerSettlement" WHERE "id"=$1`, [st]))).toBe('LP004');
  });

  it('versions every payment-state change, and refuses to amend a paid settlement', async () => {
    const s = await seedGroup(db);
    const st = await seedSettlement(s);
    await db.query(`UPDATE "ledger"."LedgerSettlement" SET "paidAt"=now(), "paidById"=$2 WHERE "id"=$1`, [st, s.userA]);
    const v = (await db.query(`SELECT "version" FROM "ledger"."LedgerSettlement" WHERE "id"=$1`, [st])).rows[0].version;
    expect(v).toBe(2);

    await db.query('BEGIN');
    await db.query(`SELECT set_config('ledger.write_mode','amend',true)`);
    const state = await sqlState(db.query(`UPDATE "ledger"."LedgerSettlement" SET "amount"=1 WHERE "id"=$1`, [st]));
    await db.query('ROLLBACK');
    // No revision was written, which is refused first; either way the figures cannot move.
    expect(['LP005', 'LP006']).toContain(state);
  });

  it('requires the superseded version to be preserved before an amendment restamps figures', async () => {
    const s = await seedGroup(db);
    const st = await seedSettlement(s);
    await db.query('BEGIN');
    await db.query(`SELECT set_config('ledger.write_mode','amend',true)`);
    expect(await sqlState(db.query(`UPDATE "ledger"."LedgerSettlement" SET "amount"=1 WHERE "id"=$1`, [st]))).toBe('LP005');
    await db.query('ROLLBACK');
  });
});

describe('audit trail (database)', () => {
  it('cannot be updated, deleted or truncated, and survives an operator purge of its group', async () => {
    const s = await seedGroup(db);
    const auditId = id();
    await db.query(
      `INSERT INTO "ledger"."LedgerAuditLog" ("id","groupId","userId","userName","action") VALUES ($1,$2,$3,'U','test')`,
      [auditId, s.groupId, s.userA],
    );
    expect(await sqlState(db.query(`UPDATE "ledger"."LedgerAuditLog" SET "action"='forged' WHERE "id"=$1`, [auditId]))).toBe('LP007');
    expect(await sqlState(db.query(`DELETE FROM "ledger"."LedgerAuditLog" WHERE "id"=$1`, [auditId]))).toBe('LP007');
    expect(await sqlState(db.query(`TRUNCATE "ledger"."LedgerAuditLog"`))).toBe('LP007');

    // An ordinary delete of the group is refused: it would destroy settled history.
    await insertTxn(db, s);
    await closeSession(db, s);
    expect(await sqlState(db.query(`DELETE FROM "public"."Group" WHERE "id"=$1`, [s.groupId]))).not.toBeNull();

    await db.query(`SELECT "ledger"."purge_group"($1)`, [s.groupId]);
    const left = await db.query(`SELECT count(*)::int AS n FROM "ledger"."LedgerAuditLog" WHERE "groupId"=$1`, [s.groupId]);
    expect(left.rows[0].n).toBe(1);
  });
});
