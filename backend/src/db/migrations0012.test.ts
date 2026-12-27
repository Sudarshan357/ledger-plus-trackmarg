// The production upgrade path through 0012 (passkeys) to 0016 (passkeys removed: phone number + PIN),
// on a database that already has accounts, books and signed-in devices. What it answers:
//
//   * every session from before the release, and every session that could only set up a passkey,
//     is ended - none of them can see the books, and none can be promoted;
//   * a session that passkey sign-in opened while passkeys existed keeps working until it expires;
//   * every account signs in with its phone number and its existing PIN, and finds its books unchanged;
//   * support's read-only impersonation is untouched.
//
// The app runs against the upgraded database itself (not the suite's shared one), so every request
// below goes through the real middleware, routes and triggers.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import request from 'supertest';
import { runMigrations } from './migrate.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(here, '../../../prisma/migrations');
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL!;
const suiteUrl = { DATABASE_URL: process.env.DATABASE_URL, DIRECT_URL: process.env.DIRECT_URL };

const dbName = `ledger_mig12_${crypto.randomBytes(4).toString('hex')}`;
let url = '';
let c: Client;
// Loaded only after DATABASE_URL points at the upgraded database (env.ts reads it at import).
let app: import('express').Express;
let disconnect: () => Promise<void> = async () => undefined;

const PIN = '4821';
const ownerPhone = '9300000001';
const partnerPhone = '9300000002';
const tokens: Record<string, string> = {};
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

async function sqlState(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? 'unknown';
  }
}

beforeAll(async () => {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${dbName}" ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`);
  await admin.end();
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  url = u.toString();
  // Before ANY app module loads: env.ts (and so the app's database client) reads this at import.
  process.env.DATABASE_URL = url;
  process.env.DIRECT_URL = url;

  // ── The database before passkeys: everything up to 0010 ──
  await runMigrations(url, { migrationsDir, until: '0010_ledger_mode.sql' });
  c = new Client({ connectionString: url });
  await c.connect();

  const { hashPin } = await import('../services/passwords.js');
  const { createSessionToken, hashToken } = await import('../services/tokens.js');
  const passwordHash = await hashPin(PIN);

  // A two-partner partnership with books, signed in on a phone each - and one support
  // impersonation session in progress.
  await c.query(`INSERT INTO "public"."Group" ("id","code","name") VALUES ('g-p','TM2001','Rao Traders')`);
  for (const [id, phone, name] of [['u-owner', ownerPhone, 'Asha Rao'], ['u-partner', partnerPhone, 'Bharat Iyer']]) {
    await c.query(`INSERT INTO "public"."User" ("id","groupId","role","name","phone","passwordHash","updatedAt") VALUES ($1,'g-p','admin',$2,$3,$4,now())`, [id, name, phone, passwordHash]);
  }
  await c.query(`INSERT INTO "ledger"."LedgerMember" ("id","groupId","userId","role","mode","joinedAt") VALUES ('m1','g-p','u-owner','owner','partnership','2026-01-01'), ('m2','g-p','u-partner','partner','partnership','2026-01-02')`);
  await c.query(`INSERT INTO "ledger"."Ledger" ("id","type","groupId") VALUES ('l-p','partnership','g-p')`);
  await c.query(`INSERT INTO "ledger"."LedgerSession" ("id","groupId","seq") VALUES ('s1','g-p',1)`);
  await c.query(`INSERT INTO "ledger"."LedgerTransaction" ("id","groupId","ledgerId","sessionId","ownerId","type","category","amount","date","createdById","updatedAt")
                 VALUES ('t1','g-p','l-p','s1','u-owner','received','Sales',125000.50,'2026-09-10','u-owner',now()),
                        ('t2','g-p','l-p','s1','u-partner','expense','Labour',4000,'2026-09-11','u-partner',now())`);

  // Sessions exactly as the pre-passkey release wrote them: no method, no scope.
  const session = async (id: string, userId: string) => {
    const token = createSessionToken({ userId, groupId: 'g-p' });
    await c.query(
      `INSERT INTO "public"."Session" ("id","userId","tokenHash","expiresAt","userAgent") VALUES ($1,$2,$3, now() + interval '30 days', 'Mozilla/5.0 (Linux; Android 14)')`,
      [id, userId, hashToken(token)],
    );
    return token;
  };
  tokens.owner = await session('sess-owner', 'u-owner');
  tokens.partner = await session('sess-partner', 'u-partner');
  tokens.support = await session('sess-support', 'u-partner');
  await c.query(`INSERT INTO "ledger"."LedgerImpersonation" ("sessionId","operator","readOnly") VALUES ('sess-support','support',true)`);

  // ── The passkey release, as production ran it: 0011 to 0015 ──
  await runMigrations(url, { migrationsDir, until: '0015_local_test_sessions.sql' });
  // While passkeys existed: the owner signed in with one (a full 'passkey' session), and the partner
  // was half-way through moving onto one (an enrollment session from the PIN).
  tokens.ownerPasskey = createSessionToken({ userId: 'u-owner', groupId: 'g-p' });
  await c.query(
    `INSERT INTO "public"."Session" ("id","userId","tokenHash","expiresAt","authMethod","scope","reauthAt") VALUES ('sess-owner-passkey','u-owner',$1, now() + interval '30 days','passkey','full',now())`,
    [hashToken(tokens.ownerPasskey)],
  );
  tokens.partnerEnroll = createSessionToken({ userId: 'u-partner', groupId: 'g-p' });
  await c.query(
    `INSERT INTO "public"."Session" ("id","userId","tokenHash","expiresAt","authMethod","scope") VALUES ('sess-partner-enroll','u-partner',$1, now() + interval '15 minutes','legacy-pin','enroll-passkey')`,
    [hashToken(tokens.partnerEnroll)],
  );

  // ── This release: 0016 ──
  expect(await runMigrations(url, { migrationsDir })).toEqual(['0016_pin_sign_in.sql']);

  const { buildApp } = await import('../app.js');
  const { prisma } = await import('./prisma.js');
  app = buildApp();
  disconnect = () => prisma.$disconnect();
});

afterAll(async () => {
  await disconnect().catch(() => undefined);
  await c?.end().catch(() => undefined);
  process.env.DATABASE_URL = suiteUrl.DATABASE_URL;
  process.env.DIRECT_URL = suiteUrl.DIRECT_URL;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
  await admin.end();
});

describe('T. upgrading through 0012-0016: sessions that existed before', () => {
  it('ends every session that could only set up a passkey; leaves full and support sessions as they were', async () => {
    const rows = (await c.query(`SELECT "id","scope","authMethod",("revokedAt" IS NOT NULL) AS revoked FROM "public"."Session" ORDER BY "id"`)).rows;
    expect(rows).toEqual([
      { id: 'sess-owner', scope: 'enroll-passkey', authMethod: 'legacy', revoked: true },
      { id: 'sess-owner-passkey', scope: 'full', authMethod: 'passkey', revoked: false },
      { id: 'sess-partner', scope: 'enroll-passkey', authMethod: 'legacy', revoked: true },
      { id: 'sess-partner-enroll', scope: 'enroll-passkey', authMethod: 'legacy-pin', revoked: true },
      { id: 'sess-support', scope: 'full', authMethod: 'impersonation', revoked: false },
    ]);
  });

  it('a pre-release token, or a half-finished passkey set-up, opens nothing - not even who it belongs to', async () => {
    for (const token of [tokens.owner, tokens.partner, tokens.partnerEnroll]) {
      expect((await request(app).get('/api/account/me').set(bearer(token))).status).toBe(401);
      expect((await request(app).get('/api/bootstrap').set(bearer(token))).status).toBe(401);
      expect((await request(app).post('/api/account/unlock').set(bearer(token)).send({ pin: PIN })).status).toBe(401);
    }
    // Nothing was counted against the accounts: no PIN was compared.
    expect((await c.query(`SELECT count(*)::int AS n FROM "ledger"."LedgerPinThrottle"`)).rows[0].n).toBe(0);
  });

  it('a session a passkey opened before this release keeps working until it expires', async () => {
    const res = await request(app).get('/api/bootstrap').set(bearer(tokens.ownerPasskey));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it('support\'s session is still read-only', async () => {
    const boot = await request(app).get('/api/bootstrap').set(bearer(tokens.support));
    expect(boot.status).toBe(200);
    const write = await request(app).post('/api/transactions').set(bearer(tokens.support)).set('Idempotency-Key', crypto.randomUUID())
      .send({ type: 'received', category: 'Sales', amount: '1.00', date: '2026-09-12' });
    expect(write.status).toBe(403);
  });
});

describe('T. after 0016: every account signs in with its phone number and existing PIN', () => {
  it('the owner and the partner sign in with the PIN they always had, and find the books unchanged', async () => {
    for (const [phone, userId] of [[ownerPhone, 'u-owner'], [partnerPhone, 'u-partner']]) {
      const login = await request(app).post('/api/auth/login').send({ phone, pin: PIN });
      expect(login.status, JSON.stringify(login.body)).toBe(200);
      expect(login.body.user.id).toBe(userId);
      const books = await request(app).get('/api/bootstrap').set(bearer(login.body.token));
      expect(books.status, JSON.stringify(books.body)).toBe(200);
      const byId = Object.fromEntries((books.body.transactions as Array<{ id: string; amount: number | string }>).map((t) => [t.id, Number(t.amount)]));
      expect(byId).toEqual({ t1: 125000.5, t2: 4000 });
    }
    const live = (await c.query(`SELECT "authMethod","scope" FROM "public"."Session" WHERE "authMethod" = 'pin' AND "revokedAt" IS NULL ORDER BY "userId"`)).rows;
    expect(live).toEqual([{ authMethod: 'pin', scope: 'full' }, { authMethod: 'pin', scope: 'full' }]);
  });

  it('a wrong PIN is refused, and counts against the account', async () => {
    const res = await request(app).post('/api/auth/login').send({ phone: partnerPhone, pin: '0000' });
    expect([res.status, res.body.code]).toEqual([401, 'INVALID_PIN']);
    expect((await c.query(`SELECT "failures" FROM "ledger"."LedgerPinThrottle" WHERE "userId" = 'u-partner'`)).rows[0].failures).toBe(1);
  });
});

describe('T. the database itself, after 0016', () => {
  it('only a sign-in, a registration or support opens a session that can see the books - nothing can be promoted', async () => {
    const hex = () => crypto.randomBytes(32).toString('hex');
    // What an old release inserts: no method, no scope. It can see nothing.
    await c.query(`INSERT INTO "public"."Session" ("id","userId","tokenHash","expiresAt") VALUES ('sess-window','u-partner',$1, now() + interval '30 days')`, [hex()]);
    expect((await c.query(`SELECT "scope","authMethod" FROM "public"."Session" WHERE "id" = 'sess-window'`)).rows[0]).toEqual({ scope: 'enroll-passkey', authMethod: 'legacy' });

    for (const method of ['legacy', 'legacy-pin', 'recovery', 'grant', 'local-test']) {
      const state = await sqlState(c.query(`INSERT INTO "public"."Session" ("id","userId","tokenHash","expiresAt","scope","authMethod") VALUES ($1,'u-partner',$2, now() + interval '1 day','full',$3)`, [`sess-${method}`, hex(), method]));
      expect(state, method).toBe('LP013');
    }
    // A method that never existed is refused by the CHECK constraint.
    expect(await sqlState(c.query(`INSERT INTO "public"."Session" ("id","userId","tokenHash","expiresAt","scope","authMethod") VALUES ('sess-y','u-partner',$1, now() + interval '1 day','full','enrolled')`, [hex()]))).not.toBeNull();
    // The methods this release uses are allowed.
    for (const method of ['pin', 'register']) {
      expect(await sqlState(c.query(`INSERT INTO "public"."Session" ("id","userId","tokenHash","expiresAt","scope","authMethod") VALUES ($1,'u-partner',$2, now() + interval '1 day','full',$3)`, [`sess-ok-${method}`, hex(), method]))).toBeNull();
    }
    // No promotion, and a revoked session stays revoked.
    expect(await sqlState(c.query(`UPDATE "public"."Session" SET "scope" = 'full' WHERE "id" = 'sess-window'`))).toBe('LP013');
    expect(await sqlState(c.query(`UPDATE "public"."Session" SET "revokedAt" = NULL WHERE "id" = 'sess-owner'`))).toBe('LP013');
  });
});
