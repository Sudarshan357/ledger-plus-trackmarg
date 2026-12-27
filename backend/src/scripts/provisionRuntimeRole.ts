// Creates (or re-keys) the login role the app connects as - `ledger_app` by default - and makes it a
// member of ledger_runtime (migration 0013). Run once per environment, by an operator, AS THE OWNER:
//
//   DIRECT_URL=<owner connection> LEDGER_APP_DB_PASSWORD=<new password> npm run db:provision-runtime-role
//
// The password is never sent to the server in clear: the script computes the SCRAM-SHA-256
// verifier locally and sends that, the way psql's \password does - so it cannot end up in the
// server's statement log. Nothing here prints it. See docs/DATABASE_ROLES.md.
import '../env.js';
import crypto from 'node:crypto';
import { Client } from 'pg';
import { config } from '../env.js';

/// PostgreSQL's SCRAM-SHA-256 password verifier (RFC 5802 / 7677), as stored in pg_authid.
export function scramVerifier(password: string, salt = crypto.randomBytes(16), iterations = 4096): string {
  const salted = crypto.pbkdf2Sync(password.normalize('NFKC'), salt, iterations, 32, 'sha256');
  const clientKey = crypto.createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = crypto.createHash('sha256').update(clientKey).digest();
  const serverKey = crypto.createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

async function main(): Promise<void> {
  const url = config.directUrl;
  if (!url) throw new Error('Set DIRECT_URL to the OWNER connection (the one migrations use).');
  const role = process.env.LEDGER_APP_DB_ROLE || 'ledger_app';
  if (!/^[a-z_][a-z0-9_]{2,62}$/.test(role)) throw new Error('LEDGER_APP_DB_ROLE must be a plain lower-case identifier.');
  const password = process.env.LEDGER_APP_DB_PASSWORD || '';
  if (password.length < 24) throw new Error('LEDGER_APP_DB_PASSWORD must be at least 24 characters (generate one; do not reuse the owner password).');

  const client = new Client({ connectionString: url, ...(config.directSsl ? { ssl: config.directSsl } : {}) });
  await client.connect();
  try {
    const exists = (await client.query('SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1', [role])).rowCount === 1;
    const runtime = (await client.query(`SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'ledger_runtime'`)).rowCount === 1;
    if (!runtime) throw new Error('Role ledger_runtime does not exist: run the migrations (0013) first.');
    const ident = client.escapeIdentifier(role);
    const verifier = client.escapeLiteral(scramVerifier(password));
    const attrs = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT';
    await client.query(exists ? `ALTER ROLE ${ident} WITH ${attrs} PASSWORD ${verifier}` : `CREATE ROLE ${ident} WITH ${attrs} PASSWORD ${verifier}`);
    await client.query(`GRANT "ledger_runtime" TO ${ident}`);
    const db = (await client.query('SELECT current_database() AS d')).rows[0].d as string;
    await client.query(`GRANT CONNECT ON DATABASE ${client.escapeIdentifier(db)} TO ${ident}`);
    console.log(`${exists ? 'Updated' : 'Created'} role ${role}, a member of ledger_runtime, on database ${db}.`);
    console.log('Next: point DATABASE_URL at this role, then run `npm run db:verify-roles` with it.');
  } finally {
    await client.end();
  }
}

// Only when run as a script (the verifier function is also used by the tests).
if (process.argv[1] && /provisionRuntimeRole\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error('Provisioning failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
