import crypto from 'node:crypto';
import { Router, type Request } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import {
  changedFields,
  entrySnapshot,
  exportOwnedRecords,
  findOwnedRecord,
  loadTotals,
  serializeIndividualEntry,
  serializeRecord,
  serializeVerdict,
} from '../services/individualRecords.js';
import { isIndividualEntryKind, outstandingFromTotals, paiseToDecimal, type IndividualEntryKind } from '../domain/ledgerDomain.js';
import { toPaise } from '../services/money.js';
import {
  SETTLEMENT_METHODS,
  closeIndividualSession,
  lockActiveIndividualSession,
  serializeIndividualSession,
  sessionDigest,
  type CloseReason,
  type SettlementMethod,
} from '../services/individualSessions.js';
import { runIdempotent, sendOutcome } from '../services/idempotency.js';
import { currentRequestContext } from '../services/requestContext.js';
import { formatDateOnly, parseAmount, parseDate, parseNotes, parseReason } from '../services/validation.js';
import { HttpError } from '../middleware/errorHandler.js';
import { auth } from '../middleware/auth.js';
import { actorOf, broadcastToUser } from '../services/sse.js';

export const individualRouter = Router();

// ─────────────────────────────────────────────────────────────────────────────
// INDIVIDUAL RECORDS - one authenticated owner, one external person, a private ledger.
//
// Trust model, different from a partnership on purpose:
//   * The external person has no account, no credentials and no say. Nothing here creates a user.
//   * Every read and write is scoped to the authenticated caller as owner. Ids from the URL or body
//     only ever select WITHIN the caller's own records; an id of someone else's record is a 404.
//   * The owner controls the record: no approvals. History is still append-only - entries are
//     voided (with a reason) or corrected (void + replacement), never edited or deleted.
// ─────────────────────────────────────────────────────────────────────────────

type Tx = Prisma.TransactionClient;

const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;

function parseClientId(value: unknown, label: string): string {
  if (value === undefined || value === null || value === '') return crypto.randomUUID();
  if (typeof value !== 'string' || !CLIENT_ID.test(value)) throw new HttpError(400, `Invalid ${label}`, 'INVALID_ID');
  return value;
}

function parseDisplayName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) throw new HttpError(400, 'Enter a name', 'INVALID_NAME');
  if (name.length > 60) throw new HttpError(400, 'That name is too long (60 characters max)', 'INVALID_NAME');
  return name;
}

function parsePhone(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new HttpError(400, 'Enter a valid phone number', 'INVALID_PHONE');
  const digits = value.replace(/[\s()+-]/g, '');
  if (!/^[0-9]{10,15}$/.test(digits)) throw new HttpError(400, 'Enter a valid phone number', 'INVALID_PHONE');
  return digits;
}

function parseKind(value: unknown): IndividualEntryKind {
  if (!isIndividualEntryKind(value)) {
    throw new HttpError(400, 'Choose what kind of entry this is', 'INVALID_KIND');
  }
  return value;
}

function parseCategory(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.trim().length > 40) {
    throw new HttpError(400, 'Category must be text of up to 40 characters', 'INVALID_CATEGORY');
  }
  return value.trim();
}

function parseEntryFields(body: Record<string, unknown>) {
  return {
    kind: parseKind(body.kind),
    amount: parseAmount(body.amount).decimal,
    date: parseDate(body.date),
    notes: parseNotes(body.notes),
    category: parseCategory(body.category),
  };
}

async function requireRecord(tx: Tx | typeof prisma, ownerUserId: string, personId: string) {
  const record = await findOwnedRecord(tx, ownerUserId, personId);
  if (!record) throw new HttpError(404, 'Record not found');
  return record;
}

async function recordBody(tx: Tx, ownerUserId: string, personId: string) {
  const record = await requireRecord(tx, ownerUserId, personId);
  const [totals, session] = await Promise.all([
    loadTotals(tx, [record.ledger.id]),
    tx.individualSession.findFirst({ where: { ledgerId: record.ledger.id, status: 'active' } }),
  ]);
  return serializeRecord(record, totals.get(record.ledger.id)!, session ?? undefined);
}

/// Refuses an id or operation that already produced an entry. The primary key and the
/// (owner, operationId) unique index are the real guarantee; this turns the common case into a
/// clear message. It deliberately says the same thing whoever owns the colliding row.
async function assertFreshEntry(tx: Tx, entryId: string, ownerUserId: string): Promise<void> {
  const operationId = currentRequestContext()?.operationId ?? null;
  const existing = await tx.individualEntry.findFirst({
    where: { OR: [{ id: entryId }, ...(operationId ? [{ ownerUserId, operationId }] : [])] },
    select: { id: true },
  });
  if (existing) {
    throw new HttpError(409, 'This entry was already recorded.', 'DUPLICATE_OPERATION');
  }
}

/// Locks the entry's SESSION first and only then the entry, which is the lock order every
/// insert takes too (the database trigger locks the session before touching an entry). Taking
/// them the other way round here would be the one path that could deadlock against a close.
///
/// Voiding or correcting an entry of a closed session is refused by the trigger with LP001 ->
/// 423 SESSION_CLOSED, so a settled period cannot be rewritten from the current one.
async function lockEntry(tx: Tx, ownerUserId: string, ledgerId: string, entryId: string) {
  if (!CLIENT_ID.test(entryId)) throw new HttpError(404, 'Entry not found');
  const found = await tx.individualEntry.findFirst({
    where: { id: entryId, ownerUserId, ledgerId },
    select: { sessionId: true },
  });
  if (!found) throw new HttpError(404, 'Entry not found');
  await tx.$queryRaw`SELECT "id" FROM "ledger"."IndividualSession" WHERE "id" = ${found.sessionId} FOR UPDATE`;
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "ledger"."IndividualEntry"
    WHERE "id" = ${entryId} AND "ownerUserId" = ${ownerUserId} AND "ledgerId" = ${ledgerId}
    FOR UPDATE
  `;
  if (rows.length === 0) throw new HttpError(404, 'Entry not found');
  return tx.individualEntry.findUniqueOrThrow({ where: { id: rows[0].id } });
}

function notify(ownerUserId: string, personId: string, reqHeaders: { headers: Record<string, unknown> }): void {
  broadcastToUser(ownerUserId, 'individual-changed', { personId, actor: actorOf(reqHeaders) });
}

// ── LIST ────────────────────────────────────────────────────────────────────
// ?archived=true for archived records; ?status=owes_you|you_owe|settled to filter by verdict.
const LIST_LIMIT = 500;
/// How many people the dashboard names before it sends you to the full list.
const TOP_N = 5;

individualRouter.get('/records', async (req, res, next) => {
  try {
    const { user } = auth(req);
    const archived = req.query.archived === 'true';
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    if (status && !['owes_you', 'you_owe', 'settled'].includes(status)) {
      throw new HttpError(400, 'Unknown status filter', 'INVALID_FILTER');
    }

    const people = await prisma.ledgerPerson.findMany({
      where: { ownerUserId: user.id, archivedAt: archived ? { not: null } : null },
      orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
      take: LIST_LIMIT + 1,
    });
    const truncated = people.length > LIST_LIMIT;
    const page = people.slice(0, LIST_LIMIT);
    const ledgers = await prisma.ledger.findMany({
      where: { ownerUserId: user.id, type: 'individual', personId: { in: page.map((p) => p.id) } },
    });
    const ledgerByPerson = new Map(ledgers.map((l) => [l.personId!, l]));
    const ledgerIds = ledgers.map((l) => l.id);
    const [totals, sessions] = await Promise.all([
      loadTotals(prisma, ledgerIds),
      prisma.individualSession.findMany({ where: { ledgerId: { in: ledgerIds }, status: 'active' } }),
    ]);
    const sessionByLedger = new Map(sessions.map((session) => [session.ledgerId, session]));

    const records = page
      .filter((person) => ledgerByPerson.has(person.id))
      .map((person) => {
        const ledger = ledgerByPerson.get(person.id)!;
        return {
          record: serializeRecord({ person, ledger }, totals.get(ledger.id)!, sessionByLedger.get(ledger.id)),
          outstanding: outstandingFromTotals(totals.get(ledger.id)!),
        };
      })
      .filter(({ outstanding }) =>
        !status ||
        (status === 'owes_you' && outstanding > 0n) ||
        (status === 'you_owe' && outstanding < 0n) ||
        (status === 'settled' && outstanding === 0n),
      )
      .map(({ record }) => record);

    res.json({ records, truncated });
  } catch (err) {
    next(err);
  }
});

// ── CREATE A PERSON ─────────────────────────────────────────────────────────
// The id may be generated by the client, so a person created offline and the entries recorded
// against them can all be replayed in order. Idempotency-Key required.
individualRouter.post('/records', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const body = req.body ?? {};
    const personId = parseClientId(body.id, 'record id');
    const displayName = parseDisplayName(body.displayName);
    const phone = parsePhone(body.phone);
    const notes = parseNotes(body.notes);

    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'individual.record.create', required: true },
      async (tx) => {
        if (await tx.ledgerPerson.findUnique({ where: { id: personId }, select: { id: true } })) {
          throw new HttpError(409, 'This record was already created.', 'DUPLICATE_OPERATION');
        }
        await tx.ledgerPerson.create({ data: { id: personId, ownerUserId: user.id, displayName, phone, notes } });
        const ledger = await tx.ledger.create({ data: { type: 'individual', ownerUserId: user.id, personId } });
        // A record has a live session from its first moment, so the first entry has somewhere to
        // belong without a special case - the same guarantee a partnership gets at registration.
        await tx.individualSession.create({ data: { ledgerId: ledger.id, ownerUserId: user.id, seq: 1 } });
        await auditLogsRepo.create(
          {
            groupId,
            userId: user.id,
            userName: user.name,
            action: 'individual.record_created',
            entityId: personId,
            details: { ledgerType: 'individual', fields: changedFields({ displayName: '', phone: null, notes: '' }, { displayName, phone, notes }) },
          },
          tx,
        );
        return { status: 201, body: { record: await recordBody(tx, user.id, personId) } };
      },
    );

    sendOutcome(res, outcome);
    if (!outcome.replayed) notify(user.id, personId, req);
  } catch (err) {
    next(err);
  }
});

// ── ONE RECORD ──────────────────────────────────────────────────────────────
individualRouter.get('/records/:personId', async (req, res, next) => {
  try {
    const { user } = auth(req);
    const record = await requireRecord(prisma, user.id, String(req.params.personId));
    const [totals, session] = await Promise.all([
      loadTotals(prisma, [record.ledger.id]),
      prisma.individualSession.findFirst({ where: { ledgerId: record.ledger.id, status: 'active' } }),
    ]);
    res.json({ record: serializeRecord(record, totals.get(record.ledger.id)!, session ?? undefined) });
  } catch (err) {
    next(err);
  }
});

// ── EDIT PROFILE (not financial) ────────────────────────────────────────────
individualRouter.patch('/records/:personId', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const body = req.body ?? {};
    const personId = String(req.params.personId);

    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'individual.record.update', required: false },
      async (tx) => {
        const { person } = await requireRecord(tx, user.id, personId);
        const data = {
          displayName: body.displayName === undefined ? person.displayName : parseDisplayName(body.displayName),
          phone: body.phone === undefined ? person.phone : parsePhone(body.phone),
          notes: body.notes === undefined ? person.notes : parseNotes(body.notes),
        };
        await tx.ledgerPerson.updateMany({ where: { id: person.id, ownerUserId: user.id }, data });
        await auditLogsRepo.create(
          {
            groupId, userId: user.id, userName: user.name, action: 'individual.record_updated', entityId: person.id,
            details: { ledgerType: 'individual', changedFields: changedFields({ displayName: person.displayName, phone: person.phone, notes: person.notes }, data) },
          },
          tx,
        );
        return { status: 200, body: { record: await recordBody(tx, user.id, personId) } };
      },
    );
    sendOutcome(res, outcome);
    if (!outcome.replayed) notify(user.id, personId, req);
  } catch (err) {
    next(err);
  }
});

// ── ARCHIVE / UNARCHIVE ─────────────────────────────────────────────────────
// People are archived, never deleted: their history stays whole and reconstructable. An archived
// record accepts no new entries (enforced by the database), which also means an entry queued
// offline for a record archived meanwhile fails visibly rather than landing silently.
for (const [path, archive] of [['archive', true], ['unarchive', false]] as const) {
  individualRouter.post(`/records/:personId/${path}`, async (req, res, next) => {
    try {
      const { user, groupId } = auth(req);
      const personId = String(req.params.personId);
      const outcome = await runIdempotent(
        req,
        { groupId, actorId: user.id },
        { operation: `individual.record.${path}`, required: false },
        async (tx) => {
          const { person } = await requireRecord(tx, user.id, personId);
          if ((person.archivedAt !== null) === archive) {
            throw new HttpError(409, archive ? 'This record is already archived.' : 'This record is not archived.', 'NO_CHANGE');
          }
          await tx.ledgerPerson.updateMany({ where: { id: person.id, ownerUserId: user.id }, data: { archivedAt: archive ? new Date() : null } });
          await auditLogsRepo.create(
            { groupId, userId: user.id, userName: user.name, action: `individual.record_${path}d`, entityId: person.id, details: { ledgerType: 'individual' } },
            tx,
          );
          return { status: 200, body: { record: await recordBody(tx, user.id, personId) } };
        },
      );
      sendOutcome(res, outcome);
      if (!outcome.replayed) notify(user.id, personId, req);
    } catch (err) {
      next(err);
    }
  });
}

// ── HISTORY ─────────────────────────────────────────────────────────────────
// Newest first by SERVER receipt time. ?kind=, ?from=, ?to= (entry date), ?voided=exclude|only,
// ?limit (1-200, default 50), ?cursor (previous page's nextCursor).
individualRouter.get('/records/:personId/entries', async (req, res, next) => {
  try {
    const { user } = auth(req);
    const { person, ledger } = await requireRecord(prisma, user.id, String(req.params.personId));

    const limitRaw = Number(req.query.limit ?? 50);
    const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 200 ? limitRaw : 50;
    const where: Prisma.IndividualEntryWhereInput = { ledgerId: ledger.id, ownerUserId: user.id };
    if (req.query.kind !== undefined) where.kind = parseKind(req.query.kind);
    if (req.query.from !== undefined || req.query.to !== undefined) {
      where.date = {
        ...(req.query.from !== undefined ? { gte: parseDate(req.query.from) } : {}),
        ...(req.query.to !== undefined ? { lte: parseDate(req.query.to) } : {}),
      };
    }
    if (req.query.voided === 'exclude') where.voidedAt = null;
    if (req.query.voided === 'only') where.voidedAt = { not: null };

    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    if (cursor && !(await prisma.individualEntry.findFirst({ where: { id: cursor, ledgerId: ledger.id, ownerUserId: user.id }, select: { id: true } }))) {
      throw new HttpError(400, 'Invalid cursor', 'INVALID_CURSOR');
    }

    const rows = await prisma.individualEntry.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    res.json({
      entries: page.map((entry) => serializeIndividualEntry(entry, person.displayName)),
      nextCursor: hasMore ? page[page.length - 1].id : null,
    });
  } catch (err) {
    next(err);
  }
});

// ── RECORD AN ENTRY ─────────────────────────────────────────────────────────
// Idempotency-Key required. The entry id may be client-generated (offline); the owner, the
// creator and the receipt time are always the server's.
individualRouter.post('/records/:personId/entries', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const body = req.body ?? {};
    const personId = String(req.params.personId);
    const entryId = parseClientId(body.id, 'entry id');
    const fields = parseEntryFields(body);
    // The session this device believed was open when the entry was typed. Always sent by current
    // clients; it is what makes an entry saved offline safe to replay later.
    const expectedSessionId =
      body.expectedSessionId === undefined || body.expectedSessionId === null || body.expectedSessionId === ''
        ? null
        : String(body.expectedSessionId);
    // An entry replayed from a device's offline queue MUST say which session it was saved for.
    // Without that, the server could only file it into whatever session is open when it arrives -
    // which, after a settlement in between, is the wrong period. A record created offline, whose
    // session id the device never saw, sends 'initial': it matches only that record's first
    // session, and only while it is still open.
    if (!expectedSessionId && currentRequestContext()?.source === 'offline-sync') {
      throw new HttpError(409, 'This entry does not say which session it was saved for. Review it before adding it.', 'SESSION_REQUIRED');
    }

    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'individual.entry.create', required: true },
      async (tx) => {
        const { person, ledger } = await requireRecord(tx, user.id, personId);
        if (person.archivedAt) {
          throw new HttpError(409, 'This record is archived. Unarchive it to add entries.', 'PERSON_ARCHIVED');
        }
        await assertFreshEntry(tx, entryId, user.id);
        // Lock the live session before writing into it, so a close cannot land in between.
        const session = await lockActiveIndividualSession(tx, ledger.id);
        // A device that saved this entry while a session looked open must not have it silently
        // re-filed into a different one: the period it was meant for may already be settled and
        // its result frozen. The client is told, and the owner decides where it belongs.
        const matchesExpected =
          expectedSessionId === null ||
          expectedSessionId === session.id ||
          (expectedSessionId === 'initial' && session.seq === 1);
        if (!matchesExpected) {
          throw new HttpError(
            409,
            'The session this entry was saved for has been closed since. Review it, and add it to the current session if it still belongs there.',
            'SESSION_CHANGED',
          );
        }
        const context = currentRequestContext();
        const entry = await tx.individualEntry.create({
          data: {
            id: entryId,
            ledgerId: ledger.id,
            sessionId: session.id,
            ownerUserId: user.id,
            createdById: user.id,
            ...fields,
            source: context?.source ?? 'online',
            operationId: context?.operationId ?? null,
            clientCreatedAt: context?.clientCreatedAt ?? null,
          },
        });
        await auditLogsRepo.create(
          {
            groupId, userId: user.id, userName: user.name, action: 'individual.entry_created', entityId: entry.id,
            details: { ledgerType: 'individual', personId, after: entrySnapshot(entry) },
          },
          tx,
        );
        return {
          status: 201,
          body: {
            entry: serializeIndividualEntry(entry, person.displayName),
            record: await recordBody(tx, user.id, personId),
          },
        };
      },
    );
    sendOutcome(res, outcome);
    if (!outcome.replayed) notify(user.id, personId, req);
  } catch (err) {
    next(err);
  }
});

// ── VOID AN ENTRY ───────────────────────────────────────────────────────────
// Online only (the client never queues it). The entry stays in history, marked voided, with the
// reason; it stops counting. Voiding twice is a conflict, not a no-op, so a stale device learns.
individualRouter.post('/records/:personId/entries/:entryId/void', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const personId = String(req.params.personId);
    const reason = parseReason(req.body?.reason);

    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'individual.entry.void', required: false },
      async (tx) => {
        const { person, ledger } = await requireRecord(tx, user.id, personId);
        // The same rule correcting follows: an archived record is put away, and changes nothing.
        if (person.archivedAt) {
          throw new HttpError(409, 'This record is archived. Unarchive it to void entries.', 'PERSON_ARCHIVED');
        }
        const entry = await lockEntry(tx, user.id, ledger.id, String(req.params.entryId));
        if (entry.voidedAt) throw new HttpError(409, 'This entry was already voided.', 'ALREADY_VOIDED');
        const voided = await tx.individualEntry.update({
          where: { id: entry.id },
          data: { voidedAt: new Date(), voidedById: user.id, voidReason: reason },
        });
        await auditLogsRepo.create(
          {
            groupId, userId: user.id, userName: user.name, action: 'individual.entry_voided', entityId: entry.id,
            details: { ledgerType: 'individual', personId, before: entrySnapshot(entry) },
          },
          tx,
        );
        return {
          status: 200,
          body: { entry: serializeIndividualEntry(voided, person.displayName), record: await recordBody(tx, user.id, personId) },
        };
      },
    );
    sendOutcome(res, outcome);
    if (!outcome.replayed) notify(user.id, personId, req);
  } catch (err) {
    next(err);
  }
});

// ── SUMMARY (the individual dashboard) ──────────────────────────────────────
// Every figure the dashboard shows, computed by the database over the caller's OWN records.
//
// Server-side on purpose. The alternative - list the records and add them up in the browser -
// would mean shipping every person's balance to the device to render three totals, and would
// put the arithmetic somewhere the server cannot vouch for. It is also the only version that
// stays correct once someone has hundreds of people.
//
// Scope, stated exactly:
//   * ownerUserId = the authenticated caller. There is no parameter that widens this.
//   * individual ledgers only. A partnership's transactions live in a different table entirely
//     and cannot reach these sums.
//   * the OPEN session of each record, which is what "outstanding" means once a record has
//     sessions: a closed one has been settled or carried, and its result is history.
//   * archived records are left out - they are put away deliberately, and counting them would
//     make the total disagree with the list the user is looking at.
//
// Arithmetic is exact: paise are summed as integers by Postgres and rendered as decimal
// strings, never through a float.
individualRouter.get('/summary', async (req, res, next) => {
  try {
    const { user } = auth(req);

    // One row per live record: the person, and what they come to in their open session.
    const rows = await prisma.$queryRaw<Array<{ personId: string; displayName: string; outstanding: string }>>`
      SELECT p."id" AS "personId",
             p."displayName",
             COALESCE(SUM(
               CASE WHEN e."kind" IN ('expense', 'payment_made') THEN e."amount"
                    WHEN e."kind" IN ('incoming', 'payment_received') THEN -e."amount"
                    ELSE 0 END
             ), 0)::text AS "outstanding"
        FROM "ledger"."LedgerPerson" p
        JOIN "ledger"."Ledger" l
          ON l."personId" = p."id" AND l."type" = 'individual' AND l."ownerUserId" = p."ownerUserId"
        JOIN "ledger"."IndividualSession" s
          ON s."ledgerId" = l."id" AND s."status" = 'active'
        LEFT JOIN "ledger"."IndividualEntry" e
          ON e."sessionId" = s."id" AND e."voidedAt" IS NULL
       WHERE p."ownerUserId" = ${user.id} AND p."archivedAt" IS NULL
       GROUP BY p."id", p."displayName"
    `;

    let owedToYou = 0n;
    let youOwe = 0n;
    const owing: Array<{ personId: string; displayName: string; amount: bigint }> = [];
    const owed: Array<{ personId: string; displayName: string; amount: bigint }> = [];

    for (const row of rows) {
      const outstanding = toPaise(row.outstanding);
      if (outstanding > 0n) {
        owedToYou += outstanding;
        owing.push({ personId: row.personId, displayName: row.displayName, amount: outstanding });
      } else if (outstanding < 0n) {
        youOwe += -outstanding;
        owed.push({ personId: row.personId, displayName: row.displayName, amount: -outstanding });
      }
      // Exactly zero is settled: it belongs in neither list and moves neither total.
    }

    // Biggest first, then by name so an exact tie does not shuffle between requests.
    const rank = (a: { amount: bigint; displayName: string }, b: { amount: bigint; displayName: string }) =>
      a.amount === b.amount ? a.displayName.localeCompare(b.displayName) : a.amount > b.amount ? -1 : 1;
    owing.sort(rank);
    owed.sort(rank);

    const render = (list: typeof owing) =>
      list.map((entry) => ({
        personId: entry.personId,
        displayName: entry.displayName,
        amount: paiseToDecimal(entry.amount),
      }));

    res.json({
      totals: {
        owedToYou: paiseToDecimal(owedToYou),
        youOwe: paiseToDecimal(youOwe),
        // Positive: more is owed to you than by you.
        net: paiseToDecimal(owedToYou - youOwe),
      },
      counts: { people: rows.length, owingYou: owing.length, youOwe: owed.length, settled: rows.length - owing.length - owed.length },
      topOwingYou: render(owing.slice(0, TOP_N)),
      topYouOwe: render(owed.slice(0, TOP_N)),
    });
  } catch (err) {
    next(err);
  }
});

// ── EXPORT ──────────────────────────────────────────────────────────────────
// The data behind an individual PDF or CSV. Individual records only - a partnership's
// transactions, partners, sessions, settlements and group code are in other tables and are not
// read here, so they cannot appear in the document however it is rendered.
//
//   ?personId=  one record, which must be the caller's own; anything else is a 404.
//   ?from=&to=  inclusive YYYY-MM-DD entry dates. Omitted means ALL history, deliberately: an
//               export that silently stopped at the current month or session would be a
//               statement that quietly disagrees with the record it claims to represent.
individualRouter.get('/export', async (req, res, next) => {
  try {
    const { user } = auth(req);
    const personId = typeof req.query.personId === 'string' && req.query.personId ? req.query.personId : undefined;
    const from = typeof req.query.from === 'string' && req.query.from ? parseDate(req.query.from) : undefined;
    const to = typeof req.query.to === 'string' && req.query.to ? parseDate(req.query.to) : undefined;
    if (from && to && from > to) throw new HttpError(400, 'The end date is before the start date', 'INVALID_RANGE');
    // Resolved through the owner-scoped lookup, so a stranger's id is "not found" rather than a
    // silently empty export that looks like a person with no history.
    if (personId) await requireRecord(prisma, user.id, personId);

    const records = await exportOwnedRecords(user.id, { personId, from, to });
    res.json({
      owner: { name: user.name, phone: user.phone },
      scope: {
        personId: personId ?? null,
        from: from ? formatDateOnly(from) : null,
        to: to ? formatDateOnly(to) : null,
        allHistory: !from && !to,
      },
      records,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

// ── SESSIONS ────────────────────────────────────────────────────────────────
// A record's periods, newest first: the open one and every closed one with the result it was
// left at. Read-only; closed sessions are immutable.
individualRouter.get('/records/:personId/sessions', async (req, res, next) => {
  try {
    const { user } = auth(req);
    const personId = String(req.params.personId);
    const record = await requireRecord(prisma, user.id, personId);
    const sessions = await prisma.individualSession.findMany({
      where: { ledgerId: record.ledger.id },
      orderBy: { seq: 'desc' },
      take: 100,
    });
    const active = sessions.find((session) => session.status === 'active') ?? null;
    const [totals, entryCount, digest, events] = await Promise.all([
      loadTotals(prisma, [record.ledger.id]),
      active ? prisma.individualEntry.count({ where: { sessionId: active.id, voidedAt: null } }) : 0,
      active ? sessionDigest(prisma, active.id) : '',
      prisma.individualSettlement.findMany({ where: { ledgerId: record.ledger.id, sessionId: { in: sessions.map((s) => s.id) } } }),
    ]);
    const eventBySession = new Map(events.map((event) => [event.sessionId, event]));
    res.json({
      // What a close or a settle would freeze right now, and the fingerprint of exactly those
      // entries - sent back on the confirmed action so it refuses if they moved meanwhile.
      current: active
        ? {
            ...serializeIndividualSession(active),
            entryCount,
            digest,
            ...serializeVerdict(totals.get(record.ledger.id)!, record.person.displayName),
          }
        : null,
      past: sessions
        .filter((session) => session.status === 'closed')
        .map((session) => serializeIndividualSession(session, eventBySession.get(session.id) ?? null)),
    });
  } catch (err) {
    next(err);
  }
});

function parseMethod(value: unknown): SettlementMethod | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !(SETTLEMENT_METHODS as readonly string[]).includes(value)) {
    throw new HttpError(400, 'Choose how it was paid', 'INVALID_METHOD');
  }
  return value as SettlementMethod;
}

function parseShortText(value: unknown, max: number, label: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.trim().length > max) {
    throw new HttpError(400, `${label} must be text of up to ${max} characters`, 'INVALID_TEXT');
  }
  return value.trim();
}

/// Closes the open session and opens a fresh one. Three ways, one operation, because they are the
/// same act - freeze this period, start the next at zero - and differ in what the owner is saying
/// about the money:
///
///   settle       the balance was paid. A settlement event records amount, direction, method.
///   write-off    the balance will never be paid. A write-off event records it, with a reason.
///   new_session  the session came to exactly zero, so nothing is owed either way.
///
/// The owner's confirmation is part of the request: the session id and the digest of the entries
/// they were shown. Without both the request is refused - a close is never the server's guess at
/// what someone meant.
///
/// Never automatic. There is no path that closes a session on open, refresh, reconnect, sync or
/// sign-in, and these endpoints are online only, never queued offline - a session boundary is not
/// something a device may decide on its own and reconcile later.
async function closeRoute(req: Request, reason: CloseReason) {
  const { user, groupId } = auth(req);
  const body = req.body ?? {};
  const personId = String(req.params.personId);
  const expectedSessionId = typeof body.expectedSessionId === 'string' ? body.expectedSessionId : '';
  const expectedDigest = typeof body.expectedDigest === 'string' ? body.expectedDigest : '';
  if (!expectedSessionId || !expectedDigest) {
    throw new HttpError(400, 'Confirm the figures on screen before closing this session.', 'CONFIRMATION_REQUIRED');
  }
  const event =
    reason === 'new_session'
      ? undefined
      : {
          method: reason === 'settled' ? parseMethod(body.method) : null,
          reference: parseShortText(body.reference, 120, 'Reference'),
          note: parseShortText(body.note, 500, 'Note'),
          reason: reason === 'written_off' ? parseReason(body.reason) : null,
        };

  const operation = {
    settled: 'individual.session.settle',
    written_off: 'individual.session.write_off',
    new_session: 'individual.session.close',
  }[reason];

  return runIdempotent(
    req,
    { groupId, actorId: user.id },
    { operation, required: true },
    async (tx) => {
      const record = await requireRecord(tx, user.id, personId);
      if (record.person.archivedAt) {
        throw new HttpError(409, 'This record is archived. Unarchive it first.', 'PERSON_ARCHIVED');
      }
      const result = await closeIndividualSession(tx, record, { id: user.id, name: user.name }, {
        reason,
        binding: { sessionId: expectedSessionId, digest: expectedDigest },
        event,
      });
      return {
        status: 201,
        body: {
          closed: { ...serializeIndividualSession(result.closed, result.settlement), result: result.verdictSummary },
          session: serializeIndividualSession(result.next),
          record: await recordBody(tx, user.id, personId),
        },
      };
    },
  );
}

individualRouter.post('/records/:personId/settle', async (req, res, next) => {
  try {
    const { user } = auth(req);
    const outcome = await closeRoute(req, 'settled');
    sendOutcome(res, outcome);
    if (!outcome.replayed) notify(user.id, String(req.params.personId), req);
  } catch (err) {
    next(err);
  }
});

individualRouter.post('/records/:personId/write-off', async (req, res, next) => {
  try {
    const { user } = auth(req);
    const outcome = await closeRoute(req, 'written_off');
    sendOutcome(res, outcome);
    if (!outcome.replayed) notify(user.id, String(req.params.personId), req);
  } catch (err) {
    next(err);
  }
});

individualRouter.post('/records/:personId/sessions/close', async (req, res, next) => {
  try {
    const { user } = auth(req);
    const outcome = await closeRoute(req, 'new_session');
    sendOutcome(res, outcome);
    if (!outcome.replayed) notify(user.id, String(req.params.personId), req);
  } catch (err) {
    next(err);
  }
});

// ── CORRECT AN ENTRY ────────────────────────────────────────────────────────
// Void + replacement in one transaction. The original stays in history; the replacement names it.
individualRouter.post('/records/:personId/entries/:entryId/correct', async (req, res, next) => {
  try {
    const { user, groupId } = auth(req);
    const body = req.body ?? {};
    const personId = String(req.params.personId);
    const reason = parseReason(body.reason);
    if (typeof body.replacement !== 'object' || body.replacement === null || Array.isArray(body.replacement)) {
      throw new HttpError(400, 'The corrected entry is missing', 'INVALID_REPLACEMENT');
    }
    const replacementId = parseClientId(body.replacement.id, 'entry id');
    const fields = parseEntryFields(body.replacement);

    const outcome = await runIdempotent(
      req,
      { groupId, actorId: user.id },
      { operation: 'individual.entry.correct', required: true },
      async (tx) => {
        const { person, ledger } = await requireRecord(tx, user.id, personId);
        if (person.archivedAt) {
          throw new HttpError(409, 'This record is archived. Unarchive it to correct entries.', 'PERSON_ARCHIVED');
        }
        const original = await lockEntry(tx, user.id, ledger.id, String(req.params.entryId));
        if (original.voidedAt) throw new HttpError(409, 'This entry was already voided or corrected.', 'ALREADY_VOIDED');
        await assertFreshEntry(tx, replacementId, user.id);

        await tx.individualEntry.update({
          where: { id: original.id },
          data: { voidedAt: new Date(), voidedById: user.id, voidReason: reason },
        });
        const replacement = await tx.individualEntry.create({
          data: {
            id: replacementId,
            ledgerId: ledger.id,
            // The replacement belongs to the same period as what it replaces. That session is
            // open (the lock above proved it), so a settled period is never rewritten.
            sessionId: original.sessionId,
            ownerUserId: user.id,
            createdById: user.id,
            ...fields,
            replacesEntryId: original.id,
            source: currentRequestContext()?.source ?? 'online',
          },
        });
        await auditLogsRepo.create(
          {
            groupId, userId: user.id, userName: user.name, action: 'individual.entry_corrected', entityId: original.id,
            details: { ledgerType: 'individual', personId, before: entrySnapshot(original), after: entrySnapshot(replacement), replacementId },
          },
          tx,
        );
        return {
          status: 201,
          body: { replacement: serializeIndividualEntry(replacement, person.displayName), record: await recordBody(tx, user.id, personId) },
        };
      },
    );
    sendOutcome(res, outcome);
    if (!outcome.replayed) notify(user.id, personId, req);
  } catch (err) {
    next(err);
  }
});
