// Starts a real, throwaway PostgreSQL for the test run and migrates it with the production
// migration runner.
//
// Real Postgres rather than a mock or an in-process emulator on purpose: the guarantees under
// test - row locks, unique-index waits between concurrent transactions, triggers, READ COMMITTED
// re-evaluation - are properties of the database engine. A fake would prove nothing about them.
//
// Set TEST_DATABASE_URL to run against an existing, EMPTY database instead (CI with a Postgres
// service container, for instance). The suite creates and drops its own databases there too.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import { Client } from 'pg';
import { runMigrations } from '../db/migrate.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, '../../../prisma/migrations');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

export default async function setup(): Promise<() => Promise<void>> {
  let adminUrl = process.env.TEST_DATABASE_URL ?? '';
  let pgInstance: EmbeddedPostgres | null = null;
  let dataDir = '';

  const stop = async () => {
    if (pgInstance) {
      await pgInstance.stop().catch(() => undefined);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };

  let databaseUrl = '';
  try {
    if (!adminUrl) {
      const port = await freePort();
      dataDir = path.join(os.tmpdir(), `ledger-plus-test-${process.pid}-${Date.now()}`);
      pgInstance = new EmbeddedPostgres({
        databaseDir: dataDir,
        user: 'postgres',
        password: 'postgres',
        port,
        persistent: false,
        // Supabase clusters are UTF-8. Left to itself initdb on Windows picks WIN1252, which
        // cannot even store the migrations' own comments.
        initdbFlags: ['--encoding=UTF8', '--locale=C'],
        onLog: () => undefined,
        onError: () => undefined,
      });
      await pgInstance.initialise();
      await pgInstance.start();
      adminUrl = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
    }

    const dbName = `ledger_test_${Date.now()}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(
      `CREATE DATABASE "${dbName}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`,
    );
    await admin.end();

    const url = new URL(adminUrl);
    url.pathname = `/${dbName}`;
    databaseUrl = url.toString();

    await runMigrations(databaseUrl, { migrationsDir });

    // The least-privilege login role production uses (0013, docs/DATABASE_ROLES.md), so the suite
    // can run the app as it: TEST_AS_RUNTIME_ROLE=1. Migrations and operator-only fixtures keep the
    // owner connection (TEST_OWNER_DATABASE_URL).
    const owner = new Client({ connectionString: databaseUrl });
    await owner.connect();
    try {
      const exists = (await owner.query(`SELECT 1 FROM pg_roles WHERE rolname = 'ledger_test_app'`)).rowCount === 1;
      await owner.query(
        `${exists ? 'ALTER' : 'CREATE'} ROLE "ledger_test_app" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT PASSWORD 'ledger-test-app'`,
      );
      await owner.query(`GRANT "ledger_runtime" TO "ledger_test_app"`);
      await owner.query(`GRANT CONNECT ON DATABASE "${dbName}" TO "ledger_test_app"`);
    } finally {
      await owner.end();
    }
  } catch (err) {
    // A failed setup never reaches the teardown below, so the database process would otherwise
    // outlive the run and hold the test runner open.
    await stop();
    throw err;
  }

  // Inherited by the test workers, which are started after this returns. env.ts reads these at
  // import time, so they must be in place before any test imports the app.
  const runtimeUrl = new URL(databaseUrl);
  runtimeUrl.username = 'ledger_test_app';
  runtimeUrl.password = 'ledger-test-app';
  process.env.TEST_OWNER_DATABASE_URL = databaseUrl;
  process.env.TEST_RUNTIME_DATABASE_URL = runtimeUrl.toString();
  process.env.DATABASE_URL = process.env.TEST_AS_RUNTIME_ROLE === '1' ? runtimeUrl.toString() : databaseUrl;
  process.env.DIRECT_URL = databaseUrl;
  process.env.TEST_ADMIN_DATABASE_URL = adminUrl;
  process.env.SESSION_SECRET = 'test-session-secret-not-for-production-use-0123456789';
  process.env.NODE_ENV = 'test';
  // The support console is exercised with MFA on, exactly as production requires it.
  process.env.LEDGER_SUPPORT_PASSWORD = 'test-support-password-0123456789';
  process.env.LEDGER_SUPPORT_TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

  return async () => {
    if (pgInstance) {
      await pgInstance.stop().catch(() => undefined);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };
}
