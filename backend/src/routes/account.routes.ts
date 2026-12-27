import { Router } from 'express';
import { transaction, prisma } from '../db/prisma.js';
import * as usersRepo from '../db/repositories/users.repository.js';
import * as membersRepo from '../db/repositories/members.repository.js';
import * as sessionsRepo from '../db/repositories/sessions.repository.js';
import * as ledgerSessionsRepo from '../db/repositories/ledgerSessions.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import { hashPin, verifyPin, isValidPin } from '../services/passwords.js';
import { serializeGroup, serializePartner, serializeSession, serializeUser } from '../services/serializers.js';
import { unlockLimiter, changePinLimiter } from '../middleware/rateLimit.js';
import { HttpError } from '../middleware/errorHandler.js';
import { auth } from '../middleware/auth.js';
import { checkPin } from '../services/pinThrottle.js';

export const accountRouter = Router();

/// Who I am.
accountRouter.get('/me', async (req, res, next) => {
  try {
    const { user, group, groupId, member, workspaceType, scope } = auth(req);
    const [partners, session] = await Promise.all([
      // An individual account has no partners to list, and is told nothing about its group.
      workspaceType === 'partnership' ? membersRepo.listByGroup(groupId) : Promise.resolve([]),
      ledgerSessionsRepo.ensureActive(groupId),
    ]);
    res.json({
      user: serializeUser(user, group, workspaceType),
      group: serializeGroup(group, workspaceType),
      mode: workspaceType,
      role: member.role,
      partners: partners.map(serializePartner),
      session: serializeSession(session),
      scope,
    });
  } catch (err) {
    next(err);
  }
});

/// Backs "Lock App" for a session that is already signed in: a real server-side PIN check, on the
/// account's attempt budget. A correct PIN also counts as a fresh check for the sensitive actions
/// that ask for one (exports, backups) - the app locks itself when the server asks for that.
accountRouter.post('/unlock', unlockLimiter, async (req, res, next) => {
  try {
    const { user, sessionId } = auth(req);
    await checkPin(user.id, String((req.body ?? {}).pin || ''), user.passwordHash, verifyPin);
    await prisma.session.update({ where: { id: sessionId }, data: { reauthAt: new Date() } });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/// The PIN is what signs the account in, so changing it needs the current one, and signs out every
/// other device - a session someone opened with the old PIN does not outlive it.
accountRouter.post('/change-pin', changePinLimiter, async (req, res, next) => {
  try {
    const { user, groupId, tokenHash } = auth(req);
    const body = req.body ?? {};
    const currentPin = typeof body.currentPin === 'string' ? body.currentPin : '';
    const newPin = String(body.newPin || '');
    const confirmPin = String(body.confirmPin || '');

    if (!currentPin) throw new HttpError(400, 'Enter your current PIN');
    try {
      await checkPin(user.id, currentPin, user.passwordHash, verifyPin);
    } catch (err) {
      if (err instanceof HttpError && err.code === 'INVALID_PIN') throw new HttpError(401, 'Your current PIN is incorrect', 'INVALID_PIN');
      throw err;
    }
    if (newPin === currentPin) throw new HttpError(400, 'Choose a PIN different from your current one');
    if (!isValidPin(newPin)) throw new HttpError(400, 'PIN must be 4 to 6 digits');
    if (newPin !== confirmPin) throw new HttpError(400, 'The two PINs do not match');

    const passwordHash = await hashPin(newPin);
    await transaction(async (tx) => {
      await usersRepo.updatePasswordHash(user.id, passwordHash, tx);
      await sessionsRepo.revokeAllForUser(user.id, { exceptTokenHash: tokenHash }, tx);
      await auditLogsRepo.create(
        { groupId, userId: user.id, userName: user.name, action: 'credential.pin_changed', entityId: user.id, details: { otherSessionsRevoked: true } },
        tx,
      );
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
accountRouter.post('/logout', async (req, res, next) => {
  try {
    const { tokenHash } = auth(req);
    await sessionsRepo.revokeByTokenHash(tokenHash);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ── Signed-in devices ───────────────────────────────────────────────────────

/// "Chrome on Android" from a user-agent string - enough to recognise a device, nothing more.
function deviceLabel(userAgent: string | null): string {
  const ua = userAgent ?? '';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : /wv\)|Ledger/.test(ua) ? 'Ledger+ app' : 'Browser';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

accountRouter.get('/sessions', async (req, res, next) => {
  try {
    const { user, sessionId } = auth(req);
    const sessions = await prisma.session.findMany({
      where: { userId: user.id, revokedAt: null, expiresAt: { gt: new Date() } },
      include: { impersonation: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    res.json({
      sessions: sessions.map((s) => ({
        id: s.id,
        device: s.impersonation ? 'Ledger+ support (read-only)' : deviceLabel(s.userAgent),
        createdAt: s.createdAt.toISOString(),
        lastSeenAt: s.lastSeenAt.toISOString(),
        authMethod: s.authMethod,
        scope: s.scope,
        current: s.id === sessionId,
      })),
    });
  } catch (err) {
    next(err);
  }
});

accountRouter.delete('/sessions/:id', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const revoked = await prisma.session.updateMany({
      where: { id: String(req.params.id), userId: user.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (revoked.count === 0) throw new HttpError(404, 'No such signed-in device');
    await auditLogsRepo.create({ groupId, userId: user.id, userName: user.name, action: 'credential.session_revoked', entityId: String(req.params.id) });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/// Sign out everywhere else. Protective, so it needs no re-check: someone holding this session can
/// only ever use it to cut other sessions off.
accountRouter.post('/sessions/revoke-others', async (req, res, next) => {
  try {
    const { user, groupId, tokenHash } = auth(req);
    await transaction(async (tx) => {
      await sessionsRepo.revokeAllForUser(user.id, { exceptTokenHash: tokenHash }, tx);
      await auditLogsRepo.create({ groupId, userId: user.id, userName: user.name, action: 'credential.sessions_revoked_all', entityId: user.id }, tx);
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
