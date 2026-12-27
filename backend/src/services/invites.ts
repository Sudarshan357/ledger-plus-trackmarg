// Partnership invitations.
//
// Joining a partnership used to need only the group code: "TM" and four digits, shown on the
// dashboard, shared by message, and accepted by the join endpoint as proof of permission. Ten
// thousand values, enumerable in an afternoon - and they also named private individual accounts,
// which anyone could then join. The code now IDENTIFIES a partnership at sign-in and authorizes
// nothing.
//
// What authorizes a join is an invite: 256 bits from the CSPRNG, created by a member of that
// partnership, valid once, for a limited time, revocable, and stored only as its SHA-256. Every way
// an invite can be unusable - unknown, expired, used, revoked, its partnership full or frozen or not
// a partnership at all - produces the same response, so the endpoint answers no question about
// which partnerships exist.
import crypto from 'node:crypto';
import type { LedgerInvite, Prisma } from '@prisma/client';
import { HttpError } from '../middleware/errorHandler.js';

type Tx = Prisma.TransactionClient;

export const INVITE_TTL_MS = 48 * 60 * 60 * 1000;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function newInviteToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashInviteToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/// Accepts the bare token or the full link a partner pasted (".../#/join?invite=TOKEN").
export function extractInviteToken(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  const fromLink = /[?&]invite=([A-Za-z0-9_-]+)/.exec(text);
  return fromLink ? fromLink[1] : text;
}

export function invalidInvite(): HttpError {
  return new HttpError(404, 'This invite is not valid any more. Ask your partner to send a new one.', 'INVITE_INVALID');
}

/// The open invite this token names, locked for the rest of the transaction so two people cannot
/// both use it. Anything short of a live invite is `null`.
export async function lockUsableInvite(tx: Tx, token: string): Promise<LedgerInvite | null> {
  if (!TOKEN_SHAPE.test(token)) return null;
  const rows = await tx.$queryRaw<LedgerInvite[]>`
    SELECT * FROM "ledger"."LedgerInvite" WHERE "tokenHash" = ${hashInviteToken(token)} FOR UPDATE
  `;
  const invite = rows[0];
  if (!invite || invite.usedAt || invite.revokedAt || invite.expiresAt.getTime() <= Date.now()) return null;
  return invite;
}

export function serializeInvite(invite: LedgerInvite, createdByName: string) {
  return {
    id: invite.id,
    createdAt: invite.createdAt.toISOString(),
    expiresAt: invite.expiresAt.toISOString(),
    createdByName,
  };
}
