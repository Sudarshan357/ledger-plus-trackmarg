// `npm run dev:supabase` - the development servers (API + Vite) against the Supabase database named
// in .env, instead of the local one. A deliberate choice: it opts in with LEDGER_ALLOW_REMOTE_DB=1
// (env.ts refuses a database that is not on this machine otherwise) and connects over TLS.
//
// The server refuses to start if the database is missing a migration this code ships
// (services/startup.ts). Migrating Supabase is a release step: back it up first
// (docs/DATABASE_ROLES.md).
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env: NodeJS.ProcessEnv = {
  ...process.env,
  NODE_ENV: 'development',
  LEDGER_ALLOW_REMOTE_DB: '1',
  DATABASE_SSL: process.env.DATABASE_SSL || 'require',
};
console.log('Using the Supabase database from .env (not the local one).\n');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const child = spawn(npm, ['run', 'dev:servers'], { cwd: REPO, stdio: 'inherit', shell: process.platform === 'win32', env });
const stop = () => child.kill();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
child.on('exit', (code) => process.exit(code ?? 0));
