import { Router } from 'express';
import type { Prisma } from '@prisma/client';
import * as transactionsRepo from '../db/repositories/transactions.repository.js';
import * as ledgerSessionsRepo from '../db/repositories/ledgerSessions.repository.js';
import * as settlementsRepo from '../db/repositories/settlements.repository.js';
import * as membersRepo from '../db/repositories/members.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import { lockActiveSession } from '../db/ledgerLocks.js';
import {
  serializeGroup,
  serializePartner,
  serializeSession,
  serializeSettlement,
  serializeTransaction,
} from '../services/serializers.js';
import { loadPartners } from '../services/ledgerQueries.js';
import { runIdempotent, sendOutcome } from '../services/idempotency.js';
import { parseAmount, parseCategory, parseDate, parseNotes, parseType } from '../services/validation.js';
import { HttpError } from '../middleware/errorHandler.js';
import { auth } from '../middleware/auth.js';
import { exportOwnedRecords } from '../services/individualRecords.js';
import { actorOf, broadcast } from '../services/sse.js';

export const backupRouter = Router();

// Backup and restore. A restore is strictly ADDITIVE: nothing is deleted or overwritten, and
// every restored entry lands in the OPEN session - never in a settled one - so a restore cannot
// alter a settlement both partners agreed to. It goes through exactly the controls an ordinary
// entry does: the same validation, the same session lock, the same database trigger, and the
// restored entries are part of what the other partner approves when the session is closed.

const FORMAT = 'ledger-plus-backup';
const VERSION = 1;

/// Guardrail on a single import.
const MAX_ENTRIES = 5000;

// ── BACKUP ──────────────────────────────────────────────────────────────────
backupRouter.get('/', async (req, res, next) => {
  try {
    const { group, groupId } = auth(req);
    const [{ names }, members, sessions, settlements, rows] = await Promise.all([
      loadPartners(groupId),
      membersRepo.listByGroup(groupId),
      ledgerSessionsRepo.listByGroup(groupId),
      settlementsRepo.listByGroup(groupId),
      transactionsRepo.listLiveByGroup(groupId),
    ]);
    const seqOf = new Map(sessions.map((s) => [s.id, s.seq]));

    res.json({
      format: FORMAT,
      version: VERSION,
      generatedAt: new Date().toISOString(),
      group: serializeGroup(group, 'partnership'),
      partners: members.map(serializePartner),
      sessions: sessions.map(serializeSession),
      settlements: settlements.map(serializeSettlement),
      // The requesting partner's own private records only. Not restorable (see restore below).
      individualRecords: await exportOwnedRecords(auth(req).user.id),
      transactions: rows.map((row) => ({
        ...serializeTransaction(row, names),
        // Restores send amounts back as exact strings, never as the display number.
        amount: row.amount.toFixed(2),
        sessionSeq: seqOf.get(row.sessionId) ?? null,
      })),
    });
  } catch (err) {
    next(err);
  }
});

interface PreparedEntry {
  sourceId: string;
  ownerId: string;
  ownerName: string;
  type: 'received' | 'expense';
  category: string;
  amount: string;
  date: Date;
  notes: string;
}

/// Validates one file entry with the same rules as a live request. A bad entry is rejected with
/// its id reported back - never coerced, rounded or truncated into something it was not.
function prepare(entry: unknown): PreparedEntry | { rejected: string } {
  const e = (entry ?? {}) as Record<string, unknown>;
  const sourceId = typeof e.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(e.id) ? e.id : '';
  if (!sourceId) return { rejected: 'an entry with no valid id' };
  // A reversal or a correction only means something next to the entry it refers to. Imported on
  // its own it is a plain positive entry - a reversal would ADD its amount instead of cancelling
  // it. Refused, and reported, rather than restored with its meaning inverted.
  if (e.reversalOfId || e.correctionOfId || e.isReversal) {
    return { rejected: `${sourceId} (part of a correction, which cannot be restored)` };
  }
  try {
    const type = parseType(e.type);
    return {
      sourceId,
      type,
      category: parseCategory(type, e.category),
      // Backups written before amounts were exported as strings carry numbers; String() of a JSON
      // number is its shortest round-trip form, which the strict parser then accepts only if it
      // is a canonical amount with at most two decimals.
      amount: parseAmount(typeof e.amount === 'number' ? String(e.amount) : e.amount).decimal,
      date: parseDate(e.date),
      notes: parseNotes(e.notes),
      ownerId: typeof e.ownerId === 'string' ? e.ownerId : '',
      ownerName: typeof e.ownerName === 'string' ? e.ownerName : '',
    };
  } catch {
    return { rejected: sourceId };
  }
}

// ── RESTORE ─────────────────────────────────────────────────────────────────
// OFF unless LEDGER_ENABLE_RESTORE=1. Restoring was shown (audit 2026-10-06, H-4/H-5) to double a
// partnership's books when its own backup was restored into it, and to turn every reversal into a
// positive entry - because the file format carries neither its native identity nor its correction
// lineage in a form restore could use. Until the archive format is redesigned (versioned, signed,
// lineage-preserving, dry-run first), a restore cannot be trusted with real books. Backups
// themselves are unaffected and remain complete.
//
// Even when deliberately enabled, the three failure modes found are refused outright below.
export function restoreEnabled(): boolean {
  return process.env.LEDGER_ENABLE_RESTORE === '1';
}

backupRouter.post('/restore', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const body = req.body ?? {};

    if (!restoreEnabled()) {
      throw new HttpError(
        410,
        'Restoring from a backup is switched off while it is rebuilt. Your backup files are still complete and valid.',
        'RESTORE_DISABLED',
      );
    }
    if (body.format !== FORMAT) throw new HttpError(400, 'That does not look like a Ledger+ backup file.', 'INVALID_BACKUP');
    // A partnership's own backup restored into itself re-adds every entry it already has.
    if (typeof body.group?.id === 'string' && body.group.id === groupId) {
      throw new HttpError(409, 'This backup is of this same partnership - its entries are already here.', 'SAME_GROUP_RESTORE');
    }
    if (!Array.isArray(body.transactions)) throw new HttpError(400, 'This backup has no entries to restore.', 'INVALID_BACKUP');
    if (body.transactions.length === 0) throw new HttpError(400, 'This backup has no entries to restore.', 'INVALID_BACKUP');
    if (body.transactions.length > MAX_ENTRIES) {
      throw new HttpError(400, `A backup can restore at most ${MAX_ENTRIES} entries at a time.`, 'BACKUP_TOO_LARGE');
    }

    const rejected: string[] = [];
    const candidates: PreparedEntry[] = [];
    const seenInFile = new Set<string>();
    // An entry that a correction in this file reversed or replaced is only half a story without
    // that correction - restored alone, the figure the correction removed would come back.
    const correctedInFile = new Set<string>();
    for (const raw of body.transactions as unknown[]) {
      const e = (raw ?? {}) as Record<string, unknown>;
      for (const ref of [e.reversalOfId, e.correctionOfId]) if (typeof ref === 'string') correctedInFile.add(ref);
    }
    for (const raw of body.transactions as unknown[]) {
      const prepared = prepare(raw);
      if ('rejected' in prepared) {
        rejected.push(prepared.rejected);
      } else if (correctedInFile.has(prepared.sourceId)) {
        rejected.push(`${prepared.sourceId} (later corrected, which cannot be restored)`);
      } else if (seenInFile.has(prepared.sourceId)) {
        rejected.push(`${prepared.sourceId} (duplicated in file)`);
      } else {
        seenInFile.add(prepared.sourceId);
        candidates.push(prepared);
      }
    }

    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'backup.restore', required: true },
      async (tx) => {
        // The same gate as an ordinary entry: a restore cannot land in a session that is closing.
        const session = await lockActiveSession(tx, groupId);

        const members = await membersRepo.listByGroup(groupId, tx);
        const memberIds = new Set(members.map((m) => m.userId));
        const byName = new Map(members.map((m) => [m.user.name.trim().toLowerCase(), m.userId]));

        // Already present, by the id they carried in the file: restoring the same backup twice is
        // a no-op. The unique (groupId, sourceId) index backs this up.
        // ...and so is an entry whose id is one this group's books already hold natively.
        const ids = candidates.map((c) => c.sourceId);
        const [restoredBefore, native] = await Promise.all([
          tx.ledgerTransaction.findMany({ where: { groupId, sourceId: { in: ids } }, select: { sourceId: true } }),
          tx.ledgerTransaction.findMany({ where: { groupId, id: { in: ids } }, select: { id: true } }),
        ]);
        const existing = new Set([...restoredBefore.map((r) => r.sourceId as string), ...native.map((r) => r.id)]);

        let skipped = 0;
        let reassigned = 0;
        const rows: Prisma.LedgerTransactionCreateManyInput[] = [];
        for (const c of candidates) {
          if (existing.has(c.sourceId)) {
            skipped += 1;
            continue;
          }
          // Owner resolution: the same partner id, then a partner of the same name, then the
          // person restoring. Never a stranger's id from the file.
          let ownerId = c.ownerId;
          if (!memberIds.has(ownerId)) {
            ownerId = byName.get(c.ownerName.trim().toLowerCase()) ?? user.id;
            reassigned += 1;
          }
          rows.push({
            groupId,
            sessionId: session.id,
            sourceId: c.sourceId,
            ownerId,
            createdById: user.id,
            type: c.type,
            category: c.category,
            amount: c.amount,
            date: c.date,
            notes: c.notes,
          });
        }

        const created = rows.length > 0 ? (await tx.ledgerTransaction.createMany({ data: rows, skipDuplicates: true })).count : 0;
        skipped += rows.length - created;

        const result = {
          imported: created,
          skipped,
          reassigned,
          rejected: rejected.length,
          rejectedIds: rejected.slice(0, 50),
          // Individual records in a backup file are for the owner's safekeeping and are not
          // restored: restoring them would need owner and person mapping that a file cannot prove.
          individualRecordsNotRestored: Array.isArray(body.individualRecords) ? body.individualRecords.length : 0,
        };
        if (created > 0 || rejected.length > 0) {
          await auditLogsRepo.create(
            {
              groupId,
              sessionId: session.id,
              userId: user.id,
              userName: user.name,
              action: 'data.restored',
              entityId: session.id,
              details: {
                ...result,
                sourceGroupCode: typeof body.group?.code === 'string' ? body.group.code : null,
                backupGeneratedAt: typeof body.generatedAt === 'string' ? body.generatedAt : null,
              },
            },
            tx,
          );
        }
        return { status: 200, body: result };
      },
    );

    sendOutcome(res, outcome);
    if (!outcome.replayed && (outcome.body as { imported: number }).imported > 0) {
      broadcast(groupId, 'ledger-changed', { reason: 'restored', actor: actorOf(req) });
    }
  } catch (err) {
    next(err);
  }
});
