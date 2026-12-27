// Migration 0013: the app's runtime role, checked from inside it. Raw SQL against real Postgres as
// the least-privilege login role the suite provisions (test/globalSetup.ts) - every refusal below is
// the database's, not the application's.
import { afterAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { runMigrations } from './migrate.js';
import { checkRuntimePrivileges } from '../services/dbPrivileges.js';
import { scramVerifier } from '../scripts/provisionRuntimeRole.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, '../../../prisma/migrations');
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL!;
const ownerUrl = process.env.TEST_OWNER_DATABASE_URL!;
const runtimeUrl = process.env.TEST_RUNTIME_DATABASE_URL!;
const created: string[] = [];
const closers: Array<() => Promise<unknown>> = [];

afterAll(async () => {
  for (const close of closers) await close().catch(() => undefined);
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  for (const name of created) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
  await admin.end();
});

async function connect(url: string): Promise<Client> {
  const c = new Client({ connectionString: url });
  await c.connect();
  closers.push(() => c.end());
  return c;
}

function prismaAt(url: string): PrismaClient {
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  closers.push(() => client.$disconnect());
  return client;
}

async function sqlState(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? 'unknown';
  }
}

describe('U. the runtime role (0013)', () => {
  it('passes every least-privilege check as the runtime role, and fails them as the owner', async () => {
    const asRuntime = await checkRuntimePrivileges(prismaAt(runtimeUrl));
    expect(asRuntime.filter((c) => !c.ok)).toEqual([]);
    expect(asRuntime.length).toBeGreaterThanOrEqual(12);

    // The same checks against the owner's connection - what the app used before this release.
    const asOwner = await checkRuntimePrivileges(prismaAt(ownerUrl));
    const failed = asOwner.filter((c) => !c.ok).map((c) => c.check);
    expect(failed).toEqual(
      expect.arrayContaining([
        'role is a direct member of ledger_runtime',
        'owns no table, function or schema (cannot ALTER, DROP or DISABLE TRIGGER)',
        'no TRUNCATE, TRIGGER or REFERENCES on any table',
        "setting ledger.write_mode = 'maintenance' does not bypass the guards",
        'cannot run purge_group()',
      ]),
    );
  });

  it('is refused, by the database, everything that would let it rewrite or erase the books', async () => {
    const c = await connect(runtimeUrl);
    expect(await sqlState(c.query(`CREATE TABLE "ledger"."x" (id int)`))).toBe('42501');
    expect(await sqlState(c.query(`CREATE TABLE "public"."x" (id int)`))).toBe('42501');
    expect(await sqlState(c.query(`ALTER TABLE "ledger"."LedgerTransaction" DISABLE TRIGGER ALL`))).toBe('42501');
    expect(await sqlState(c.query(`DROP TABLE "ledger"."LedgerAuditLog"`))).toBe('42501');
    expect(await sqlState(c.query(`TRUNCATE "ledger"."LedgerTransaction" CASCADE`))).toBe('42501');
    expect(await sqlState(c.query(`DELETE FROM "ledger"."LedgerAuditLog"`))).toBe('42501');
    expect(await sqlState(c.query(`DELETE FROM "ledger"."LedgerSettlement"`))).toBe('42501');
    expect(await sqlState(c.query(`INSERT INTO "ledger"."_migrations" ("name", "checksum") VALUES ('9999_x.sql', 'x')`))).toBe('42501');
    expect(await sqlState(c.query(`SELECT "ledger"."purge_group"('g')`))).toBe('42501');
    expect(await sqlState(c.query(`SET session_replication_role = replica`))).toBe('42501');
    expect(await sqlState(c.query(`SET ROLE postgres`))).toBe('42501');

    // Maintenance mode is a GUC anyone can set - and for this role it changes nothing: the guard on
    // the audit log still refuses an update.
    const auditId = `audit-${crypto.randomUUID()}`;
    await c.query(`INSERT INTO "ledger"."LedgerAuditLog" ("id","groupId","userId","userName","action") VALUES ($1,'g-none','u-none','x','test.row')`, [auditId]);
    await c.query('BEGIN');
    await c.query(`SELECT set_config('ledger.write_mode', 'maintenance', true)`);
    expect((await c.query(`SELECT "ledger"."write_mode"() AS m`)).rows[0].m).toBe('');
    expect(await sqlState(c.query(`UPDATE "ledger"."LedgerAuditLog" SET "action" = 'x' WHERE "id" = $1`, [auditId]))).toBe('LP007');
    await c.query('ROLLBACK');
    // 'amend', the app's own approved-amendment mode, is kept.
    await c.query('BEGIN');
    await c.query(`SELECT set_config('ledger.write_mode', 'amend', true)`);
    expect((await c.query(`SELECT "ledger"."write_mode"() AS m`)).rows[0].m).toBe('amend');
    await c.query('ROLLBACK');

    // The owner (an operator, migrations) still has maintenance mode.
    const owner = await connect(ownerUrl);
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('ledger.write_mode', 'maintenance', true)`);
    expect((await owner.query(`SELECT "ledger"."write_mode"() AS m`)).rows[0].m).toBe('maintenance');
    await owner.query('ROLLBACK');
  });

  it("closes Supabase's default API grants: the anon key cannot read PIN hashes before, or after a grant comes back", async () => {
    const admin = await connect(adminUrl);
    for (const role of ['anon', 'authenticated']) {
      await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE "${role}" NOLOGIN; END IF; END $$`);
    }
    const name = `ledger_supa_${crypto.randomBytes(4).toString('hex')}`;
    await admin.query(`CREATE DATABASE "${name}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`);
    created.push(name);
    const u = new URL(adminUrl);
    u.pathname = `/${name}`;
    const url = u.toString();

    // What a Supabase project starts with: whatever the owner creates in public, the API roles get.
    const c = await connect(url);
    await c.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated`);
    await runMigrations(url, { migrationsDir, until: '0012_passkeys_sessions_recovery.sql' });
    await c.query(`INSERT INTO "public"."Group" ("id","code","name") VALUES ('g','TM9001','g')`);
    await c.query(`INSERT INTO "public"."User" ("id","groupId","role","name","phone","passwordHash","updatedAt") VALUES ('u','g','admin','Asha','9000000001','salt:hash',now())`);
    const readAsAnon = async () => {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE anon');
      try {
        return (await c.query(`SELECT "phone", "passwordHash" FROM "public"."User"`)).rows;
      } finally {
        await c.query('ROLLBACK');
      }
    };
    // The exposure, reproduced: before 0013 the API role reads phone numbers and PIN hashes.
    expect(await readAsAnon()).toEqual([{ phone: '9000000001', passwordHash: 'salt:hash' }]);

    await runMigrations(url, { migrationsDir });
    expect(await sqlState(readAsAnon())).toBe('42501');
    // A grant coming back (a dashboard click): row-level security still shows it nothing.
    await c.query(`GRANT SELECT ON "public"."User" TO anon`);
    expect(await readAsAnon()).toEqual([]);
    await c.query(`REVOKE SELECT ON "public"."User" FROM anon`);
    // A table a LATER migration creates in public is not handed to the API roles either.
    await c.query(`CREATE TABLE "public"."LaterTable" (id int)`);
    expect((await c.query(`SELECT has_table_privilege('anon', '"public"."LaterTable"', 'SELECT') AS x`)).rows[0].x).toBe(false);
    expect((await c.query(`SELECT has_table_privilege('ledger_runtime', '"public"."LaterTable"', 'SELECT') AS x`)).rows[0].x).toBe(true);
  });

  it('provisions the login role with a SCRAM verifier identical to the one PostgreSQL computes itself', async () => {
    const admin = await connect(adminUrl);
    const role = `ledger_scram_${crypto.randomBytes(3).toString('hex')}`;
    const password = 'correct horse battery staple 0123';
    closers.push(() => admin.query(`DROP ROLE IF EXISTS "${role}"`));
    await admin.query(`SET password_encryption = 'scram-sha-256'`);
    await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
    const stored = (await admin.query(`SELECT rolpassword FROM pg_authid WHERE rolname = $1`, [role])).rows[0].rolpassword as string;
    const m = /^SCRAM-SHA-256\$(\d+):([^$]+)\$/.exec(stored)!;
    expect(scramVerifier(password, Buffer.from(m[2], 'base64'), Number(m[1]))).toBe(stored);
  });
});
