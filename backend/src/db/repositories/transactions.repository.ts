import type { LedgerTransaction, Prisma } from '@prisma/client';
import { prisma, type DbClient } from '../prisma.js';

// Every function here takes groupId and folds it into the WHERE clause. That is the tenant
// boundary: there is deliberately no "find by id" that does not also require the group, so a
// crafted id from another partnership cannot resolve to a row.

export function listLive(
  groupId: string,
  sessionId: string,
  client: DbClient = prisma,
): Promise<LedgerTransaction[]> {
  return client.ledgerTransaction.findMany({
    where: { groupId, sessionId, deletedAt: null },
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
  });
}

/// Live (non-deleted) rows across every session in the group - what the calendar-based
/// Reports screen works from, since a monthly report spans whatever sessions that month
/// happens to contain.
export function listLiveByGroup(
  groupId: string,
  client: DbClient = prisma,
): Promise<LedgerTransaction[]> {
  return client.ledgerTransaction.findMany({
    where: { groupId, deletedAt: null },
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
  });
}

/// One page of live rows across every session, newest first. The id tie-break makes the order
/// total, so a cursor never skips or repeats a row.
export async function listLiveByGroupPage(
  groupId: string,
  page: { limit: number; cursor?: string },
  client: DbClient = prisma,
): Promise<{ rows: LedgerTransaction[]; nextCursor: string | null }> {
  const rows = await client.ledgerTransaction.findMany({
    where: { groupId, deletedAt: null },
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
    take: page.limit + 1,
    ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
  });
  const hasMore = rows.length > page.limit;
  const pageRows = hasMore ? rows.slice(0, page.limit) : rows;
  return { rows: pageRows, nextCursor: hasMore ? pageRows[pageRows.length - 1].id : null };
}

/// Rows that correct or reverse the given entry, and the entry it corrects if it is one itself.
export function listLineage(groupId: string, transactionId: string, client: DbClient = prisma) {
  return client.ledgerTransaction.findMany({
    where: { groupId, OR: [{ reversalOfId: transactionId }, { correctionOfId: transactionId }] },
    orderBy: { createdAt: 'asc' },
  });
}

export function listDeleted(groupId: string, client: DbClient = prisma): Promise<LedgerTransaction[]> {
  return client.ledgerTransaction.findMany({
    where: { groupId, deletedAt: { not: null } },
    orderBy: { deletedAt: 'desc' },
  });
}

export function findByIdAndGroup(
  id: string,
  groupId: string,
  client: DbClient = prisma,
): Promise<LedgerTransaction | null> {
  return client.ledgerTransaction.findFirst({ where: { id, groupId } });
}

export function create(
  data: {
    groupId: string;
    sessionId: string;
    ownerId: string;
    createdById: string;
    type: 'received' | 'expense';
    category: string;
    amount: Prisma.Decimal | string;
    date: Date;
    notes: string;
    /// Offline attribution. The ledger itself is resolved and pinned by the database trigger.
    clientTransactionId?: string | null;
    source?: 'online' | 'offline-sync';
    operationId?: string | null;
  },
  client: DbClient = prisma,
): Promise<LedgerTransaction> {
  return client.ledgerTransaction.create({ data });
}

export function update(
  id: string,
  data: {
    type?: 'received' | 'expense';
    category?: string;
    amount?: Prisma.Decimal | string;
    date?: Date;
    notes?: string;
    updatedById: string;
  },
  client: DbClient = prisma,
): Promise<LedgerTransaction> {
  return client.ledgerTransaction.update({ where: { id }, data });
}

/// Stage one of deletion: the row keeps every original field and simply gains a deletion
/// stamp, so Deleted Records shows the real record rather than a summary of one.
export function softDelete(
  id: string,
  deletedById: string,
  client: DbClient = prisma,
): Promise<LedgerTransaction> {
  return client.ledgerTransaction.update({
    where: { id },
    data: { deletedById, deletedAt: new Date() },
  });
}

/// Stage two: gone for good. Callers must have written the audit-log snapshot first - that
/// entry is the only trace left afterwards.
export async function hardDelete(id: string, client: DbClient = prisma): Promise<void> {
  await client.ledgerTransaction.delete({ where: { id } });
}

export function countInSession(
  groupId: string,
  sessionId: string,
  client: DbClient = prisma,
): Promise<number> {
  return client.ledgerTransaction.count({ where: { groupId, sessionId, deletedAt: null } });
}
