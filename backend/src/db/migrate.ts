// Applies prisma/migrations/*.sql in filename order, once each, tracked in ledger._migrations.
//
// Lives here, separate from the CLI in scripts/applyMigrations.ts, so the test suite can migrate a
// throwaway database with exactly the code production uses rather than a copy of it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Client } from 'pg';

export interface MigrationOptions {
  migrationsDir: string;
  /// Stop after this file (inclusive). Used by the upgrade test to build a database as it stood
  /// before a migration, load legacy data into it, and then apply the rest.
  until?: string;
  log?: (line: string) => void;
  /// TLS for the connection (see DATABASE_SSL in env.ts). Omitted: none.
  ssl?: false | { rejectUnauthorized: boolean; ca?: string };
}

/// One key for "a migrator is running", whichever machine it runs on.
const MIGRATION_LOCK_KEY = 'ledger_plus_migrations';

/// The same file, whatever line endings the checkout gave it. A Windows clone turns LF into CRLF,
/// which changes the bytes - and would make an untouched, already-applied migration look edited.
function checksums(sql: string): string[] {
  const hash = (text: string) => crypto.createHash('sha256').update(text).digest('hex');
  const lf = sql.replace(/\r\n/g, '\n');
  return [...new Set([hash(sql), hash(lf), hash(lf.replace(/\n/g, '\r\n'))])];
}

export async function runMigrations(url: string, options: MigrationOptions): Promise<string[]> {
  const log = options.log ?? (() => undefined);
  const files = fs
    .readdirSync(options.migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .filter((name) => !options.until || name <= options.until);

  const appliedNow: string[] = [];
  const client = new Client({ connectionString: url, ...(options.ssl ? { ssl: options.ssl } : {}) });
  await client.connect();
  // Two migrators at once - a laptop deploy and a CI build, say - would race the same DDL. The
  // second waits here until the first has finished, then finds everything already applied.
  await client.query('SELECT pg_advisory_lock(hashtext($1))', [MIGRATION_LOCK_KEY]);
  try {
    // Bootstrap the tracking table. Both statements are idempotent, so a re-run on an
    // already-migrated database is a no-op rather than an error.
    await client.query('CREATE SCHEMA IF NOT EXISTS "ledger"');
    await client.query(`
      CREATE TABLE IF NOT EXISTS "ledger"."_migrations" (
        "name"       TEXT PRIMARY KEY,
        "checksum"   TEXT NOT NULL,
        "appliedAt"  TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const applied = new Map<string, string>(
      (await client.query<{ name: string; checksum: string }>(
        'SELECT "name", "checksum" FROM "ledger"."_migrations"',
      )).rows.map((row) => [row.name, row.checksum]),
    );

    for (const name of files) {
      const sql = fs.readFileSync(path.join(options.migrationsDir, name), 'utf8');
      const [checksum, ...equivalents] = checksums(sql);
      const previous = applied.get(name);

      if (previous) {
        // An already-applied migration whose contents changed means the file was edited after
        // the fact - the database and the repo have silently diverged. Refuse rather than guess.
        if (previous !== checksum && !equivalents.includes(previous)) {
          throw new Error(
            `Migration ${name} was already applied but its contents have changed.\n` +
              'Add a new migration file instead of editing an applied one.',
          );
        }
        log(`- ${name} (already applied)`);
        continue;
      }

      // Each migration runs in its own transaction, so a failure half-way leaves the schema
      // exactly as it was rather than partially built.
      await client.query('BEGIN');
      try {
        // A migration that has to wait for a lock gives up rather than queueing every application
        // query behind its own ACCESS EXCLUSIVE request. Retry it when the table is quiet.
        await client.query("SET LOCAL lock_timeout = '15s'");
        await client.query(sql);
        await client.query('INSERT INTO "ledger"."_migrations" ("name", "checksum") VALUES ($1, $2)', [
          name,
          checksum,
        ]);
        await client.query('COMMIT');
        appliedNow.push(name);
        log(`+ ${name} applied`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return appliedNow;
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
}
