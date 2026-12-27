// Session lifecycle for individual records.
//
// This is the partnership model of services/settlementActions.ts, kept deliberately in the same
// shape, with the parts that only make sense between two partners removed:
//
//   partnership                          individual
//   ─────────────────────────────────    ──────────────────────────────────────────────
//   lockActiveSession(group)             lockActiveIndividualSession(ledger)
//   closeActiveSession -> settlement     closeIndividualSession -> the session carries its
//                                        own frozen result; there is no second table because
//                                        there is no profit to split and no partner to ask
//   markSettlementPaid (paidAt)          closeIndividualSession({ settled: true })
//   approvals when a second partner      none: the owner is the only party with an account
//
// Both closes do the same two things under the same lock: freeze what the period came to, then
// open the next period at zero. The difference is only what the frozen figure MEANS - a payment
// owed between partners there, an outstanding balance with an external person here.
import type { IndividualSession, IndividualSettlement, Prisma } from '@prisma/client';
import type { DbClient } from '../db/prisma.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import { loadTotals, serializeVerdict, type OwnedRecord } from './individualRecords.js';
import {
  describeIndividualVerdict,
  individualVerdict,
  outstandingFromTotals,
  paiseToDecimal,
} from '../domain/ledgerDomain.js';
import { HttpError } from '../middleware/errorHandler.js';

type Tx = Prisma.TransactionClient;

export interface Actor {
  id: string;
  name: string;
}

/// Why a session was closed:
///   settled      the outstanding balance was paid - recorded as a settlement event
///   written_off  the outstanding balance will never be paid - recorded as a write-off event,
///                with the owner's reason
///   new_session  the session came to exactly zero; nothing is owed either way
///
/// There is deliberately no way to close a session that still has a balance without saying which
/// of the first two happened. That used to be possible ("start a new session"), and it froze the
/// debt on a historical row and showed everyone ₹0 - a write-off nobody had decided on.
export type CloseReason = 'settled' | 'written_off' | 'new_session';

export const SETTLEMENT_METHODS = ['cash', 'upi', 'bank_transfer', 'cheque', 'other'] as const;
export type SettlementMethod = (typeof SETTLEMENT_METHODS)[number];

/// The particulars of a settlement or write-off, as the owner gave them.
export interface CloseEventInput {
  method?: SettlementMethod | null;
  reference?: string;
  note?: string;
  /// Required for a write-off.
  reason?: string | null;
}

/// Locks the record's live session and returns it, opening the first one if the record somehow
/// has none.
///
/// Identical in structure to ledgerLocks.lockActiveSession, and for the same reason: under READ
/// COMMITTED a concurrent close can commit while this waits, in which case the re-checked row no
/// longer matches `status = 'active'` and the statement returns nothing. The loop then reads
/// again with a fresh snapshot and locks the session that close opened.
export async function lockActiveIndividualSession(tx: Tx, ledgerId: string): Promise<IndividualSession> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "ledger"."IndividualSession"
      WHERE "ledgerId" = ${ledgerId} AND "status" = 'active'
      FOR UPDATE
    `;
    if (rows.length > 0) {
      return tx.individualSession.findUniqueOrThrow({ where: { id: rows[0].id } });
    }

    const latest = await tx.individualSession.findFirst({
      where: { ledgerId },
      orderBy: { seq: 'desc' },
      select: { seq: true, status: true },
    });
    if (latest?.status === 'active') continue; // opened by a concurrent request since the lock above
    // Only a record that has NEVER had a session gets one here. Opening a later period is a
    // decision the owner makes (settle, write off, or close a square session) - never a side effect
    // of writing an entry, which is what the database refuses too (0009).
    if (latest) {
      throw new HttpError(409, 'This record has no open session.', 'NO_OPEN_SESSION');
    }
    const owner = await tx.ledger.findUniqueOrThrow({ where: { id: ledgerId }, select: { ownerUserId: true } });
    // A conflict means another request opened it first; the loop then locks the winner.
    await tx.$queryRaw`
      INSERT INTO "ledger"."IndividualSession" ("id", "ledgerId", "ownerUserId", "seq")
      VALUES (gen_random_uuid()::text, ${ledgerId}, ${owner.ownerUserId!}, 1)
      ON CONFLICT DO NOTHING
    `;
  }
  throw new Error(`Could not lock an active session for individual ledger ${ledgerId}`);
}

export async function sessionDigest(tx: DbClient, sessionId: string): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ digest: string }>>`
    SELECT "ledger"."individual_session_digest"(${sessionId}) AS "digest"
  `;
  return rows[0].digest;
}

/// What a session came to, as it will be frozen onto the row.
async function summarize(tx: Tx, record: OwnedRecord, session: IndividualSession) {
  const totals = (await loadTotals(tx, [record.ledger.id], session.id)).get(record.ledger.id)!;
  const outstanding = outstandingFromTotals(totals);
  const verdict = individualVerdict(outstanding);
  const entryCount = await tx.individualEntry.count({ where: { sessionId: session.id, voidedAt: null } });
  return {
    outstandingPaise: outstanding,
    outstanding: paiseToDecimal(outstanding),
    entryCount,
    summary: {
      ...serializeVerdict(totals, record.person.displayName),
      entryCount,
      personName: record.person.displayName,
      startedAt: session.startedAt.toISOString(),
      seq: session.seq,
    },
    verdictSummary: describeIndividualVerdict(verdict, record.person.displayName),
  };
}

export interface CloseResult {
  closed: IndividualSession;
  next: IndividualSession;
  settlement: IndividualSettlement | null;
  outstanding: string;
  verdictSummary: string;
}

/// Closes the live session, freezing what it came to, and opens the next one at zero.
///
/// The session row lock is taken first. From that moment no entry of this session can be written
/// or voided (the database trigger needs the same lock), so the totals read, the digest and the
/// frozen figure all describe one fixed state - and that state is what is stored.
///
/// `binding` is the state the owner was shown when they confirmed, and it is REQUIRED: a close is
/// only ever the owner agreeing to a specific figure. If the entries moved in between, the close
/// refuses rather than freezing a figure nobody agreed to - the same guard the partnership close
/// applies to an approval.
///
/// A balance closes only through an event: a settlement or a write-off, written in this same
/// transaction. The database checks that event against the entries, and refuses the close without
/// it (0011) - so this function cannot be talked into a silent write-off either.
export async function closeIndividualSession(
  tx: Tx,
  record: OwnedRecord,
  actor: Actor,
  options: { reason: CloseReason; binding: { sessionId: string; digest: string }; event?: CloseEventInput },
): Promise<CloseResult> {
  const active = await lockActiveIndividualSession(tx, record.ledger.id);
  const digest = await sessionDigest(tx, active.id);
  if (options.binding.sessionId !== active.id || options.binding.digest !== digest) {
    throw new HttpError(
      409,
      'The entries in this session changed after you opened this screen. Check the figures and try again.',
      'SESSION_STALE',
    );
  }

  const { outstandingPaise, outstanding, entryCount, summary, verdictSummary } = await summarize(tx, record, active);

  if (entryCount === 0) {
    throw new HttpError(
      400,
      'There is nothing in this session yet — add an entry before closing it.',
      'NOTHING_TO_CLOSE',
    );
  }
  if (options.reason !== 'new_session' && outstandingPaise === 0n) {
    throw new HttpError(
      400,
      'This record is already square — there is nothing outstanding to settle.',
      'NOTHING_TO_SETTLE',
    );
  }
  if (options.reason === 'new_session' && outstandingPaise !== 0n) {
    throw new HttpError(
      409,
      `${verdictSummary}. Settle it, or write it off with a reason, before starting a new session.`,
      'OUTSTANDING_UNRESOLVED',
    );
  }
  if (options.reason === 'written_off' && !options.event?.reason) {
    throw new HttpError(400, 'Say why this amount is being written off.', 'REASON_REQUIRED');
  }

  // The event comes first, while the session is still open: the database checks it against the
  // live entries, and then refuses to close the session unless it is there.
  const settlement =
    options.reason === 'new_session'
      ? null
      : await tx.individualSettlement.create({
          data: {
            sessionId: active.id,
            ledgerId: record.ledger.id,
            ownerUserId: actor.id,
            kind: options.reason === 'settled' ? 'settlement' : 'write_off',
            amount: paiseToDecimal(outstandingPaise < 0n ? -outstandingPaise : outstandingPaise),
            direction: outstandingPaise > 0n ? 'person_to_owner' : 'owner_to_person',
            method: options.reason === 'settled' ? options.event?.method ?? null : null,
            reference: options.event?.reference ?? '',
            note: options.event?.note ?? '',
            reason: options.reason === 'written_off' ? options.event!.reason! : null,
            createdById: actor.id,
          },
        });

  const closed = await tx.individualSession.update({
    where: { id: active.id },
    data: {
      status: 'closed',
      closedAt: new Date(),
      closedById: actor.id,
      closeReason: options.reason,
      settled: options.reason === 'settled',
      outstanding,
      summary: { ...summary, digest, verdictSummary, settlementId: settlement?.id ?? null } as unknown as Prisma.InputJsonValue,
    },
  });

  const next = await tx.individualSession.create({
    data: { ledgerId: record.ledger.id, ownerUserId: actor.id, seq: active.seq + 1 },
  });

  // The group is the owner's own, and carries no meaning for an individual record beyond being
  // where this owner's audit trail lives. Ids and the shape of what happened - never the amount
  // or the person's name, which are on the rows themselves.
  await auditLogsRepo.create(
    {
      groupId: (await tx.user.findUniqueOrThrow({ where: { id: actor.id }, select: { groupId: true } })).groupId,
      userId: actor.id,
      userName: actor.name,
      action:
        options.reason === 'settled'
          ? 'individual.session_settled'
          : options.reason === 'written_off'
            ? 'individual.session_written_off'
            : 'individual.session_closed',
      entityId: active.id,
      details: {
        ledgerType: 'individual',
        personId: record.person.id,
        closedSessionSeq: active.seq,
        newSessionSeq: next.seq,
        sessionVersion: active.version,
        entryDigest: digest,
        entryCount,
        closeReason: options.reason,
        settlementId: settlement?.id ?? null,
      },
    },
    tx,
  );

  return { closed, next, settlement, outstanding, verdictSummary };
}

/// The API names this the CLOSING EVENT, with kinds that match closeReason ('settled' |
/// 'written_off'): 'settlement' is partnership vocabulary, and an individual record's data never
/// carries it (see individualDashboard.test.ts). The table keeps its own name internally.
export function serializeSettlementEvent(event: IndividualSettlement) {
  return {
    id: event.id,
    kind: (event.kind === 'settlement' ? 'settled' : 'written_off') as 'settled' | 'written_off',
    amount: event.amount.toFixed(2),
    direction: event.direction as 'person_to_owner' | 'owner_to_person',
    method: event.method as SettlementMethod | null,
    reference: event.reference,
    note: event.note,
    reason: event.reason,
    createdAt: event.createdAt.toISOString(),
  };
}

export function serializeIndividualSession(session: IndividualSession, settlement: IndividualSettlement | null = null) {
  const frozen = (session.summary ?? null) as { verdictSummary?: string; entryCount?: number } | null;
  return {
    id: session.id,
    seq: session.seq,
    status: session.status as 'active' | 'closed',
    startedAt: session.startedAt.toISOString(),
    closedAt: session.closedAt ? session.closedAt.toISOString() : null,
    closeReason: session.closeReason as CloseReason | null,
    settled: session.settled,
    /// Only on a closed session: the balance frozen at close, and how it read.
    outstanding: session.outstanding ? session.outstanding.toFixed(2) : null,
    result: frozen?.verdictSummary ?? null,
    entryCount: frozen?.entryCount ?? null,
    /// How a balance was closed: the payment or write-off event. Null for a session that came to
    /// zero, and for sessions closed before events existed.
    closingEvent: settlement ? serializeSettlementEvent(settlement) : null,
  };
}
