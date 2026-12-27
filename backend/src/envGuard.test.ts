// Local work never reaches the shared database: env.ts refuses any DATABASE_URL / DIRECT_URL that is
// not on this machine, unless the process is the deployed service (RENDER=true) or a deliberate
// release step (LEDGER_ALLOW_REMOTE_DB=1). The check runs at import, before any database client
// exists - so these cases load env.ts in a fresh process and never open a connection (the remote host
// is a reserved, unresolvable name).
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tsx = path.resolve(here, '../../node_modules/tsx/dist/cli.mjs');
// A folder with no .env in it: dotenv loads .env from the working directory.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-envguard-'));
const probe = path.join(dir, 'probe.mts');
fs.writeFileSync(probe, `await import(${JSON.stringify(pathToFileURL(path.join(here, 'env.ts')).href)});\nconsole.log('loaded');\n`);
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const REMOTE = 'postgresql://postgres.someproject:not-a-real-password@db.ledger-guard.invalid:6543/postgres';
const LOCAL = 'postgresql://ledger:local@127.0.0.1:54329/ledger_local';

function load(env: Record<string, string>) {
  const base: Record<string, string> = {};
  for (const k of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) if (process.env[k]) base[k] = process.env[k]!;
  const r = spawnSync(process.execPath, [tsx, probe], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...base, NODE_ENV: 'development', SESSION_SECRET: 'guard-test-secret-0123456789-0123456789', ...env },
    timeout: 60_000,
  });
  return { ok: r.status === 0 && r.stdout.includes('loaded'), out: `${r.stdout}${r.stderr}` };
}

describe('the database must be on this machine', () => {
  it('refuses a remote DATABASE_URL, naming the host and never the password', () => {
    const r = load({ DATABASE_URL: REMOTE });
    expect(r.ok).toBe(false);
    expect(r.out).toContain('Refusing to use a database that is not on this machine');
    expect(r.out).toContain('db.ledger-guard.invalid');
    expect(r.out).not.toContain('not-a-real-password');
  });

  it('refuses a remote DIRECT_URL even when DATABASE_URL is local (migrations use it)', () => {
    const r = load({ DATABASE_URL: LOCAL, DIRECT_URL: REMOTE });
    expect(r.ok).toBe(false);
    expect(r.out).toContain('DIRECT_URL points at db.ledger-guard.invalid');
  });

  it('accepts a database on this machine', () => {
    expect(load({ DATABASE_URL: LOCAL, DIRECT_URL: LOCAL }).ok).toBe(true);
    expect(load({ DATABASE_URL: 'postgresql://u:p@localhost:5432/x' }).ok).toBe(true);
  });

  it('accepts a remote database only for the deployed service or a deliberate release step', () => {
    expect(load({ DATABASE_URL: REMOTE, RENDER: 'true' }).ok).toBe(true);
    expect(load({ DATABASE_URL: REMOTE, LEDGER_ALLOW_REMOTE_DB: '1' }).ok).toBe(true);
    expect(load({ DATABASE_URL: REMOTE, LEDGER_ALLOW_REMOTE_DB: 'yes' }).ok).toBe(false);
  });
});
