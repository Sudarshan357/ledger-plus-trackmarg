import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  api,
  ApiError,
  CLIENT_ID,
  eventsUrl,
  getToken,
  setReauthHandler,
  setToken,
  takeUnlockGrant,
} from '../api/client';
import {
  clearOfflineData,
  loadSnapshot,
  onConnectivityChange,
  savePinVerifier,
  saveSnapshot,
  tryOfflineUnlock,
} from '../lib/offline';
import type { Me, Overview, PendingApproval, Transaction, TxnType } from '../lib/types';
import { cacheClearForUser } from '../lib/offlineDb';

/// What GET /bootstrap returns: everything the app renders, in one request.
interface Bootstrap extends Me {
  overview: Overview;
  transactions: Transaction[];
  pendingApproval: PendingApproval | null;
}

/// Signing up: the account's details and the PIN it will sign in with.
export interface RegisterInput {
  mode: 'create' | 'join';
  ledgerMode: 'individual' | 'partnership';
  name: string;
  phone: string;
  inviteToken?: string;
  businessName?: string;
  pin: string;
  confirmPin: string;
}

/// Signing in: phone number and PIN. When they open more than one account the server answers
/// GROUP_CODE_REQUIRED with the accounts, and the sign-in is sent again naming one (`accountId`).
export interface SignInInput {
  phone: string;
  pin: string;
  accountId?: string;
}

/// What every sign-in returns.
interface SignedIn {
  token: string;
}

interface NewTransaction {
  type: TxnType;
  category: string;
  /// Canonical decimal string, e.g. "1250.50". Never a JS number: see api/client.ts.
  amount: string;
  date: string;
  notes: string;
  /// Whose entry it is. The server validates this is a partner in the group; who actually
  /// recorded it always comes from the session, never from here.
  ownerId: string;
}

interface TransactionEdit {
  type: TxnType;
  category: string;
  amount: string;
  date: string;
  notes: string;
}

interface AppState {
  /// 'booting' until we know whether there is a usable session.
  status: 'booting' | 'signed-out' | 'locked' | 'ready' | 'frozen';
  me: Me | null;
  overview: Overview | null;
  transactions: Transaction[];
  /// A change one partner has asked the other to agree to, if any.
  pendingApproval: PendingApproval | null;
  loading: boolean;
  error: string | null;
  /// Showing cached figures because the server could not be reached. Read-only.
  offline: boolean;
  /// When the cached figures were last read from the server. Null when they are live.
  lastSyncedAt: number | null;
  /// Counts 'individual-changed' events from this user's own live stream.
  individualEventCount: number;

  register: (input: RegisterInput) => Promise<void>;
  /// Phone number + PIN.
  signIn: (input: SignInInput) => Promise<void>;
  unlock: (pin: string) => Promise<void>;
  lock: () => void;
  logout: () => Promise<void>;

  refresh: () => Promise<void>;
  /// Re-checks whether support has lifted a freeze. Safe to call repeatedly.
  retryFrozen: () => Promise<void>;
  /// `idempotencyKey` identifies this one save: retrying the same save must reuse it.
  addTransaction: (input: NewTransaction, idempotencyKey: string) => Promise<void>;
  /// Resolves to `applied: false` when the entry is more than 10 minutes old and there is a
  /// partner to ask - the change is then a pending approval, not yet written to the entry.
  updateTransaction: (id: string, input: TransactionEdit, idempotencyKey: string) => Promise<{ applied: boolean }>;
  /// Same rule as editing: an old entry's deletion becomes a request to the other partner.
  deleteTransaction: (id: string, idempotencyKey: string) => Promise<{ applied: boolean }>;
}

/// How long to wait for the SSE `connected` handshake before deciding the stream is being
/// buffered by something in between.
const SSE_HANDSHAKE_TIMEOUT_MS = 6000;

/// Poll cadence once SSE has been ruled out.
const POLL_INTERVAL_MS = 10000;

/// Consecutive stream failures tolerated before settling on polling.
const SSE_MAX_RECONNECTS = 5;

const AppContext = createContext<AppState | null>(null);

/// Everything this device holds about the account that was signed in: the session snapshot and PIN
/// verifier, and the cached views of its private records (people, phone numbers, entries), which
/// used to outlive sign-out (audit F8). The outbox is kept on purpose - it belongs to that account,
/// syncs when the same person signs back in, and is never sent under anyone else's sign-in
/// (see SyncEngineOptions.getAuthKey).
function forgetDevice(): void {
  const previous = loadSnapshot<{ user: { id: string } }>()?.data.user.id;
  if (previous) void cacheClearForUser(previous);
  clearOfflineData();
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AppState['status']>('booting');
  const [me, setMe] = useState<Me | null>(null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [individualEventCount, setIndividualEventCount] = useState(0);

  // Guards against a slow response from a previous session landing after a newer one.
  const requestSeq = useRef(0);

  const loadAll = useCallback(async (silent = false): Promise<boolean> => {
    const seq = ++requestSeq.current;
    if (!silent) setLoading(true);
    try {
      const data = await api<Bootstrap>('/bootstrap');
      if (seq !== requestSeq.current) return false;
      setMe({
        user: data.user,
        group: data.group,
        role: data.role,
        // Which product this account is. Comes from the server on every refresh, so it cannot
        // drift from what the account actually is.
        mode: data.mode,
        partners: data.partners,
        session: data.session,
      });
      setOverview(data.overview);
      setTransactions(data.transactions);
      setPendingApproval(data.pendingApproval);
      setError(null);
      setOffline(false);
      setLastSyncedAt(null);
      saveSnapshot(data.user.id, data);
      return true;
    } catch (err) {
      if (seq !== requestSeq.current) return false;
      if (err instanceof ApiError && err.status === 401) {
        setToken(null);
        // The session is gone, so the cache behind it must go too.
        forgetDevice();
        setStatus('signed-out');
        return false;
      }
      // status 0 is a network-level failure. If there are cached figures, show them, labelled.
      if (err instanceof ApiError && err.status === 0) {
        const snap = loadSnapshot<Bootstrap>();
        if (snap) {
          const data = snap.data;
          setMe({
            user: data.user,
            group: data.group,
            role: data.role,
            mode: data.mode,
            partners: data.partners,
            session: data.session,
          });
          setOverview(data.overview);
          setTransactions(data.transactions);
          setPendingApproval(data.pendingApproval);
          setOffline(true);
          setLastSyncedAt(snap.at);
          setError(null);
          return true;
        }
      }
      if (err instanceof ApiError && err.code === 'ACCOUNT_FROZEN') {
        setMe(null);
        setOverview(null);
        setTransactions([]);
        setPendingApproval(null);
        setStatus('frozen');
        return false;
      }
      setError(err instanceof Error ? err.message : 'Something went wrong.');
      return false;
    } finally {
      if (seq === requestSeq.current && !silent) setLoading(false);
    }
  }, []);

  // On every launch a stored token means "locked", never "straight in". The single exception is
  // the support console's one-shot grant (whose session is read-only on the server anyway).
  useEffect(() => {
    if (!getToken()) {
      setStatus('signed-out');
      return;
    }
    if (takeUnlockGrant()) {
      void loadAll().then((ok) => {
        if (ok) setStatus('ready');
      });
      return;
    }
    setStatus('locked');
  }, [loadAll]);

  // Live sync, with a fallback.
  //
  // The stream is opened with a short-lived, single-use ticket. EventSource's own automatic
  // reconnect would reuse a spent ticket, so on any error the stream is closed and reopened here
  // with a fresh one, backing off; after repeated failures - or if the `connected` handshake never
  // arrives because something is buffering the stream - it falls back to polling.
  useEffect(() => {
    if (status !== 'ready') return;

    let cancelled = false;
    let source: EventSource | null = null;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let handshake: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;

    const onChange = (event: MessageEvent) => {
      try {
        if ((JSON.parse(event.data) as { actor?: string }).actor === CLIENT_ID) return;
      } catch {
        /* malformed payload - fall through and refresh anyway */
      }
      void loadAll(true);
    };

    const startPolling = () => {
      if (pollTimer || cancelled) return;
      source?.close();
      pollTimer = setInterval(() => {
        if (document.visibilityState === 'visible') void loadAll(true);
      }, POLL_INTERVAL_MS);
    };

    const scheduleReconnect = () => {
      if (cancelled || pollTimer) return;
      failures += 1;
      if (failures > SSE_MAX_RECONNECTS) {
        startPolling();
        return;
      }
      retryTimer = setTimeout(() => void connect(), Math.min(30_000, 1000 * 2 ** failures));
    };

    const connect = async () => {
      if (cancelled) return;
      let url: string | null;
      try {
        url = await eventsUrl();
      } catch (err) {
        // A dead session is loadAll's business (it signs out); anything else is worth retrying.
        if (err instanceof ApiError && err.status === 401) {
          void loadAll(true);
          return;
        }
        scheduleReconnect();
        return;
      }
      if (!url || cancelled) return;

      const stream = new EventSource(url);
      source = stream;
      handshake = setTimeout(startPolling, SSE_HANDSHAKE_TIMEOUT_MS);

      stream.addEventListener('connected', () => {
        clearTimeout(handshake);
        failures = 0;
      });
      stream.addEventListener('account-frozen', () => setStatus('frozen'));
      stream.addEventListener('account-unfrozen', () => void loadAll(true));
      stream.addEventListener('ledger-changed', onChange);
      stream.addEventListener('session-changed', onChange);
      stream.addEventListener('partner-joined', onChange);
      stream.addEventListener('individual-changed', () => setIndividualEventCount((n) => n + 1));
      // The server ends the stream when the session behind it is revoked.
      stream.addEventListener('session-ended', () => void loadAll(true));
      stream.onerror = () => {
        stream.close();
        clearTimeout(handshake);
        // A partner's change may have been missed while disconnected.
        void loadAll(true);
        scheduleReconnect();
      };
    };

    void connect();

    return () => {
      cancelled = true;
      clearTimeout(handshake);
      clearTimeout(retryTimer);
      if (pollTimer) clearInterval(pollTimer);
      source?.close();
    };
  }, [status, loadAll]);

  // A phone that was backgrounded may have missed events entirely. Re-sync on resume.
  useEffect(() => {
    if (status !== 'ready') return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') void loadAll(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [status, loadAll]);

  useEffect(() => {
    if (!offline || status !== 'ready') return;
    return onConnectivityChange(() => void loadAll(true));
  }, [offline, status, loadAll]);

  /// Every way of signing in ends here: this device forgets whoever was on it, keeps the new
  /// session, and opens the app.
  const accept = useCallback(
    async (res: SignedIn, pin: string) => {
      forgetDevice();
      setToken(res.token);
      void savePinVerifier(pin);
      if (await loadAll()) setStatus('ready');
    },
    [loadAll],
  );

  const register = useCallback(
    async (input: RegisterInput) => {
      await accept(await api<SignedIn>('/auth/register', { method: 'POST', body: input }), input.pin);
    },
    [accept],
  );

  const signIn = useCallback(
    async (input: SignInInput) => {
      await accept(await api<SignedIn>('/auth/login', { method: 'POST', body: input }), input.pin);
    },
    [accept],
  );

  const unlock = useCallback(
    async (pin: string) => {
      try {
        await api('/account/unlock', { method: 'POST', body: { pin } });
      } catch (err) {
        // A session that has ended (signed out elsewhere, PIN changed on another device, out of PIN
        // attempts) cannot be unlocked: back to signing in.
        if (err instanceof ApiError && err.status === 401 && err.code !== 'INVALID_PIN') {
          setToken(null);
          forgetDevice();
          setStatus('signed-out');
          return;
        }
        // Only a network failure falls back. A 401 from the server is a wrong PIN and must stay wrong.
        if (!(err instanceof ApiError && err.status === 0)) throw err;

        const snap = loadSnapshot<Bootstrap>();
        if (!snap) throw err;

        const result = await tryOfflineUnlock(pin);
        if (result === 'locked-out') {
          throw new ApiError(0, 'Too many attempts. Try again in a few minutes, or reconnect.');
        }
        if (result === 'unavailable') {
          throw new ApiError(0, 'Cannot reach the server, and this device has nothing saved to unlock with.');
        }
        if (result === 'wrong-pin') throw new ApiError(0, 'Incorrect PIN.');

        if (await loadAll()) setStatus('ready');
        return;
      }

      void savePinVerifier(pin);
      if (await loadAll()) setStatus('ready');
    },
    [loadAll],
  );

  const lock = useCallback(() => {
    setMe(null);
    setOverview(null);
    setTransactions([]);
    setPendingApproval(null);
    setStatus('locked');
  }, []);

  // Exporting or backing up the books needs the PIN entered recently (REAUTH_REQUIRED). Locking the
  // app asks for it; unlocking records it on the server, and the export can then be run again.
  useEffect(() => {
    setReauthHandler(async () => {
      lock();
      throw new ApiError(401, 'Enter your PIN to unlock, then try again.', 'REAUTH_REQUIRED');
    });
    return () => setReauthHandler(null);
  }, [lock]);

  const logout = useCallback(async () => {
    try {
      await api('/account/logout', { method: 'POST' });
    } catch {
      // A revoke that fails (offline, expired) must still clear this device.
    }
    setToken(null);
    forgetDevice();
    setMe(null);
    setOverview(null);
    setTransactions([]);
    setPendingApproval(null);
    setOffline(false);
    setLastSyncedAt(null);
    setStatus('signed-out');
  }, []);

  const retryFrozen = useCallback(async () => {
    if (!getToken()) {
      setStatus('signed-out');
      return;
    }
    if (await loadAll(true)) setStatus('ready');
  }, [loadAll]);

  /// Writes are refused rather than queued while offline: this ledger has two authors, and a
  /// queued entry replayed later would land against a state that had moved on.
  const refuseOffline = useCallback(() => {
    if (offline) {
      throw new ApiError(0, 'You are offline. Reconnect to save - your ledger is shown as of the last sync.');
    }
  }, [offline]);

  const addTransaction = useCallback(
    async (input: NewTransaction, idempotencyKey: string) => {
      refuseOffline();
      const { transaction } = await api<{ transaction: Transaction }>('/transactions', {
        method: 'POST',
        body: input,
        idempotencyKey,
      });
      // A replayed response returns the same entry; never show it twice.
      setTransactions((prev) => [transaction, ...prev.filter((txn) => txn.id !== transaction.id)]);
      void loadAll(true);
    },
    [loadAll, refuseOffline],
  );

  const updateTransaction = useCallback(
    async (id: string, input: TransactionEdit, idempotencyKey: string) => {
      refuseOffline();
      const res = await api<{ applied: boolean; transaction?: Transaction; approvalId?: string }>(
        `/transactions/${id}`,
        { method: 'PATCH', body: input, idempotencyKey },
      );
      if (res.applied && res.transaction) {
        const saved = res.transaction;
        setTransactions((prev) => prev.map((txn) => (txn.id === id ? saved : txn)));
      }
      void loadAll(true);
      return { applied: res.applied };
    },
    [loadAll, refuseOffline],
  );

  const deleteTransaction = useCallback(
    async (id: string, idempotencyKey: string) => {
      refuseOffline();
      const res = await api<{ applied?: boolean }>(`/transactions/${id}`, { method: 'DELETE', idempotencyKey });
      const applied = res.applied !== false;
      if (applied) setTransactions((prev) => prev.filter((txn) => txn.id !== id));
      void loadAll(true);
      return { applied };
    },
    [loadAll, refuseOffline],
  );

  // Stable across renders. It used to be an inline arrow in the memo below, so every change of app
  // state handed consumers a new function - and the sync engine, which depends on it, was torn
  // down and rebuilt (and drained immediately) each time.
  const refresh = useCallback(async () => {
    await loadAll();
  }, [loadAll]);

  const value = useMemo<AppState>(
    () => ({
      status,
      me,
      overview,
      transactions,
      pendingApproval,
      loading,
      error,
      offline,
      lastSyncedAt,
      individualEventCount,
      register,
      signIn,
      unlock,
      lock,
      logout,
      refresh,
      retryFrozen,
      addTransaction,
      updateTransaction,
      deleteTransaction,
    }),
    [
      status, me, overview, transactions, pendingApproval, loading, error, offline, lastSyncedAt, individualEventCount,
      register, signIn, unlock, lock, logout, refresh, retryFrozen, addTransaction, updateTransaction,
      deleteTransaction,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppState {
  const context = useContext(AppContext);
  if (!context) throw new Error('useApp must be used inside AppProvider');
  return context;
}
