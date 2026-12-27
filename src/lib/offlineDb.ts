/*
 * Durable, encrypted local storage for offline financial data (the outbox and cached records).
 *
 * IndexedDB, not localStorage: it is transactional, survives reloads, browser restarts and - in the
 * packaged Android app, whose WebView keeps it in app-private storage - app kills and device
 * restarts. It is not volatile React state.
 *
 * Every financial payload is sealed with AES-GCM under a NON-EXTRACTABLE key generated on this
 * device and kept in the same database. Be clear about what that buys: page script can use the key
 * but cannot read it out, so a dump of the stored values is ciphertext. It does NOT protect against
 * code running in this origin, nor against someone with full access to the device's storage who
 * can recover the browser's own key storage. Nothing here stores a PIN, a password or the session
 * token.
 */

const DB_NAME = 'ledgerplus-offline';
const DB_VERSION = 1;

export const STORES = { outbox: 'outbox', cache: 'cache', meta: 'meta' } as const;

let dbPromise: Promise<IDBDatabase> | null = null;

export function openOfflineDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORES.outbox)) {
        const outbox = db.createObjectStore(STORES.outbox, { keyPath: 'id' });
        outbox.createIndex('byUser', 'userId');
      }
      if (!db.objectStoreNames.contains(STORES.cache)) db.createObjectStore(STORES.cache, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(STORES.meta)) db.createObjectStore(STORES.meta, { keyPath: 'key' });
    };
    request.onsuccess = () => {
      const db = request.result;
      // Another tab upgrading the schema closes this connection; the next call reopens.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = null;
      reject(request.error ?? new Error('Could not open offline storage'));
    };
  });
  return dbPromise;
}

/// Closes and forgets the connection, as an app restart would. Used by tests.
export async function closeOfflineDb(): Promise<void> {
  if (!dbPromise) return;
  const db = await dbPromise.catch(() => null);
  db?.close();
  dbPromise = null;
  vaultKey = null;
}

function promisify<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/// Runs `fn` in one IndexedDB transaction and resolves once that transaction has COMMITTED -
/// callers awaiting a write can rely on it being on disk.
export async function withStore<T>(
  store: (typeof STORES)[keyof typeof STORES],
  mode: IDBTransactionMode,
  fn: (objectStore: IDBObjectStore) => Promise<T> | T,
): Promise<T> {
  const db = await openOfflineDb();
  const transaction = db.transaction(store, mode);
  const done = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error('Offline storage transaction aborted'));
  });
  const result = await fn(transaction.objectStore(store));
  await done;
  return result;
}

export const idb = {
  get: <T>(store: IDBObjectStore, key: IDBValidKey) => promisify<T | undefined>(store.get(key) as IDBRequest<T | undefined>),
  put: (store: IDBObjectStore, value: unknown) => promisify(store.put(value)),
  del: (store: IDBObjectStore, key: IDBValidKey) => promisify(store.delete(key)),
  byIndex: <T>(store: IDBObjectStore, index: string, key: IDBValidKey) =>
    promisify<T[]>(store.index(index).getAll(key) as IDBRequest<T[]>),
};

// ── Sealing ───────────────────────────────────────────────────────────────

export interface Sealed {
  v: 1;
  iv: Uint8Array;
  data: ArrayBuffer;
}

let vaultKey: CryptoKey | null = null;

async function getVaultKey(): Promise<CryptoKey> {
  if (vaultKey) return vaultKey;
  const existing = await withStore(STORES.meta, 'readonly', (s) => idb.get<{ key: string; value: CryptoKey }>(s, 'vault-key'));
  if (existing?.value) {
    vaultKey = existing.value;
    return vaultKey;
  }
  const generated = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  // Two tabs may race here; whichever key is stored last wins, so re-read after writing.
  await withStore(STORES.meta, 'readwrite', async (s) => {
    const again = await idb.get<{ key: string; value: CryptoKey }>(s, 'vault-key');
    if (!again) await idb.put(s, { key: 'vault-key', value: generated });
  });
  const stored = await withStore(STORES.meta, 'readonly', (s) => idb.get<{ key: string; value: CryptoKey }>(s, 'vault-key'));
  vaultKey = stored!.value;
  return vaultKey;
}

export async function seal(value: unknown): Promise<Sealed> {
  const key = await getVaultKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(value)));
  return { v: 1, iv, data };
}

export async function unseal<T>(sealed: Sealed): Promise<T> {
  const key = await getVaultKey();
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.iv }, key, sealed.data);
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}

// ── Cache of server-confirmed views ────────────────────────────────────────

export async function cachePut(key: string, value: unknown): Promise<void> {
  const sealed = await seal({ at: Date.now(), value });
  await withStore(STORES.cache, 'readwrite', (s) => idb.put(s, { key, sealed }));
}

export async function cacheGet<T>(key: string): Promise<{ at: number; value: T } | null> {
  try {
    const row = await withStore(STORES.cache, 'readonly', (s) => idb.get<{ key: string; sealed: Sealed }>(s, key));
    return row ? await unseal<{ at: number; value: T }>(row.sealed) : null;
  } catch {
    return null;
  }
}

/// Removes cached views for one user (on sign-out). The outbox is NOT cleared here: unsynced
/// financial operations are never discarded silently.
export async function cacheClearForUser(userId: string): Promise<void> {
  try {
    await withStore(STORES.cache, 'readwrite', async (s) => {
      const keys = await promisify(s.getAllKeys());
      for (const k of keys) if (String(k).startsWith(`${userId}:`)) await idb.del(s, k);
    });
  } catch {
    /* storage unavailable */
  }
}
