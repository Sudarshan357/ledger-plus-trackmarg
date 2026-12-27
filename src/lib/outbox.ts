/*
 * The offline outbox: financial operations saved on this device, waiting to reach the server.
 *
 * An operation is the MUTATION, never a snapshot or a balance: "record expense ₹500 for Rahul".
 * The server applies it with its own rules and returns the authoritative result.
 *
 * Identity: each operation gets a random id when the user saves it. That id is the Idempotency-Key
 * (`op-<id>`), the operation id header, and the id of the record/entry it creates. It is written
 * once and never regenerated - not on retry, restart, reconnect or reboot - so however many times
 * the operation is sent, the server recognises one logical operation.
 *
 * States:
 *   pending     saved, not yet sent (or sending was interrupted - safe to resend)
 *   syncing     a send is in flight
 *   retry_wait  a temporary failure; will be retried after nextAttemptAt
 *   synced      the server confirmed it
 *   failed      the server refused it for a reason retrying cannot fix (the user must review)
 *   conflict    the server's state moved on (for example the session was settled); needs review
 */
import { idb, seal, STORES, unseal, withStore, type Sealed } from './offlineDb';

export type OutboxStatus = 'pending' | 'syncing' | 'retry_wait' | 'synced' | 'failed' | 'conflict';

export type OutboxKind = 'individual.record.create' | 'individual.entry.create' | 'partnership.entry.create';

export interface OutboxPayload {
  path: string;
  body: Record<string, unknown>;
  /// What the UI needs to show the operation before it syncs.
  display: Record<string, unknown>;
  /// The server's response once synced.
  result?: unknown;
}

export interface OutboxOp extends OutboxPayload {
  id: string;
  userId: string;
  seq: number;
  kind: OutboxKind;
  idempotencyKey: string;
  /// An operation that must be confirmed first (an entry for a person created offline).
  dependsOn: string | null;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  lastErrorCode: string | null;
  /// Device clock; informational only, sent as X-Client-Created-At.
  createdAt: number;
  updatedAt: number;
  /// True if the device was offline, or the first send failed at the network, when it was saved.
  savedOffline: boolean;
}

/// What is stored: routing and state in the clear, every financial detail sealed.
interface StoredOp extends Omit<OutboxOp, keyof OutboxPayload> {
  sealed: Sealed;
}

export const MAX_ATTEMPTS = 10;
/// Synced operations are kept briefly so the UI can show "Synced", then pruned.
export const SYNCED_RETENTION_MS = 10 * 60 * 1000;

export function newOperationId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
}

async function toStored(op: OutboxOp): Promise<StoredOp> {
  const { path, body, display, result, ...rest } = op;
  return { ...rest, sealed: await seal({ path, body, display, result }) };
}

/// A row that cannot be opened - corrupted, tampered with, or sealed under a key this device no
/// longer has - is reported as its own failed operation, never sent, and never allowed to hide the
/// others. It used to make the whole list throw, and the app then showed "Everything is synced"
/// with operations still waiting (audit F6).
async function fromStored(row: StoredOp): Promise<OutboxOp> {
  const { sealed, ...rest } = row;
  try {
    return { ...rest, ...(await unseal<OutboxPayload>(sealed)) };
  } catch {
    return {
      ...rest,
      path: '',
      body: {},
      display: {},
      status: 'failed',
      lastErrorCode: 'UNREADABLE',
      lastError: 'This saved item could not be read on this device, so it was not sent.',
    };
  }
}

export async function enqueue(input: {
  id?: string;
  userId: string;
  kind: OutboxKind;
  path: string;
  body: Record<string, unknown>;
  display: Record<string, unknown>;
  dependsOn?: string | null;
  savedOffline: boolean;
}): Promise<OutboxOp> {
  const id = input.id ?? newOperationId();
  const now = Date.now();
  const existing = await listOps(input.userId);
  const op: OutboxOp = {
    id,
    userId: input.userId,
    seq: existing.reduce((max, o) => Math.max(max, o.seq), 0) + 1,
    kind: input.kind,
    path: input.path,
    body: input.body,
    display: input.display,
    idempotencyKey: `op-${id}`,
    dependsOn: input.dependsOn ?? null,
    status: 'pending',
    attempts: 0,
    nextAttemptAt: 0,
    lastError: null,
    lastErrorCode: null,
    createdAt: now,
    updatedAt: now,
    savedOffline: input.savedOffline,
  };
  const stored = await toStored(op);
  // Resolves only after the IndexedDB transaction commits: once this returns the operation
  // survives a crash, a kill or a reboot.
  await withStore(STORES.outbox, 'readwrite', (s) => idb.put(s, stored));
  return op;
}

export async function listOps(userId: string): Promise<OutboxOp[]> {
  const rows = await withStore(STORES.outbox, 'readonly', (s) => idb.byIndex<StoredOp>(s, 'byUser', userId));
  const ops = await Promise.all(rows.map(fromStored));
  return ops.sort((a, b) => a.seq - b.seq);
}

export async function getOp(id: string): Promise<OutboxOp | null> {
  const row = await withStore(STORES.outbox, 'readonly', (s) => idb.get<StoredOp>(s, id));
  return row ? fromStored(row) : null;
}

/// State changes only. The identity fields (id, idempotency key, path, body) cannot be patched.
export async function updateOp(
  id: string,
  patch: Partial<Pick<OutboxOp, 'status' | 'attempts' | 'nextAttemptAt' | 'lastError' | 'lastErrorCode' | 'result' | 'savedOffline'>>,
): Promise<OutboxOp | null> {
  const current = await getOp(id);
  if (!current) return null;
  const next: OutboxOp = { ...current, ...patch, updatedAt: Date.now() };
  const stored = await toStored(next);
  await withStore(STORES.outbox, 'readwrite', (s) => idb.put(s, stored));
  return next;
}

/// After a crash or kill mid-send, an operation can be left 'syncing'. It is safe to send again:
/// the server deduplicates by its idempotency key.
export async function recoverInterrupted(userId: string): Promise<number> {
  let recovered = 0;
  for (const op of await listOps(userId)) {
    if (op.status === 'syncing') {
      await updateOp(op.id, { status: 'pending' });
      recovered += 1;
    }
  }
  return recovered;
}

/// Removes an operation the user chose to discard (failed or in conflict). A pending operation
/// cannot be discarded this way: it may already have reached the server.
export async function discardOp(id: string): Promise<boolean> {
  const op = await getOp(id);
  if (!op || (op.status !== 'failed' && op.status !== 'conflict')) return false;
  await withStore(STORES.outbox, 'readwrite', (s) => idb.del(s, id));
  return true;
}

/// Puts a failed or conflicted operation back in the queue with the SAME identity, for a manual
/// retry after the cause was fixed (for example unarchiving a record).
export async function requeueOp(id: string): Promise<OutboxOp | null> {
  const op = await getOp(id);
  if (!op || (op.status !== 'failed' && op.status !== 'conflict')) return op;
  return updateOp(id, { status: 'pending', attempts: 0, nextAttemptAt: 0, lastError: null, lastErrorCode: null });
}

export async function pruneSynced(userId: string, now = Date.now()): Promise<void> {
  for (const op of await listOps(userId)) {
    if (op.status === 'synced' && now - op.updatedAt > SYNCED_RETENTION_MS) {
      await withStore(STORES.outbox, 'readwrite', (s) => idb.del(s, op.id));
    }
  }
}

// ── Classification of a send attempt ──────────────────────────────────────

export type Outcome = 'synced' | 'offline' | 'auth' | 'retry' | 'failed' | 'conflict';

/// Maps an HTTP result to what the queue should do. Only transient conditions are retried;
/// anything the server refused on the merits stops, so it never loops forever.
export function classify(status: number, code?: string): Outcome {
  if (status >= 200 && status < 300) return 'synced';
  if (status === 0) return 'offline';
  if (status === 401) return 'auth';
  if (status === 408 || status === 429 || status >= 500) return 'retry';
  if (status === 423 && code === 'ACCOUNT_FROZEN') return 'retry';
  // The same operation is being committed right now (another tab, or the send whose response was
  // lost). It is not a conflict - discarding it here and re-entering it is how a duplicate would be
  // made. Retry, and the replay returns the committed result.
  if (code === 'IDEMPOTENCY_IN_PROGRESS') return 'retry';
  if (
    code === 'SESSION_CHANGED' ||
    code === 'SESSION_CLOSED' ||
    code === 'PERSON_ARCHIVED' ||
    code === 'DUPLICATE_OPERATION' ||
    code === 'IDEMPOTENCY_KEY_REUSED' ||
    status === 409 ||
    status === 422 ||
    status === 423
  ) {
    return 'conflict';
  }
  return 'failed';
}

/// Exponential backoff with jitter: 2s, 4s, 8s ... capped at 5 minutes.
export function backoffMs(attempts: number, random = Math.random): number {
  const base = Math.min(5 * 60 * 1000, 2000 * 2 ** Math.max(0, attempts - 1));
  return Math.round(base * (0.8 + random() * 0.4));
}
