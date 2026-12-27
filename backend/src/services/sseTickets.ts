import crypto from 'node:crypto';
import { config } from '../env.js';

// Short-lived, single-purpose, single-use credentials for opening the event stream.
//
// EventSource cannot send an Authorization header, so the stream has to be authenticated from
// the URL - and URLs end up in proxy logs, browser history and CDN analytics. Putting the 30-day
// session token there (as this app used to) meant any of those logs held a working login. A
// ticket is worth far less to whoever finds it:
//   * it expires 60 seconds after issue;
//   * it is signed with its own derived key and audience, so it is not a bearer token for any
//     other route (verifySessionToken rejects it);
//   * it can be used once per server process (the in-memory set below - with several instances a
//     ticket could be replayed on another instance within its 60 seconds; see SECURITY_AUDIT.md);
//   * the stream still re-checks the underlying session, so logging out ends it.

const TICKET_TTL_MS = 60_000;

const ticketSecret = crypto
  .createHmac('sha256', config.sessionSecret)
  .update('ledger-plus/sse-ticket/v1')
  .digest('hex');

export interface SseTicketClaims {
  aud: 'ledger-sse';
  uid: string;
  gid: string;
  /// public.Session id the ticket was issued under.
  sid: string;
  jti: string;
  exp: number;
}

const used = new Map<string, number>();

function sweep(now: number): void {
  for (const [jti, exp] of used) if (exp < now) used.delete(jti);
}

export function createSseTicket(claims: { userId: string; groupId: string; sessionId: string }): {
  ticket: string;
  expiresInSeconds: number;
} {
  const payload: SseTicketClaims = {
    aud: 'ledger-sse',
    uid: claims.userId,
    gid: claims.groupId,
    sid: claims.sessionId,
    jti: crypto.randomBytes(16).toString('hex'),
    exp: Date.now() + TICKET_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', ticketSecret).update(`sse:${encoded}`).digest('base64url');
  return { ticket: `${encoded}.${sig}`, expiresInSeconds: TICKET_TTL_MS / 1000 };
}

/// Verifies and CONSUMES a ticket. A second call with the same ticket returns null.
export function redeemSseTicket(ticket: string): SseTicketClaims | null {
  try {
    const parts = String(ticket || '').split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    const expected = crypto.createHmac('sha256', ticketSecret).update(`sse:${encoded}`).digest('base64url');
    if (expected.length !== sig.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) return null;
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SseTicketClaims;
    const now = Date.now();
    if (payload.aud !== 'ledger-sse' || typeof payload.exp !== 'number' || payload.exp < now) return null;
    if (!payload.jti || used.has(payload.jti)) return null;
    sweep(now);
    used.set(payload.jti, payload.exp);
    return payload;
  } catch {
    return null;
  }
}
