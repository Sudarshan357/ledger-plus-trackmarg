// C/D. Transaction lifecycle and closed-session immutability, I. corrections, H. approval
// versioning, J. payment state, N. audit logging - all through the public API, as a client would.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import { verifyGroupIntegrity } from './services/integrity.js';
import {
  addEntry,
  addEntryOk,
  app,
  approvalStatus,
  authed,
  backdateEntry,
  closeWithApproval,
  createPartnership,
  createSolo,
  key,
  purgeGroup,
  type Partnership,
} from './test/helpers.js';

const groups: string[] = [];
async function partnership(): Promise<Partnership> {
  const p = await createPartnership();
  groups.push(p.groupId);
  return p;
}

afterAll(async () => {
  for (const id of groups) await purgeGroup(id).catch(() => undefined);
  await prisma.$disconnect();
});

describe('D. closed-session immutability', () => {
  let p: Partnership;
  let closedId = '';
  let deletedBeforeCloseId = '';
  let settlementBefore: Awaited<ReturnType<typeof prisma.ledgerSettlement.findFirst>>;

  beforeAll(async () => {
    p = await partnership();
    closedId = (await addEntryOk(p.a.token, { amount: '1000.00' })).id;
    deletedBeforeCloseId = (await addEntryOk(p.a.token, { amount: '5.00' })).id;
    expect((await request(app).delete(`/api/transactions/${deletedBeforeCloseId}`).set(authed(p.a.token))).status).toBe(200);
    await closeWithApproval(p.a, p.b);
    settlementBefore = await prisma.ledgerSettlement.findFirst({ where: { groupId: p.groupId } });
  });

  it('refuses PATCH on a closed-session entry with 423, and changes nothing', async () => {
    const res = await request(app).patch(`/api/transactions/${closedId}`).set(authed(p.a.token)).send({ amount: '999999.00' });
    expect(res.status).toBe(423);
    expect(res.body.code).toBe('SESSION_CLOSED');
    const row = await prisma.ledgerTransaction.findUnique({ where: { id: closedId } });
    expect(row?.amount.toFixed(2)).toBe('1000.00');
  });

  it('refuses DELETE on a closed-session entry with 423', async () => {
    const res = await request(app).delete(`/api/transactions/${closedId}`).set(authed(p.a.token));
    expect(res.status).toBe(423);
    expect((await prisma.ledgerTransaction.findUnique({ where: { id: closedId } }))?.deletedAt).toBeNull();
  });

  it('refuses to permanently destroy a record of a settled session, even one deleted before closing', async () => {
    const res = await request(app).delete(`/api/deleted/${deletedBeforeCloseId}`).set(authed(p.b.token));
    expect(res.status).toBe(423);
    expect(await prisma.ledgerTransaction.findUnique({ where: { id: deletedBeforeCloseId } })).not.toBeNull();
    const listed = await request(app).get('/api/deleted').set(authed(p.b.token));
    const record = listed.body.records.find((r: { id: string }) => r.id === deletedBeforeCloseId);
    expect(record.canPermanentlyDelete).toBe(false);
    expect(record.inSettledSession).toBe(true);
  });

  it('refuses an approval-path edit of a closed entry too', async () => {
    // Even a request that somehow reached the approval queue cannot apply to a closed session.
    const res = await request(app).patch(`/api/transactions/${closedId}`).set(authed(p.b.token)).send({ notes: 'x' });
    expect([403, 423]).toContain(res.status);
  });

  it('ignores forged ids in the body: owner, session and group cannot be moved', async () => {
    const other = await partnership();
    const live = await addEntryOk(p.a.token, { amount: '10.00' });
    const res = await request(app)
      .patch(`/api/transactions/${live.id}`)
      .set(authed(p.a.token))
      .send({ notes: 'moved?', ownerId: p.b.userId, sessionId: settlementBefore!.sessionId, groupId: other.groupId, createdById: p.b.userId });
    expect(res.status).toBe(200);
    const row = await prisma.ledgerTransaction.findUnique({ where: { id: live.id } });
    expect(row).toMatchObject({ ownerId: p.a.userId, sessionId: live.sessionId, groupId: p.groupId, createdById: p.a.userId, notes: 'moved?' });
  });

  it('allows PATCH and DELETE of an active entry when authorized', async () => {
    const live = await addEntryOk(p.a.token, { amount: '20.00' });
    const patch = await request(app).patch(`/api/transactions/${live.id}`).set(authed(p.a.token)).send({ amount: '21.50' });
    expect(patch.status).toBe(200);
    expect(patch.body.transaction.amountExact).toBe('21.50');
    expect((await request(app).delete(`/api/transactions/${live.id}`).set(authed(p.a.token))).status).toBe(200);
  });

  it('cannot be bypassed by writing through the database client directly', async () => {
    await expect(prisma.ledgerTransaction.update({ where: { id: closedId }, data: { amount: '1.00' } })).rejects.toThrow();
    await expect(prisma.ledgerTransaction.delete({ where: { id: deletedBeforeCloseId } })).rejects.toThrow();
    await expect(
      prisma.ledgerSettlement.update({ where: { id: settlementBefore!.id }, data: { amount: '1.00' } }),
    ).rejects.toThrow();
    await expect(
      prisma.ledgerSession.update({ where: { id: settlementBefore!.sessionId }, data: { status: 'active', closedAt: null } }),
    ).rejects.toThrow();
  });

  it('leaves the settlement reconciling exactly with its history', async () => {
    const after = await prisma.ledgerSettlement.findUnique({ where: { id: settlementBefore!.id } });
    expect(after?.amount.toFixed(2)).toBe(settlementBefore!.amount.toFixed(2));
    expect(after?.transactionDigest).toBe(settlementBefore!.transactionDigest);
    expect(await verifyGroupIntegrity(p.groupId)).toEqual([]);
  });
});

describe('I. corrections preserve history', () => {
  let p: Partnership;
  let originalId = '';

  beforeAll(async () => {
    p = await partnership();
    // A received 1000 (should have been 900); B spent 100.
    originalId = (await addEntryOk(p.a.token, { amount: '1000.00', notes: 'invoice 17' })).id;
    await addEntryOk(p.b.token, { type: 'expense', amount: '100.00' });
    await closeWithApproval(p.a, p.b);
  });

  it('requires a reason', async () => {
    const res = await request(app).post(`/api/transactions/${originalId}/corrections`).set(authed(p.a.token)).set('Idempotency-Key', key()).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('REASON_REQUIRED');
  });

  it('refuses to "correct" an entry in the open session - that is an edit', async () => {
    const live = await addEntryOk(p.a.token, { amount: '1.00' });
    const res = await request(app).post(`/api/transactions/${live.id}/corrections`).set(authed(p.a.token)).set('Idempotency-Key', key()).send({ reason: 'typo here' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NOT_SETTLED');
    await request(app).delete(`/api/transactions/${live.id}`).set(authed(p.a.token));
  });

  it('writes a reversal and a replacement into the open session once the other partner approves', async () => {
    const settledBefore = await prisma.ledgerSettlement.findFirst({ where: { groupId: p.groupId } });
    const originalBefore = await prisma.ledgerTransaction.findUnique({ where: { id: originalId } });

    const req = await request(app)
      .post(`/api/transactions/${originalId}/corrections`)
      .set(authed(p.a.token))
      .set('Idempotency-Key', key())
      .send({ reason: 'Invoice 17 was 900, not 1000', replacement: { type: 'received', category: 'Sales', amount: '900.00', date: '2026-08-21', notes: 'invoice 17 (corrected)' } });
    expect(req.status).toBe(202);

    // Nothing written while waiting.
    expect(await prisma.ledgerTransaction.count({ where: { reversalOfId: originalId } })).toBe(0);

    const approve = await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.b.token));
    expect(approve.status, JSON.stringify(approve.body)).toBe(200);
    expect(approve.body.reversal.isReversal).toBe(true);
    expect(approve.body.reversal.reversalOfId).toBe(originalId);
    expect(approve.body.replacement.correctionOfId).toBe(originalId);
    expect(approve.body.replacement.reason).toBe('Invoice 17 was 900, not 1000');

    // The original row and the settled figures are untouched.
    const originalAfter = await prisma.ledgerTransaction.findUnique({ where: { id: originalId } });
    expect(originalAfter).toEqual(originalBefore);
    const settledAfter = await prisma.ledgerSettlement.findUnique({ where: { id: settledBefore!.id } });
    expect(settledAfter?.amount.toFixed(2)).toBe(settledBefore!.amount.toFixed(2));
    expect(settledAfter?.transactionDigest).toBe(settledBefore!.transactionDigest);

    // The open session carries exactly the difference: A holds 100 less.
    const overview = await request(app).get('/api/transactions/overview').set(authed(p.a.token));
    expect(overview.body.totalReceived).toBe(-100);
    const a = overview.body.partners.find((x: { userId: string }) => x.userId === p.a.userId);
    expect(a.net).toBe(-100);

    // Lineage is readable from both ends.
    const lineage = await request(app).get(`/api/transactions/${originalId}`).set(authed(p.b.token));
    expect(lineage.body.sessionStatus).toBe('closed');
    expect(lineage.body.correctedBy).toHaveLength(2);

    // Audit carries the reason, the original snapshot and who approved.
    const audit = await prisma.ledgerAuditLog.findFirst({ where: { groupId: p.groupId, action: 'transaction.corrected', entityId: originalId } });
    expect(audit?.userId).toBe(p.a.userId);
    expect((audit?.details as { reason: string; original: { amount: string } }).original.amount).toBe('1000.00');
    expect(await prisma.ledgerAuditLog.count({ where: { groupId: p.groupId, action: 'approval.approved', userId: p.b.userId, entityId: req.body.approvalId } })).toBe(1);

    expect(await verifyGroupIntegrity(p.groupId)).toEqual([]);
  });

  it('cannot correct the same entry twice, nor reverse a reversal', async () => {
    const again = await request(app).post(`/api/transactions/${originalId}/corrections`).set(authed(p.a.token)).set('Idempotency-Key', key()).send({ reason: 'again please' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('ALREADY_CORRECTED');

    // The reversal lives in the open session, so "correcting" it is refused as an ordinary edit
    // case; and once that session settles it is refused as a reversal.
    const reversal = await prisma.ledgerTransaction.findFirst({ where: { reversalOfId: originalId } });
    const onReversal = await request(app).post(`/api/transactions/${reversal!.id}/corrections`).set(authed(p.a.token)).set('Idempotency-Key', key()).send({ reason: 'undo undo' });
    expect(onReversal.status).toBe(409);
    await closeWithApproval(p.a, p.b);
    const settledReversal = await request(app).post(`/api/transactions/${reversal!.id}/corrections`).set(authed(p.a.token)).set('Idempotency-Key', key()).send({ reason: 'undo undo' });
    expect(settledReversal.status).toBe(409);
    expect(settledReversal.body.code).toBe('IS_REVERSAL');
    expect(await verifyGroupIntegrity(p.groupId)).toEqual([]);
  });

  it('applies directly in a solo partnership', async () => {
    const solo = await createSolo();
    groups.push(solo.groupId);
    const t = await addEntryOk(solo.a.token, { amount: '50.00' });
    expect((await request(app).post('/api/settlement/close').set(authed(solo.a.token))).status).toBe(201);
    const res = await request(app).post(`/api/transactions/${t.id}/corrections`).set(authed(solo.a.token)).set('Idempotency-Key', key()).send({ reason: 'entered by mistake' });
    expect(res.status).toBe(201);
    expect(res.body.replacement).toBeNull();
    expect(await verifyGroupIntegrity(solo.groupId)).toEqual([]);
  });
});

describe('H. approvals are bound to the state they approve', () => {
  it('rejects a close approval once the entries changed, supersedes it, and accepts a fresh one', async () => {
    const p = await partnership();
    await addEntryOk(p.a.token, { amount: '300.00' });
    const req = await request(app).post('/api/approvals/close-session').set(authed(p.a.token));
    expect(req.status).toBe(202);

    // B changes the financial state after the request was made.
    await addEntryOk(p.b.token, { type: 'expense', amount: '777.00' });

    const stale = await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.b.token));
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('APPROVAL_STALE');
    expect(await approvalStatus(req.body.approvalId)).toBe('superseded');
    expect(await prisma.ledgerSettlement.count({ where: { groupId: p.groupId } })).toBe(0);
    // A superseded request can never be approved later.
    expect((await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.b.token))).status).toBe(409);

    const preview = await request(app).get('/api/settlement/preview').set(authed(p.a.token));
    const fresh = await closeWithApproval(p.a, p.b);
    expect(fresh.body.settlement.transactionDigest).toBe(preview.body.transactionDigest);
    expect(fresh.body.settlement.summary.transactionCount).toBe(2);
    expect(await verifyGroupIntegrity(p.groupId)).toEqual([]);
  });

  it('rejects a payment approval once the settlement version moved', async () => {
    const p = await partnership();
    await addEntryOk(p.a.token, { amount: '300.00' });
    const closed = await closeWithApproval(p.a, p.b);
    const settlementId = closed.body.settlement.id;

    const req = await request(app).post('/api/approvals/mark-paid').set(authed(p.a.token)).send({ settlementId });
    expect(req.status).toBe(202);
    // The settlement changes version out from under the request (simulated at the database, the
    // only other writer that could exist).
    await prisma.ledgerSettlement.update({ where: { id: settlementId }, data: { paidAt: new Date(), paidById: p.b.userId } });
    await prisma.ledgerSettlement.update({ where: { id: settlementId }, data: { paidAt: null, paidById: null } });

    const stale = await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.b.token));
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('APPROVAL_STALE');
    expect((await prisma.ledgerSettlement.findUnique({ where: { id: settlementId } }))?.paidAt).toBeNull();
  });

  it('rejects an edit approval once the entry changed', async () => {
    const p = await partnership();
    const t = await addEntryOk(p.a.token, { amount: '40.00' });
    await backdateEntry(t.id);
    const req = await request(app).patch(`/api/transactions/${t.id}`).set(authed(p.a.token)).send({ amount: '45.00' });
    expect(req.status).toBe(202);
    await prisma.ledgerTransaction.update({ where: { id: t.id }, data: { notes: 'changed meanwhile' } });
    const stale = await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.b.token));
    expect(stale.status).toBe(409);
    expect((await prisma.ledgerTransaction.findUnique({ where: { id: t.id } }))?.amount.toFixed(2)).toBe('40.00');
  });

  it('treats a legacy approval with no binding as stale rather than trusting it', async () => {
    const p = await partnership();
    await addEntryOk(p.a.token, { amount: '10.00' });
    const legacy = await prisma.ledgerApproval.create({
      data: { groupId: p.groupId, kind: 'close_session', requestedById: p.a.userId, payload: { sessionSeq: 1, transactionCount: 1 } },
    });
    const res = await request(app).post(`/api/approvals/${legacy.id}/approve`).set(authed(p.b.token));
    expect(res.status).toBe(409);
    expect(await approvalStatus(legacy.id)).toBe('superseded');
  });

  it('still refuses self-approval and double approval', async () => {
    const p = await partnership();
    await addEntryOk(p.a.token);
    const req = await request(app).post('/api/approvals/close-session').set(authed(p.a.token));
    expect((await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.a.token))).status).toBe(403);
    expect((await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.b.token))).status).toBe(200);
    expect((await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.b.token))).status).toBe(409);
  });
});

describe('J. payment state transitions are controlled', () => {
  let p: Partnership;
  let settlementId = '';

  beforeAll(async () => {
    p = await partnership();
    await addEntryOk(p.a.token, { amount: '1000.00' });
    settlementId = (await closeWithApproval(p.a, p.b)).body.settlement.id;
  });

  it('confirms payment only with the other partner, and versions the settlement', async () => {
    const before = await prisma.ledgerSettlement.findUnique({ where: { id: settlementId } });
    expect((await request(app).post(`/api/settlement/history/${settlementId}/paid`).set(authed(p.a.token))).status).toBe(409);
    const req = await request(app).post('/api/approvals/mark-paid').set(authed(p.a.token)).send({ settlementId });
    expect((await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.b.token))).status).toBe(200);
    const after = await prisma.ledgerSettlement.findUnique({ where: { id: settlementId } });
    expect(after?.paidById).toBe(p.a.userId);
    expect(after?.version).toBe(before!.version + 1);
  });

  it('refuses to amend a paid settlement', async () => {
    const res = await request(app).post('/api/approvals/amend-settlement').set(authed(p.a.token)).set('Idempotency-Key', key())
      .send({ settlementId, type: 'expense', category: 'Labour', amount: '10.00', date: '2026-08-22' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SETTLEMENT_PAID');
  });

  it('never un-marks unilaterally: needs a reason and the other partner', async () => {
    expect((await request(app).delete(`/api/settlement/history/${settlementId}/paid`).set(authed(p.b.token)).send({ reason: 'oops' })).status).toBe(409);
    expect((await request(app).post('/api/approvals/unmark-paid').set(authed(p.b.token)).send({ settlementId })).status).toBe(400);
    const req = await request(app).post('/api/approvals/unmark-paid').set(authed(p.b.token)).send({ settlementId, reason: 'Cheque bounced' });
    expect(req.status).toBe(202);
    expect((await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.a.token))).status).toBe(200);
    expect((await prisma.ledgerSettlement.findUnique({ where: { id: settlementId } }))?.paidAt).toBeNull();
    const audit = await prisma.ledgerAuditLog.findFirst({ where: { groupId: p.groupId, action: 'settlement.unmarked_paid' } });
    expect((audit?.details as { reason: string }).reason).toBe('Cheque bounced');
  });

  it('amends an unpaid settlement with the superseded version preserved', async () => {
    const before = await prisma.ledgerSettlement.findUnique({ where: { id: settlementId } });
    const req = await request(app).post('/api/approvals/amend-settlement').set(authed(p.a.token)).set('Idempotency-Key', key())
      .send({ settlementId, type: 'expense', category: 'Transport', amount: '200.00', date: '2026-08-22', notes: 'forgotten diesel' });
    expect(req.status).toBe(202);
    expect((await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(p.b.token))).status).toBe(200);

    const detail = await request(app).get(`/api/settlement/history/${settlementId}`).set(authed(p.a.token));
    expect(detail.body.settlement.amendmentCount).toBe(1);
    expect(detail.body.revisions).toHaveLength(1);
    expect(detail.body.revisions[0].version).toBe(before!.version);
    expect(detail.body.revisions[0].amountExact).toBe(before!.amount.toFixed(2));
    expect(detail.body.settlement.amountExact).toBe('400.00');
    expect(await verifyGroupIntegrity(p.groupId)).toEqual([]);
  });
});

describe('Consent for old entries (risk-based)', () => {
  it('turns a delete of an old entry into a request, but lets an owner remove an entry filed on their side', async () => {
    const p = await partnership();
    const own = await addEntryOk(p.a.token, { amount: '60.00' });
    await backdateEntry(own.id);
    const del = await request(app).delete(`/api/transactions/${own.id}`).set(authed(p.a.token));
    expect(del.status).toBe(202);
    expect((await prisma.ledgerTransaction.findUnique({ where: { id: own.id } }))?.deletedAt).toBeNull();
    expect((await request(app).post(`/api/approvals/${del.body.approvalId}/approve`).set(authed(p.b.token))).status).toBe(200);
    expect((await prisma.ledgerTransaction.findUnique({ where: { id: own.id } }))?.deletedAt).not.toBeNull();

    const filedOnB = await addEntryOk(p.a.token, { type: 'received', amount: '5000.00', ownerId: p.b.userId });
    await backdateEntry(filedOnB.id);
    expect((await request(app).delete(`/api/transactions/${filedOnB.id}`).set(authed(p.b.token))).status).toBe(200);
  });
});

describe('N. audit logging', () => {
  it('tags audit rows with the request id, and cannot be rewritten or purged with the group', async () => {
    const p = await createPartnership();
    const res = await addEntry(p.a.token, { amount: '12.34' }).set('X-Request-Id', 'audit-test-req-1');
    expect(res.status).toBe(201);
    expect(res.headers['x-request-id']).toBe('audit-test-req-1');
    const row = await prisma.ledgerAuditLog.findFirst({ where: { groupId: p.groupId, entityId: res.body.transaction.id } });
    expect(row?.requestId).toBe('audit-test-req-1');
    expect(row?.actorType).toBe('partner');
    expect((row?.details as { after: { amount: string } }).after.amount).toBe('12.34');

    await expect(prisma.ledgerAuditLog.update({ where: { id: row!.id }, data: { action: 'forged' } })).rejects.toThrow();
    await expect(prisma.ledgerAuditLog.deleteMany({ where: { groupId: p.groupId } })).rejects.toThrow();

    const count = await prisma.ledgerAuditLog.count({ where: { groupId: p.groupId } });
    await purgeGroup(p.groupId);
    expect(await prisma.ledgerAuditLog.count({ where: { groupId: p.groupId } })).toBe(count);
  });
});
