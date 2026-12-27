import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useApp } from './AppContext';
import { ApiError, apiSend } from '../api/client';
import { discardOp, enqueue, listOps, newOperationId, requeueOp, type OutboxOp } from '../lib/outbox';
import { createAppSyncEngine, startSyncTriggers } from '../lib/offlineSync';
import { cacheClearForUser } from '../lib/offlineDb';
import {
  decimalToPaise,
  describeIndividualVerdict,
  individualVerdict,
  outstandingOf,
  paiseToDecimal,
  type IndividualEntryKind,
} from '../../backend/src/domain/ledgerDomain';
import type { TxnType } from '../lib/types';

/*
 * Offline-first saving for both kinds of ledger.
 *
 * Every new entry - online or not - is first written to the durable outbox and only then sent.
 * So an entry is never lost because the app closed mid-request, and "saved" in the UI always
 * means "safe on this device"; "synced" means "the server accepted it". The server's response is
 * the only source of confirmed figures.
 *
 * Deliberately NOT queued, and so online-only: edits, deletions, voids, corrections, archiving,
 * approvals and settlement actions. Each of those decides against the current shared or settled
 * state, which a device that has been offline cannot know.
 */

export const UNSYNCED: ReadonlyArray<OutboxOp['status']> = ['pending', 'syncing', 'retry_wait'];
export const NEEDS_REVIEW: ReadonlyArray<OutboxOp['status']> = ['failed', 'conflict'];

interface SyncState {
  ops: OutboxOp[];
  pendingCount: number;
  problemCount: number;
  syncing: boolean;
  online: boolean;
  /// Increments whenever individual-record data may have changed; screens refetch on it.
  individualVersion: number;
  syncNow: () => Promise<void>;
  retryOperation: (id: string) => Promise<void>;
  discardOperation: (id: string) => Promise<void>;
  queuePartnershipEntry: (input: { type: TxnType; category: string; amount: string; date: string; notes: string; ownerId: string; ownerName: string }) => Promise<OutboxOp>;
  createIndividualRecord: (input: { displayName: string; phone?: string; notes?: string }) => Promise<string>;
  /// `expectedSessionId` is the record's open session as this device last saw it. The server
  /// refuses the entry if that period has closed since, rather than re-filing it into the new
  /// one - see the partnership equivalent in queuePartnershipEntry.
  queueIndividualEntry: (
    personId: string,
    input: { kind: IndividualEntryKind; amount: string; date: string; notes?: string; category?: string },
    expectedSessionId?: string | null,
  ) => Promise<OutboxOp>;
  clearLocalCache: () => Promise<void>;
}

const SyncContext = createContext<SyncState | null>(null);

export function SyncProvider({ children }: { children: ReactNode }) {
  const { status, me, offline, refresh, individualEventCount } = useApp();
  const userId = me?.user.id ?? null;
  const userIdRef = useRef<string | null>(userId);
  userIdRef.current = userId;

  const [ops, setOps] = useState<OutboxOp[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [localVersion, setLocalVersion] = useState(0);

  const reloadOps = useCallback(async () => {
    const id = userIdRef.current;
    if (!id) {
      setOps([]);
      return;
    }
    try {
      setOps(await listOps(id));
    } catch {
      setOps([]);
    }
  }, []);

  const engine = useMemo(
    () =>
      createAppSyncEngine({
        getUserId: () => userIdRef.current,
        onChange: () => void reloadOps(),
        onSynced: (op) => {
          if (op.kind === 'partnership.entry.create') void refresh();
          else setLocalVersion((v) => v + 1);
        },
        // The server said the session is no longer valid: the app's own load handles signing out.
        // The queue is kept, and resumes when this user signs in again.
        onAuthRequired: () => void refresh(),
      }),
    [reloadOps, refresh],
  );

  const syncNow = useCallback(async () => {
    setSyncing(true);
    try {
      await engine.drain();
    } finally {
      setSyncing(false);
      await reloadOps();
    }
  }, [engine, reloadOps]);

  useEffect(() => {
    void reloadOps();
  }, [userId, reloadOps]);

  useEffect(() => {
    if (status !== 'ready' || !userId) return;
    return startSyncTriggers(engine);
  }, [status, userId, engine]);

  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);

  const savedOffline = () => offline || !navigator.onLine;

  /// When this browser cannot open IndexedDB at all (some private modes), saving must not simply
  /// break: send the operation directly, with the same idempotency identity, while online. Offline
  /// there is nowhere durable to keep it, so the user is told plainly instead of it being dropped.
  const sendWithoutStorage = async (op: { id: string; path: string; body: Record<string, unknown> }) => {
    if (savedOffline()) {
      throw new Error("This browser can't save offline. Reconnect to save this entry.");
    }
    const result = await apiSend(op.path, {
      method: 'POST',
      body: op.body,
      headers: { 'Idempotency-Key': `op-${op.id}`, 'X-Ledger-Operation-Id': op.id, 'X-Ledger-Source': 'online' },
    });
    if (result.status < 200 || result.status >= 300) {
      throw new ApiError(result.status, result.message ?? 'Could not save.', result.code);
    }
    if (op.path === '/transactions') void refresh();
    else setLocalVersion((v) => v + 1);
  };

  const enqueueOrSend = async (input: Parameters<typeof enqueue>[0]): Promise<OutboxOp> => {
    try {
      return await enqueue(input);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const id = input.id ?? newOperationId();
      await sendWithoutStorage({ id, path: input.path, body: input.body });
      const now = Date.now();
      return {
        ...input,
        id,
        seq: 0,
        idempotencyKey: `op-${id}`,
        dependsOn: input.dependsOn ?? null,
        status: 'synced',
        attempts: 1,
        nextAttemptAt: 0,
        lastError: null,
        lastErrorCode: null,
        createdAt: now,
        updatedAt: now,
      };
    }
  };

  const afterEnqueue = useCallback(async () => {
    await reloadOps();
    void engine.drain();
  }, [engine, reloadOps]);

  const queuePartnershipEntry = useCallback<SyncState['queuePartnershipEntry']>(
    async (input) => {
      if (!userId || !me) throw new Error('Sign in to save.');
      const id = newOperationId();
      const { ownerName, ...fields } = input;
      const op = await enqueueOrSend({
        id,
        userId,
        kind: 'partnership.entry.create',
        path: '/transactions',
        // The session this device believes is open. If it has been settled by the time this
        // reaches the server, the server refuses it as a conflict instead of re-filing it.
        body: { ...fields, expectedSessionId: me.session.id, clientTransactionId: id },
        display: { ...fields, ownerName, sessionSeq: me.session.seq },
        savedOffline: savedOffline(),
      });
      await afterEnqueue();
      return op;
    },
    [userId, me, offline, afterEnqueue],
  );

  const createIndividualRecord = useCallback<SyncState['createIndividualRecord']>(
    async (input) => {
      if (!userId) throw new Error('Sign in to save.');
      const personId = newOperationId();
      await enqueueOrSend({
        id: personId,
        userId,
        kind: 'individual.record.create',
        path: '/individual/records',
        body: { id: personId, displayName: input.displayName, phone: input.phone || undefined, notes: input.notes ?? '' },
        display: { displayName: input.displayName, phone: input.phone ?? null },
        savedOffline: savedOffline(),
      });
      await afterEnqueue();
      return personId;
    },
    [userId, offline, afterEnqueue],
  );

  const queueIndividualEntry = useCallback<SyncState['queueIndividualEntry']>(
    async (personId, input, expectedSessionId) => {
      if (!userId) throw new Error('Sign in to save.');
      const id = newOperationId();
      const current = await listOps(userId).catch(() => [] as OutboxOp[]);
      const createdHere = current.find((o) => o.kind === 'individual.record.create' && o.body.id === personId);
      const personStillQueued = createdHere && createdHere.status !== 'synced' ? createdHere : undefined;
      // Every entry names the session it was saved for, so a period settled in the meantime is
      // never silently re-filed into the next one - the server refuses an offline entry that does
      // not say. A record this device created itself, whose session it has never seen, says
      // 'initial': that matches only the record's first session, and only while it is still open.
      // A record known only from the server, whose session has not been loaded yet, cannot be
      // stamped honestly, so the save is refused rather than guessed.
      const sessionStamp = expectedSessionId || (createdHere ? 'initial' : null);
      if (!sessionStamp) {
        throw new Error('This record is still loading. Try again in a moment.');
      }
      const op = await enqueueOrSend({
        id,
        userId,
        kind: 'individual.entry.create',
        path: `/individual/records/${personId}/entries`,
        body: { id, ...input, expectedSessionId: sessionStamp },
        display: { personId, ...input },
        dependsOn: personStillQueued?.id ?? null,
        savedOffline: savedOffline(),
      });
      await afterEnqueue();
      return op;
    },
    [userId, offline, afterEnqueue],
  );

  const retryOperation = useCallback(async (id: string) => {
    await requeueOp(id);
    await syncNow();
  }, [syncNow]);

  const discardOperation = useCallback(async (id: string) => {
    await discardOp(id);
    await reloadOps();
  }, [reloadOps]);

  const clearLocalCache = useCallback(async () => {
    if (userIdRef.current) await cacheClearForUser(userIdRef.current);
  }, []);

  const value = useMemo<SyncState>(
    () => ({
      ops,
      pendingCount: ops.filter((o) => UNSYNCED.includes(o.status)).length,
      problemCount: ops.filter((o) => NEEDS_REVIEW.includes(o.status)).length,
      syncing: syncing || ops.some((o) => o.status === 'syncing'),
      online,
      individualVersion: localVersion + individualEventCount,
      syncNow,
      retryOperation,
      discardOperation,
      queuePartnershipEntry,
      createIndividualRecord,
      queueIndividualEntry,
      clearLocalCache,
    }),
    [ops, syncing, online, localVersion, individualEventCount, syncNow, retryOperation, discardOperation, queuePartnershipEntry, createIndividualRecord, queueIndividualEntry, clearLocalCache],
  );

  return <SyncContext.Provider value={value}>{children}</SyncContext.Provider>;
}

export function useSync(): SyncState {
  const context = useContext(SyncContext);
  if (!context) throw new Error('useSync must be used inside SyncProvider');
  return context;
}

// ── Provisional figures for an individual record ─────────────────────────

export interface ProvisionalView {
  /// Entries saved on this device that the server has not confirmed (including ones in review).
  pending: OutboxOp[];
  pendingEffectPaise: bigint;
  expectedOutstanding: string;
  expectedSummary: string;
}

/// Confirmed server outstanding + the effect of this device's unconfirmed entries, using the one
/// shared formula. Only pending/syncing/retrying entries count toward the expectation; entries in
/// review (failed/conflict) are shown but not assumed to happen.
export function provisionalFor(ops: OutboxOp[], personId: string, confirmedOutstanding: string | null, personName: string): ProvisionalView {
  const pending = ops.filter((o) => o.kind === 'individual.entry.create' && o.display.personId === personId && o.status !== 'synced');
  const counted = pending.filter((o) => UNSYNCED.includes(o.status));
  const pendingEffectPaise = outstandingOf(counted.map((o) => ({ kind: o.body.kind as IndividualEntryKind, amount: String(o.body.amount) })));
  const expected = (decimalToPaise(confirmedOutstanding ?? '0') ?? 0n) + pendingEffectPaise;
  return {
    pending,
    pendingEffectPaise,
    expectedOutstanding: paiseToDecimal(expected),
    expectedSummary: describeIndividualVerdict(individualVerdict(expected), personName),
  };
}
