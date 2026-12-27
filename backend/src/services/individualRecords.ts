// Individual records: one authenticated owner's private ledger about an external person.
//
// Authoritative balances come from the database summing live entry amounts PER KIND; the signs
// that turn those sums into an outstanding balance, and the verdict built from it, come from
// domain/ledgerDomain.ts - the same module the web client uses for provisional offline figures.
import type { IndividualEntry, Ledger, LedgerPerson, Prisma } from '@prisma/client';
import { prisma, type DbClient } from '../db/prisma.js';
import {
  describeIndividualVerdict,
  emptyTotals,
  ENTRY_EFFECT,
  entryLabel,
  individualVerdict,
  isIndividualEntryKind,
  outstandingFromTotals,
  paiseToDecimal,
  type EntryTotals,
} from '../domain/ledgerDomain.js';
import { toPaise, toRupees } from './money.js';
import { serializeIndividualSession } from './individualSessions.js';
import { formatDateOnly } from './validation.js';
import { HttpError } from '../middleware/errorHandler.js';

/// The most entries one export may carry. Past it, the owner narrows the export instead.
export const EXPORT_ENTRY_LIMIT = 20_000;

export interface OwnedRecord {
  person: LedgerPerson;
  ledger: Ledger;
}

const ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

/// The ONLY way a record is looked up: by id AND the authenticated owner. An id belonging to
/// someone else resolves to nothing, exactly like an id that does not exist.
export async function findOwnedRecord(
  client: DbClient,
  ownerUserId: string,
  personId: string,
): Promise<OwnedRecord | null> {
  if (!ID_SHAPE.test(personId)) return null;
  const person = await client.ledgerPerson.findFirst({ where: { id: personId, ownerUserId } });
  if (!person) return null;
  const ledger = await client.ledger.findFirst({ where: { personId: person.id, ownerUserId, type: 'individual' } });
  return ledger ? { person, ledger } : null;
}

/// Sums of live (not voided) amounts per kind, per ledger, computed by the database.
///
/// Scope, and why it matters: with no `sessionId` these are the totals of each ledger's OPEN
/// session, which is what "outstanding" means once a record has sessions - closing a session
/// freezes its result and the next one starts at zero. Pass a `sessionId` to total one
/// particular session, open or closed, which is what freezing a result at close needs.
export async function loadTotals(
  client: DbClient,
  ledgerIds: string[],
  sessionId?: string,
): Promise<Map<string, EntryTotals>> {
  const result = new Map<string, EntryTotals>();
  for (const ledgerId of ledgerIds) result.set(ledgerId, emptyTotals());
  if (ledgerIds.length === 0) return result;

  const db = client as typeof prisma;
  const rows = sessionId
    ? await db.$queryRaw<Array<{ ledgerId: string; kind: string; total: string }>>`
        SELECT "ledgerId", "kind", SUM("amount")::text AS "total"
        FROM "ledger"."IndividualEntry"
        WHERE "ledgerId" = ANY(${ledgerIds}) AND "sessionId" = ${sessionId} AND "voidedAt" IS NULL
        GROUP BY "ledgerId", "kind"
      `
    : await db.$queryRaw<Array<{ ledgerId: string; kind: string; total: string }>>`
        SELECT e."ledgerId", e."kind", SUM(e."amount")::text AS "total"
        FROM "ledger"."IndividualEntry" e
        JOIN "ledger"."IndividualSession" s ON s."id" = e."sessionId" AND s."status" = 'active'
        WHERE e."ledgerId" = ANY(${ledgerIds}) AND e."voidedAt" IS NULL
        GROUP BY e."ledgerId", e."kind"
      `;
  for (const row of rows) {
    if (!isIndividualEntryKind(row.kind)) continue;
    const totals = result.get(row.ledgerId) ?? emptyTotals();
    totals[row.kind] = toPaise(row.total);
    result.set(row.ledgerId, totals);
  }
  return result;
}

export function serializeVerdict(totals: EntryTotals, personName: string) {
  const outstanding = outstandingFromTotals(totals);
  const verdict = individualVerdict(outstanding);
  return {
    outstanding: paiseToDecimal(outstanding),
    verdict: {
      status: verdict.status,
      payer: verdict.payer,
      payee: verdict.payee,
      amount: paiseToDecimal(verdict.amountPaise),
      summary: describeIndividualVerdict(verdict, personName),
    },
    totals: {
      expense: paiseToDecimal(totals.expense),
      payment_made: paiseToDecimal(totals.payment_made),
      incoming: paiseToDecimal(totals.incoming),
      payment_received: paiseToDecimal(totals.payment_received),
    },
  };
}

export function serializeRecord(
  record: OwnedRecord,
  totals: EntryTotals,
  session?: { id: string; seq: number; startedAt: Date },
) {
  const { person, ledger } = record;
  return {
    id: person.id,
    ledgerId: ledger.id,
    ledgerType: 'individual' as const,
    /// The open session these figures belong to. A client stamps it on entries it saves, so one
    /// saved offline for a session that has since closed is refused rather than re-filed.
    session: session ? { id: session.id, seq: session.seq, startedAt: session.startedAt.toISOString() } : null,
    displayName: person.displayName,
    phone: person.phone,
    notes: person.notes,
    archived: person.archivedAt !== null,
    archivedAt: person.archivedAt ? person.archivedAt.toISOString() : null,
    createdAt: person.createdAt.toISOString(),
    updatedAt: person.updatedAt.toISOString(),
    ...serializeVerdict(totals, person.displayName),
  };
}

export function serializeIndividualEntry(entry: IndividualEntry, personName: string) {
  const kind = isIndividualEntryKind(entry.kind) ? entry.kind : 'expense';
  const paise = toPaise(entry.amount);
  return {
    id: entry.id,
    ledgerId: entry.ledgerId,
    /// Which period it belongs to. The screen uses it to offer Correct and Void only on entries
    /// of the OPEN period - a closed one is history, and the server refuses either way.
    sessionId: entry.sessionId,
    kind,
    label: entryLabel(kind, personName),
    /// +1 increases what the person owes you; -1 decreases it.
    effect: ENTRY_EFFECT[kind],
    amount: toRupees(paise),
    amountExact: paiseToDecimal(paise),
    date: formatDateOnly(entry.date),
    notes: entry.notes,
    category: entry.category,
    createdAt: entry.createdAt.toISOString(),
    clientCreatedAt: entry.clientCreatedAt ? entry.clientCreatedAt.toISOString() : null,
    source: entry.source,
    operationId: entry.operationId,
    replacesEntryId: entry.replacesEntryId,
    voided: entry.voidedAt !== null,
    voidedAt: entry.voidedAt ? entry.voidedAt.toISOString() : null,
    voidReason: entry.voidReason,
  };
}

export interface ExportScope {
  /// One person, or every record this owner has when omitted.
  personId?: string;
  /// Inclusive entry-date bounds, YYYY-MM-DD. Omitting both means all history, which is what
  /// an export of a record should mean unless the user says otherwise.
  from?: Date;
  to?: Date;
}

/// Every record the owner has (active and archived) with its entry history, its sessions and the
/// authoritative verdict.
///
/// Owner-scoped by construction: `ownerUserId` is the only thing that widens the result, and it
/// comes from the authenticated session. A `personId` can only ever NARROW it - an id belonging
/// to somebody else matches nothing rather than reaching their books. Nothing partnership-shaped
/// is read here at all: different tables, different query.
export async function exportOwnedRecords(ownerUserId: string, scope: ExportScope = {}) {
  const people = await prisma.ledgerPerson.findMany({
    where: { ownerUserId, ...(scope.personId ? { id: scope.personId } : {}) },
    orderBy: { displayName: 'asc' },
  });
  const ledgers = await prisma.ledger.findMany({
    where: { ownerUserId, type: 'individual', personId: { in: people.map((person) => person.id) } },
  });
  const ledgerByPerson = new Map(ledgers.map((l) => [l.personId!, l]));
  const ledgerIds = ledgers.map((l) => l.id);
  const totals = await loadTotals(prisma, ledgerIds);
  const dateFilter =
    scope.from || scope.to
      ? { date: { ...(scope.from ? { gte: scope.from } : {}), ...(scope.to ? { lte: scope.to } : {}) } }
      : {};
  const entries = await prisma.individualEntry.findMany({
    where: { ownerUserId, ledgerId: { in: ledgerIds }, ...dateFilter },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: EXPORT_ENTRY_LIMIT + 1,
  });
  // Refused rather than cut short: an export that silently stopped part-way would be a statement
  // that disagrees with the record it claims to represent.
  if (entries.length > EXPORT_ENTRY_LIMIT) {
    throw new HttpError(
      413,
      `That is more than ${EXPORT_ENTRY_LIMIT.toLocaleString('en-IN')} entries. Export one person, or a shorter date range.`,
      'EXPORT_TOO_LARGE',
    );
  }
  const [sessions, events] = await Promise.all([
    prisma.individualSession.findMany({ where: { ownerUserId, ledgerId: { in: ledgerIds } }, orderBy: { seq: 'asc' } }),
    prisma.individualSettlement.findMany({ where: { ownerUserId, ledgerId: { in: ledgerIds } } }),
  ]);
  const eventBySession = new Map(events.map((event) => [event.sessionId, event]));
  return people
    .filter((person) => ledgerByPerson.has(person.id))
    .map((person) => {
      const ledger = ledgerByPerson.get(person.id)!;
      return {
        ...serializeRecord({ person, ledger }, totals.get(ledger.id)!),
        entries: entries
          .filter((e) => e.ledgerId === ledger.id)
          .map((e) => serializeIndividualEntry(e, person.displayName)),
        sessions: sessions
          .filter((session) => session.ledgerId === ledger.id)
          .map((session) => serializeIndividualSession(session, eventBySession.get(session.id) ?? null)),
      };
    });
}

/// What the audit log records about an individual-record entry: which entry, which kind, which
/// session - never the amount, notes or category. The entry row itself is append-only and keeps
/// every value; the audit trail only has to say what happened to which row. Copying private
/// values into it put a third party's financial details into a log that is permanent and that
/// support can read.
export function entrySnapshot(entry: IndividualEntry): Prisma.InputJsonValue {
  return { entryId: entry.id, kind: entry.kind, sessionId: entry.sessionId };
}

/// The names of the profile fields a change touched, without their values.
export function changedFields<T extends Record<string, unknown>>(before: T, after: T): string[] {
  return Object.keys(after).filter((key) => before[key] !== after[key]);
}
