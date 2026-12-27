import { Router } from 'express';
import { authRouter } from './auth.routes.js';
import { supportRouter } from './support.routes.js';
import { accountRouter } from './account.routes.js';
import { bootstrapRouter } from './bootstrap.routes.js';
import { transactionsRouter } from './transactions.routes.js';
import { deletedRouter } from './deleted.routes.js';
import { settlementRouter } from './settlement.routes.js';
import { approvalsRouter } from './approvals.routes.js';
import { reportsRouter } from './reports.routes.js';
import { exportRouter } from './export.routes.js';
import { backupRouter } from './backup.routes.js';
import { individualRouter } from './individual.routes.js';
import { invitesRouter } from './invites.routes.js';
import { eventsStream, issueEventsTicket } from './events.routes.js';
import {
  auditImpersonation,
  blockIfFrozen,
  blockReadOnlyWrites,
  requireAuth,
  requirePartnership,
  requireRecentAuth,
} from '../middleware/auth.js';
import { notFound } from '../middleware/errorHandler.js';
import { config } from '../env.js';
import { getAppVersion } from '../services/appVersion.js';

export const apiRouter = Router();

// Nothing under /api may ever be cached. Behind a CDN a cached /api/bootstrap would show a
// partner yesterday's balances with no way to tell it was stale.
apiRouter.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  next();
});

/// Liveness. Deliberately touches NOTHING - no database, no GitHub, no disk - because Render polls
/// it as the health check and an uptime monitor polls it to keep a free instance awake.
apiRouter.get('/health', (_req, res) => {
  res.json({
    ok: true,
    status: 'ok',
    app: 'ledger-plus',
    timestamp: new Date().toISOString(),
    uptime: Math.round(process.uptime()),
    build: config.build.buildId,
  });
});

// Public: a client must be able to discover it is out of date while signed out, locked or frozen.
apiRouter.get('/version', async (_req, res) => {
  const release = await getAppVersion();
  res.json({
    buildId: config.build.buildId,
    buildTime: config.build.buildTime,
    branch: config.build.branch,
    minClientBuildTime: config.minClientBuildTime,
    release,
  });
});

apiRouter.get('/app-version', async (_req, res) => {
  const release = await getAppVersion();
  if (!release) return res.status(503).json({ error: 'not_configured' });
  res.json(release);
});

// Register and login are the only partner routes reachable without a session.
apiRouter.use('/auth', authRouter);

// Cross-tenant and separately authenticated (password + TOTP). 404s entirely unless configured.
apiRouter.use('/support', supportRouter);

// The event stream authenticates with a short-lived single-use ticket, never the session token.
apiRouter.get('/events', eventsStream);

// Everything below requires a valid Ledger+ token AND a Ledger+ membership. Mounting the gate
// once, here, is what makes it impossible to add a route that forgets it.
apiRouter.use(requireAuth());

// Every impersonated request is logged, and private records are refused to it.
apiRouter.use(auditImpersonation());

// A support-impersonation session can look but not write, everywhere below.
apiRouter.use(blockReadOnlyWrites());

// Reachable even while the partnership is frozen: the ticket is how a frozen client hears it has
// been released; /account is how the device unlocks and signs out.
apiRouter.post('/events/ticket', issueEventsTicket);
apiRouter.use('/account', accountRouter);
apiRouter.use(blockIfFrozen());

// Both products.
apiRouter.use('/bootstrap', bootstrapRouter);
// Private records about external people, scoped to the authenticated user (not the group). Their
// bulk export needs the same recent PIN check as the partnership's.
apiRouter.use('/individual/export', requireRecentAuth(30 * 60 * 1000));
apiRouter.use('/individual', individualRouter);

// The partnership product. Enforced here, on the server, by the workspace type - an individual
// account gets a 403 from every one of these however it asks.
const partnershipOnly = requirePartnership();
apiRouter.use('/transactions', partnershipOnly, transactionsRouter);
apiRouter.use('/deleted', partnershipOnly, deletedRouter);
apiRouter.use('/settlement', partnershipOnly, settlementRouter);
apiRouter.use('/approvals', partnershipOnly, approvalsRouter);
apiRouter.use('/reports', partnershipOnly, reportsRouter);
// The books in bulk: the PIN entered within the last half hour (signing in or unlocking counts).
const recentlyConfirmed = requireRecentAuth(30 * 60 * 1000);
apiRouter.use('/export', partnershipOnly, recentlyConfirmed, exportRouter);
apiRouter.use('/backup', partnershipOnly, recentlyConfirmed, backupRouter);
apiRouter.use('/invites', partnershipOnly, invitesRouter);

apiRouter.use(notFound);
