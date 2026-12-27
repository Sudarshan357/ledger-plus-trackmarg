import type { LedgerAuditLog, Prisma } from '@prisma/client';
import { prisma, type DbClient } from '../prisma.js';
import { currentRequestContext } from '../../services/requestContext.js';

/// Append-only: there is no update or delete here, and a database trigger refuses both (and
/// TRUNCATE) for anything using the application's connection. Rows are not tied to the Group by
/// a cascading foreign key, so they outlive the partnership they describe.
///
/// The actor is always the authenticated caller passed in by the route - never a value from the
/// request body - and `createdAt` is server time. `source`, `operationId` and `clientCreatedAt`
/// record how the operation arrived (for example replayed from a device's offline outbox); the
/// client-supplied ones are labelled claims, not authority.
export function create(
  data: {
    groupId: string;
    sessionId?: string | null;
    userId: string;
    userName: string;
    actorType?: 'partner' | 'support' | 'system';
    action: string;
    entityId?: string | null;
    details?: Prisma.InputJsonValue;
  },
  client: DbClient = prisma,
): Promise<LedgerAuditLog> {
  const context = currentRequestContext();
  return client.ledgerAuditLog.create({
    data: {
      ...data,
      actorType: data.actorType ?? 'partner',
      requestId: context?.requestId ?? null,
      source: context?.source ?? null,
      operationId: context?.operationId ?? null,
      clientCreatedAt: context?.clientCreatedAt ?? null,
    },
  });
}

export function listByGroup(
  groupId: string,
  limit = 200,
  client: DbClient = prisma,
): Promise<LedgerAuditLog[]> {
  return client.ledgerAuditLog.findMany({
    where: { groupId },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}
