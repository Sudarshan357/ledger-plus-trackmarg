/*
 * Sends outbox operations to the server, one at a time, in the order they were saved.
 *
 * Properties, and how each is obtained:
 *   Serialized     one drain at a time in this page (repeated triggers coalesce into a rerun) and,
 *                  where the browser has the Web Locks API, one across all tabs of this origin.
 *   Idempotent     every send carries the operation's permanent idempotency key; a duplicate send
 *                  (two tabs without locks, a response lost after the server committed) is replayed
 *                  by the server, never applied twice.
 *   Resumable      state lives in IndexedDB; an operation interrupted mid-send is resent.
 *   Ordered        by save order; an entry for a person created offline waits for that person.
 *   Bounded        transient failures back off exponentially and stop after MAX_ATTEMPTS; refusals
 *                  on the merits stop immediately; being offline or signed out pauses the queue
 *                  without spending attempts.
 *
 * What it cannot promise: running while the app is closed. Browsers and Android only run this code
 * while the app is open; see docs/OFFLINE_SYNC.md for exactly when a sync is attempted.
 */
import {
  backoffMs,
  classify,
  listOps,
  MAX_ATTEMPTS,
  pruneSynced,
  recoverInterrupted,
  updateOp,
  type OutboxOp,
} from './outbox';

export interface SendResult {
  status: number;
  body: unknown;
  code?: string;
  message?: string;
}

/// uth is the credential the drain was bound to when it started (see getAuthKey). A transport
/// must send THAT, not whatever the device holds by the time the request goes out.
export type Transport = (op: OutboxOp, auth?: string | null) => Promise<SendResult>;

export interface DrainReport {
  sent: number;
  synced: number;
  stoppedBecause: 'done' | 'offline' | 'auth' | 'no-user';
  /// Earliest time a waiting retry becomes due, if any.
  nextWakeAt: number | null;
}

export interface SyncEngineOptions {
  getUserId: () => string | null;
  /// The credential operations are sent with (the bearer token). Read once when a drain starts and
  /// re-checked before every send: if the account on this device changes mid-drain - sign-out,
  /// another person signing in - the drain stops, so one account's queued operations are never
  /// sent under another's sign-in (audit M-7).
  getAuthKey?: () => string | null;
  transport: Transport;
  onChange?: () => void;
  onSynced?: (op: OutboxOp) => void;
  onAuthRequired?: () => void;
  now?: () => number;
  /// Serializes drains across tabs. Defaults to the Web Locks API when present.
  withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
}

export interface SyncEngine {
  drain: () => Promise<DrainReport>;
  isRunning: () => boolean;
}

function webLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (locks?.request) return locks.request('ledgerplus-outbox', () => fn()) as Promise<T>;
  return fn();
}

export function createSyncEngine(options: SyncEngineOptions): SyncEngine {
  const now = options.now ?? (() => Date.now());
  const withLock = options.withLock ?? webLock;
  const changed = () => options.onChange?.();

  let running: Promise<DrainReport> | null = null;
  let rerunRequested = false;

  async function drainOnce(userId: string, authKey: string | null): Promise<DrainReport> {
    const stillSameAccount = () =>
      options.getUserId() === userId && (!options.getAuthKey || options.getAuthKey() === authKey);
    // Inside the lock nothing else is sending, so anything still marked 'syncing' was interrupted.
    if ((await recoverInterrupted(userId)) > 0) changed();

    const ops = await listOps(userId);
    const byId = new Map(ops.map((op) => [op.id, op]));
    let sent = 0;
    let synced = 0;
    let nextWakeAt: number | null = null;
    const wakeAt = (at: number) => {
      nextWakeAt = nextWakeAt === null ? at : Math.min(nextWakeAt, at);
    };

    for (const queued of ops) {
      const op = byId.get(queued.id)!;
      if (op.status !== 'pending' && op.status !== 'retry_wait') continue;

      if (op.dependsOn) {
        const dependency = byId.get(op.dependsOn);
        if (dependency && (dependency.status === 'failed' || dependency.status === 'conflict')) {
          byId.set(op.id, (await updateOp(op.id, {
            status: 'failed',
            lastErrorCode: 'DEPENDENCY_FAILED',
            lastError: 'The record this entry belongs to could not be saved.',
          }))!);
          changed();
          continue;
        }
        // Not yet confirmed: wait. (A dependency no longer in the queue was synced and pruned.)
        if (dependency && dependency.status !== 'synced') continue;
      }

      if (op.status === 'retry_wait' && op.nextAttemptAt > now()) {
        wakeAt(op.nextAttemptAt);
        continue;
      }

      // Checked immediately before each send - not once per drain - because a drain can span many
      // sends, and the account can change between any two of them.
      if (!stillSameAccount()) {
        await pruneSynced(userId, now());
        return { sent, synced, stoppedBecause: 'no-user', nextWakeAt };
      }

      const attempts = op.attempts + 1;
      await updateOp(op.id, { status: 'syncing', attempts });
      changed();

      let result: SendResult;
      try {
        result = await options.transport({ ...op, attempts }, authKey);
      } catch {
        result = { status: 0, body: null };
      }
      sent += 1;

      const outcome = classify(result.status, result.code);
      if (outcome === 'offline') {
        // Not the server's fault and not a real attempt: pause the whole queue.
        await updateOp(op.id, { status: 'pending', attempts: op.attempts, savedOffline: true });
        changed();
        return { sent, synced, stoppedBecause: 'offline', nextWakeAt };
      }
      if (outcome === 'auth') {
        await updateOp(op.id, { status: 'pending', attempts: op.attempts });
        changed();
        options.onAuthRequired?.();
        return { sent, synced, stoppedBecause: 'auth', nextWakeAt };
      }

      let updated: OutboxOp | null;
      if (outcome === 'synced') {
        updated = await updateOp(op.id, { status: 'synced', result: result.body, lastError: null, lastErrorCode: null });
        synced += 1;
      } else if (outcome === 'retry') {
        if (attempts >= MAX_ATTEMPTS) {
          updated = await updateOp(op.id, {
            status: 'failed',
            lastErrorCode: 'TOO_MANY_ATTEMPTS',
            lastError: 'The server kept failing to accept this. Tap to try again.',
          });
        } else {
          const at = now() + backoffMs(attempts);
          updated = await updateOp(op.id, {
            status: 'retry_wait',
            nextAttemptAt: at,
            lastErrorCode: result.code ?? `HTTP_${result.status}`,
            lastError: result.message ?? 'Temporarily unavailable; will retry.',
          });
          wakeAt(at);
        }
      } else {
        updated = await updateOp(op.id, {
          status: outcome,
          lastErrorCode: result.code ?? `HTTP_${result.status}`,
          lastError: result.message ?? 'The server could not accept this.',
        });
      }
      byId.set(op.id, updated!);
      changed();
      if (outcome === 'synced') options.onSynced?.(updated!);
    }

    await pruneSynced(userId, now());
    return { sent, synced, stoppedBecause: 'done', nextWakeAt };
  }

  async function drain(): Promise<DrainReport> {
    if (running) {
      // A trigger while draining (reconnect firing twice, a new save): run again afterwards
      // rather than start a second concurrent drain.
      rerunRequested = true;
      return running;
    }
    running = (async () => {
      let report: DrainReport;
      do {
        rerunRequested = false;
        const userId = options.getUserId();
        if (!userId) return { sent: 0, synced: 0, stoppedBecause: 'no-user' as const, nextWakeAt: null };
        const authKey = options.getAuthKey?.() ?? null;
        report = await withLock(() => drainOnce(userId, authKey));
      } while (rerunRequested && report.stoppedBecause === 'done');
      return report;
    })().finally(() => {
      running = null;
    });
    return running;
  }

  return { drain, isRunning: () => running !== null };
}
