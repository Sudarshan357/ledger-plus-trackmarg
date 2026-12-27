// Creating a request for the other partner's agreement. Every request records the state it was
// made against (boundVersion / boundDigest), so executing it later can prove nothing changed.
import type { LedgerApproval, Prisma } from '@prisma/client';
import * as approvalsRepo from '../db/repositories/approvals.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import { HttpError } from '../middleware/errorHandler.js';

type Tx = Prisma.TransactionClient;

export type ApprovalKind =
  | 'close_session'
  | 'amend_settlement'
  | 'mark_paid'
  | 'unmark_paid'
  | 'edit_transaction'
  | 'delete_transaction'
  | 'correct_transaction';

export async function assertNoPending(tx: Tx, groupId: string): Promise<void> {
  if (await approvalsRepo.findPending(groupId, tx)) {
    throw new HttpError(409, 'There is already a request waiting for a decision.', 'APPROVAL_PENDING');
  }
}

export async function createApprovalRequest(
  tx: Tx,
  input: {
    groupId: string;
    kind: ApprovalKind;
    requester: { id: string; name: string };
    sessionId?: string | null;
    settlementId?: string | null;
    transactionId?: string | null;
    boundVersion?: number | null;
    boundDigest?: string | null;
    reason?: string | null;
    payload: Prisma.InputJsonValue;
  },
): Promise<LedgerApproval> {
  // The partial unique index (one pending request per group) is the real guarantee; this check
  // only turns the common case into a clear message.
  await assertNoPending(tx, input.groupId);
  const approval = await approvalsRepo.create(
    {
      groupId: input.groupId,
      kind: input.kind,
      requestedById: input.requester.id,
      sessionId: input.sessionId ?? null,
      settlementId: input.settlementId ?? null,
      transactionId: input.transactionId ?? null,
      boundVersion: input.boundVersion ?? null,
      boundDigest: input.boundDigest ?? null,
      reason: input.reason ?? null,
      payload: input.payload,
    },
    tx,
  );
  await auditLogsRepo.create(
    {
      groupId: input.groupId,
      sessionId: input.sessionId ?? null,
      userId: input.requester.id,
      userName: input.requester.name,
      action: 'approval.requested',
      entityId: approval.id,
      details: {
        kind: input.kind,
        settlementId: input.settlementId ?? null,
        transactionId: input.transactionId ?? null,
        boundVersion: input.boundVersion ?? null,
        boundDigest: input.boundDigest ?? null,
        reason: input.reason ?? null,
      },
    },
    tx,
  );
  return approval;
}
