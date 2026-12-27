// env.ts must be imported before anything that reads process.env - notably the Prisma client,
// which picks up DATABASE_URL when it is constructed.
import { config } from './env.js';
import { buildApp } from './app.js';
import { prisma } from './db/prisma.js';
import { log } from './services/logger.js';
import { checkRuntimePrivileges, migrationsDirOf } from './services/dbPrivileges.js';
import { assertSchemaCurrent, describeDatabase } from './services/startup.js';

import fs from 'node:fs';

/// Before taking traffic: the schema must have every migration this code ships - in development too,
/// where code ahead of its database otherwise starts and then fails at the first write. In
/// production (migrations run separately, as the owner - docs/DATABASE_ROLES.md) the connection
/// should also have no more power than the runtime role. A failed start leaves the previous release
/// serving.
async function startupChecks(): Promise<void> {
  console.log(`Database: ${describeDatabase(config.databaseUrl)}`);
  try {
    await assertSchemaCurrent(prisma, migrationsDirOf(config.projectRoot), { isProduction: config.isProduction, databaseUrl: config.databaseUrl });
  } catch (err) {
    log.error('startup.schema_behind', { message: err instanceof Error ? err.message.split('\n')[0] : 'unknown' });
    throw err;
  }
  if (!config.isProduction) return;
  const failed = (await checkRuntimePrivileges(prisma)).filter((c) => !c.ok);
  for (const c of failed) log.error('startup.db_privilege', { check: c.check, detail: c.detail });
  if (failed.length && process.env.DATABASE_REQUIRE_RUNTIME_ROLE === '1') {
    throw new Error(`The database connection has more power than the runtime role (${failed.length} check(s) failed). See docs/DATABASE_ROLES.md.`);
  }
}

startupChecks()
  .then(() => {
    const app = buildApp();
    app.listen(config.port, config.host, () => {
      console.log(`Ledger+ API listening on http://${config.host}:${config.port}`);
      // Says plainly whether this process is also serving the built frontend. In dev it is not
      // (Vite owns that), and the difference is otherwise only visible as a confusing 404.
      console.log(
        fs.existsSync(config.distDir)
          ? `Serving frontend from ${config.distDir}`
          : `No build at ${config.distDir} - API only (run "npm run build" to serve the app too)`,
      );
    });
  })
  .catch((err) => {
    console.error('Refusing to start:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
