// Applies prisma/migrations/*.sql against DIRECT_URL, in filename order, once each.
//
// Ledger+ does NOT use `prisma migrate deploy`: that records applied migrations in
// public._prisma_migrations, which belonged to the Trackmarg transport app's history. Ledger+
// keeps its own record in ledger._migrations instead. The runner itself lives in db/migrate.ts so
// the test suite migrates its databases with the same code.
//
// Run with: npm run db:migrate
import '../env.js';
import path from 'node:path';
import { config } from '../env.js';
import { runMigrations } from '../db/migrate.js';

async function main(): Promise<void> {
  const url = config.directUrl || config.databaseUrl;
  if (!url) throw new Error('DIRECT_URL (or DATABASE_URL) must be set to run migrations');
  await runMigrations(url, {
    migrationsDir: path.join(config.projectRoot, 'prisma', 'migrations'),
    log: (line) => console.log(line),
    ssl: config.directUrl ? config.directSsl : config.databaseSsl,
  });
  console.log('\nMigrations up to date.');
}

main().catch((err) => {
  console.error('Migration failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
