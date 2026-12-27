import { Router } from 'express';
import { prisma, transaction } from '../db/prisma.js';
import * as membersRepo from '../db/repositories/members.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import { auth } from '../middleware/auth.js';
import { HttpError } from '../middleware/errorHandler.js';
import { INVITE_TTL_MS, hashInviteToken, newInviteToken, serializeInvite } from '../services/invites.js';

// Invitations into a partnership (mounted behind requirePartnership). See services/invites.ts for
// why a group code no longer gets anyone in.
export const invitesRouter = Router();

const MAX_PARTNERS = 2;

/// The open invite, if any - never its token, which only its creator ever sees, once.
invitesRouter.get('/', async (req, res, next) => {
  try {
    const { groupId } = auth(req);
    const invite = await prisma.ledgerInvite.findFirst({
      where: { groupId, usedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
    });
    const creator = invite ? await membersRepo.findInGroup(groupId, invite.createdById) : null;
    res.json({ invite: invite ? serializeInvite(invite, creator?.user.name ?? 'Former partner') : null });
  } catch (err) {
    next(err);
  }
});

/// A new invite. Any open one is revoked in the same transaction, so there is only ever one live
/// way into the partnership and the last one handed out is it.
invitesRouter.post('/', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const token = newInviteToken();

    const invite = await transaction(async (tx) => {
      // The workspace row is the lock every join takes too (0011), so an invite cannot be issued
      // while a join is landing.
      await tx.$queryRaw`SELECT 1 FROM "ledger"."Workspace" WHERE "groupId" = ${groupId} FOR UPDATE`;
      if ((await membersRepo.countByGroup(groupId, tx)) >= MAX_PARTNERS) {
        throw new HttpError(409, 'This partnership already has two partners.', 'MEMBER_LIMIT');
      }
      const open = await tx.ledgerInvite.findMany({ where: { groupId, usedAt: null, revokedAt: null } });
      for (const old of open) {
        await tx.ledgerInvite.update({ where: { id: old.id }, data: { revokedAt: new Date(), revokedById: user.id } });
      }
      const created = await tx.ledgerInvite.create({
        data: {
          groupId,
          tokenHash: hashInviteToken(token),
          createdById: user.id,
          expiresAt: new Date(Date.now() + INVITE_TTL_MS),
        },
      });
      await auditLogsRepo.create(
        { groupId, userId: user.id, userName: user.name, action: 'invite.created', entityId: created.id, details: { expiresAt: created.expiresAt.toISOString(), replaced: open.length } },
        tx,
      );
      return created;
    });

    // The token leaves the server exactly once, here.
    res.status(201).json({ invite: serializeInvite(invite, user.name), token });
  } catch (err) {
    next(err);
  }
});

invitesRouter.delete('/:id', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const id = String(req.params.id);
    await transaction(async (tx) => {
      const invite = await tx.ledgerInvite.findFirst({ where: { id, groupId } });
      if (!invite) throw new HttpError(404, 'No such invite');
      if (invite.usedAt || invite.revokedAt) throw new HttpError(409, 'This invite is already closed.', 'INVITE_CLOSED');
      await tx.ledgerInvite.update({ where: { id }, data: { revokedAt: new Date(), revokedById: user.id } });
      await auditLogsRepo.create(
        { groupId, userId: user.id, userName: user.name, action: 'invite.revoked', entityId: id },
        tx,
      );
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
