// Migration 0011 - workspace type, membership limits, invites, individual settlement events - applied
// to a database that already holds accounts, including one that was broken into the way the audit
// found (a stranger joined an individual account by its group code). Raw SQL against real Postgres:
// these are the guarantees that hold whatever the application does.
import { afterAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { runMigrations } from './migrate.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, '../../../prisma/migrations');
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL!;
const created: string[] = [];
const clients: Client[] = [];

afterAll(async () => {
  for (const c of clients) await c.end().catch(() => undefined);
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  for (const name of created) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
  await admin.end();
});

async function freshDatabase(): Promise<string> {
  const name = `ledger_mig11_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`);
  await admin.end();
  created.push(name);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

async function connect(url: string): Promise<Client> {
  const c = new Client({ connectionString: url });
  await c.connect();
  clients.push(c);
  return c;
}

async function sqlState(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? 'unknown';
  }
}

async function addUser(c: Client, groupId: string, userId: string, phone: string) {
  await c.query(
    `INSERT INTO "public"."User" ("id","groupId","role","name","phone","passwordHash","updatedAt") VALUES ($1,$2,'admin',$1,$3,'x:y',now())`,
    [userId, groupId, phone],
  );
}

describe('S. migration 0011 on an existing database', () => {
  it('types every workspace from its founder, suspends a member who should never have got in, and enforces membership from then on', async () => {
    const url = await freshDatabase();
    await runMigrations(url, { migrationsDir, until: '0010_ledger_mode.sql' });
    const c = await connect(url);

    // A two-partner partnership, a solo individual account, and an individual account a stranger
    // joined by its group code before joins were refused.
    for (const [g, code] of [['g-part', 'TM1001'], ['g-ind', 'TM1002'], ['g-hijacked', 'TM1003']]) {
      await c.query(`INSERT INTO "public"."Group" ("id","code","name") VALUES ($1,$2,$1)`, [g, code]);
    }
    await addUser(c, 'g-part', 'u-p1', '9200000001');
    await addUser(c, 'g-part', 'u-p2', '9200000002');
    await addUser(c, 'g-ind', 'u-i1', '9200000003');
    await addUser(c, 'g-hijacked', 'u-victim', '9200000004');
    await addUser(c, 'g-hijacked', 'u-intruder', '9200000005');
    const member = (id: string, g: string, u: string, role: string, mode: string, at: string) =>
      c.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId","role","mode","joinedAt") VALUES ($1,$2,$3,$4,$5,$6)`, [id, g, u, role, mode, at]);
    await member('m1', 'g-part', 'u-p1', 'owner', 'partnership', '2026-01-01');
    await member('m2', 'g-part', 'u-p2', 'partner', 'partnership', '2026-01-02');
    await member('m3', 'g-ind', 'u-i1', 'owner', 'individual', '2026-01-01');
    await member('m4', 'g-hijacked', 'u-victim', 'owner', 'individual', '2026-01-01');
    await member('m5', 'g-hijacked', 'u-intruder', 'partner', 'partnership', '2026-02-01');

    expect(await runMigrations(url, { migrationsDir })).toEqual(['0011_workspace_type_invites_settlement_events.sql', '0012_passkeys_sessions_recovery.sql', '0013_runtime_role.sql', '0014_pin_attempt_budget.sql', '0015_local_test_sessions.sql', '0016_pin_sign_in.sql']);

    const types = Object.fromEntries((await c.query(`SELECT "groupId","type" FROM "ledger"."Workspace"`)).rows.map((r) => [r.groupId, r.type]));
    expect(types).toEqual({ 'g-part': 'partnership', 'g-ind': 'individual', 'g-hijacked': 'individual' });

    const suspended = (await c.query(`SELECT "userId" FROM "ledger"."LedgerMember" WHERE "suspendedAt" IS NOT NULL`)).rows.map((r) => r.userId);
    expect(suspended).toEqual(['u-intruder']);

    // From here on, the database itself refuses what the application must never do.
    await addUser(c, 'g-ind', 'u-new1', '9200000006');
    expect(await sqlState(c.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId") VALUES ('m6','g-ind','u-new1')`))).toBe('LP009');
    await addUser(c, 'g-part', 'u-new2', '9200000007');
    expect(await sqlState(c.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId") VALUES ('m7','g-part','u-new2')`))).toBe('LP010');
    // A type is never changed - not to admit a member, not for any reason.
    expect(await sqlState(c.query(`UPDATE "ledger"."Workspace" SET "type"='partnership' WHERE "groupId"='g-ind'`))).toBe('LP002');
    // Nor can a membership be moved or retyped.
    expect(await sqlState(c.query(`UPDATE "ledger"."LedgerMember" SET "mode"='partnership' WHERE "id"='m3'`))).toBe('LP002');
    // A group with no workspace cannot gain members at all.
    await c.query(`INSERT INTO "public"."Group" ("id","code","name") VALUES ('g-untyped','TM1004','untyped')`);
    await addUser(c, 'g-untyped', 'u-new3', '9200000008');
    expect(await sqlState(c.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId") VALUES ('m8','g-untyped','u-new3')`))).toBe('LP003');
    // An individual workspace cannot be invited into.
    expect(await sqlState(c.query(
      `INSERT INTO "ledger"."LedgerInvite" ("groupId","tokenHash","createdById","expiresAt") VALUES ('g-ind',$1,'u-i1',now() + interval '1 day')`,
      [crypto.createHash('sha256').update('x').digest('hex')],
    ))).toBe('LP009');
    // TRUNCATE no longer empties the books past every row guard.
    expect(await sqlState(c.query(`TRUNCATE "ledger"."LedgerTransaction" CASCADE`))).toBe('LP007');
    expect(await sqlState(c.query(`TRUNCATE "ledger"."LedgerMember"`))).toBe('LP007');
  });

  it('admits at most one partner however many joins race', async () => {
    const url = await freshDatabase();
    await runMigrations(url, { migrationsDir });
    const setup = await connect(url);
    await setup.query(`INSERT INTO "public"."Group" ("id","code","name") VALUES ('g-race','TM2001','race')`);
    await setup.query(`INSERT INTO "ledger"."Workspace" ("groupId","type") VALUES ('g-race','partnership')`);
    await addUser(setup, 'g-race', 'u-founder', '9300000000');
    await setup.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId","role") VALUES ('m-founder','g-race','u-founder','owner')`);

    const joiners = await Promise.all(Array.from({ length: 10 }, () => connect(url)));
    for (let i = 0; i < joiners.length; i++) await addUser(setup, 'g-race', `u-j${i}`, `93000000${10 + i}`);
    // Every joiner opens a transaction first, so the inserts genuinely contend.
    await Promise.all(joiners.map((j) => j.query('BEGIN')));
    const outcomes = await Promise.all(
      joiners.map(async (j, i) => {
        const state = await sqlState(j.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId") VALUES ($1,'g-race',$2)`, [`m-j${i}`, `u-j${i}`]));
        await j.query(state ? 'ROLLBACK' : 'COMMIT');
        return state;
      }),
    );
    expect(outcomes.filter((s) => s === null)).toHaveLength(1);
    expect(outcomes.filter((s) => s === 'LP010')).toHaveLength(9);
    expect((await setup.query(`SELECT count(*)::int AS n FROM "ledger"."LedgerMember" WHERE "groupId"='g-race'`)).rows[0].n).toBe(2);
  });

  it('closes an individual session with a balance only through a settlement event that matches its entries', async () => {
    const url = await freshDatabase();
    await runMigrations(url, { migrationsDir });
    const c = await connect(url);
    await c.query(`INSERT INTO "public"."Group" ("id","code","name") VALUES ('g-own','IN0000000001','own')`);
    await c.query(`INSERT INTO "ledger"."Workspace" ("groupId","type") VALUES ('g-own','individual')`);
    await addUser(c, 'g-own', 'u-own', '9400000000');
    await c.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId","role") VALUES ('m-own','g-own','u-own','owner')`);
    await c.query(`INSERT INTO "ledger"."LedgerPerson" ("id","ownerUserId","displayName") VALUES ('person-0001','u-own','Rahul')`);
    await c.query(`INSERT INTO "ledger"."Ledger" ("id","type","ownerUserId","personId") VALUES ('l1','individual','u-own','person-0001')`);
    const session = (await c.query(`INSERT INTO "ledger"."IndividualSession" ("ledgerId","ownerUserId","seq") VALUES ('l1','u-own',1) RETURNING "id"`)).rows[0].id;
    await c.query(
      `INSERT INTO "ledger"."IndividualEntry" ("id","ledgerId","sessionId","ownerUserId","kind","amount","date","createdById")
       VALUES ('entry-0001','l1',$1,'u-own','expense',5000,'2026-09-01','u-own'), ('entry-0002','l1',$1,'u-own','payment_received',1500,'2026-09-02','u-own')`,
      [session],
    );
    const close = (reason: string, outstanding: string) =>
      c.query(
        `UPDATE "ledger"."IndividualSession" SET "status"='closed',"closedAt"=now(),"closedById"='u-own',"closeReason"=$2,"settled"=($2='settled'),"outstanding"=$3,"summary"='{}' WHERE "id"=$1`,
        [session, reason, outstanding],
      );

    // The silent write-off the audit found: a balance closed as a "new session". Refused.
    expect(await sqlState(close('new_session', '3500.00'))).toBe('LP012');
    // A frozen figure that is not what the entries add up to. Refused.
    expect(await sqlState(close('settled', '100.00'))).toBe('LP011');
    // An event for the wrong amount, or the wrong direction. Refused.
    const event = (amount: string, direction: string, kind = 'settlement') =>
      c.query(
        `INSERT INTO "ledger"."IndividualSettlement" ("sessionId","ledgerId","ownerUserId","kind","amount","direction","reason","createdById")
         VALUES ($1,'l1','u-own',$2,$3,$4,$5,'u-own')`,
        [session, kind, amount, direction, kind === 'write_off' ? 'moved away, unreachable' : null],
      );
    expect(await sqlState(event('3000.00', 'person_to_owner'))).toBe('LP011');
    expect(await sqlState(event('3500.00', 'owner_to_person'))).toBe('LP011');
    // A write-off needs a reason.
    expect(await sqlState(c.query(
      `INSERT INTO "ledger"."IndividualSettlement" ("sessionId","ledgerId","ownerUserId","kind","amount","direction","createdById") VALUES ($1,'l1','u-own','write_off',3500,'person_to_owner','u-own')`,
      [session],
    ))).toBe('23514');

    // The exact balance, the right way round: accepted, and only then can the session close - as
    // what the event says it is.
    expect(await sqlState(event('3500.00', 'person_to_owner'))).toBeNull();
    expect(await sqlState(close('written_off', '3500.00'))).toBe('LP011');
    expect(await sqlState(close('settled', '3500.00'))).toBeNull();
    // ...after which the event is as final as the session.
    expect(await sqlState(c.query(`UPDATE "ledger"."IndividualSettlement" SET "note"='edited'`))).toBe('LP004');
    expect(await sqlState(c.query(`DELETE FROM "ledger"."IndividualSettlement"`))).toBe('LP004');
  });
});
