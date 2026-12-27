// Migration 0008 applied to an existing, healthy database with users, a closed session with its
// settlement, and an active session: nothing financial moves, and every protection still holds.
// (The corrupted-legacy upgrade through 0008 is covered by migrations.test.ts.)
import { afterAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { runMigrations } from './migrate.js';
import { verifyGroupIntegrity } from '../services/integrity.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, '../../../prisma/migrations');
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL!;
const created: string[] = [];

afterAll(async () => {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  for (const name of created) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
  await admin.end();
});

async function freshDatabase(): Promise<string> {
  const name = `ledger_mig8_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`);
  await admin.end();
  created.push(name);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

describe('R. migration 0008 on an existing healthy database', () => {
  it('links every existing entry to its partnership ledger without moving any financial state', async () => {
    const url = await freshDatabase();
    await runMigrations(url, { migrationsDir, until: '0007_pin_attempt_throttle.sql' });

    const c = new Client({ connectionString: url });
    await c.connect();
    try {
      await c.query(`INSERT INTO "public"."Group" ("id","code","name") VALUES ('g1','HEALTHY1','Healthy Traders')`);
      for (const [id, phone, name] of [['u1', '9100000001', 'Healthy A'], ['u2', '9100000002', 'Healthy B']]) {
        await c.query(`INSERT INTO "public"."User" ("id","groupId","role","name","phone","passwordHash","updatedAt") VALUES ($1,'g1','admin',$3,$2,'x:y',now())`, [id, phone, name]);
        await c.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId") VALUES ($1,'g1',$2)`, [`m-${id}`, id]);
      }
      await c.query(`INSERT INTO "ledger"."LedgerSession" ("id","groupId","seq") VALUES ('s1','g1',1)`);
      await c.query(`INSERT INTO "ledger"."LedgerTransaction" ("id","groupId","sessionId","ownerId","type","category","amount","date","createdById","updatedAt")
                     VALUES ('t1','g1','s1','u1','received','Sales',1000,'2026-01-10','u1',now()),
                            ('t2','g1','s1','u2','expense','Labour',100,'2026-01-11','u2',now())`);
      const digest = (await c.query(`SELECT "ledger"."session_transaction_digest"('s1') AS d`)).rows[0].d;
      await c.query(`UPDATE "ledger"."LedgerSession" SET "status"='closed', "closedAt"=now(), "closedById"='u1' WHERE "id"='s1'`);
      await c.query(`INSERT INTO "ledger"."LedgerSettlement" ("id","groupId","sessionId","seq","startedAt","closedAt","totalReceived","totalExpense","totalProfit","sharePerPartner","fromUserId","fromUserName","toUserId","toUserName","amount","originalAmount","summary","createdById","transactionDigest","sessionVersion")
                     VALUES ('st1','g1','s1',1,now(),now(),1000,100,900,450,'u1','Healthy A','u2','Healthy B',550,550,
                     '{"transactionCount":2,"partners":[{"userId":"u1","name":"Healthy A"},{"userId":"u2","name":"Healthy B"}],"transactions":[]}','u1',$1,3)`, [digest]);
      await c.query(`INSERT INTO "ledger"."LedgerSession" ("id","groupId","seq") VALUES ('s2','g1',2)`);
      await c.query(`INSERT INTO "ledger"."LedgerTransaction" ("id","groupId","sessionId","ownerId","type","category","amount","date","createdById","updatedAt")
                     VALUES ('t3','g1','s2','u2','received','Sales',40,'2026-02-01','u2',now())`);

      const before = {
        digests: (await c.query(`SELECT "id", "ledger"."session_transaction_digest"("id") AS d, "version" FROM "ledger"."LedgerSession" ORDER BY "id"`)).rows,
        settlement: (await c.query(`SELECT "amount"::text, "version", "transactionDigest" FROM "ledger"."LedgerSettlement" WHERE "id"='st1'`)).rows[0],
      };

      expect(await runMigrations(url, { migrationsDir })).toEqual([
        '0008_ledger_types_individual_records.sql',
        '0009_individual_sessions.sql',
        '0010_ledger_mode.sql',
        '0011_workspace_type_invites_settlement_events.sql',
        '0012_passkeys_sessions_recovery.sql',
        '0013_runtime_role.sql',
        '0014_pin_attempt_budget.sql',
        '0015_local_test_sessions.sql',
        '0016_pin_sign_in.sql',
      ]);

      const ledgers = (await c.query(`SELECT "id","type","groupId" FROM "ledger"."Ledger"`)).rows;
      expect(ledgers).toHaveLength(1);
      expect(ledgers[0]).toMatchObject({ type: 'partnership', groupId: 'g1' });
      const unlinked = (await c.query(`SELECT count(*)::int AS n FROM "ledger"."LedgerTransaction" WHERE "ledgerId" IS DISTINCT FROM $1`, [ledgers[0].id])).rows[0].n;
      expect(unlinked).toBe(0);

      const after = {
        digests: (await c.query(`SELECT "id", "ledger"."session_transaction_digest"("id") AS d, "version" FROM "ledger"."LedgerSession" ORDER BY "id"`)).rows,
        settlement: (await c.query(`SELECT "amount"::text, "version", "transactionDigest" FROM "ledger"."LedgerSettlement" WHERE "id"='st1'`)).rows[0],
      };
      expect(after).toEqual(before);

      // Protections are intact on the upgraded data.
      await expect(c.query(`UPDATE "ledger"."LedgerTransaction" SET "amount" = 1 WHERE "id" = 't1'`)).rejects.toMatchObject({ code: 'LP001' });
      await expect(c.query(`UPDATE "ledger"."LedgerTransaction" SET "ledgerId" = NULL WHERE "id" = 't3'`)).rejects.toMatchObject({ code: 'LP002' });
      await c.query(`INSERT INTO "ledger"."LedgerTransaction" ("id","groupId","sessionId","ownerId","type","category","amount","date","createdById","updatedAt")
                     VALUES ('t4','g1','s2','u1','expense','Other',5,'2026-02-02','u1',now())`);
      expect((await c.query(`SELECT "ledgerId" FROM "ledger"."LedgerTransaction" WHERE "id"='t4'`)).rows[0].ledgerId).toBe(ledgers[0].id);

      const pending = (await c.query(`SELECT * FROM "ledger"."validate_pending_constraints"()`)).rows;
      expect(pending.filter((r) => r.validated === false)).toEqual([]);
    } finally {
      await c.end();
    }

    const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    try {
      expect(await verifyGroupIntegrity('g1', client)).toEqual([]);
    } finally {
      await client.$disconnect();
    }
  });
});
