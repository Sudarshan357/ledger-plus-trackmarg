// Recomputes every settled session from its entries and compares the result with what was stored.
//
// This is the executable form of the ledger's core promise - a settlement agrees with the history
// that produced it - and it is what the test suite runs after every concurrency storm. In
// production, `npm run db:verify` runs it against the live database: legacy rows written before
// the integrity migration are exactly what it is for.
import { prisma, type DbClient } from '../db/prisma.js';
import { sessionDigest } from '../db/ledgerLocks.js';
import { computeSettlement, paiseToDecimalString, type PartnerRef } from './money.js';

export interface IntegrityIssue {
  groupId: string;
  kind:
    | 'digest_mismatch'
    | 'figures_mismatch'
    | 'summary_count_mismatch'
    | 'settlement_for_open_session'
    | 'closed_session_without_settlement'
    | 'multiple_active_sessions'
    | 'entry_session_group_mismatch'
    | 'reversal_not_mirroring_original';
  detail: string;
}

export async function verifyGroupIntegrity(groupId: string, client: DbClient = prisma): Promise<IntegrityIssue[]> {
  const issues: IntegrityIssue[] = [];
  const [sessions, settlements] = await Promise.all([
    client.ledgerSession.findMany({ where: { groupId } }),
    client.ledgerSettlement.findMany({ where: { groupId } }),
  ]);
  const sessionById = new Map(sessions.map((s) => [s.id, s]));
  const settledSessionIds = new Set(settlements.map((s) => s.sessionId));

  if (sessions.filter((s) => s.status === 'active').length > 1) {
    issues.push({ groupId, kind: 'multiple_active_sessions', detail: 'more than one active session' });
  }
  for (const session of sessions) {
    if (session.status === 'closed' && !settledSessionIds.has(session.id)) {
      issues.push({ groupId, kind: 'closed_session_without_settlement', detail: `session #${session.seq}` });
    }
  }

  for (const settlement of settlements) {
    const label = `settlement #${settlement.seq} (${settlement.id})`;
    const session = sessionById.get(settlement.sessionId);
    if (!session || session.status !== 'closed') {
      issues.push({ groupId, kind: 'settlement_for_open_session', detail: label });
      continue;
    }

    const digest = await sessionDigest(client as never, session.id);
    if (settlement.transactionDigest !== digest) {
      issues.push({ groupId, kind: 'digest_mismatch', detail: `${label}: stored ${settlement.transactionDigest} now ${digest}` });
    }

    const rows = await client.ledgerTransaction.findMany({ where: { groupId, sessionId: session.id, deletedAt: null } });
    const summary = settlement.summary as { transactionCount?: number; partners?: PartnerRef[] };
    if (summary.transactionCount !== rows.length) {
      issues.push({ groupId, kind: 'summary_count_mismatch', detail: `${label}: summary ${summary.transactionCount}, entries ${rows.length}` });
    }

    // The partners as they were at close time, so a later membership change is not a false alarm.
    const partners = (summary.partners ?? []).map((p) => ({ userId: p.userId, name: p.name }));
    const c = computeSettlement(partners, rows);
    const expected = {
      totalReceived: paiseToDecimalString(c.totalReceived),
      totalExpense: paiseToDecimalString(c.totalExpense),
      totalProfit: paiseToDecimalString(c.totalProfit),
      amount: paiseToDecimalString(c.amount),
      fromUserId: c.from?.userId ?? null,
      toUserId: c.to?.userId ?? null,
    };
    const stored = {
      totalReceived: settlement.totalReceived.toFixed(2),
      totalExpense: settlement.totalExpense.toFixed(2),
      totalProfit: settlement.totalProfit.toFixed(2),
      amount: settlement.amount.toFixed(2),
      fromUserId: settlement.fromUserId,
      toUserId: settlement.toUserId,
    };
    if (JSON.stringify(expected) !== JSON.stringify(stored)) {
      issues.push({ groupId, kind: 'figures_mismatch', detail: `${label}: stored ${JSON.stringify(stored)} recomputed ${JSON.stringify(expected)}` });
    }
  }

  const mismatched = await client.$queryRaw<Array<{ id: string }>>`
    SELECT t."id" FROM "ledger"."LedgerTransaction" t
    JOIN "ledger"."LedgerSession" s ON s."id" = t."sessionId"
    WHERE t."groupId" = ${groupId} AND s."groupId" <> t."groupId"
  `;
  for (const row of mismatched) issues.push({ groupId, kind: 'entry_session_group_mismatch', detail: row.id });

  const badReversals = await client.$queryRaw<Array<{ id: string }>>`
    SELECT r."id" FROM "ledger"."LedgerTransaction" r
    JOIN "ledger"."LedgerTransaction" o ON o."id" = r."reversalOfId"
    WHERE r."groupId" = ${groupId}
      AND (o."groupId" <> r."groupId" OR o."amount" <> r."amount" OR o."type" <> r."type" OR o."ownerId" <> r."ownerId")
  `;
  for (const row of badReversals) issues.push({ groupId, kind: 'reversal_not_mirroring_original', detail: row.id });

  return issues;
}

export async function verifyAllGroups(client: DbClient = prisma): Promise<IntegrityIssue[]> {
  const groups = await client.ledgerMember.findMany({ distinct: ['groupId'], select: { groupId: true } });
  const issues: IntegrityIssue[] = [];
  for (const { groupId } of groups) issues.push(...(await verifyGroupIntegrity(groupId, client)));
  return issues;
}
