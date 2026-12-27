// R. Database migrations: a clean database, an upgraded database carrying real legacy data
// (including a settlement already corrupted by the old bug), idempotent re-runs, and the checksum
// guard against edited migrations.
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { runMigrations } from './migrate.js';
import { verifyGroupIntegrity } from '../services/integrity.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, '../../../prisma/migrations');
const allMigrations = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL!;
const created: string[] = [];

async function freshDatabase(): Promise<string> {
  const name = `ledger_mig_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`);
  await admin.end();
  created.push(name);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

async function withClient<T>(url: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

afterAll(async () => {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  for (const name of created) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
  await admin.end();
});

describe('R. migrations', () => {
  it('builds a clean database, and a second run applies nothing', async () => {
    const url = await freshDatabase();
    expect(await runMigrations(url, { migrationsDir })).toEqual(allMigrations);
    expect(await runMigrations(url, { migrationsDir })).toEqual([]);
    const triggers = await withClient(url, (c) =>
      c.query(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'Ledger%' ORDER BY tgname`),
    );
    expect(triggers.rows.map((r) => r.tgname)).toEqual(
      expect.arrayContaining(['LedgerTransaction_guard', 'LedgerSession_guard', 'LedgerSettlement_guard', 'LedgerAuditLog_append_only']),
    );
  });

  it('refuses to run when an applied migration was edited', async () => {
    const url = await freshDatabase();
    await runMigrations(url, { migrationsDir });
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-migrations-'));
    for (const f of allMigrations) fs.copyFileSync(path.join(migrationsDir, f), path.join(copy, f));
    fs.appendFileSync(path.join(copy, '0001_init_ledger.sql'), '\n-- edited after the fact\n');
    await expect(runMigrations(url, { migrationsDir: copy })).rejects.toThrow(/contents have changed/);
    fs.rmSync(copy, { recursive: true, force: true });
  });

  it('upgrades a legacy database with corrupted history, keeps it running, and lets the verifier report the corruption', async () => {
    const url = await freshDatabase();
    await runMigrations(url, { migrationsDir, until: '0005_edit_transaction_approval.sql' });

    await withClient(url, async (c) => {
      await c.query(`INSERT INTO "public"."Group" ("id","code","name") VALUES ('g1','LEG001','Legacy Traders')`);
      for (const [id, phone, name] of [['u1', '9000000001', 'Legacy A'], ['u2', '9000000002', 'Legacy B']]) {
        await c.query(`INSERT INTO "public"."User" ("id","groupId","role","name","phone","passwordHash","updatedAt") VALUES ($1,'g1','admin',$3,$2,'x:y',now())`, [id, phone, name]);
        await c.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId") VALUES ($1,'g1',$2)`, [`m-${id}`, id]);
      }
      await c.query(`INSERT INTO "ledger"."LedgerSession" ("id","groupId","seq","status","closedAt","closedById") VALUES ('s1','g1',1,'closed',now(),'u1')`);
      await c.query(`INSERT INTO "ledger"."LedgerSession" ("id","groupId","seq") VALUES ('s2','g1',2)`);
      await c.query(`INSERT INTO "ledger"."LedgerTransaction" ("id","groupId","sessionId","ownerId","type","category","amount","date","createdById","updatedAt")
                     VALUES ('t1','g1','s1','u1','received','Sales',1000,'2026-01-10','u1',now()),
                            ('t2','g1','s1','u2','expense','Labour',100,'2026-01-11','u2',now()),
                            ('t3','g1','s2','ghost-user','expense','Other',5,'2026-02-01','u1',now())`);
      await c.query(`INSERT INTO "ledger"."LedgerSettlement" ("id","groupId","sessionId","seq","startedAt","closedAt","totalReceived","totalExpense","totalProfit","sharePerPartner","fromUserId","fromUserName","toUserId","toUserName","amount","originalAmount","summary","createdById")
                     VALUES ('st1','g1','s1',1,now(),now(),1000,100,900,450,'u1','Legacy A','u2','Legacy B',550,550,
                     '{"transactionCount":2,"partners":[{"userId":"u1","name":"Legacy A"},{"userId":"u2","name":"Legacy B"}],"transactions":[]}','u1')`);
      // The old bug: a closed-session entry edited after its settlement was frozen.
      await c.query(`UPDATE "ledger"."LedgerTransaction" SET "amount" = 1200 WHERE "id" = 't1'`);
      await c.query(`INSERT INTO "ledger"."LedgerApproval" ("id","groupId","kind","requestedById","payload","sessionId") VALUES ('a1','g1','close_session','u1','{}','s2')`);
      await c.query(`INSERT INTO "ledger"."LedgerAuditLog" ("id","groupId","userId","userName","action") VALUES ('al1','g1','support','Support console','support.frozen'), ('al2','g1','u1','Legacy A','transaction.created')`);
    });

    const applied = await runMigrations(url, { migrationsDir });
    expect(applied).toEqual(allMigrations.filter((f) => f > '0005_edit_transaction_approval.sql'));

    await withClient(url, async (c) => {
      const settlement = (await c.query(`SELECT "version","transactionDigest","sessionVersion" FROM "ledger"."LedgerSettlement" WHERE "id"='st1'`)).rows[0];
      expect(settlement.version).toBe(1);
      expect(settlement.transactionDigest).toMatch(/^[0-9a-f]{64}$/);
      expect((await c.query(`SELECT "actorType" FROM "ledger"."LedgerAuditLog" WHERE "id"='al1'`)).rows[0].actorType).toBe('support');

      // The orphaned owner did not block the deploy; the constraint guards new rows only.
      const fk = (await c.query(`SELECT convalidated FROM pg_constraint WHERE conname = 'LedgerTransaction_ownerId_fkey'`)).rows[0];
      expect(fk.convalidated).toBe(false);

      // From now on the legacy closed session is immutable too.
      await expect(c.query(`UPDATE "ledger"."LedgerTransaction" SET "amount" = 1 WHERE "id" = 't2'`)).rejects.toMatchObject({ code: 'LP001' });
      await expect(c.query(`INSERT INTO "ledger"."LedgerTransaction" ("id","groupId","sessionId","ownerId","type","category","amount","date","createdById","updatedAt") VALUES ('t9','g1','s2','ghost-user','expense','Other',1,'2026-02-01','u1',now())`)).rejects.toMatchObject({ code: 'LP003' });
    });

    const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    try {
      const issues = await verifyGroupIntegrity('g1', client);
      expect(issues.map((i) => i.kind)).toContain('figures_mismatch');
      expect(issues.find((i) => i.kind === 'figures_mismatch')?.detail).toContain('st1');
    } finally {
      await client.$disconnect();
    }

    expect(await runMigrations(url, { migrationsDir })).toEqual([]);
  });
});
