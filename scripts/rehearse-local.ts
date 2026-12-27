// Local, production-mode rehearsal of docs/STAGING.md on a disposable copy. NOT the real staging
// project: no Supabase, no Render. Everything runs against embedded PostgreSQL 17 on 127.0.0.1, the
// production build (backend/dist + dist) with NODE_ENV=production, and Chromium. Child processes run from an empty working directory (no .env) and get explicit
// local URLs - this repository's .env is never read, and any non-loopback database host is refused.
//
//   npm run build && npx tsx scripts/rehearse-local.ts
//
// Needs pg_dump/pg_restore 17+ (PG_BIN, default the Windows PostgreSQL 18 install) and Playwright's
// Chromium. Writes evidence.json, rehearsal.log and screenshots to REHEARSAL_OUT (default: a new
// folder in the temp directory) and exits non-zero if any gate fails.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');
const HERE = process.env.REHEARSAL_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-rehearsal-'));
fs.mkdirSync(HERE, { recursive: true });
const WORK = path.join(HERE, 'work');
const PG_BIN = process.env.PG_BIN || 'C:/Program Files/PostgreSQL/18/bin';
const EXE = process.platform === 'win32' ? '.exe' : '';
const req = createRequire(`${REPO}/package.json`);
const pg = req('pg') as typeof import('pg');
const { chromium } = req('playwright') as typeof import('playwright');
const EmbeddedPostgres = (await import(pathToFileURL(req.resolve('embedded-postgres')).href)).default;
const { runMigrations } = await import(pathToFileURL(`${REPO}/backend/src/db/migrate.ts`).href);
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
const evidence: Record<string, unknown> = { startedAt: new Date().toISOString(), note: 'LOCAL rehearsal - embedded PostgreSQL 17 + production build; not the Supabase/Render staging project' };
const gates: Array<{ gate: string; ok: boolean; detail: string }> = [];
const logLines: string[] = [];
const say = (line: string) => {
  logLines.push(line);
  console.log(line);
};
const gate = (name: string, ok: boolean, detail = '') => {
  gates.push({ gate: name, ok, detail });
  say(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const save = () =>
  fs.writeFileSync(path.join(HERE, 'evidence.json'), JSON.stringify({ ...evidence, gates, finishedAt: new Date().toISOString() }, null, 2));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}
const loopback = (url: string) => {
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1' && host !== 'localhost') throw new Error(`refusing non-local database host ${host}`);
  return url;
};

// ── Clusters ────────────────────────────────────────────────────────────────
const superPassword = crypto.randomBytes(18).toString('base64url');
async function cluster(name: string) {
  const port = await freePort();
  const pgi = new EmbeddedPostgres({
    databaseDir: path.join(WORK, `pg-${name}`),
    user: 'postgres',
    password: superPassword,
    port,
    persistent: false,
    authMethod: 'scram-sha-256',
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => undefined,
    onError: () => undefined,
  });
  await pgi.initialise();
  await pgi.start();
  const url = (db: string, user = 'postgres', password = superPassword) => loopback(`postgresql://${user}:${encodeURIComponent(password)}@127.0.0.1:${port}/${db}`);
  return { pgi, port, url };
}
const A = await cluster('a');
const B = await cluster('b');
const stopAll = async () => {
  await A.pgi.stop().catch(() => undefined);
  await B.pgi.stop().catch(() => undefined);
};

async function sql<T = Record<string, unknown>>(url: string, text: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query(text, params)).rows as T[];
  } finally {
    await c.end();
  }
}
const createDb = (url: string, name: string) => sql(url, `CREATE DATABASE "${name}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`);

// Child processes: cwd = WORK (no .env), only the variables named here plus what Windows needs.
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const keep = ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS'];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  return { ...env, DATABASE_URL: '', DIRECT_URL: '', SESSION_SECRET: '', ...extra };
}
const TSX = `${REPO}/node_modules/tsx/dist/cli.mjs`;
function runScript(script: string, env: Record<string, string>) {
  const r = spawnSync(process.execPath, [TSX, `${REPO}/${script}`], { cwd: WORK, env: childEnv(env), encoding: 'utf8', timeout: 300_000 });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}
function pgTool(tool: string, args: string[], password = superPassword) {
  const started = Date.now();
  const r = spawnSync(`${PG_BIN}/${tool}${EXE}`, args, { cwd: WORK, env: { ...childEnv({}), PGPASSWORD: password }, encoding: 'utf8', timeout: 600_000 });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim(), ms: Date.now() - started };
}

/// pg_restore with the dump's own "CREATE SCHEMA public" left out: every database already has a
/// public schema (on Supabase, with the platform's grants on it), so restoring it fails. The table
/// of contents is listed, that one entry dropped, and the rest restored from the list.
function restore(dumpFile: string, dbUrl: string, extra: string[] = []) {
  const listed = pgTool('pg_restore', ['--list', dumpFile]);
  const toc = path.join(WORK, `toc-${crypto.randomBytes(4).toString('hex')}.list`);
  fs.writeFileSync(toc, listed.out.split('\n').filter((l) => !/ SCHEMA - public /.test(l) && !/ COMMENT - SCHEMA public /.test(l)).join('\n'));
  return pgTool('pg_restore', ['--no-owner', ...extra, '--exit-on-error', '--single-transaction', `--use-list=${toc}`, '--dbname', dbUrl, dumpFile]);
}
const SESSION_SECRET = crypto.randomBytes(32).toString('hex');
const tokenFor = (userId: string, groupId: string, ttlMs = 30 * 86_400_000) => {
  // The pre-passkey release's token format (services/tokens.ts, before jti): HMAC with the derived key.
  const key = crypto.createHmac('sha256', SESSION_SECRET).update('ledger-plus/session/v1').digest('hex');
  const encoded = Buffer.from(JSON.stringify({ userId, groupId, aud: 'ledger', exp: Date.now() + ttlMs })).toString('base64url');
  return `${encoded}.${crypto.createHmac('sha256', key).update(encoded).digest('base64url')}`;
};
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

async function rowCounts(url: string): Promise<Record<string, number>> {
  const tables = await sql<{ t: string }>(url, `SELECT format('%I.%I', schemaname, relname) AS t FROM pg_stat_user_tables WHERE schemaname IN ('public','ledger') ORDER BY 1`);
  const out: Record<string, number> = {};
  for (const { t } of tables) out[t] = Number((await sql<{ n: string }>(url, `SELECT count(*) AS n FROM ${t}`))[0].n);
  return out;
}
async function money(url: string) {
  return (await sql(url, `SELECT "groupId", count(*)::int AS n, sum("amount")::text AS total FROM "ledger"."LedgerTransaction" GROUP BY 1 ORDER BY 1`)) as Array<{ groupId: string; n: number; total: string }>;
}

try {
  // ── 1. "Production" as it is today: migrations up to 0010, realistic data ──
  await createDb(A.url('postgres'), 'prod');
  const PROD = A.url('prod');
  await runMigrations(PROD, { migrationsDir: `${REPO}/prisma/migrations`, until: '0010_ledger_mode.sql' });
  const { hashPin } = await import(pathToFileURL(`${REPO}/backend/src/services/passwords.ts`).href);
  const pinHash = await hashPin('4821');
  const seed = new pg.Client({ connectionString: PROD });
  await seed.connect();
  const tokens: Record<string, string> = {};
  const addSession = async (id: string, userId: string, groupId: string, ua: string) => {
    const t = tokenFor(userId, groupId);
    await seed.query(`INSERT INTO "public"."Session" ("id","userId","tokenHash","expiresAt","userAgent") VALUES ($1,$2,$3,(now() AT TIME ZONE 'UTC') + interval '30 days',$4)`, [id, userId, sha256(t), ua]);
    return t;
  };
  for (let g = 1; g <= 40; g++) {
    const gid = `g-p${String(g).padStart(3, '0')}`;
    await seed.query(`INSERT INTO "public"."Group" ("id","code","name") VALUES ($1,$2,$3)`, [gid, `TM${String(1000 + g)}`, `Traders ${g}`]);
    for (const [k, role] of [['a', 'owner'], ['b', 'partner']] as const) {
      const uid = `u-p${String(g).padStart(3, '0')}-${k}`;
      await seed.query(`INSERT INTO "public"."User" ("id","groupId","role","name","phone","passwordHash","updatedAt") VALUES ($1,$2,'admin',$3,$4,$5,now())`, [uid, gid, `Partner ${g}${k.toUpperCase()}`, `93${String(g).padStart(4, '0')}000${k === 'a' ? 1 : 2}`, pinHash]);
      await seed.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId","role","mode","joinedAt") VALUES ($1,$2,$3,$4,'partnership',$5)`, [`m-${uid}`, gid, uid, role, k === 'a' ? '2026-01-01' : '2026-01-02']);
      tokens[uid] = await addSession(`s-${uid}-phone`, uid, gid, 'Mozilla/5.0 (Linux; Android 14) Chrome/130');
    }
    await seed.query(`INSERT INTO "ledger"."Ledger" ("id","type","groupId") VALUES ($1,'partnership',$2)`, [`l-${gid}`, gid]);
    await seed.query(`INSERT INTO "ledger"."LedgerSession" ("id","groupId","seq") VALUES ($1,$2,1)`, [`ls-${gid}`, gid]);
    for (let i = 0; i < 50; i++) {
      const owner = i % 2 ? 'a' : 'b';
      const amount = (((g * 7919 + i * 104729) % 9_000_000) / 100 + 1).toFixed(2);
      await seed.query(
        `INSERT INTO "ledger"."LedgerTransaction" ("id","groupId","ledgerId","sessionId","ownerId","type","category","amount","date","createdById","updatedAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$5,now())`,
        [`t-${gid}-${i}`, gid, `l-${gid}`, `ls-${gid}`, `u-p${String(g).padStart(3, '0')}-${owner}`, i % 3 ? 'expense' : 'received', i % 3 ? 'Labour' : 'Sales', amount, `2026-09-${String((i % 28) + 1).padStart(2, '0')}`],
      );
    }
  }
  // The rehearsal's own existing user also has a second device (a tablet) still signed in.
  tokens.tablet = await addSession('s-u-p001-a-tablet', 'u-p001-a', 'g-p001', 'Mozilla/5.0 (Linux; Android 13; Tablet) Chrome/129');
  // Individual accounts, some with private records.
  for (let g = 1; g <= 30; g++) {
    const gid = `g-i${String(g).padStart(3, '0')}`;
    const uid = `u-i${String(g).padStart(3, '0')}`;
    await seed.query(`INSERT INTO "public"."Group" ("id","code","name") VALUES ($1,$2,$3)`, [gid, `TM${String(5000 + g)}`, `Solo ${g}`]);
    await seed.query(`INSERT INTO "public"."User" ("id","groupId","role","name","phone","passwordHash","updatedAt") VALUES ($1,$2,'admin',$3,$4,$5,now())`, [uid, gid, `Solo ${g}`, `94${String(g).padStart(4, '0')}0001`, pinHash]);
    await seed.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId","role","mode") VALUES ($1,$2,$3,'owner','individual')`, [`m-${uid}`, gid, uid]);
    await addSession(`s-${uid}`, uid, gid, 'Mozilla/5.0 (iPhone) Safari/17');
    if (g <= 10) {
      const pid = `person-${String(g).padStart(4, '0')}`;
      await seed.query(`INSERT INTO "ledger"."LedgerPerson" ("id","ownerUserId","displayName") VALUES ($1,$2,$3)`, [pid, uid, `Customer ${g}`]);
      await seed.query(`INSERT INTO "ledger"."Ledger" ("id","type","ownerUserId","personId") VALUES ($1,'individual',$2,$3)`, [`li-${uid}`, uid, pid]);
      const sid = (await seed.query(`INSERT INTO "ledger"."IndividualSession" ("ledgerId","ownerUserId","seq") VALUES ($1,$2,1) RETURNING "id"`, [`li-${uid}`, uid])).rows[0].id;
      await seed.query(
        `INSERT INTO "ledger"."IndividualEntry" ("id","ledgerId","sessionId","ownerUserId","kind","amount","date","createdById")
         VALUES ($1,$2,$3,$4,'expense',$5,'2026-09-01',$4), ($6,$2,$3,$4,'payment_received',$7,'2026-09-02',$4)`,
        [`entry-${g}-a`, `li-${uid}`, sid, uid, 5000 + g, `entry-${g}-b`, 1000 + g],
      );
    }
  }
  // The audit's C-2 case: a stranger who joined an individual account by its code.
  await seed.query(`INSERT INTO "public"."Group" ("id","code","name") VALUES ('g-hijacked','TM9999','Hijacked')`);
  for (const [uid, phone, at] of [['u-victim', '9500000001', '2026-02-01'], ['u-intruder', '9500000002', '2026-02-05']]) {
    await seed.query(`INSERT INTO "public"."User" ("id","groupId","role","name","phone","passwordHash","updatedAt") VALUES ($1,'g-hijacked','admin',$1,$2,$3,now())`, [uid, phone, pinHash]);
    await seed.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId","role","mode","joinedAt") VALUES ($1,'g-hijacked',$2,$3,'individual',$4)`, [`m-${uid}`, uid, uid === 'u-victim' ? 'owner' : 'partner', at]);
  }
  await seed.end();
  const preCounts = await rowCounts(PROD);
  const preMoney = await money(PROD);
  evidence.seed = { tables: preCounts, partnershipGroups: 40, individualAccounts: 30, privateRecords: 10, hijackedGroup: 1 };
  say(`seeded: ${preCounts['ledger."LedgerTransaction"']} transactions, ${preCounts['public."User"']} users, ${preCounts['public."Session"']} live sessions`);

  // ── 2. Backup and restore drill (pre-release) ──
  const preDump = path.join(WORK, 'prod-pre-release.dump');
  const dump1 = pgTool('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--schema=public', '--schema=ledger', `--file=${preDump}`, '--dbname', PROD]);
  gate('backup: pg_dump of production (custom format)', dump1.code === 0, `${dump1.ms} ms, ${fs.statSync(preDump).size} bytes, sha256 ${sha256(fs.readFileSync(preDump).toString('binary')).slice(0, 16)}…${dump1.out ? `; ${dump1.out.slice(0, 200)}` : ''}`);
  await createDb(A.url('postgres'), 'restore_drill');
  const r1 = restore(preDump, A.url('restore_drill'), ['--no-privileges']);
  const drillCounts = await rowCounts(A.url('restore_drill'));
  const drillDiff = Object.keys(preCounts).filter((t) => preCounts[t] !== drillCounts[t]);
  gate('restore drill: pg_restore into an empty database, every table\'s row count matches', r1.code === 0 && drillDiff.length === 0, `${r1.ms} ms; mismatched: ${drillDiff.join(', ') || 'none'}${r1.code ? `; ${r1.out.slice(0, 300)}` : ''}`);
  gate('restore drill: money identical (count and sum per group)', JSON.stringify(await money(A.url('restore_drill'))) === JSON.stringify(preMoney), `${preMoney.length} groups compared`);

  // ── 3. Pre-checks (STAGING.md step 3) ──
  const c2 = await sql(PROD, `SELECT m."groupId", count(*)::int AS members, array_agg(m."mode" ORDER BY m."joinedAt") AS modes FROM ledger."LedgerMember" m GROUP BY m."groupId" HAVING count(*) > 1 AND bool_or(m."mode" = 'individual')`);
  const unvalidated = await sql(PROD, `SELECT conrelid::regclass::text AS tbl, conname FROM pg_constraint WHERE NOT convalidated AND connamespace = 'ledger'::regnamespace`);
  evidence.preChecks = { c2, unvalidated };
  gate('pre-check: C-2 broken-into accounts found before migrating', c2.length === 1 && (c2[0] as { groupId: string }).groupId === 'g-hijacked', JSON.stringify(c2));
  gate('pre-check: no unvalidated ledger constraints', unvalidated.length === 0, JSON.stringify(unvalidated));

  // ── 4. Migrate as the owner (the "Migrate database" workflow's step) ──
  const migStart = Date.now();
  const applied: string[] = await runMigrations(PROD, { migrationsDir: `${REPO}/prisma/migrations` });
  gate('migrate: 0011-0016 applied as the owner', JSON.stringify(applied) === JSON.stringify(['0011_workspace_type_invites_settlement_events.sql', '0012_passkeys_sessions_recovery.sql', '0013_runtime_role.sql', '0014_pin_attempt_budget.sql', '0015_local_test_sessions.sql', '0016_pin_sign_in.sql']), `${applied.join(', ')} in ${Date.now() - migStart} ms`);
  const postMoney = await money(PROD);
  gate('migrate: no financial row moved (count and sum per group unchanged)', JSON.stringify(postMoney) === JSON.stringify(preMoney), `${postMoney.length} groups`);
  const sessionShape = await sql(PROD, `SELECT "authMethod", "scope", ("revokedAt" IS NOT NULL) AS revoked, count(*)::int AS n FROM "public"."Session" GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`);
  gate('migrate: every pre-existing session ended (they sign in again with phone number and PIN)', sessionShape.length === 1 && JSON.stringify(sessionShape[0]).includes('"revoked":true'), JSON.stringify(sessionShape));
  const suspended = await sql(PROD, `SELECT "userId" FROM "ledger"."LedgerMember" WHERE "suspendedAt" IS NOT NULL`);
  gate('migrate: the C-2 intruder suspended, the victim kept', JSON.stringify(suspended) === JSON.stringify([{ userId: 'u-intruder' }]), JSON.stringify(suspended));

  // ── 5. Runtime role: provision, verify ──
  const appPassword = crypto.randomBytes(24).toString('base64url');
  const prov = runScript('backend/src/scripts/provisionRuntimeRole.ts', { NODE_ENV: 'development', DIRECT_URL: PROD, LEDGER_APP_DB_PASSWORD: appPassword, DATABASE_SSL: 'disable' });
  gate('provision: ledger_app created (SCRAM verifier sent, not the password)', prov.code === 0, prov.out.split('\n')[0]);
  const RUNTIME = A.url('prod', 'ledger_app', appPassword);
  const badLogin = await sql(A.url('prod', 'ledger_app', 'wrong-password-123456789012')).catch((e) => (e as { code?: string }).code ?? 'error');
  gate('provision: ledger_app authenticates with its password only (scram-sha-256 cluster)', badLogin === '28P01', `wrong password -> ${String(badLogin)}`);
  const verRuntime = runScript('backend/src/scripts/verifyRuntimeRole.ts', { NODE_ENV: 'development', DATABASE_URL: RUNTIME, DATABASE_SSL: 'disable' });
  evidence.verifyRolesRuntime = verRuntime.out;
  gate('db:verify-roles as ledger_app: every least-privilege check passes', verRuntime.code === 0, verRuntime.out.split('\n').filter((l) => /^(PASS|FAIL)/.test(l)).length + ' checks');
  const verOwner = runScript('backend/src/scripts/verifyRuntimeRole.ts', { NODE_ENV: 'development', DATABASE_URL: PROD, DATABASE_SSL: 'disable' });
  evidence.verifyRolesOwner = verOwner.out;
  gate('db:verify-roles as the owner: fails (the check can tell)', verOwner.code === 1, verOwner.out.split('\n').filter((l) => l.startsWith('FAIL')).length + ' failed');
  const integrity = runScript('backend/src/scripts/verifyIntegrity.ts', { NODE_ENV: 'development', DATABASE_URL: RUNTIME, DATABASE_SSL: 'disable' });
  evidence.integrityAfterMigrate = integrity.out.slice(-2000);
  gate('db:verify (integrity) after migration, as ledger_app', integrity.code === 0, integrity.out.split('\n').slice(-1)[0]);

  // ── 6. The production build, and its start-up gates ──
  const build = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build:backend'], { cwd: REPO, encoding: 'utf8', shell: true, env: childEnv({}) });
  gate('backend build', build.status === 0, (build.stderr || '').slice(0, 200));
  const port = await freePort();
  const ORIGIN = `http://localhost:${port}`;
  const serverEnv = (extra: Record<string, string>) => ({
    NODE_ENV: 'production', PORT: String(port), HOST: '::', SESSION_SECRET,
    DATABASE_SSL: 'disable', DATABASE_REQUIRE_RUNTIME_ROLE: '1', ...extra,
  });
  const startOnce = (extra: Record<string, string>, ms = 20_000) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const p = spawn(process.execPath, [`${REPO}/backend/dist/index.js`], { cwd: WORK, env: childEnv(serverEnv(extra)) });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      const t = setTimeout(() => p.kill(), ms);
      p.on('exit', (code) => {
        clearTimeout(t);
        resolve({ code, out });
      });
      p.stdout.on('data', () => {
        if (/listening/.test(out)) {
          clearTimeout(t);
          p.kill();
        }
      });
    });
  const asOwner = await startOnce({ DATABASE_URL: PROD });
  gate('start-up gate: refuses to start connected as the owner', asOwner.code === 1 && /more power than the runtime role/.test(asOwner.out), asOwner.out.split('\n').filter((l) => /Refusing/.test(l)).join(' ').slice(0, 200));
  const behind = await startOnce({ DATABASE_URL: A.url('restore_drill'), DATABASE_REQUIRE_RUNTIME_ROLE: '0' });
  gate('start-up gate: refuses a schema missing migrations (deploy-before-migrate fails safe)', behind.code === 1 && /missing migrations 0011/.test(behind.out), behind.out.split('\n').filter((l) => /Refusing/.test(l)).join(' ').slice(0, 220));

  const server = spawn(process.execPath, [`${REPO}/backend/dist/index.js`], { cwd: WORK, env: childEnv(serverEnv({ DATABASE_URL: RUNTIME })) });
  let serverOut = '';
  server.stdout.on('data', (d) => (serverOut += d));
  server.stderr.on('data', (d) => (serverOut += d));
  for (let i = 0; i < 100 && !/listening/.test(serverOut); i++) await new Promise((r) => setTimeout(r, 200));
  gate('server: starts in production mode as ledger_app with DATABASE_REQUIRE_RUNTIME_ROLE=1', /listening/.test(serverOut), serverOut.split('\n')[0]);
  const api = async (method: string, p: string, token?: string, body?: unknown) => {
    const res = await fetch(`${ORIGIN}/api${p}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    let json: Record<string, unknown> = {};
    try {
      json = (await res.json()) as Record<string, unknown>;
    } catch {
      /* not json */
    }
    return { status: res.status, body: json };
  };
  const served = await fetch(`${ORIGIN}/`).then((r) => r.text());
  const bundle = /assets\/index-[^"']+\.js/.exec(served)?.[0];
  evidence.servedBundle = bundle;
  gate('server: serves the production web build', !!bundle, `${ORIGIN}/ -> ${bundle}`);

  // ── 7. Recovery stays off (check 3); sign-in is phone number + PIN ──
  const cfg = await api('GET', '/auth/config');
  const rec = await api('POST', '/auth/recovery/start', undefined, { phone: '9300010001', accountType: 'partnership', groupCode: 'TM1001' });
  gate('recovery: retired, and config says it is unavailable', cfg.body.recoveryAvailable === false && cfg.body.passkeys === false && rec.status === 410 && !rec.body.token, `config=${JSON.stringify(cfg.body)}, start -> ${rec.status} ${rec.body.code}`);
  const wrongPin = await api('POST', '/auth/login', undefined, { phone: '9300010001', pin: '0000' });
  const nobody = await api('POST', '/auth/login', undefined, { phone: '9399999999', pin: '0000' });
  gate('sign-in: a wrong PIN and an unknown number get the same answer, and no token', wrongPin.status === 401 && JSON.stringify(wrongPin.body) === JSON.stringify(nobody.body) && !wrongPin.body.token, `${wrongPin.status} ${wrongPin.body.code} / ${nobody.status} ${nobody.body.code}`);

  // ── 8. Check 1 against the production build: the tablet's pre-migration token ──
  const stolen = tokens.tablet;
  const stolenMe = await api('GET', '/account/me', stolen);
  const books = await api('GET', '/bootstrap', stolen);
  const stolenUnlock = await api('POST', '/account/unlock', stolen, { pin: '4821' });
  gate('check 1: a pre-migration token opens nothing - not the books, not even with the PIN', stolenMe.status === 401 && books.status === 401 && stolenUnlock.status === 401, `me ${stolenMe.status}, books ${books.status}, unlock ${stolenUnlock.status}`);

  // ── 9. Browser checklist ──
  const browser = await chromium.launch({ headless: true });
  const nav = (page: import('playwright').Page, to: string) =>
    page.evaluate((target: string) => {
      window.history.pushState({}, '', target);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, to);
  const shot = async (page: import('playwright').Page, name: string) => page.screenshot({ path: path.join(HERE, `shot-${name}.png`) }).catch(() => undefined);

  // 9a. Existing user (the phone that was signed in before the release).
  {
    const ctx = await browser.newContext({ baseURL: ORIGIN, acceptDownloads: true });
    await ctx.addInitScript((t: string) => {
      // Only on the first load: the token a device held before the release.
      if (!sessionStorage.getItem('rehearsal.seeded')) {
        localStorage.setItem('ledgerplus.token', t);
        sessionStorage.setItem('rehearsal.seeded', '1');
      }
    }, tokens['u-p001-a']);
    const page = await ctx.newPage();
    await page.goto('/');
    // The app still shows its lock screen; the old session is gone, so the PIN leads to signing in.
    await page.getByText('Enter your PIN to unlock.').waitFor();
    await page.keyboard.type('4821');
    await page.getByRole('button', { name: 'Unlock' }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await shot(page, '1-sign-in');
    await page.fill('#signin-phone', '9300010001');
    await page.locator('#signin-phone').blur();
    await page.keyboard.type('4821');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByText('Total business profit').waitFor({ timeout: 60_000 });
    await shot(page, '2-existing-user-home');
    const full = (await page.evaluate(() => localStorage.getItem('ledgerplus.token')))!;
    const boot = await api('GET', '/bootstrap', full);
    const txs = (boot.body.transactions ?? []) as Array<{ amount: string | number }>;
    const sum = txs.reduce((s, t) => s + Math.round(Number(t.amount) * 100), 0);
    const expected = preMoney.find((m) => m.groupId === 'g-p001')!;
    gate('existing user: old device -> sign in with phone number and the PIN they always had -> the books exactly as before', boot.status === 200 && txs.length === expected.n && sum === Math.round(Number(expected.total) * 100), `${txs.length} entries, ₹${(sum / 100).toFixed(2)} vs ${expected.n} entries, ₹${expected.total}`);
    gate('existing user: the pre-migration phone token stays dead', (await api('GET', '/account/me', tokens['u-p001-a'])).status === 401);
    const methods = (await sql<{ m: string }>(PROD, `SELECT "authMethod" AS m FROM "public"."Session" WHERE "userId" = 'u-p001-a' AND "revokedAt" IS NULL AND "scope" = 'full'`)).map((r) => r.m);
    gate('existing user: the session came from a phone + PIN sign-in', JSON.stringify(methods) === JSON.stringify(['pin']), JSON.stringify(methods));

    // Signed-in devices: a second device signs in, and is signed out from this one.
    const tablet = (await api('POST', '/auth/login', undefined, { phone: '9300010001', pin: '4821' })).body.token as string;
    await nav(page, '/settings');
    await page.getByText('Signed-in devices').click();
    await page.getByText('This device', { exact: true }).waitFor();
    await shot(page, '3-devices');
    await page.getByRole('button', { name: 'Sign out', exact: true }).first().click();
    await page.getByRole('heading', { name: 'Sign out this device?' }).waitFor();
    await page.getByRole('button', { name: 'Sign out', exact: true }).last().click();
    await page.getByText(/signed out/i).first().waitFor({ timeout: 30_000 }).catch(() => undefined);
    gate('devices: signing out the other device revokes it', (await api('GET', '/account/me', tablet)).status === 401);

    // Restore paused; exports; a formula cell is text.
    await nav(page, '/settings');
    await page.getByText('Restore Data').waitFor();
    gate('settings: Restore shows "Paused"', (await page.locator('text=Paused').count()) > 0);
    const add = await fetch(`${ORIGIN}/api/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${full}`, 'idempotency-key': `rehearsal-${crypto.randomUUID()}` },
      body: JSON.stringify({ type: 'expense', category: 'Labour', amount: '12.34', date: '2026-10-01', notes: '=HYPERLINK("http://evil.example","pay")' }),
    });
    const csvDl = page.waitForEvent('download', { timeout: 60_000 });
    await page.getByText('Export as CSV').click();
    const csvPath = path.join(WORK, 'export.csv');
    await (await csvDl).saveAs(csvPath);
    const csv = fs.readFileSync(csvPath, 'utf8');
    gate('export: CSV downloads; a note starting with "=" is neutralised', add.status === 201 && csv.includes(`'=HYPERLINK`) && !/(^|,)"?=HYPERLINK/m.test(csv), `entry ${add.status}; csv ${csv.length} bytes`);
    const pdfDl = page.waitForEvent('download', { timeout: 60_000 });
    await page.getByText('Export as PDF').click();
    const pdfPath = path.join(WORK, 'export.pdf');
    await (await pdfDl).saveAs(pdfPath);
    gate('export: PDF downloads', fs.readFileSync(pdfPath).subarray(0, 4).toString() === '%PDF', `${fs.statSync(pdfPath).size} bytes`);
    await ctx.close();
  }

  // 9b. New individual account.
  {
    const ctx = await browser.newContext({ baseURL: ORIGIN });
    const page = await ctx.newPage();
    await page.goto('/');
    gate('welcome: no "Recover your account" while recovery is unavailable', (await page.getByText('Recover your account').count()) === 0);
    await page.getByRole('button', { name: 'Create an individual record' }).click();
    await page.fill('#name', 'Rehearsal Solo');
    await page.fill('#phone', '9600000001');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.keyboard.type('1357');
    await page.getByRole('button', { name: 'Next' }).click();
    await page.keyboard.type('1357');
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.waitForURL(/\/people$/, { timeout: 60_000 });
    await page.getByRole('button', { name: 'Add person' }).click();
    await page.fill('#person-name', 'Rahul');
    await page.getByRole('button', { name: 'Create record' }).click();
    await page.waitForURL(/\/people\/(?!new$)[A-Za-z0-9-]+$/);
    await page.getByRole('button', { name: 'Add entry' }).click();
    await page.fill('#ind-amount', '1500');
    await page.getByRole('button', { name: 'Save entry' }).click();
    await page.getByText('Rahul owes you').waitFor({ timeout: 60_000 });
    const text = (await page.locator('.shell').innerText()).toLowerCase();
    gate('individual: sign-up (details + PIN) -> private record; no group code or partner shown', !/partner|group code|partnership/.test(text));
    await shot(page, '4-individual-record');
    gate('individual: "Start new session" is off while money is owed', await page.getByRole('button', { name: 'Start new session', exact: true }).isDisabled());
    await page.getByRole('button', { name: 'Write off', exact: true }).click();
    await page.getByRole('heading', { name: 'Write off this balance?' }).waitFor();
    gate('individual: "Write off" needs a reason', await page.getByRole('button', { name: 'Write off', exact: true }).last().isDisabled());
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Settle', exact: true }).click();
    await page.selectOption('#settle-method', 'upi');
    await page.fill('#settle-reference', 'UPI 4242');
    await page.getByRole('button', { name: 'Record payment', exact: true }).click();
    await page.locator('.record-balance').getByText('Settled — no outstanding amount').waitFor({ timeout: 60_000 });
    const ev = await sql(PROD, `SELECT e."kind", e."method", e."reference", e."amount"::text FROM "ledger"."IndividualSettlement" e JOIN "public"."User" u ON u."id" = e."ownerUserId" WHERE u."phone" = '9600000001'`);
    gate('individual: "Settle" records how it was paid', JSON.stringify(ev) === JSON.stringify([{ kind: 'settlement', method: 'upi', reference: 'UPI 4242', amount: '1500.00' }]), JSON.stringify(ev));
    await ctx.close();
  }

  // 9c. New partnership, invite link, join in another browser; a group code alone cannot join.
  {
    const ctx = await browser.newContext({ baseURL: ORIGIN });
    const page = await ctx.newPage();
    await page.goto('/');
    await page.getByRole('button', { name: 'Start a new partnership' }).click();
    await page.fill('#name', 'Rehearsal Founder');
    await page.fill('#business', 'Rehearsal Traders');
    await page.fill('#phone', '9600000002');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.keyboard.type('2468');
    await page.getByRole('button', { name: 'Next' }).click();
    await page.keyboard.type('2468');
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.getByText('Total business profit').waitFor({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Create invite link' }).click();
    const link = await page.getByLabel('Invite link').inputValue({ timeout: 60_000 });
    const founderGroup = (await sql<{ groupId: string; code: string }>(PROD, `SELECT u."groupId", g."code" FROM "public"."User" u JOIN "public"."Group" g ON g."id" = u."groupId" WHERE u."phone" = '9600000002'`))[0];

    const ctx2 = await browser.newContext({ baseURL: ORIGIN });
    const page2 = await ctx2.newPage();
    await page2.goto('/');
    await page2.getByRole('button', { name: 'Join with an invite link' }).click();
    gate('join: the join screen asks for an invite link, not a group code', (await page2.locator('#invite').count()) === 1 && (await page2.locator('#code').count()) === 0);
    const byCode = await api('POST', '/auth/register', undefined, { mode: 'join', name: 'Code Only', phone: '9600000004', groupCode: founderGroup.code, pin: '1234', confirmPin: '1234' });
    gate('join: a group code alone cannot join', byCode.status === 400 && byCode.body.code === 'INVITE_REQUIRED', `${byCode.status} ${byCode.body.code}`);
    await page2.goto(`/${new URL(link).hash}`);
    await page2.getByRole('heading', { name: 'Join a partnership' }).waitFor();
    await page2.fill('#name', 'Rehearsal Partner');
    await page2.fill('#phone', '9600000003');
    await page2.getByRole('button', { name: 'Continue' }).click();
    await page2.keyboard.type('1470');
    await page2.getByRole('button', { name: 'Next' }).click();
    await page2.keyboard.type('1470');
    await page2.getByRole('button', { name: 'Create account' }).click();
    await page2.getByText('Total business profit').waitFor({ timeout: 60_000 });
    const members = Number((await sql<{ n: string }>(PROD, `SELECT count(*) AS n FROM "ledger"."LedgerMember" WHERE "groupId" = $1`, [founderGroup.groupId]))[0].n);
    await shot(page2, '5-partner-joined');
    gate('partnership: create -> invite link -> join in another browser -> one ledger, two partners', members === 2, `${members} members`);
    // From another client address (the registration limiter allows 8 an hour per address, and this
    // run has used them; trust proxy = 1 reads the address the one proxy in front would append).
    const replayRes = await fetch(`${ORIGIN}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' },
      body: JSON.stringify({ mode: 'join', name: 'Second Use', phone: '9600000005', inviteToken: new URL(link).hash.split('invite=')[1], pin: '1234', confirmPin: '1234' }),
    });
    const replay = { status: replayRes.status, body: (await replayRes.json()) as Record<string, unknown> };
    gate('partnership: the invite link works once', replay.status === 404 && replay.body.code === 'INVITE_INVALID', `${replay.status} ${replay.body.code}`);
    await ctx2.close();
    await ctx.close();
  }
  await browser.close();

  const integrity2 = runScript('backend/src/scripts/verifyIntegrity.ts', { NODE_ENV: 'development', DATABASE_URL: RUNTIME, DATABASE_SSL: 'disable' });
  gate('db:verify (integrity) after the browser checklist', integrity2.code === 0, integrity2.out.split('\n').slice(-1)[0]);
  const errors = serverOut.split('\n').filter((l) => /"level":"error"/.test(l));
  evidence.serverErrorLines = errors.slice(0, 20);
  gate('server: no error-level log lines during the checklist', errors.length === 0, `${errors.length} error lines`);
  server.kill();

  // ── 10. Post-release backup, restored into a NEW cluster (a new project) ──
  const postDump = path.join(WORK, 'prod-post-release.dump');
  const d2 = pgTool('pg_dump', ['--format=custom', '--no-owner', '--schema=public', '--schema=ledger', `--file=${postDump}`, '--dbname', PROD]);
  gate('backup: post-release pg_dump (with grants)', d2.code === 0, `${d2.ms} ms, ${fs.statSync(postDump).size} bytes`);
  // A fresh cluster has none of the roles the grants name: create them first (docs/DATABASE_ROLES.md).
  await sql(B.url('postgres'), `CREATE ROLE "ledger_runtime" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  await createDb(B.url('postgres'), 'prod');
  const r2 = restore(postDump, B.url('prod'));
  const provB = runScript('backend/src/scripts/provisionRuntimeRole.ts', { NODE_ENV: 'development', DIRECT_URL: B.url('prod'), LEDGER_APP_DB_PASSWORD: appPassword, DATABASE_SSL: 'disable' });
  const RUNTIME_B = B.url('prod', 'ledger_app', appPassword);
  const verB = runScript('backend/src/scripts/verifyRuntimeRole.ts', { NODE_ENV: 'development', DATABASE_URL: RUNTIME_B, DATABASE_SSL: 'disable' });
  const countsA = await rowCounts(PROD);
  const countsB = await rowCounts(B.url('prod'));
  const diffB = Object.keys(countsA).filter((t) => countsA[t] !== countsB[t]);
  evidence.verifyRolesRestored = verB.out;
  gate('restore into a new cluster: pg_restore, every row count matches', r2.code === 0 && diffB.length === 0, `${r2.ms} ms; mismatched: ${diffB.join(', ') || 'none'}${r2.code ? `; ${r2.out.slice(0, 300)}` : ''}`);
  gate('restore into a new cluster: runtime role re-provisioned, db:verify-roles passes', provB.code === 0 && verB.code === 0, verB.out.split('\n').slice(-1)[0]);
  const intB = runScript('backend/src/scripts/verifyIntegrity.ts', { NODE_ENV: 'development', DATABASE_URL: RUNTIME_B, DATABASE_SSL: 'disable' });
  gate('restore into a new cluster: db:verify (integrity) passes', intB.code === 0, intB.out.split('\n').slice(-1)[0]);

  // ── 11. Rollback = restore the pre-release backup ──
  await createDb(A.url('postgres'), 'rollback');
  const r3 = restore(preDump, A.url('rollback'), ['--no-privileges']);
  const lastMig = (await sql<{ name: string }>(A.url('rollback'), `SELECT max("name") AS name FROM "ledger"."_migrations"`))[0].name;
  const rbCounts = await rowCounts(A.url('rollback'));
  gate('rollback: restoring the pre-release backup gives back 0010 and every row', r3.code === 0 && lastMig === '0010_ledger_mode.sql' && Object.keys(preCounts).every((t) => preCounts[t] === rbCounts[t]), `${r3.ms} ms, latest migration ${lastMig}`);
} catch (err) {
  gate('rehearsal ran to the end', false, err instanceof Error ? `${err.message}\n${err.stack}` : String(err));
} finally {
  save();
  fs.writeFileSync(path.join(HERE, 'rehearsal.log'), logLines.join('\n'));
  await stopAll();
  const failed = gates.filter((g) => !g.ok).length;
  say(`\n${gates.length - failed}/${gates.length} gates passed`);
  process.exit(failed ? 1 : 0);
}
