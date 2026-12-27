// Structured, redacted server logging.
//
// The one rule: nothing a client sent is ever written out as-is. Request bodies, headers, tokens,
// PINs and the raw error objects that can carry them (body-parser attaches the unparsed body to
// its errors; Prisma embeds query arguments in validation messages) never reach a log line. What
// is logged is a fixed set of fields, each either server-generated or scrubbed below.
//
// One JSON object per line, so a log shipper can index it without a parser.

type Level = 'info' | 'warn' | 'error';

export interface LogFields {
  requestId?: string | null;
  route?: string;
  status?: number;
  actorId?: string | null;
  errorName?: string;
  errorCode?: string;
  message?: string;
  [key: string]: unknown;
}

/// Any run of 4+ digits could be a PIN, a phone number or an amount. Long opaque tokens (JWT-like
/// or hex/base64 runs) could be credentials. Both are masked wherever free text is logged.
const DIGITS = /\d{4,}/g;
const TOKENISH = /[A-Za-z0-9_\-+/=.]{32,}/g;

export function scrub(text: string, max = 300): string {
  return text.replace(TOKENISH, '[redacted]').replace(DIGITS, '[n]').slice(0, max);
}

/// Stack frames only - the first line of a stack repeats the message, which may carry values.
function frames(err: unknown): string | undefined {
  const stack = (err as { stack?: unknown })?.stack;
  if (typeof stack !== 'string') return undefined;
  return stack
    .split('\n')
    .filter((line) => line.trimStart().startsWith('at '))
    .slice(0, 8)
    .map((line) => line.trim())
    .join(' | ');
}

/// The parts of an unknown error that are safe to log: its class, its code, a scrubbed message and
/// its stack frames. Never its own enumerable properties (`body`, `meta`, `cause`...).
export function describeError(err: unknown): { errorName: string; errorCode?: string; message: string; stack?: string } {
  if (err instanceof Error || (typeof err === 'object' && err !== null)) {
    const record = err as { name?: unknown; code?: unknown; type?: unknown; message?: unknown };
    const code = typeof record.code === 'string' ? record.code : typeof record.type === 'string' ? record.type : undefined;
    return {
      errorName: typeof record.name === 'string' ? record.name : 'Error',
      // Error codes (P2003, 23505, LP001, entity.parse.failed) are fixed identifiers, not data -
      // kept whole, but capped and stripped to a safe alphabet.
      ...(code ? { errorCode: code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64) } : {}),
      message: typeof record.message === 'string' ? scrub(record.message) : '',
      stack: frames(err),
    };
  }
  return { errorName: typeof err, message: '' };
}

function emit(level: Level, event: string, fields: LogFields): void {
  const line = JSON.stringify({ level, event, time: new Date().toISOString(), ...fields });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export const log = {
  info: (event: string, fields: LogFields = {}) => emit('info', event, fields),
  warn: (event: string, fields: LogFields = {}) => emit('warn', event, fields),
  error: (event: string, fields: LogFields = {}) => emit('error', event, fields),
};
