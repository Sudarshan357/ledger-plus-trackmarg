// K. Cross-tenant isolation, L. authentication, M. authorization - attacked through the API with
// forged ids in URLs and bodies, plus the event stream over a real socket.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import request from 'supertest';
import { prisma } from './db/prisma.js';
import { corsOptionsFor } from './app.js';
import { createSessionToken } from './services/tokens.js';
import {
  addEntryOk,
  app,
  authed,
  backdateEntry,
  closeWithApproval,
  createPartnership,
  key,
  purgeGroup,
  type Partnership,
  signIn,
} from './test/helpers.js';

let A: Partnership;
let B: Partnership;
const bIds = { txn: '', closedTxn: '', settlement: '', approval: '', deleted: '', session: '' };
let server: Server;
let base = '';

beforeAll(async () => {
  A = await createPartnership(['Alpha One', 'Alpha Two']);
  B = await createPartnership(['Beta One', 'Beta Two']);

  bIds.closedTxn = (await addEntryOk(B.a.token, { amount: '900.00', notes: 'beta secret' })).id;
  bIds.settlement = (await closeWithApproval(B.a, B.b)).body.settlement.id;
  const live = await addEntryOk(B.a.token, { amount: '321.00', notes: 'beta live' });
  bIds.txn = live.id;
  bIds.session = live.sessionId;
  bIds.deleted = (await addEntryOk(B.a.token, { amount: '7.00' })).id;
  await request(app).delete(`/api/transactions/${bIds.deleted}`).set(authed(B.a.token));
  bIds.approval = (await request(app).post('/api/approvals/mark-paid').set(authed(B.a.token)).send({ settlementId: bIds.settlement })).body.approvalId;
  expect(bIds.approval).toBeTruthy();

  await addEntryOk(A.a.token, { amount: '50.00' });

  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server?.close();
  await purgeGroup(A.groupId).catch(() => undefined);
  await purgeGroup(B.groupId).catch(() => undefined);
  await prisma.$disconnect();
});

async function bSnapshot() {
  const [txns, settlement, approval] = await Promise.all([
    prisma.ledgerTransaction.findMany({ where: { groupId: B.groupId }, orderBy: { id: 'asc' } }),
    prisma.ledgerSettlement.findUnique({ where: { id: bIds.settlement } }),
    prisma.ledgerApproval.findUnique({ where: { id: bIds.approval } }),
  ]);
  return JSON.stringify({ txns, settlement, approval });
}

describe('K. user A1 cannot reach group B', () => {
  it('cannot read, modify, delete, correct, approve, pay or destroy B\'s records by id', async () => {
    const before = await bSnapshot();
    const t = A.a.token;
    const attempts = [
      request(app).get(`/api/transactions/${bIds.txn}`).set(authed(t)),
      request(app).patch(`/api/transactions/${bIds.txn}`).set(authed(t)).send({ amount: '1.00' }),
      request(app).delete(`/api/transactions/${bIds.txn}`).set(authed(t)),
      request(app).post(`/api/transactions/${bIds.closedTxn}/corrections`).set(authed(t)).set('Idempotency-Key', key()).send({ reason: 'hostile' }),
      request(app).get(`/api/settlement/history/${bIds.settlement}`).set(authed(t)),
      request(app).post(`/api/approvals/${bIds.approval}/approve`).set(authed(t)),
      request(app).post(`/api/approvals/${bIds.approval}/reject`).set(authed(t)),
      request(app).post(`/api/approvals/${bIds.approval}/cancel`).set(authed(t)),
      request(app).post('/api/approvals/mark-paid').set(authed(t)).send({ settlementId: bIds.settlement }),
      request(app).post('/api/approvals/unmark-paid').set(authed(t)).send({ settlementId: bIds.settlement, reason: 'hostile' }),
      request(app).post('/api/approvals/amend-settlement').set(authed(t)).set('Idempotency-Key', key())
        .send({ settlementId: bIds.settlement, type: 'expense', category: 'Labour', amount: '1.00', date: '2026-08-21' }),
      request(app).post(`/api/settlement/history/${bIds.settlement}/paid`).set(authed(t)),
      request(app).delete(`/api/deleted/${bIds.deleted}`).set(authed(t)),
    ];
    const results = await Promise.all(attempts);
    for (const res of results) {
      expect(res.status, `${res.req.method} ${res.req.path} -> ${res.status} ${JSON.stringify(res.body)}`).toBeGreaterThanOrEqual(400);
      expect([404, 409]).toContain(res.status);
      expect(JSON.stringify(res.body)).not.toContain('beta');
    }
    expect(await bSnapshot()).toBe(before);
  });

  it('cannot file an entry for B\'s partner, or into B\'s session or group, through forged body ids', async () => {
    const forgedOwner = await request(app).post('/api/transactions').set(authed(A.a.token)).set('Idempotency-Key', key())
      .send({ type: 'received', category: 'Sales', amount: '1.00', date: '2026-08-21', ownerId: B.a.userId });
    expect(forgedOwner.status).toBe(400);

    const forgedPlacement = await request(app).post('/api/transactions').set(authed(A.a.token)).set('Idempotency-Key', key())
      .send({ type: 'received', category: 'Sales', amount: '2.00', date: '2026-08-21', groupId: B.groupId, sessionId: bIds.session, createdById: B.a.userId });
    expect(forgedPlacement.status).toBe(201);
    const row = await prisma.ledgerTransaction.findUnique({ where: { id: forgedPlacement.body.transaction.id } });
    expect(row).toMatchObject({ groupId: A.groupId, createdById: A.a.userId, ownerId: A.a.userId });
    expect(row?.sessionId).not.toBe(bIds.session);
  });

  it('never returns B\'s data from any list, report, export or backup', async () => {
    const t = A.a.token;
    const reads = await Promise.all([
      request(app).get('/api/bootstrap').set(authed(t)),
      request(app).get('/api/transactions?scope=all').set(authed(t)),
      request(app).get('/api/transactions/overview').set(authed(t)),
      request(app).get('/api/deleted').set(authed(t)),
      request(app).get('/api/settlement/history').set(authed(t)),
      request(app).get('/api/settlement/preview').set(authed(t)),
      request(app).get('/api/approvals/pending').set(authed(t)),
      request(app).get('/api/reports?mode=yearly&period=2026').set(authed(t)),
      request(app).get('/api/export').set(authed(t)),
      request(app).get('/api/backup').set(authed(t)),
      request(app).get('/api/account/me').set(authed(t)),
    ]);
    const forbidden = [B.groupId, B.a.userId, B.b.userId, bIds.txn, bIds.closedTxn, bIds.settlement, bIds.approval, 'beta'];
    for (const res of reads) {
      expect(res.status, res.req.path).toBe(200);
      const body = JSON.stringify(res.body);
      for (const needle of forbidden) expect(body, `${res.req.path} leaked ${needle}`).not.toContain(needle);
    }
    const report = reads[7].body;
    expect(report.received).toBe(52); // A's own 50 + the forged-placement 2, nothing of B's 900 or 321
  });

  it('restores a hostile backup into the caller\'s own group only', async () => {
    const before = await bSnapshot();
    const hostile = {
      format: 'ledger-plus-backup',
      group: { id: B.groupId, code: B.code },
      transactions: [
        { id: bIds.txn, type: 'received', category: 'Sales', amount: '999.00', date: '2026-08-21', ownerId: B.a.userId, ownerName: 'Beta One', groupId: B.groupId, sessionId: bIds.session },
      ],
    };
    // Restore is off by default (audit H-4/H-5); enabled here to prove its tenant scoping holds.
    process.env.LEDGER_ENABLE_RESTORE = '1';
    try {
      const res = await request(app).post('/api/backup/restore').set(authed(A.a.token)).set('Idempotency-Key', key()).send(hostile);
      expect(res.status).toBe(200);
      expect(res.body.imported).toBe(1);
      expect(res.body.reassigned).toBe(1);
      const restored = await prisma.ledgerTransaction.findFirst({ where: { sourceId: bIds.txn, groupId: A.groupId } });
      expect(restored?.ownerId).toBe(A.a.userId);
      expect(await bSnapshot()).toBe(before);
    } finally {
      delete process.env.LEDGER_ENABLE_RESTORE;
    }
  });
});

describe('M. authorization inside one partnership', () => {
  it('A2 cannot change, delete or correct A1\'s own entries, and nobody can decide their own request', async () => {
    const own = await addEntryOk(A.a.token, { amount: '11.00' });
    expect((await request(app).patch(`/api/transactions/${own.id}`).set(authed(A.b.token)).send({ amount: '1.00' })).status).toBe(403);
    expect((await request(app).delete(`/api/transactions/${own.id}`).set(authed(A.b.token))).status).toBe(403);

    await backdateEntry(own.id);
    const req = await request(app).patch(`/api/transactions/${own.id}`).set(authed(A.a.token)).send({ amount: '12.00' });
    expect(req.status).toBe(202);
    expect((await request(app).post(`/api/approvals/${req.body.approvalId}/approve`).set(authed(A.a.token))).status).toBe(403);
    expect((await request(app).post(`/api/approvals/${req.body.approvalId}/cancel`).set(authed(A.b.token))).status).toBe(403);
    expect((await request(app).post(`/api/approvals/${req.body.approvalId}/reject`).set(authed(A.a.token))).status).toBe(403);
    expect((await request(app).post(`/api/approvals/${req.body.approvalId}/cancel`).set(authed(A.a.token))).status).toBe(200);
  });
});

describe('L. authentication', () => {
  it('rejects missing, junk, forged, expired and revoked tokens', async () => {
    expect((await request(app).get('/api/transactions')).status).toBe(401);
    expect((await request(app).get('/api/transactions').set(authed('junk'))).status).toBe(401);
    const expired = createSessionToken({ userId: A.a.userId, groupId: A.groupId }, -1000);
    expect((await request(app).get('/api/transactions').set(authed(expired))).status).toBe(401);
    // A correctly signed token with no Session row (never issued, or purged) is refused too.
    const unissued = createSessionToken({ userId: A.a.userId, groupId: A.groupId });
    expect((await request(app).get('/api/transactions').set(authed(unissued))).status).toBe(401);

    const login = await signIn(A.b);
    expect(login.status).toBe(200);
    expect((await request(app).get('/api/account/me').set(authed(login.body.token))).status).toBe(200);
    await request(app).post('/api/account/logout').set(authed(login.body.token));
    expect((await request(app).get('/api/account/me').set(authed(login.body.token))).status).toBe(401);
  });

  it('no longer accepts a bearer token from the query string on any route', async () => {
    expect((await request(app).get(`/api/transactions?token=${encodeURIComponent(A.a.token)}`)).status).toBe(401);
    expect((await request(app).get(`/api/events?token=${encodeURIComponent(A.a.token)}`)).status).toBe(401);
  });
});

describe('L. event stream (SSE) security', () => {
  async function ticketFor(token: string): Promise<string> {
    const res = await request(app).post('/api/events/ticket').set(authed(token));
    expect(res.status).toBe(200);
    expect(res.body.expiresInSeconds).toBe(60);
    return res.body.ticket;
  }

  async function open(ticket: string) {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events?ticket=${encodeURIComponent(ticket)}`, { signal: controller.signal });
    const chunks: string[] = [];
    if (res.ok && res.body) {
      void (async () => {
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            chunks.push(decoder.decode(value));
          }
        } catch {
          /* aborted */
        }
      })();
    }
    return { status: res.status, text: () => chunks.join(''), close: () => controller.abort() };
  }

  const settle = () => new Promise((r) => setTimeout(r, 400));

  it('delivers only the caller\'s own group\'s events', async () => {
    const stream = await open(await ticketFor(A.a.token));
    expect(stream.status).toBe(200);
    await settle();
    expect(stream.text()).toContain('event: connected');

    await addEntryOk(B.a.token, { amount: '1.00', notes: 'beta event' });
    await settle();
    expect(stream.text()).not.toContain('ledger-changed');

    await addEntryOk(A.b.token, { amount: '1.00' });
    await settle();
    expect(stream.text()).toContain('event: ledger-changed');
    stream.close();
  });

  it('refuses no ticket, a reused ticket, a session token, and a ticket from a logged-out session', async () => {
    expect((await open('')).status).toBe(401);
    expect((await open(A.a.token)).status).toBe(401);

    const ticket = await ticketFor(A.a.token);
    const first = await open(ticket);
    expect(first.status).toBe(200);
    first.close();
    expect((await open(ticket)).status).toBe(401);

    // A ticket is not a bearer credential anywhere else.
    expect((await request(app).get('/api/transactions').set(authed(ticket))).status).toBe(401);

    const login = await signIn(A.a);
    const orphan = await ticketFor(login.body.token);
    await request(app).post('/api/account/logout').set(authed(login.body.token));
    expect((await open(orphan)).status).toBe(401);
  });

  it('needs a real session to get a ticket at all', async () => {
    expect((await request(app).post('/api/events/ticket')).status).toBe(401);
  });
});

describe('Security headers and CORS', () => {
  it('sends no-referrer, a CSP without script wildcards, and a request id', async () => {
    const res = await request(app).get('/api/health');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('allows only listed origins in production', () => {
    const options = corsOptionsFor(true, ['https://localhost', 'https://ledger.trackmarg.in']);
    const decide = (origin: string | undefined) =>
      new Promise<boolean>((resolve) => (options.origin as (o: string | undefined, cb: (e: Error | null, ok?: boolean) => void) => void)(origin, (_e, ok) => resolve(Boolean(ok))));
    return Promise.all([
      expect(decide('https://ledger.trackmarg.in')).resolves.toBe(true),
      expect(decide('https://localhost')).resolves.toBe(true),
      expect(decide(undefined)).resolves.toBe(true),
      expect(decide('https://evil.example')).resolves.toBe(false),
      expect(decide('http://ledger.trackmarg.in')).resolves.toBe(false),
    ]);
  });
});
