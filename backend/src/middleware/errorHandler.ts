import crypto from 'node:crypto';
import type { ErrorRequestHandler, Request, RequestHandler } from 'express';
import { currentRequestId } from '../services/requestContext.js';
import { describeError, log } from '../services/logger.js';

/// Thrown by routes for any expected 4xx. Anything else reaching the handler below is a bug
/// and is reported as an opaque 500 with a correlation id.
export class HttpError extends Error {
  status: number;
  code?: string;
  /// Extra, deliberately public fields for the response body.
  extra?: Record<string, unknown>;
  constructor(status: number, message: string, code?: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json({ message: 'Route not found' });
};

/// Collects every string and code reachable in an error (Prisma wraps driver errors several
/// layers deep, and the shape differs between query kinds), so database guard markers are found
/// wherever they surface.
function errorStrings(err: unknown, depth = 0, out: string[] = [], seen = new Set<unknown>()): string[] {
  if (err === null || err === undefined || depth > 6 || seen.has(err)) return out;
  if (typeof err === 'string') {
    out.push(err);
    return out;
  }
  if (typeof err !== 'object') return out;
  seen.add(err);
  const record = err as Record<string, unknown>;
  for (const key of ['message', 'code', 'originalCode', 'originalMessage', 'kind']) {
    if (typeof record[key] === 'string') out.push(record[key] as string);
  }
  for (const key of ['meta', 'cause', 'driverAdapterError', 'error']) {
    if (record[key] !== undefined) errorStrings(record[key], depth + 1, out, seen);
  }
  return out;
}

const GUARDS: Array<{ marker: string; code: string; status: number; message: string; errCode: string }> = [
  { marker: 'LEDGER_SESSION_CLOSED', code: 'LP001', status: 423, errCode: 'SESSION_CLOSED',
    message: 'This session has been settled, so its entries can no longer change. Record a correction instead.' },
  { marker: 'LEDGER_IMMUTABLE_COLUMN', code: 'LP002', status: 409, errCode: 'IMMUTABLE_FIELD',
    message: 'That part of the record cannot be changed.' },
  { marker: 'LEDGER_INVALID_REFERENCE', code: 'LP003', status: 400, errCode: 'INVALID_REFERENCE',
    message: 'That refers to something outside this partnership.' },
  { marker: 'LEDGER_HISTORY_IMMUTABLE', code: 'LP004', status: 409, errCode: 'HISTORY_IMMUTABLE',
    message: 'Settled history cannot be deleted.' },
  { marker: 'LEDGER_SETTLEMENT_IMMUTABLE', code: 'LP005', status: 409, errCode: 'SETTLEMENT_IMMUTABLE',
    message: 'Settlement figures only change through an approved amendment.' },
  { marker: 'LEDGER_SETTLEMENT_PAID', code: 'LP006', status: 409, errCode: 'SETTLEMENT_PAID',
    message: 'This settlement is marked paid, so it cannot be amended.' },
  { marker: 'LEDGER_APPEND_ONLY', code: 'LP007', status: 409, errCode: 'APPEND_ONLY',
    message: 'Audit history cannot be changed.' },
  { marker: 'LEDGER_PERSON_ARCHIVED', code: 'LP008', status: 409, errCode: 'PERSON_ARCHIVED',
    message: 'This record is archived.' },
  { marker: 'LEDGER_WORKSPACE_NOT_JOINABLE', code: 'LP009', status: 409, errCode: 'WORKSPACE_NOT_JOINABLE',
    message: 'This account cannot be joined.' },
  { marker: 'LEDGER_MEMBER_LIMIT', code: 'LP010', status: 409, errCode: 'MEMBER_LIMIT',
    message: 'This partnership already has two partners.' },
  { marker: 'LEDGER_SETTLEMENT_MISMATCH', code: 'LP011', status: 409, errCode: 'SESSION_STALE',
    message: 'The entries changed while this was being saved. Check the figures and try again.' },
  { marker: 'LEDGER_OUTSTANDING_UNRESOLVED', code: 'LP012', status: 409, errCode: 'OUTSTANDING_UNRESOLVED',
    message: 'Settle or write off the outstanding amount before starting a new session.' },
  { marker: 'LEDGER_SESSION_SCOPE', code: 'LP013', status: 403, errCode: 'SESSION_NOT_ALLOWED',
    message: 'Sign in with your phone number and PIN to continue.' },
];

/// Translates a database-level refusal into the HTTP error a client should see. Routes check
/// the same rules first; this is what a request that loses a race - or a path that forgot a
/// check - gets instead of a 500.
export function mapDatabaseError(err: unknown): HttpError | null {
  if (err instanceof HttpError) return err;
  const strings = errorStrings(err);
  const joined = strings.join(' ');
  for (const guard of GUARDS) {
    if (joined.includes(guard.marker) || strings.includes(guard.code)) {
      return new HttpError(guard.status, guard.message, guard.errCode);
    }
  }
  if (strings.includes('40P01') || strings.includes('40001') || /deadlock detected|could not serialize/i.test(joined)) {
    return new HttpError(503, 'The ledger was busy - please try again.', 'RETRY');
  }
  // numeric_value_out_of_range: a total that no longer fits the Decimal(14,2) it is stored in.
  if (strings.includes('22003') || /numeric field overflow/i.test(joined)) {
    return new HttpError(422, 'That total is larger than the ledger can record.', 'AMOUNT_OUT_OF_RANGE');
  }
  if (strings.includes('P2028')) {
    return new HttpError(503, 'The ledger was busy - please try again.', 'RETRY');
  }
  // A unique index refused a write that raced another request past the application's own check
  // (for example the same offline operation arriving twice under different keys).
  if (strings.includes('P2002') || strings.includes('23505')) {
    return new HttpError(409, 'That was already recorded, or conflicts with a change made at the same moment.', 'DUPLICATE_OPERATION');
  }
  return null;
}

function isDbConnectionError(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  // Prisma's connection-level codes only. P2002 and friends mean the database answered
  // correctly and rejected the write, which is a 4xx situation, not an outage.
  return code === 'P1001' || code === 'P1002' || code === 'P1008' || code === 'P1017';
}

/// Errors raised by the body parser before any route ran. They are the client's fault, so they
/// are 4xx - and they carry the raw request body (`err.body`), so they must never be logged whole.
const BODY_ERRORS: Record<string, { status: number; code: string; message: string }> = {
  'entity.parse.failed': { status: 400, code: 'INVALID_JSON', message: 'The request body is not valid JSON.' },
  'entity.verify.failed': { status: 400, code: 'INVALID_BODY', message: 'The request body could not be read.' },
  'request.aborted': { status: 400, code: 'REQUEST_ABORTED', message: 'The request was interrupted.' },
  'request.size.invalid': { status: 400, code: 'INVALID_BODY', message: 'The request body could not be read.' },
  'entity.too.large': { status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'The request is too large.' },
  'charset.unsupported': { status: 415, code: 'UNSUPPORTED_CHARSET', message: 'Send the request as UTF-8.' },
  'encoding.unsupported': { status: 415, code: 'UNSUPPORTED_ENCODING', message: 'That content encoding is not supported.' },
};

export function mapBodyParserError(err: unknown): HttpError | null {
  const type = (err as { type?: unknown })?.type;
  if (typeof type !== 'string') return null;
  const known = BODY_ERRORS[type];
  if (known) return new HttpError(known.status, known.message, known.code);
  return null;
}

/// "POST /api/individual/records/:personId/entries" - the matched pattern rather than the concrete
/// URL, so ids and query strings stay out of the log.
function routeOf(req: Request): string {
  const pattern = req.route?.path;
  const path = typeof pattern === 'string' ? `${req.baseUrl}${pattern}` : req.baseUrl || req.path.split('/').slice(0, 3).join('/');
  return `${req.method} ${path}`;
}

export function errorHandler(): ErrorRequestHandler {
  return (err, req, res, _next) => {
    const requestId = currentRequestId();
    const actorId = req.auth?.user.id ?? null;

    const parserError = mapBodyParserError(err);
    if (parserError) {
      log.warn('request.rejected', { requestId, route: routeOf(req), status: parserError.status, errorCode: parserError.code, actorId });
      if (res.headersSent) { res.end(); return; }
      res.status(parserError.status).json({ message: parserError.message, code: parserError.code });
      return;
    }

    const mapped = mapDatabaseError(err);
    if (mapped) {
      // Expected refusals are not logged one by one, except the contention ones: a run of RETRY
      // responses is the only sign of lock pressure, so they are recorded.
      if (mapped.code === 'RETRY') {
        log.warn('request.retry', { requestId, route: routeOf(req), status: mapped.status, errorCode: mapped.code, actorId });
      }
      if (res.headersSent) { res.end(); return; }
      res.status(mapped.status).json({ ...(mapped.extra ?? {}), message: mapped.message, ...(mapped.code ? { code: mapped.code } : {}) });
      return;
    }

    const correlationId = requestId ?? crypto.randomBytes(6).toString('hex');

    if (isDbConnectionError(err)) {
      log.error('database.unavailable', { requestId: correlationId, route: routeOf(req), status: 503, actorId, ...describeError(err) });
      if (res.headersSent) { res.end(); return; }
      res.status(503).json({
        message: 'The database is temporarily unavailable - please try again in a few seconds.',
        code: 'DB_UNAVAILABLE',
        correlationId,
      });
      return;
    }

    // Detail stays server-side - redacted - and the client gets an id it can quote so the
    // incident can still be traced back to this log line.
    log.error('request.failed', { requestId: correlationId, route: routeOf(req), status: 500, actorId, ...describeError(err) });
    if (res.headersSent) { res.end(); return; }
    res.status(500).json({ message: 'Something went wrong on our end.', correlationId });
  };
}
