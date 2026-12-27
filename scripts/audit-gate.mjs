// The dependency-audit gate CI runs (and a release can run by hand):
//
//   - any CRITICAL advisory anywhere in the tree fails;
//   - any HIGH advisory in what ships fails, unless it is on the risk-acceptance list below, every
//     path to it runs through a package that never loads at runtime, and its acceptance has not
//     expired.
//
// Why not plain `npm audit --omit=dev --audit-level=high`: the Prisma CLI is a dev dependency, but
// @prisma/client lists it as a PEER, and npm audit counts peers as shipped. The CLI's advisories
// (deepmerge-ts, mysql2) are in build tooling only, have no fix short of a downgrade, and would
// otherwise block every merge - which in practice means someone turns the check off.
import { execSync } from 'node:child_process';

const run = (args) => {
  try {
    // Fixed arguments only - nothing from outside reaches this command line.
    return JSON.parse(execSync(`npm ${args.join(' ')}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch (err) {
    // npm audit exits non-zero when it finds anything; the JSON is still on stdout.
    if (err.stdout) return JSON.parse(err.stdout);
    throw err;
  }
};

/// Accepted risks. Each needs: why it cannot ship, the only packages it may be reached through, and
/// an expiry - after which the gate fails again and someone has to look.
const ACCEPTED = [
  {
    advisory: 'GHSA-ggr8-5vv4-36mx',
    package: 'deepmerge-ts',
    onlyThrough: ['prisma'],
    until: '2027-01-31',
    why: 'Used by the Prisma CLI config loader (@prisma/config) at build/migrate time only; the server loads @prisma/client, never the CLI. Fix requires Prisma upstream.',
  },
  {
    advisory: 'GHSA-3f6p-5ww8-9rcr',
    package: 'mysql2',
    onlyThrough: ['prisma'],
    until: '2027-01-31',
    why: 'MySQL driver bundled with the Prisma CLI; this project uses PostgreSQL through @prisma/adapter-pg and never loads it.',
  },
];

const today = new Date().toISOString().slice(0, 10);
const all = run(['audit', '--json']);
const shipped = run(['audit', '--json', '--omit=dev']);
const tree = run(['ls', '--all', '--omit=dev', '--json']);

/// Every dependency path (package names, root first) to `name` in the production tree.
function pathsTo(name, node = tree, trail = []) {
  const out = [];
  for (const [dep, child] of Object.entries(node.dependencies ?? {})) {
    const here = [...trail, dep];
    if (dep === name) out.push(here);
    out.push(...pathsTo(name, child, here));
  }
  return out;
}

const failures = [];
const notes = [];
for (const [pkg, v] of Object.entries(all.vulnerabilities ?? {})) {
  if (v.severity === 'critical') failures.push(`CRITICAL ${pkg} (${v.via.map((x) => (typeof x === 'string' ? x : x.url)).join(', ')})`);
}
for (const [pkg, v] of Object.entries(shipped.vulnerabilities ?? {})) {
  for (const via of v.via) {
    if (typeof via === 'string' || (via.severity !== 'high' && via.severity !== 'critical')) continue;
    const id = via.url.split('/').pop();
    const accepted = ACCEPTED.find((a) => a.advisory === id && a.package === pkg);
    if (!accepted) {
      failures.push(`HIGH in shipped code: ${pkg} ${via.url} - ${via.title}`);
      continue;
    }
    if (accepted.until < today) {
      failures.push(`HIGH ${pkg} ${id}: risk acceptance expired on ${accepted.until} - review it`);
      continue;
    }
    const paths = pathsTo(pkg);
    const escaping = paths.filter((p) => !p.some((step) => accepted.onlyThrough.includes(step)));
    if (escaping.length) {
      failures.push(`HIGH ${pkg} ${id}: now reachable outside ${accepted.onlyThrough.join('/')}: ${escaping.map((p) => p.join(' > ')).join('; ')}`);
      continue;
    }
    notes.push(`accepted until ${accepted.until}: ${pkg} ${id} (only via ${accepted.onlyThrough.join('/')})`);
  }
}

const counts = all.metadata?.vulnerabilities ?? {};
console.log(`npm audit (whole tree): critical ${counts.critical ?? 0}, high ${counts.high ?? 0}, moderate ${counts.moderate ?? 0}, low ${counts.low ?? 0}`);
for (const n of notes) console.log(`  ${n}`);
if (failures.length) {
  console.error('\nAudit gate FAILED:');
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log('\nAudit gate passed.');
