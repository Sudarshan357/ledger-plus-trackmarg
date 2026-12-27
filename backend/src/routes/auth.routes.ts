// Signing up and signing in: a phone number and a PIN. See docs/AUTH_DESIGN.md.
//
//   Sign up   name + phone (+ an invite link, to join a partnership) + a 4-6 digit PIN, in one step.
//   Sign in   phone number + PIN. When that opens more than one account, the answer lists them (the
//             caller has just proved the PIN for each) and the sign-in is repeated naming one.
//
// Passkeys were removed (owner's decision, 2026-10-17). What protects the PIN instead:
//   * one attempt budget per account, reserved BEFORE the PIN is compared, so parallel guesses
//     cannot outrun it; locks that grow longer each time (services/pinThrottle.ts);
//   * a wrong PIN counts against every account it was tried on - including when it opened another
//     account on the same number (audit C-1), so one account cannot be used to test another's PIN;
//   * the same answer, after the same work, whether or not the number has an account;
//   * per-address rate limits on top (middleware/rateLimit.ts).
import crypto from 'node:crypto';
import { Router, type Request } from 'express';
import type { Prisma, User } from '@prisma/client';
import { transaction, prisma } from '../db/prisma.js';
import * as groupsRepo from '../db/repositories/groups.repository.js';
import * as usersRepo from '../db/repositories/users.repository.js';
import * as membersRepo from '../db/repositories/members.repository.js';
import * as ledgerSessionsRepo from '../db/repositories/ledgerSessions.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import { burnPinCheck, hashPin, isValidPin, verifyPin } from '../services/passwords.js';
import { issueSession, type AuthMethod } from '../services/tokens.js';
import { generateGroupCode, generateInternalGroupCode, generateUserCode, normalizeGroupCode } from '../services/codes.js';
import { serializeGroup, serializeUser, workspaceTypeOf, type LedgerMode } from '../services/serializers.js';
import type { GroupWithWorkspace } from '../db/repositories/users.repository.js';
import { registerLimiter, loginLimiter } from '../middleware/rateLimit.js';
import { HttpError, mapDatabaseError } from '../middleware/errorHandler.js';
import { extractInviteToken, invalidInvite, lockUsableInvite } from '../services/invites.js';
import { broadcast } from '../services/sse.js';
import { pinAttemptSucceeded, reservePinAttempt } from '../services/pinThrottle.js';

export const authRouter = Router();

const MAX_PARTNERS = 2;

function normalizePhone(value: unknown): string {
  return String(value || '').replace(/[^0-9]/g, '');
}

function validateIdentity(name: string, phone: string): void {
  if (!name) throw new HttpError(400, 'Enter your full name');
  if (name.length > 60) throw new HttpError(400, 'That name is too long');
  if (!/^[0-9]{10,15}$/.test(phone)) throw new HttpError(400, 'Enter a valid phone number');
}

function validatePinPair(pin: string, confirmPin: string): void {
  if (!isValidPin(pin)) throw new HttpError(400, 'PIN must be 4 to 6 digits');
  if (pin !== confirmPin) throw new HttpError(400, 'The two PINs do not match');
}

function sessionMeta(req: Request, authMethod: AuthMethod) {
  return { userAgent: req.headers['user-agent'], ip: req.ip, authMethod, scope: 'full' as const };
}

/// The response every successful sign-in gets.
function signedIn(user: User, group: GroupWithWorkspace | Parameters<typeof serializeGroup>[0], type: LedgerMode, token: string) {
  return {
    token,
    user: serializeUser(user, group, type),
    group: serializeGroup(group, type),
    mode: type,
    scope: 'full' as const,
  };
}

// ── What this server offers ─────────────────────────────────────────────────
authRouter.get('/config', (_req, res) => {
  res.json({ passkeys: false, pinSignIn: true, recoveryAvailable: false });
});

// ── Retired ─────────────────────────────────────────────────────────────────
// Passkey ceremonies, the passkey-era recovery and support links, and local testing mode.
const retired = (_req: Request, _res: unknown, next: (err: unknown) => void) =>
  next(new HttpError(410, 'Update the app: sign in with your phone number and PIN.', 'RETIRED'));
for (const path of ['/register/options', '/register/verify', '/login/options', '/login/verify', '/legacy-pin', '/recovery/start', '/recovery/verify', '/grant/start', '/test/register', '/test/login']) {
  authRouter.post(path, retired);
}

// ── Sign up ─────────────────────────────────────────────────────────────────

interface PendingAccount {
  mode: 'create' | 'join';
  ledgerMode: LedgerMode;
  name: string;
  phone: string;
  businessName: string;
  inviteToken: string;
  /// The id the user will be created with.
  userId: string;
}
/// The details of an account to be created, checked: name, phone, and (to join) a usable invite.
async function pendingAccountFrom(rawBody: unknown): Promise<PendingAccount> {
  const body = (rawBody ?? {}) as Record<string, unknown>;
  const mode = body.mode === 'create' ? 'create' : 'join';
  // Only 'create' can be individual: joining means joining somebody's partnership.
  const ledgerMode: LedgerMode = mode === 'create' && body.ledgerMode === 'individual' ? 'individual' : 'partnership';
  const name = String(body.name || '').trim();
  const phone = normalizePhone(body.phone);
  const inviteToken = extractInviteToken(body.inviteToken);
  validateIdentity(name, phone);
  if (mode === 'join' && !inviteToken) {
    throw new HttpError(400, 'Open the invite link your partner sent you to join their partnership.', 'INVITE_REQUIRED');
  }
  if (mode === 'join') {
    // Checked now, before the PIN is hashed, so an unusable invite fails fast - and checked again,
    // under lock, when the account is actually created.
    await transaction(async (tx) => {
      const invite = await lockUsableInvite(tx, inviteToken);
      const found = invite ? await tx.group.findUnique({ where: { id: invite.groupId }, include: { workspace: true } }) : null;
      if (!invite || !found || found.frozen || found.workspace?.type !== 'partnership') throw invalidInvite();
      if ((await membersRepo.countByGroup(found.id, tx)) >= MAX_PARTNERS) throw invalidInvite();
    });
  }
  return {
    mode,
    ledgerMode,
    name,
    phone,
    businessName: String(body.businessName || '').trim().slice(0, 80),
    inviteToken,
    userId: `u_${crypto.randomBytes(12).toString('base64url')}`,
  };
}


/// One step: the details are checked (and, to join, the invite), the account is made with its PIN,
/// and the first session is opened - all in one transaction.
authRouter.post('/register', registerLimiter, async (req, res, next) => {
  try {
    const pending = await pendingAccountFrom(req.body);
    const pin = String(req.body?.pin || '');
    validatePinPair(pin, String(req.body?.confirmPin || ''));
    const passwordHash = await hashPin(pin);
    const result = await transaction(async (tx) => {
      const created = await createAccount(tx, pending, passwordHash);
      const token = await issueSession({ id: created.user.id, groupId: created.group.id }, tx, sessionMeta(req, 'register'));
      return { ...created, token };
    });
    if (result.mode === 'join') broadcast(result.group.id, 'partner-joined', { name: result.user.name });
    res.status(201).json(signedIn(result.user, result.group, result.workspaceType, result.token));
  } catch (err) {
    next(err);
  }
});

// ── Sign in ─────────────────────────────────────────────────────────────────

authRouter.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const body = req.body ?? {};
    const phone = normalizePhone(body.phone);
    const pin = String(body.pin || '');
    const groupCode = normalizeGroupCode(body.groupCode);
    if (!phone || !pin) throw new HttpError(400, 'Enter your phone number and PIN');
    const invalid = () =>
      new HttpError(401, groupCode ? 'Wrong group code, phone number or PIN' : 'Wrong phone number or PIN', 'INVALID_PIN');

    let candidates: Array<{ user: User; group: GroupWithWorkspace }>;
    if (groupCode) {
      const group = await groupsRepo.findByCode(groupCode);
      const user = group ? await usersRepo.findActiveLedgerUserByGroupAndPhone(group.id, phone) : null;
      candidates = group && user ? [{ user, group }] : [];
    } else {
      const accountType = body.accountType === 'individual' || body.accountType === 'partnership' ? body.accountType : null;
      // One of the accounts a previous answer listed (below). Narrows the search; the PIN is still
      // checked against it like any other.
      const accountId = typeof body.accountId === 'string' && body.accountId ? body.accountId : null;
      candidates = (await usersRepo.findActiveByPhone(phone))
        .map(({ group, ...user }) => ({ user: user as User, group }))
        .filter(({ group }) => !accountType || workspaceTypeOf(group) === accountType)
        .filter(({ group }) => !accountId || group.id === accountId);
    }

    // Constant work for a number with no account: the answer must not say whether it has one.
    if (candidates.length === 0) {
      await burnPinCheck(pin);
      throw invalid();
    }

    // Every account the PIN is tried on is charged one attempt BEFORE the comparison; the accounts
    // it opens are cleared afterwards. So a wrong PIN counts against every account it was tried on,
    // even when it opened another one on the same number (audit C-1).
    const matches: Array<{ user: User; group: GroupWithWorkspace }> = [];
    let missed = 0;
    let locked = 0;
    for (const candidate of candidates) {
      try {
        await reservePinAttempt(candidate.user.id);
      } catch {
        locked += 1;
        await burnPinCheck(pin);
        continue;
      }
      if (await verifyPin(pin, candidate.user.passwordHash)) matches.push(candidate);
      else missed += 1;
    }
    for (const { user } of matches) await pinAttemptSucceeded(user.id);

    if (matches.length === 0) {
      if (missed === 0 && locked > 0) throw new HttpError(429, 'Too many attempts. Please try again later.', 'PIN_ATTEMPTS_EXCEEDED');
      throw invalid();
    }
    if (matches.length > 1) {
      // The PIN opened every one of these, so naming them tells the caller nothing it could not
      // reach anyway. Accounts whose PIN did not match are never listed.
      const kinds = [...new Set(matches.map(({ group }) => workspaceTypeOf(group)))];
      throw new HttpError(409, 'This phone number and PIN open more than one account. Choose which one to open.', 'GROUP_CODE_REQUIRED', {
        accountTypes: kinds,
        accounts: matches.map(({ group }) => ({
          id: group.id,
          type: workspaceTypeOf(group),
          name: group.name,
          createdAt: group.createdAt.toISOString(),
        })),
      });
    }

    const { user, group } = matches[0];
    const member = await membersRepo.findByUserId(user.id);
    if (!member || member.groupId !== group.id || member.suspendedAt) throw invalid();
    if (group.frozen) throw new HttpError(423, 'This account has been frozen by support.', 'ACCOUNT_FROZEN');
    const type = workspaceTypeOf(group);
    if (type === 'partnership') await ledgerSessionsRepo.ensureActive(group.id);
    const token = await issueSession({ id: user.id, groupId: group.id }, prisma, sessionMeta(req, 'pin'));
    res.json(signedIn(user, group, type, token));
  } catch (err) {
    next(err);
  }
});
/// The account, its workspace and its membership. Shared by every way an account is created.
async function createAccount(tx: Prisma.TransactionClient, pending: PendingAccount, passwordHash: string) {
  let group;
  let memberRole: 'owner' | 'partner';
  let inviteId: string | null = null;

  if (pending.mode === 'create') {
    const generate = pending.ledgerMode === 'individual' ? generateInternalGroupCode : generateGroupCode;
    let code = generate();
    for (let attempt = 0; await groupsRepo.existsByCode(code, tx); attempt++) {
      if (attempt >= 20) throw new HttpError(503, 'Could not create the account right now - please try again.', 'RETRY');
      code = generate();
    }
    group = await groupsRepo.create(
      {
        code,
        name: pending.businessName || (pending.ledgerMode === 'individual' ? `${pending.name}'s Records` : `${pending.name}'s Partnership`),
      },
      tx,
    );
    // What this account IS, recorded once and never changed (0011).
    await tx.workspace.create({ data: { groupId: group.id, type: pending.ledgerMode } });
    memberRole = 'owner';
  } else {
    // The invite is locked for the rest of this transaction: two people racing the same link get
    // one partnership seat, and the second finds it used.
    const invite = await lockUsableInvite(tx, pending.inviteToken);
    const found = invite ? await tx.group.findUnique({ where: { id: invite.groupId }, include: { workspace: true } }) : null;
    if (!invite || !found || found.frozen || found.workspace?.type !== 'partnership') throw invalidInvite();
    if ((await membersRepo.countByGroup(found.id, tx)) >= MAX_PARTNERS) throw invalidInvite();
    group = found;
    memberRole = 'partner';
    inviteId = invite.id;
  }

  const duplicate = await usersRepo.findByGroupAndPhone(group.id, pending.phone, tx);
  if (duplicate) throw new HttpError(409, 'That phone number is already registered in this partnership');

  let userCode = generateUserCode();
  while (await usersRepo.existsByUserCode(userCode, tx)) userCode = generateUserCode();

  const user = await tx.user.create({
    data: { id: pending.userId, groupId: group.id, name: pending.name, phone: pending.phone, userCode, passwordHash, role: 'admin' },
  });
  try {
    // The database re-checks the workspace and the member limit under a lock of its own.
    await membersRepo.create({ groupId: group.id, userId: user.id, role: memberRole }, tx);
  } catch (err) {
    const refused = mapDatabaseError(err);
    if (refused && (refused.code === 'MEMBER_LIMIT' || refused.code === 'WORKSPACE_NOT_JOINABLE')) throw invalidInvite();
    throw err;
  }
  if (inviteId) {
    await tx.ledgerInvite.update({ where: { id: inviteId }, data: { usedAt: new Date(), usedById: user.id } });
  }
  // The partnership's ledger in the registry (a joining partner finds it already there).
  await tx.$executeRaw`
    INSERT INTO "ledger"."Ledger" ("type", "groupId") VALUES ('partnership', ${group.id})
    ON CONFLICT ("groupId") WHERE "type" = 'partnership' DO NOTHING
  `;
  const session = await ledgerSessionsRepo.ensureActive(group.id, tx);
  await auditLogsRepo.create(
    {
      groupId: group.id,
      sessionId: session.id,
      userId: user.id,
      userName: user.name,
      action: pending.mode === 'create' ? (pending.ledgerMode === 'individual' ? 'account.created' : 'partnership.created') : 'partner.joined',
      entityId: user.id,
      details: { role: memberRole, workspaceType: pending.mode === 'create' ? pending.ledgerMode : 'partnership', ...(inviteId ? { inviteId } : {}) },
    },
    tx,
  );
  const workspaceType: LedgerMode = pending.mode === 'create' ? pending.ledgerMode : 'partnership';
  const fullGroup = await tx.group.findUniqueOrThrow({ where: { id: group.id }, include: { workspace: true } });
  return { user, group: fullGroup, workspaceType, mode: pending.mode };
}

