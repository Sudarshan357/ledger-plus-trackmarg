// Row locks, write modes and digests - the application half of the concurrency design described
// in prisma/migrations/0006_financial_integrity.sql.
//
// THE RULE: any transaction that writes ledger entries, closes a session or changes a settlement
// takes the relevant session (or settlement) row lock FIRST, before reading what it will decide
// on and before touching any entry row. The database trigger takes the same session lock as a
// backstop, so a path that forgets cannot corrupt data - but taking it first keeps every path's
// lock order identical (session before entry), which is what rules out deadlocks.
import type { LedgerSession, LedgerSettlement, Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

export type WriteMode = '' | 'amend';

/// Transaction-local. Reset explicitly after the one statement group that needs it.
export async function setWriteMode(tx: Tx, mode: WriteMode): Promise<void> {
  await tx.$queryRaw`SELECT set_config('ledger.write_mode', ${mode}, true)`;
}

/// Locks and returns the group's active session, creating the first one if none exists.
///
/// Under READ COMMITTED, if a concurrent close commits while this waits, the re-checked row no
/// longer matches `status = 'active'` and the statement returns nothing; the loop then reads again
/// with a fresh snapshot and locks the session that close opened.
export async function lockActiveSession(tx: Tx, groupId: string): Promise<LedgerSession> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "ledger"."LedgerSession"
      WHERE "groupId" = ${groupId} AND "status" = 'active'
      FOR UPDATE
    `;
    if (rows.length > 0) {
      return tx.ledgerSession.findUniqueOrThrow({ where: { id: rows[0].id } });
    }

    const latest = await tx.ledgerSession.findFirst({
      where: { groupId },
      orderBy: { seq: 'desc' },
      select: { seq: true },
    });
    // Conflicts (another request opened it first) do nothing and the loop locks the winner.
    await tx.$queryRaw`
      INSERT INTO "ledger"."LedgerSession" ("id", "groupId", "seq")
      VALUES (gen_random_uuid()::text, ${groupId}, ${(latest?.seq ?? 0) + 1})
      ON CONFLICT DO NOTHING
    `;
  }
  throw new Error(`Could not lock an active session for group ${groupId}`);
}

export async function lockSession(tx: Tx, groupId: string, sessionId: string): Promise<LedgerSession | null> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "ledger"."LedgerSession"
    WHERE "id" = ${sessionId} AND "groupId" = ${groupId}
    FOR UPDATE
  `;
  if (rows.length === 0) return null;
  return tx.ledgerSession.findUniqueOrThrow({ where: { id: rows[0].id } });
}

export async function lockSettlement(
  tx: Tx,
  groupId: string,
  settlementId: string,
): Promise<LedgerSettlement | null> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "ledger"."LedgerSettlement"
    WHERE "id" = ${settlementId} AND "groupId" = ${groupId}
    FOR UPDATE
  `;
  if (rows.length === 0) return null;
  return tx.ledgerSettlement.findUniqueOrThrow({ where: { id: rows[0].id } });
}

/// Locks a pending approval so two simultaneous decisions serialize.
export async function lockPendingApproval(tx: Tx, groupId: string, approvalId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "ledger"."LedgerApproval"
    WHERE "id" = ${approvalId} AND "groupId" = ${groupId} AND "status" = 'pending'
    FOR UPDATE
  `;
  return rows.length === 1;
}

/// sha256 over the session's live entries - see ledger.session_transaction_digest().
export async function sessionDigest(tx: Tx | Prisma.TransactionClient, sessionId: string): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ digest: string }>>`
    SELECT "ledger"."session_transaction_digest"(${sessionId}) AS "digest"
  `;
  return rows[0].digest;
}

export async function transactionDigest(tx: Tx, transactionId: string): Promise<string | null> {
  const rows = await tx.$queryRaw<Array<{ digest: string | null }>>`
    SELECT "ledger"."transaction_digest"(${transactionId}) AS "digest"
  `;
  return rows[0]?.digest ?? null;
}
