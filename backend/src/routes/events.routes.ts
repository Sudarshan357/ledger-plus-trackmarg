import type { RequestHandler } from 'express';
import { subscribe, unsubscribe } from '../services/sse.js';
import { createSseTicket, redeemSseTicket } from '../services/sseTickets.js';
import * as sessionsRepo from '../db/repositories/sessions.repository.js';
import * as usersRepo from '../db/repositories/users.repository.js';
import { auth } from '../middleware/auth.js';
import { HttpError } from '../middleware/errorHandler.js';

/// POST /api/events/ticket - mounted behind requireAuth. Exchanges the Authorization header for a
/// 60-second, single-use ticket that can go in the EventSource URL.
export const issueEventsTicket: RequestHandler = (req, res) => {
  const { user, groupId, sessionId } = auth(req);
  res.json(createSseTicket({ userId: user.id, groupId, sessionId }));
};

/// How often an open stream re-checks that its session is still valid, and keeps the socket
/// alive through proxies that drop idle connections.
const KEEPALIVE_MS = 25_000;

/// GET /api/events?ticket=... - server-sent events scoped to the caller's group. Mounted before
/// requireAuth because it authenticates with a ticket, never with the session token.
export const eventsStream: RequestHandler = async (req, res, next) => {
  try {
    const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
    const claims = ticket ? redeemSseTicket(ticket) : null;
    if (!claims) throw new HttpError(401, 'Sign in to continue');

    const [session, user] = await Promise.all([
      sessionsRepo.findActiveById(claims.sid),
      usersRepo.findActiveByIdAndGroup(claims.uid, claims.gid),
    ]);
    if (!session || session.userId !== claims.uid || !user?.ledgerMember || user.ledgerMember.groupId !== claims.gid) {
      throw new HttpError(401, 'Sign in to continue');
    }

    const groupId = claims.gid;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Proxies buffer responses by default, which holds events back until the buffer fills.
      'X-Accel-Buffering': 'no',
    });
    // The `connected` handshake is load-bearing on the client: it is how the app confirms the
    // stream is actually flowing rather than being buffered by something in between.
    res.write('retry: 5000\n\n');
    res.write('event: connected\ndata: {}\n\n');
    subscribe(groupId, res, claims.uid);

    let closed = false;
    const end = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      unsubscribe(groupId, res, claims.uid);
      res.end();
    };

    const keepAlive = setInterval(async () => {
      try {
        // Logout, PIN change and support revocation end the stream within one interval.
        const still = await sessionsRepo.findActiveById(claims.sid);
        if (!still) {
          res.write('event: session-ended\ndata: {}\n\n');
          end();
          return;
        }
        res.write(': keep-alive\n\n');
      } catch {
        /* a transient database error keeps the stream; the next tick re-checks */
      }
    }, KEEPALIVE_MS);

    req.on('close', end);
  } catch (err) {
    next(err);
  }
};
