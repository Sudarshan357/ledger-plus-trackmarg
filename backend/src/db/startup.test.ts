// The server's start-up schema check (services/startup.ts), against real databases at three states.
// It exists because new code pointed at an old database started normally and then answered sign-up
// with "Something went wrong on our end." (P2021: the challenge table did not exist).
import { afterAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { runMigrations } from './migrate.js';
import { assertSchemaCurrent, describeDatabase } from '../services/startup.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, '../../../prisma/migrations');
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL!;
const created: string[] = [];
const clients: PrismaClient[] = [];

afterAll(async () => {
  for (const c of clients) await c.$disconnect().catch(() => undefined);
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  for (const name of created) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
  await admin.end();
});

async function database(until?: string): Promise<{ url: string; db: PrismaClient }> {
  const name = `ledger_start_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`);
  await admin.end();
  created.push(name);
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  const url = u.toString();
  if (until !== 'none') await runMigrations(url, { migrationsDir, ...(until ? { until } : {}) });
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  clients.push(db);
  return { url, db };
}

describe('start-up schema check', () => {
  it('passes for a database with every migration', async () => {
    const { url, db } = await database();
    await expect(assertSchemaCurrent(db, migrationsDir, { isProduction: false, databaseUrl: url })).resolves.toBeUndefined();
  });

  it('refuses a database at production\'s pre-release schema (0010), and says not to run new code against a shared one', async () => {
    const { db } = await database('0010_ledger_mode.sql');
    const remote = 'postgresql://user:secret@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres';
    const err = await assertSchemaCurrent(db, migrationsDir, { isProduction: false, databaseUrl: remote }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain('0011_workspace_type_invites_settlement_events.sql');
    expect(message).toContain('0014_pin_attempt_budget.sql');
    expect(message).toContain('npm run dev');
    expect(message).toContain('not a local database');
    // The message names where, never with what credentials.
    expect(message).toContain('aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres');
    expect(message).not.toContain('secret');
  });

  it('refuses a database that was never migrated (no migration record at all)', async () => {
    const { url, db } = await database('none');
    const err = await assertSchemaCurrent(db, migrationsDir, { isProduction: true, databaseUrl: url }).catch((e: Error) => e);
    expect((err as Error).message).toContain('0000_public_baseline.sql');
    expect((err as Error).message).toContain('npm run db:migrate');
  });

  it('describes a database by host, port and name only', () => {
    expect(describeDatabase('postgresql://u:p@host.example:6543/db')).toBe('host.example:6543/db');
    expect(describeDatabase(undefined)).toBe('(no database configured)');
  });
});
