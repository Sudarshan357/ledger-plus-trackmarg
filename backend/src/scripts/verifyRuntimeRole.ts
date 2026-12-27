// The least-privilege gate: connects with DATABASE_URL - exactly what the running app uses - and
// checks, as that role, every power it must not have. Exits non-zero if any check fails.
// See docs/DATABASE_ROLES.md.
//
// Run with: npm run db:verify-roles
import '../env.js';
import { prisma } from '../db/prisma.js';
import { config } from '../env.js';
import { checkRuntimePrivileges, migrationsDirOf, missingMigrations } from '../services/dbPrivileges.js';

async function main(): Promise<void> {
  const checks = await checkRuntimePrivileges(prisma);
  const missing = await missingMigrations(prisma, migrationsDirOf(config.projectRoot));
  checks.push({ check: 'schema has every migration this build ships', ok: missing.length === 0, detail: missing.length ? `missing ${missing.join(', ')}` : 'up to date' });
  for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.check}  (${c.detail})`);
  const failed = checks.filter((c) => !c.ok).length;
  console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed.');
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

main().catch(async (err) => {
  console.error('Could not run the checks:', err instanceof Error ? err.message : err);
  await prisma.$disconnect().catch(() => undefined);
  process.exit(2);
});
