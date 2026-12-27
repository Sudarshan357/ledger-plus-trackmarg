// The LOCAL database, and the development servers on it. Local work never touches the shared
// (production) database in .env: env.ts refuses any database that is not on this machine, and this
// script points everything at one that is.
//
//   npm run dev        local database + API (tsx watch) + Vite, against it
//   npm run db:local   the local database alone (e.g. to look inside with pgAdmin or psql)
//
// The database is an embedded PostgreSQL in backend/data/local-db (git-ignored), listening on
// 127.0.0.1 only. Its user name and password are made once, at random, and kept beside it in
// backend/data/local-db.credentials.json; this script prints them every time it starts. Every
// migration is applied on every start, so it always matches the code. Delete backend/data/local-db
// (and that file) to start empty.
//
// LEDGER_API_PORT / LEDGER_WEB_PORT / LEDGER_LOCAL_DB_PORT / LEDGER_LOCAL_DB_DIR to run a second
// instance beside the first.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.LEDGER_LOCAL_DB_DIR || path.join(REPO, 'backend', 'data', 'local-db');
const CREDENTIALS = `${DATA}.credentials.json`;
const API_PORT = process.env.LEDGER_API_PORT || '4000';
const WEB_PORT = process.env.LEDGER_WEB_PORT || '5174';
const dbOnly = process.argv.includes('--db-only');

interface Credentials {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

// Made once, kept with the data. The cluster is created with this password, so the two must stay
// together: a new password needs a new (empty) data folder.
const fresh = !fs.existsSync(path.join(DATA, 'PG_VERSION'));
let creds: Credentials;
if (fs.existsSync(CREDENTIALS)) {
  creds = JSON.parse(fs.readFileSync(CREDENTIALS, 'utf8')) as Credentials;
} else {
  if (!fresh) throw new Error(`${DATA} exists but ${CREDENTIALS} does not. Delete the folder to start a new local database.`);
  creds = {
    host: '127.0.0.1',
    port: Number(process.env.LEDGER_LOCAL_DB_PORT || 54329),
    database: 'ledger_local',
    user: 'ledger',
    password: crypto.randomBytes(15).toString('base64url'),
  };
  fs.mkdirSync(path.dirname(CREDENTIALS), { recursive: true });
  fs.writeFileSync(CREDENTIALS, JSON.stringify(creds, null, 2));
}
const serverUrl = (database: string) =>
  `postgresql://${encodeURIComponent(creds.user)}:${encodeURIComponent(creds.password)}@${creds.host}:${creds.port}/${database}`;

async function reachable(): Promise<boolean> {
  const c = new pg.Client({ connectionString: serverUrl('postgres'), connectionTimeoutMillis: 1500 });
  try {
    await c.connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}

// Already running (another `npm run dev` or `db:local`)? Use it, and leave it running afterwards.
let started: EmbeddedPostgres | null = null;
if (!(await reachable())) {
  started = new EmbeddedPostgres({
    databaseDir: DATA,
    user: creds.user,
    password: creds.password,
    port: creds.port,
    persistent: true,
    authMethod: 'scram-sha-256',
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1'],
    onLog: () => undefined,
    onError: () => undefined,
  });
  if (fresh) {
    console.log(`Creating the local database in ${path.relative(REPO, DATA)} ...`);
    await started.initialise();
  }
  await started.start();
}

const admin = new pg.Client({ connectionString: serverUrl('postgres') });
await admin.connect();
if ((await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [creds.database])).rowCount !== 1) {
  await admin.query(`CREATE DATABASE "${creds.database}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`);
}
await admin.end();

const url = serverUrl(creds.database);
const { runMigrations } = await import(pathToFileURL(path.join(REPO, 'backend', 'src', 'db', 'migrate.ts')).href);
const applied: string[] = await runMigrations(url, { migrationsDir: path.join(REPO, 'prisma', 'migrations'), log: (l: string) => console.log(`  ${l}`) });
console.log(applied.length ? `Applied ${applied.length} migration(s).` : 'Local database is up to date.');

console.log(
  [
    '',
    'Local database (this machine only; the database in .env is NOT used):',
    `  host      ${creds.host}`,
    `  port      ${creds.port}`,
    `  database  ${creds.database}`,
    `  user      ${creds.user}`,
    `  password  ${creds.password}`,
    `  URL       ${url}`,
    `  (kept in ${path.relative(REPO, CREDENTIALS)})`,
    '',
  ].join('\n'),
);

let child: ReturnType<typeof spawn> | null = null;
let stopping = false;
const stop = async (code = 0) => {
  if (stopping) return;
  stopping = true;
  child?.kill();
  if (started) await started.stop().catch(() => undefined);
  process.exit(code);
};
process.on('SIGINT', () => void stop(0));
process.on('SIGTERM', () => void stop(0));

// This instance's own session secret, kept beside its data. .env also holds production's
// SESSION_SECRET, which dotenv would otherwise fill in: a local server must never sign with it.
const secretFile = `${DATA}.session_secret`;
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'));

if (dbOnly) {
  console.log(started ? 'Running. Ctrl+C stops the database.' : 'It was already running; leaving it as it is.');
  if (!started) process.exit(0);
} else {
  console.log(`Open http://localhost:${WEB_PORT}\n`);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  child = spawn(npm, ['run', 'dev:servers'], {
    cwd: REPO,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      NODE_ENV: 'development',
      DATABASE_URL: url,
      DIRECT_URL: url,
      DATABASE_SSL: 'disable',
      SESSION_SECRET: fs.readFileSync(secretFile, 'utf8').trim(),
      // Set (empty) so .env's values are not filled in: the support console stays off locally.
      LEDGER_SUPPORT_PASSWORD: '',
      LEDGER_SUPPORT_TOTP_SECRET: '',
      PORT: API_PORT,
      LEDGER_API_PORT: API_PORT,
      LEDGER_WEB_PORT: WEB_PORT,
    },
  });
  child.on('exit', (code) => void stop(code ?? 0));
}
