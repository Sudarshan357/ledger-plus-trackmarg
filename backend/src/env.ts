// Must be the first thing imported anywhere in the backend - every other module that reads
// process.env (notably the Prisma client, which reads DATABASE_URL when it is constructed)
// depends on dotenv having already run. index.ts imports this before anything else.
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, '..');
const projectRoot = path.resolve(backendRoot, '..');
const dataDir = path.join(backendRoot, 'data');

// Only used outside production when SESSION_SECRET is not set, so a fresh clone without
// credentials still boots for development. Production refuses to start without one (below).
function readOrCreateLocalSessionSecret(): string {
  const secretPath = path.join(dataDir, '.session_secret');
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    return fs.readFileSync(secretPath, 'utf8').trim();
  } catch {
    const secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretPath, secret);
    return secret;
  }
}

/// The stamp written by scripts/build-info.mjs. Read once at boot: the running process is
/// serving one particular build and that does not change while it lives.
function readBuildInfo(): { buildId: string; buildTime: number; branch: string } {
  try {
    return JSON.parse(fs.readFileSync(path.join(projectRoot, 'build-info.json'), 'utf8'));
  } catch {
    return { buildId: 'dev', buildTime: 0, branch: 'unknown' };
  }
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/// Production unless told otherwise. A COMPILED build (backend/dist) with NODE_ENV unset used to
/// run in development mode - reflecting any CORS origin, allowing `connect-src *`, and letting the
/// support console in without its second factor - and that is exactly how the laptop and tunnel
/// start scripts ran it (audit DEP-1). Now only an explicit NODE_ENV=development or test, or running
/// from source (tsx, i.e. `npm run dev` and the test suite), relaxes anything.
const runningCompiled = __dirname.split(path.sep).includes('dist');
const isProduction =
  process.env.NODE_ENV === 'production' ||
  (process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test' && runningCompiled);

/// Local only, unless deployed. Anything started on a developer's machine - the dev servers, the
/// migration and verification scripts, a compiled build - may use a database on this machine and
/// nothing else, so the shared (production) database in .env is never reached by accident. It is
/// checked here, before any database client exists, so a refusal means no connection was attempted.
///   RENDER=true                set by Render on the deployed service itself
///   LEDGER_ALLOW_REMOTE_DB=1   set deliberately: the reviewed "Migrate database" workflow, or an
///                              operator running a release step (docs/DATABASE_ROLES.md)
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
function databaseHost(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return '(unparseable)';
  }
}
if (process.env.RENDER !== 'true' && process.env.LEDGER_ALLOW_REMOTE_DB !== '1') {
  for (const key of ['DATABASE_URL', 'DIRECT_URL'] as const) {
    const host = databaseHost(process.env[key]);
    if (host !== null && !LOCAL_HOSTS.has(host)) {
      throw new Error(
        `Refusing to use a database that is not on this machine (${key} points at ${host}). ` +
          'Local work uses the local database: run "npm run dev" (or "npm run db:local" for the database alone). ' +
          'A deliberate release step against a shared database sets LEDGER_ALLOW_REMOTE_DB=1 - see docs/DATABASE_ROLES.md.',
      );
    }
  }
}

/// Fails the boot rather than limping: a production server with a missing or weak secret would
/// otherwise start, look healthy, and misbehave - a random per-instance session key signs everyone
/// out on every restart and on every other instance (audit DEP-7).
if (isProduction) {
  const missing: string[] = [];
  if (!process.env.DATABASE_URL) missing.push('DATABASE_URL');
  if ((process.env.SESSION_SECRET ?? '').length < 32) missing.push('SESSION_SECRET (at least 32 characters)');
  if (missing.length > 0) {
    throw new Error(`Refusing to start in production without: ${missing.join(', ')}`);
  }
}

/// How the database connection is encrypted (audit SEC-3: no TLS was configured, so connections
/// over the public internet relied on the server insisting on it).
///   DATABASE_SSL=verify-full  TLS, certificate verified against DATABASE_CA_CERT (a PEM file)
///   DATABASE_SSL=require      TLS, certificate not verified (encrypted against eavesdropping only)
///   DATABASE_SSL=disable      no TLS (a local database)
/// Unset: `require` in production for a Supabase host, which always offers TLS; otherwise disable.
function databaseSsl(url: string | undefined): false | { rejectUnauthorized: boolean; ca?: string } {
  const mode = (process.env.DATABASE_SSL || '').toLowerCase();
  if (mode === 'disable') return false;
  if (mode === 'verify-full') {
    const caPath = process.env.DATABASE_CA_CERT;
    if (!caPath) throw new Error('DATABASE_SSL=verify-full needs DATABASE_CA_CERT (path to the CA certificate)');
    return { rejectUnauthorized: true, ca: fs.readFileSync(caPath, 'utf8') };
  }
  if (mode === 'require') return { rejectUnauthorized: false };
  if (isProduction && /supabase\.(co|com)/.test(url ?? '')) return { rejectUnauthorized: false };
  return false;
}

export const config = {
  port: Number(process.env.PORT || 4000),
  host: process.env.HOST || '0.0.0.0',
  isProduction,
  // Cross-origin callers allowed in production. The served web app is same-origin and needs no
  // entry; the packaged Android app's WebView origins are included by default. Development allows
  // any origin so a phone on the LAN or a tunnel keeps working.
  corsOrigins: isProduction
    ? [...new Set(['https://localhost', 'capacitor://localhost', ...list(process.env.CORS_ORIGINS)])]
    : [],
  // Extra CSP connect-src entries for a web build whose API lives on another origin
  // (VITE_API_URL). Production otherwise allows only 'self'.
  cspConnectSrc: list(process.env.CSP_CONNECT_SRC),
  // RFC 6238 TOTP secret (base32) for the support console's second factor. Required in
  // production: without it the console stays disabled, whatever the password.
  supportTotpSecret: (process.env.LEDGER_SUPPORT_TOTP_SECRET || '').replace(/\s+/g, '').toUpperCase(),
  databaseUrl: process.env.DATABASE_URL,
  directUrl: process.env.DIRECT_URL,
  databaseSsl: databaseSsl(process.env.DATABASE_URL),
  directSsl: databaseSsl(process.env.DIRECT_URL),
  sessionSecret: process.env.SESSION_SECRET || readOrCreateLocalSessionSecret(),
  // Master password for the cross-tenant support console. Unset by default, which disables
  // the feature outright (every /api/support route 404s) rather than shipping a back door
  // nobody deliberately turned on. Deliberately a DIFFERENT variable from the transport app's
  // SUPPORT_ACCESS_PASSWORD, so the two consoles never share a credential.
  supportPassword: process.env.LEDGER_SUPPORT_PASSWORD || '',
  build: readBuildInfo(),
  // Where release manifests are published. A separate PUBLIC repo, so the app can read
  // version.json with no credential while the source repo stays private.
  releaseRepo: process.env.GITHUB_RELEASE_REPO || '',
  // Only needed if the release repo is private, or to lift GitHub's 60-per-hour
  // unauthenticated rate limit. Optional by design.
  githubApiToken: process.env.GITHUB_API_TOKEN || '',
  // Clients built before this instant must update before they can carry on. Left at 0, every
  // update is optional and an old client keeps working - which is the normal case, because
  // migrations here are additive. Set it (epoch ms) only when a server change genuinely
  // breaks older clients; see CLOUDFLARE.md and the README for the rule.
  minClientBuildTime: Number(process.env.MIN_CLIENT_BUILD_TIME || 0),
  backendRoot,
  projectRoot,
  dataDir,
  distDir: path.join(projectRoot, 'dist'),
};
