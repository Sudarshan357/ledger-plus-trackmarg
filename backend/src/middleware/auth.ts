import type { Request, RequestHandler } from 'express';
import { verifySessionToken, hashToken } from '../services/tokens.js';
import * as sessionsRepo from '../db/repositories/sessions.repository.js';
import * as usersRepo from '../db/repositories/users.repository.js';
import { HttpError } from './errorHandler.js';
import { prisma } from '../db/prisma.js';
import { currentRequestId } from '../services/requestContext.js';

/// The Authorization header ONLY. A token in the query string used to be accepted on every route
/// (it existed for EventSource) - which put a 30-day credential into URLs, and URLs are logged.
/// The event stream now uses short-lived tickets instead: see services/sseTickets.ts.
function getBearerToken(req: Request): string | null {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
}

/// Establishes WHO is calling and WHICH partnership they belong to. Every route below this
/// middleware reads `req.auth.groupId` for scoping and `req.auth.user.id` for ownership, and
/// neither is ever taken from the request body.
export function requireAuth(): RequestHandler {
  return async (req, _res, next) => {
    try {
      const token = getBearerToken(req);
      if (!token) return next(new HttpError(401, 'Sign in to continue'));

      // Signature and expiry first (cheap, no database), then the Session row - which is what
      // makes logout and PIN-change revocation actually take effect.
      const payload = verifySessionToken(token);
      if (!payload) return next(new HttpError(401, 'Sign in to continue'));

      const tokenHash = hashToken(token);
      const [session, user] = await Promise.all([
        sessionsRepo.findActiveByTokenHash(tokenHash),
        usersRepo.findActiveByIdAndGroup(payload.userId, payload.groupId),
      ]);

      // A session that can only set up a passkey (an earlier design) opens nothing now: sign in.
      if (!session || !user || session.userId !== user.id || session.scope !== 'full') {
        return next(new HttpError(401, 'Sign in to continue'));
      }

      const member = user.ledgerMember;
      if (!member || member.groupId !== user.groupId) {
        return next(new HttpError(403, 'This account is not part of Ledger+'));
      }
      // A membership that should never have existed opens nothing (0011).
      if (member.suspendedAt) {
        return next(new HttpError(403, 'This account is not available.', 'ACCOUNT_SUSPENDED'));
      }
      // Fails closed: a group without a recorded type has no product to show.
      const workspaceType = user.group.workspace?.type;
      if (workspaceType !== 'individual' && workspaceType !== 'partnership') {
        return next(new HttpError(403, 'This account is not set up for Ledger+.', 'NO_WORKSPACE'));
      }

      req.auth = {
        user,
        group: user.group,
        member,
        groupId: user.groupId,
        workspaceType,
        tokenHash,
        sessionId: session.id,
        readOnly: session.impersonation?.readOnly ?? false,
        impersonatedBy: session.impersonation?.operator ?? null,
        scope: 'full',
        authMethod: session.authMethod,
        reauthAt: session.reauthAt,
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

/// Paths a read-only (support impersonation) session may still POST to: nothing on them changes
/// ledger data. Not /account/unlock: it checks the partner's PIN, and an impersonated session
/// could use it to test PINs or to run the partner into the lockout.
const READ_ONLY_ALLOWED = new Set(['/account/logout', '/events/ticket']);

/// Support impersonation is for SEEING what a client sees. Every write a partner could make -
/// an entry, an approval, a restore - is refused for an impersonated session, so the support
/// credential can never create a financial effect attributed to a partner. Support's own write
/// powers are explicit, audited endpoints under /api/support.
export function blockReadOnlyWrites(): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth?.readOnly) return next();
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    if (READ_ONLY_ALLOWED.has(req.path)) return next();
    next(new HttpError(403, 'Support sessions are read-only.', 'IMPERSONATION_READ_ONLY'));
  };
}

/// How recently the person must have entered their PIN for a sensitive change.
export const RECENT_AUTH_MS = 5 * 60 * 1000;

/// Throws 401 REAUTH_REQUIRED unless this session's PIN was entered within `maxAgeMs` - at sign-in,
/// or since, at the lock screen (POST /account/unlock). The client answers by locking the app, so
/// the PIN is asked for, and the person tries again.
export function assertRecentAuth(req: Request, maxAgeMs = RECENT_AUTH_MS): void {
  const at = req.auth?.reauthAt?.getTime() ?? 0;
  if (Date.now() - at > maxAgeMs) {
    throw new HttpError(401, 'Enter your PIN to continue.', 'REAUTH_REQUIRED');
  }
}

/// The middleware form, for whole routers (exports and backups carry the books in bulk).
export function requireRecentAuth(maxAgeMs = RECENT_AUTH_MS): RequestHandler {
  return (req, _res, next) => {
    try {
      assertRecentAuth(req, maxAgeMs);
      next();
    } catch (err) {
      next(err);
    }
  };
}

/// Support impersonation exists to see what a client sees. It must not become a way to read
/// private records about third parties - the people in an owner's individual records never agreed
/// to anything - or to carry the books away in bulk.
const IMPERSONATION_PRIVATE_PREFIXES = ['/individual', '/export', '/backup'];

/// Every request an impersonated session makes is written to the support access log - reads as
/// well as the refused writes - so "support looked at my account" is a question with an answer.
export function auditImpersonation(): RequestHandler {
  return async (req, _res, next) => {
    const auth = req.auth;
    if (!auth?.impersonatedBy) return next();
    const blocked = IMPERSONATION_PRIVATE_PREFIXES.some((prefix) => req.path === prefix || req.path.startsWith(`${prefix}/`));
    try {
      await prisma.supportAccessLog.create({
        data: {
          operator: auth.impersonatedBy,
          action: 'impersonated.request',
          outcome: blocked ? 'denied' : 'success',
          targetGroupId: auth.groupId,
          targetUserId: auth.user.id,
          ip: req.ip ?? null,
          userAgent: req.get('user-agent')?.slice(0, 300) ?? null,
          requestId: currentRequestId(),
          details: { method: req.method, path: req.path.slice(0, 200) },
        },
      });
    } catch (err) {
      // An access that cannot be recorded does not happen.
      return next(err);
    }
    if (blocked) return next(new HttpError(403, 'Private records are not visible to support.', 'IMPERSONATION_PRIVATE_DATA'));
    next();
  };
}

/// The partnership product, for partnership workspaces only. An individual account reaching a
/// partnership endpoint - by a typed URL, an old client or a script - gets nothing, whatever the
/// screens would have shown.
export function requirePartnership(): RequestHandler {
  return (req, _res, next) => {
    if (req.auth?.workspaceType === 'partnership') return next();
    next(new HttpError(403, 'That is not part of this account.', 'NOT_AVAILABLE_FOR_ACCOUNT'));
  };
}

/// Refuses everything for a frozen partnership.
///
/// Mounted as its own step rather than folded into requireAuth() because two routes have to stay
/// reachable while frozen: the event-stream ticket, which is how the unfreeze arrives, and
/// `/account`, so the device can still unlock and sign out.
export function blockIfFrozen(): RequestHandler {
  return (req, _res, next) => {
    if (req.auth?.group.frozen) {
      return next(new HttpError(423, 'Your account has been frozen by our support console', 'ACCOUNT_FROZEN'));
    }
    next();
  };
}

/// Narrowing helper so route handlers get a non-optional `auth` without repeating the check.
export function auth(req: Request): NonNullable<Request['auth']> {
  if (!req.auth) throw new HttpError(401, 'Sign in to continue');
  return req.auth;
}
