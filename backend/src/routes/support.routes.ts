import crypto from 'node:crypto';
import type { Request } from 'express';
import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { transaction, prisma } from '../db/prisma.js';
import * as usersRepo from '../db/repositories/users.repository.js';
import * as sessionsRepo from '../db/repositories/sessions.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import {
  createSupportToken,
  isValidOperatorName,
  matchesSupportPassword,
  supportConsoleStatus,
  verifySupportToken,
  verifyTotp,
} from '../services/supportTokens.js';
import { issueSession } from '../services/tokens.js';
import { hashPin } from '../services/passwords.js';
import { formatGroupCode, initialsOf, normalizeGroupCode } from '../services/codes.js';
import { computeSettlement, toRupees } from '../services/money.js';
import { parseReason } from '../services/validation.js';
import { currentRequestId } from '../services/requestContext.js';
import { supportLoginLimiter } from '../middleware/rateLimit.js';
import { HttpError } from '../middleware/errorHandler.js';
import { broadcast } from '../services/sse.js';

export const supportRouter = Router();

// ─────────────────────────────────────────────────────────────────────────────
// THE ONE PLACE IN THIS CODEBASE THAT CROSSES THE TENANT BOUNDARY.
//
//   * Off unless configured safely (password >= 16 chars; TOTP secret in production). Disabled
//     means a genuine 404 on every route.
//   * Login needs the password, a TOTP code and an operator name; tokens last one hour, carry the
//     operator, and die when the password is rotated.
//   * Every access - including failed logins and cross-tenant READS - is written to the
//     append-only SupportAccessLog, and every mutation also to the affected group's audit log,
//     attributed to the named operator.
//   * Impersonation needs a reason, lasts 30 minutes, and is READ-ONLY: it can show a client's
//     screens but can never create an entry, approve a request or restore data as that partner.
// Remaining risks (shared password, no per-operator accounts) are in docs/SECURITY_AUDIT.md.
// ─────────────────────────────────────────────────────────────────────────────

const IMPERSONATION_TTL_MS = 30 * 60 * 1000;

function requireEnabled(): void {
  if (!supportConsoleStatus().enabled) throw new HttpError(404, 'Route not found');
}

function requireSupport(req: Request): { operator: string } {
  requireEnabled();
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const verified = token ? verifySupportToken(token) : null;
  if (!verified) throw new HttpError(401, 'Support session expired - sign in again');
  return verified;
}

async function logAccess(
  req: Request,
  entry: {
    operator: string;
    action: string;
    outcome: 'success' | 'denied' | 'error';
    targetGroupId?: string | null;
    targetUserId?: string | null;
    details?: Prisma.InputJsonValue;
  },
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<void> {
  await client.supportAccessLog.create({
    data: {
      operator: entry.operator,
      action: entry.action,
      outcome: entry.outcome,
      targetGroupId: entry.targetGroupId ?? null,
      targetUserId: entry.targetUserId ?? null,
      ip: req.ip ?? null,
      userAgent: req.get('user-agent')?.slice(0, 300) ?? null,
      requestId: currentRequestId(),
      details: entry.details,
    },
  });
}

/// Support actions are recorded against the client's own group with actorType 'support', so they
/// can never be mistaken for something a partner did.
async function logSupport(
  groupId: string,
  operator: string,
  action: string,
  entityId: string | null,
  details: Record<string, unknown>,
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<void> {
  await auditLogsRepo.create(
    {
      groupId,
      userId: 'support',
      userName: `Support: ${operator}`,
      actorType: 'support',
      action,
      entityId,
      details: { ...details, operator } as Prisma.InputJsonValue,
    },
    client,
  );
}

async function requireLedgerGroup(groupId: string) {
  const group = await prisma.group.findUnique({ where: { id: groupId } });
  if (!group || (await prisma.ledgerMember.count({ where: { groupId: group.id } })) === 0) {
    throw new HttpError(404, 'No partnership with that id');
  }
  return group;
}

// ── LOGIN ───────────────────────────────────────────────────────────────────
supportRouter.post('/login', supportLoginLimiter, async (req, res, next) => {
  try {
    requireEnabled();
    const body = req.body ?? {};
    const operator = isValidOperatorName(body.operator) ? body.operator : null;
    const passwordOk = matchesSupportPassword(typeof body.password === 'string' ? body.password : '');
    // The code is only checked - and so only consumed - once the other factors are right.
    // Otherwise someone guessing passwords could burn the operator's valid codes.
    const totpOk = Boolean(operator) && passwordOk && verifyTotp(body.totp);

    if (!operator || !passwordOk || !totpOk) {
      await logAccess(req, {
        operator: operator ?? 'unknown',
        action: 'login',
        outcome: 'denied',
        details: { passwordOk, totpOk, operatorValid: Boolean(operator) },
      });
      // One message for every failure, so the response does not say which factor was wrong.
      throw new HttpError(401, 'Incorrect operator, password or code', 'SUPPORT_LOGIN_FAILED');
    }

    await logAccess(req, { operator, action: 'login', outcome: 'success' });
    res.json({ token: createSupportToken(operator), operator, expiresInSeconds: 3600 });
  } catch (err) {
    next(err);
  }
});

// ── LIST EVERY PARTNERSHIP ──────────────────────────────────────────────────
supportRouter.get('/partnerships', async (req, res, next) => {
  try {
    const { operator } = requireSupport(req);

    const members = await prisma.ledgerMember.findMany({
      include: { user: true, group: true },
      orderBy: { joinedAt: 'asc' },
    });

    const byGroup = new Map<string, typeof members>();
    for (const m of members) {
      if (!byGroup.has(m.groupId)) byGroup.set(m.groupId, []);
      byGroup.get(m.groupId)!.push(m);
    }

    const partnerships = await Promise.all(
      [...byGroup.entries()].map(async ([groupId, groupMembers]) => {
        const group = groupMembers[0].group;
        const [session, txnCount, settlementCount] = await Promise.all([
          prisma.ledgerSession.findFirst({ where: { groupId, status: 'active' } }),
          prisma.ledgerTransaction.count({ where: { groupId, deletedAt: null } }),
          prisma.ledgerSettlement.count({ where: { groupId } }),
        ]);
        const rows = session
          ? await prisma.ledgerTransaction.findMany({ where: { groupId, sessionId: session.id, deletedAt: null } })
          : [];
        const computation = computeSettlement(
          groupMembers.map((m) => ({ userId: m.userId, name: m.user.name })),
          rows,
        );

        return {
          groupId,
          name: group.name,
          code: group.code,
          displayCode: formatGroupCode(group.code),
          frozen: group.frozen,
          createdAt: group.createdAt.toISOString(),
          sessionSeq: session?.seq ?? null,
          transactionCount: txnCount,
          settlementCount,
          totalProfit: toRupees(computation.totalProfit),
          partners: groupMembers.map((m) => ({
            userId: m.userId,
            name: m.user.name,
            phone: m.user.phone,
            initials: initialsOf(m.user.name),
            partnerCode: m.user.userCode ?? '',
            role: m.role,
            active: m.user.active,
            joinedAt: m.joinedAt.toISOString(),
          })),
        };
      }),
    );

    partnerships.sort((a, b) => a.name.localeCompare(b.name));
    await logAccess(req, { operator, action: 'partnerships.list', outcome: 'success', details: { count: partnerships.length } });
    res.json({ partnerships });
  } catch (err) {
    next(err);
  }
});

// ── OPEN A CLIENT'S ACCOUNT (READ-ONLY) ─────────────────────────────────────
supportRouter.post('/impersonate', async (req, res, next) => {
  try {
    const { operator } = requireSupport(req);
    const userId = typeof req.body?.userId === 'string' ? req.body.userId : '';
    const reason = parseReason(req.body?.reason);

    const member = await prisma.ledgerMember.findUnique({ where: { userId }, include: { user: true, group: true } });
    if (!member) throw new HttpError(404, 'No Ledger+ partner with that id');
    if (!member.user.active) throw new HttpError(409, 'That account is deactivated');

    const token = await transaction(async (tx) => {
      const issued = await issueSession(
        { id: member.userId, groupId: member.groupId },
        tx,
        { userAgent: req.headers['user-agent'], ip: req.ip, authMethod: 'impersonation' },
        IMPERSONATION_TTL_MS,
      );
      await tx.ledgerImpersonation.create({ data: { sessionId: issued.sessionId, operator, readOnly: true } });
      await logSupport(member.groupId, operator, 'support.impersonate', member.userId, {
        partnerName: member.user.name,
        groupCode: member.group.code,
        reason,
        readOnly: true,
        expiresAt: new Date(Date.now() + IMPERSONATION_TTL_MS).toISOString(),
      }, tx);
      await logAccess(req, {
        operator, action: 'impersonate', outcome: 'success',
        targetGroupId: member.groupId, targetUserId: member.userId, details: { reason },
      }, tx);
      return issued.token;
    });

    res.json({
      token,
      readOnly: true,
      expiresInSeconds: IMPERSONATION_TTL_MS / 1000,
      partnerName: member.user.name,
      groupCode: formatGroupCode(member.group.code),
    });
  } catch (err) {
    next(err);
  }
});

// ── CHANGE A PARTNER'S PHONE ────────────────────────────────────────────────
supportRouter.patch('/partners/:userId/phone', async (req, res, next) => {
  try {
    const { operator } = requireSupport(req);
    const phone = String(req.body?.phone || '').replace(/[^0-9]/g, '');
    if (!/^[0-9]{10,15}$/.test(phone)) throw new HttpError(400, 'Enter a valid phone number');

    const member = await prisma.ledgerMember.findUnique({ where: { userId: req.params.userId }, include: { user: true } });
    if (!member) throw new HttpError(404, 'No Ledger+ partner with that id');
    const previous = member.user.phone;
    if (previous === phone) throw new HttpError(400, 'That is already their number');

    try {
      await transaction(async (tx) => {
        await usersRepo.updateProfile(member.userId, { phone }, tx);
        await logSupport(member.groupId, operator, 'support.phone_changed', member.userId, {
          partnerName: member.user.name, before: previous, after: phone,
        }, tx);
        await logAccess(req, { operator, action: 'partner.phone', outcome: 'success', targetGroupId: member.groupId, targetUserId: member.userId }, tx);
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new HttpError(409, 'The other partner already uses that number');
      }
      throw err;
    }

    res.json({ ok: true, phone });
  } catch (err) {
    next(err);
  }
});

// ── HELP SOMEONE BACK INTO THEIR ACCOUNT ────────────────────────────────────
// Support never handles a credential: it does not set PINs (an operator who can set a PIN can sign in
// as the partner - audit H-6/H-7), and the passkey-era enrollment link went with passkeys. A partner
// who forgets their PIN cannot be let back in by support until a verified recovery exists.
for (const path of ['/partners/:userId/pin', '/partners/:userId/enrollment-link']) {
  supportRouter.all(path, (req, _res, next) => {
    try {
      requireSupport(req);
      throw new HttpError(410, 'Support cannot set or reset a partner\'s sign-in.', 'SUPPORT_CREDENTIALS_RETIRED');
    } catch (err) {
      next(err);
    }
  });
}
// ── CHANGE A GROUP CODE OR BUSINESS NAME ────────────────────────────────────
supportRouter.patch('/partnerships/:groupId', async (req, res, next) => {
  try {
    const { operator } = requireSupport(req);
    const group = await requireLedgerGroup(req.params.groupId);

    const body = req.body ?? {};
    const data: { code?: string; name?: string } = {};
    const details: Record<string, unknown> = {};

    if (body.code !== undefined) {
      const code = normalizeGroupCode(body.code);
      if (code.length < 4 || code.length > 12) throw new HttpError(400, 'A group code is 4 to 12 letters or digits');
      if (code !== group.code) {
        data.code = code;
        details.before = { ...(details.before as object), code: group.code };
        details.after = { ...(details.after as object), code };
      }
    }

    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name || name.length > 80) throw new HttpError(400, 'Enter a business name of up to 80 characters');
      if (name !== group.name) {
        data.name = name;
        details.before = { ...(details.before as object), name: group.name };
        details.after = { ...(details.after as object), name };
      }
    }

    if (Object.keys(data).length === 0) throw new HttpError(400, 'Nothing to change');

    try {
      await transaction(async (tx) => {
        await tx.group.update({ where: { id: group.id }, data });
        await logSupport(group.id, operator, 'support.partnership_updated', group.id, details, tx);
        await logAccess(req, { operator, action: 'partnership.update', outcome: 'success', targetGroupId: group.id }, tx);
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new HttpError(409, 'Another group already uses that code');
      }
      throw err;
    }

    broadcast(group.id, 'session-changed', { reason: 'support-update' });
    res.json({
      ok: true,
      code: data.code ?? group.code,
      displayCode: formatGroupCode(data.code ?? group.code),
      name: data.name ?? group.name,
    });
  } catch (err) {
    next(err);
  }
});

// ── FREEZE / UNFREEZE ───────────────────────────────────────────────────────
supportRouter.patch('/partnerships/:groupId/frozen', async (req, res, next) => {
  try {
    const { operator } = requireSupport(req);
    const frozen = req.body?.frozen === true;
    const group = await requireLedgerGroup(req.params.groupId);
    if (group.frozen === frozen) throw new HttpError(409, frozen ? 'Already frozen' : 'Not currently frozen');

    await transaction(async (tx) => {
      await tx.group.update({ where: { id: group.id }, data: { frozen } });
      await logSupport(group.id, operator, frozen ? 'support.frozen' : 'support.unfrozen', group.id, {
        groupCode: group.code,
        name: group.name,
        before: { frozen: group.frozen },
        after: { frozen },
      }, tx);
      await logAccess(req, { operator, action: frozen ? 'partnership.freeze' : 'partnership.unfreeze', outcome: 'success', targetGroupId: group.id }, tx);
    });

    broadcast(group.id, frozen ? 'account-frozen' : 'account-unfrozen', {});
    res.json({ ok: true, frozen });
  } catch (err) {
    next(err);
  }
});

// ── AUDIT TRAIL FOR ONE PARTNERSHIP ─────────────────────────────────────────
supportRouter.get('/partnerships/:groupId/audit', async (req, res, next) => {
  try {
    const { operator } = requireSupport(req);
    await requireLedgerGroup(req.params.groupId);
    const rows = await auditLogsRepo.listByGroup(req.params.groupId, 60);
    await logAccess(req, { operator, action: 'partnership.audit_read', outcome: 'success', targetGroupId: req.params.groupId });
    res.json({
      entries: rows.map((row) => ({
        id: row.id,
        action: row.action,
        userName: row.userName,
        actorType: row.actorType,
        // Individual records are about people who never agreed to anything with Ledger+. Support
        // sees that something happened to a private record, never what - including in rows
        // written before such details stopped being recorded at all.
        details: row.action.startsWith('individual.') ? { private: true } : row.details,
        requestId: row.requestId,
        createdAt: row.createdAt.toISOString(),
      })),
    });
  } catch (err) {
    next(err);
  }
});
