// What the server checks before it takes a single request - in development as well as production.
//
// Without this, code that is ahead of its database starts normally and then fails on the first write
// to a table it expects: sign-up answered "Something went wrong on our end." because the database it
// pointed at had none of the migrations the code needs. A server that cannot work says so at start,
// in words, instead.
import type { PrismaClient } from '@prisma/client';
import { missingMigrations } from './dbPrivileges.js';

/// host:port/database of a connection string - never the user or password.
export function describeDatabase(url: string | undefined): string {
  try {
    const u = new URL(url ?? '');
    return `${u.hostname}:${u.port || '5432'}${u.pathname}`;
  } catch {
    return '(no database configured)';
  }
}

export function isLocalDatabase(url: string | undefined): boolean {
  try {
    return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(url ?? '').hostname);
  } catch {
    return false;
  }
}

/// Throws, with what to do about it, when the database is missing any migration this code ships.
export async function assertSchemaCurrent(
  db: PrismaClient,
  migrationsDir: string,
  options: { isProduction: boolean; databaseUrl: string | undefined },
): Promise<void> {
  const missing = await missingMigrations(db, migrationsDir);
  if (missing.length === 0) return;
  const where = describeDatabase(options.databaseUrl);
  if (options.isProduction) {
    throw new Error(`The database (${where}) is missing migrations ${missing.join(', ')}. Run them (npm run db:migrate, as the owner) before deploying this build.`);
  }
  throw new Error(
    [
      `The database this server points at (${where}) is missing migrations ${missing.join(', ')}, which this code needs.`,
      isLocalDatabase(options.databaseUrl)
        ? 'Run "npm run db:migrate" against it, or use "npm run dev", which starts and migrates the local database.'
        : 'It is not a local database - quite possibly production. Do not run new code against it: use "npm run dev", which runs on the local database with every migration applied. Migrating a shared database is a release step (docs/STAGING.md), not a development one.',
    ].join('\n'),
  );
}
