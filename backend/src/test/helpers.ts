// Shared fixtures for the integration suites. Every suite creates its own partnerships with
// unique phone numbers and removes them through the operator purge, so suites never share state.
//
// Accounts are created the way the app creates them: details and a PIN, in one step. They sign in
// with their phone number and that PIN.
import crypto from 'node:crypto';
import { Client } from 'pg';
import request from 'supertest';
import { expect } from 'vitest';
import { buildApp } from '../app.js';
import { prisma } from '../db/prisma.js';

export const app = buildApp();

export const key = (): string => `test-${crypto.randomUUID()}`;
export const authed = (token: string) => ({ Authorization: `Bearer ${token}` });

export function uniquePhone(prefix = '9'): string {
  return `${prefix}${crypto.randomInt(1_000_000_000, 9_999_999_999)}`;
}

export interface Partner {
  token: string;
  userId: string;
  name: string;
  phone: string;
  /// The PIN this account signs in with.
  pin: string;
}

export interface Partnership {
  groupId: string;
  code: string;
  a: Partner;
  b: Partner;
}

/// A fresh invite into the partnership `inviterToken` belongs to. Joining needs one (0011); the
/// group code only identifies a partnership at sign-in.
export async function createInvite(inviterToken: string): Promise<string> {
  const res = await request(app).post('/api/invites').set(authed(inviterToken));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.token as string;
}

export const TEST_PIN = '4821';

/// Sign-up exactly as the app does it: details and a PIN. Returns the raw response so a test can
/// inspect refusals.
export async function signUp(
  details: { mode: 'create' | 'join'; name: string; phone: string; ledgerMode?: 'individual' | 'partnership'; inviteToken?: string; businessName?: string },
  pin = TEST_PIN,
) {
  const res = await request(app).post('/api/auth/register').send({ ...details, pin, confirmPin: pin });
  return { res };
}

/// Signs in with phone number and PIN: a new session, and its token. `extra` names one account when
/// the number and PIN open more than one.
export function signIn(partner: Pick<Partner, 'phone' | 'pin'>, extra: { accountId?: string; groupCode?: string; accountType?: string } = {}) {
  return request(app).post('/api/auth/login').send({ phone: partner.phone, pin: partner.pin, ...extra });
}

/// Enters the PIN again on this session (unlocking), for a request that needs it entered recently.
export async function reauth(partner: Partner) {
  const res = await request(app).post('/api/account/unlock').set(authed(partner.token)).send({ pin: partner.pin });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/// Makes this session's last PIN entry `ms` old, so a request needing a recent one is refused.
export async function ageReauth(userId: string, ms = 2 * 60 * 60 * 1000): Promise<void> {
  await prisma.session.updateMany({ where: { userId }, data: { reauthAt: new Date(Date.now() - ms) } });
}

/// `inviterToken` is required for 'join': the partner already in the partnership issues the invite.
export async function registerPartner(
  mode: 'create' | 'join',
  name: string,
  inviterToken?: string,
): Promise<{ partner: Partner; groupId: string; code: string }> {
  const phone = uniquePhone(mode === 'create' ? '9' : '8');
  const inviteToken = mode === 'join' ? await createInvite(inviterToken!) : undefined;
  const { res } = await signUp({ mode, name, phone, inviteToken, businessName: `${name} & Co` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return {
    partner: { token: res.body.token, userId: res.body.user.id, name, phone, pin: TEST_PIN },
    groupId: res.body.group.id,
    code: res.body.group.code,
  };
}

export async function createSolo(name = 'Solo Partner'): Promise<{ groupId: string; code: string; a: Partner }> {
  const created = await registerPartner('create', name);
  return { groupId: created.groupId, code: created.code, a: created.partner };
}

/// An account registered through "Create an individual record": same machinery as a new
/// partnership, but recorded as individual, so it gets the individual product.
/// An individual account has no group code it is ever told (0011), so `code` is undefined.
export async function createIndividual(name = 'Individual Owner'): Promise<{ groupId: string; code: string | undefined; a: Partner }> {
  const phone = uniquePhone();
  const { res } = await signUp({ mode: 'create', ledgerMode: 'individual', name, phone });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return {
    groupId: res.body.group.id,
    code: res.body.group.code,
    a: { token: res.body.token, userId: res.body.user.id, name, phone, pin: TEST_PIN },
  };
}
export async function createPartnership(names: [string, string] = ['Asha Rao', 'Bharat Iyer']): Promise<Partnership> {
  const created = await registerPartner('create', names[0]);
  const joined = await registerPartner('join', names[1], created.partner.token);
  return { groupId: created.groupId, code: created.code, a: created.partner, b: joined.partner };
}

export interface EntryInput {
  type?: 'received' | 'expense';
  category?: string;
  amount?: unknown;
  date?: unknown;
  notes?: string;
  ownerId?: string;
}

export function addEntry(token: string, input: EntryInput = {}, idempotencyKey: string = key()) {
  const type = input.type ?? 'received';
  return request(app)
    .post('/api/transactions')
    .set(authed(token))
    .set('Idempotency-Key', idempotencyKey)
    .send({
      type,
      category: input.category ?? (type === 'received' ? 'Sales' : 'Materials'),
      amount: input.amount ?? '100.00',
      date: input.date ?? '2026-08-21',
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
    });
}

export async function addEntryOk(token: string, input: EntryInput = {}): Promise<{ id: string; sessionId: string }> {
  const res = await addEntry(token, input);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.transaction.id, sessionId: res.body.transaction.sessionId };
}

/// Requester asks to close; approver agrees. Returns the approve response.
export async function closeWithApproval(requester: Partner, approver: Partner) {
  const req = await request(app).post('/api/approvals/close-session').set(authed(requester.token));
  expect(req.status, JSON.stringify(req.body)).toBe(202);
  const res = await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(approver.token));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
}

/// Runs SQL as the database OWNER, in one transaction - for fixtures that do what only an operator
/// may (maintenance mode, purge_group). The app's own client may be the least-privilege runtime
/// role (TEST_AS_RUNTIME_ROLE=1), which the database refuses exactly these things.
export async function asOwner(statements: Array<[string, unknown[]?]>): Promise<void> {
  const client = new Client({ connectionString: process.env.TEST_OWNER_DATABASE_URL ?? process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    for (const [sql, params] of statements) await client.query(sql, params ?? []);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await client.end();
  }
}

/// Moves an entry's createdAt into the past, past the free-edit window. createdAt is immutable to
/// the application, so this uses the operator maintenance mode - a test fixture, not a code path.
export async function backdateEntry(id: string, ms = 60 * 60 * 1000): Promise<void> {
  await asOwner([
    [`SELECT set_config('ledger.write_mode', 'maintenance', true)`],
    [`UPDATE "ledger"."LedgerTransaction" SET "createdAt" = "createdAt" - ($1 * interval '1 millisecond') WHERE "id" = $2`, [ms, id]],
  ]);
}

export async function purgeGroup(groupId: string): Promise<void> {
  await asOwner([[`SELECT "ledger"."purge_group"($1)`, [groupId]]]);
}

export async function approvalStatus(id: string): Promise<string | undefined> {
  return (await prisma.ledgerApproval.findUnique({ where: { id } }))?.status;
}
