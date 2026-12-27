// Reports every settled session whose stored settlement does not reconcile with its entries.
// Read-only. Exit code 1 when any issue is found, so it can gate a deploy or run on a schedule.
//
// Run with: npm run db:verify
import '../env.js';
import { prisma } from '../db/prisma.js';
import { verifyAllGroups } from '../services/integrity.js';

async function main(): Promise<void> {
  // Constraints still NOT VALID guard new writes only. Once the issues below are repaired, run
  // SELECT * FROM ledger.validate_pending_constraints(); to validate them against existing rows.
  const unvalidated = await prisma.$queryRaw<Array<{ table_name: string; constraint_name: string }>>`
    SELECT format('%I.%I', n.nspname, t.relname) AS table_name, c.conname AS constraint_name
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ledger' AND NOT c.convalidated
  `;
  if (unvalidated.length > 0) {
    console.warn(`${unvalidated.length} constraint(s) enforced for new writes but not yet validated against existing rows:`);
    for (const row of unvalidated) console.warn(`- ${row.table_name}: ${row.constraint_name}`);
  }

  const issues = await verifyAllGroups();
  if (issues.length === 0) {
    console.log('Ledger integrity verified: every settlement reconciles with its entries.');
    return;
  }
  console.error(`${issues.length} integrity issue(s):`);
  for (const issue of issues) console.error(`- [${issue.kind}] group ${issue.groupId}: ${issue.detail}`);
  process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error('Verification failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
