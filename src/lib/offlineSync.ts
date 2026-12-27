/*
 * Wires the outbox and sync engine into the app: how an operation is sent, and when a sync runs.
 *
 * When a sync is attempted - and the honest limits of each platform:
 *   * immediately after an operation is saved (if the device is online);
 *   * when the browser reports the network came back ('online' event);
 *   * when the app returns to the foreground (visibilitychange; Capacitor 'resume' on Android);
 *   * when the app starts or is unlocked;
 *   * every 30 seconds while the app is open and work is pending or waiting to retry;
 *   * when the user taps "Sync now".
 * There is no background sync while the app is closed: neither a normal web page nor this
 * Capacitor WebView runs JavaScript then, and this project has no native background worker. An
 * operation saved offline is kept durably and syncs the next time the app is opened with a network.
 */
import { apiSend, getToken } from '../api/client';
import { onAppResume } from './native';
import type { OutboxOp } from './outbox';
import { createSyncEngine, type SyncEngine } from './syncEngine';

const PERIODIC_MS = 30_000;

export function createAppSyncEngine(options: {
  getUserId: () => string | null;
  onChange: () => void;
  onSynced: (op: OutboxOp) => void;
  onAuthRequired: () => void;
}): SyncEngine {
  return createSyncEngine({
    ...options,
    // Bound to the sign-in the drain started under: see SyncEngineOptions.getAuthKey.
    getAuthKey: getToken,
    transport: (op, auth) =>
      apiSend(op.path, {
        method: 'POST',
        body: op.body,
        token: auth ?? null,
        headers: {
          // Permanent, per-operation: identical on every attempt, after every restart.
          'Idempotency-Key': op.idempotencyKey,
          'X-Ledger-Operation-Id': op.id,
          'X-Ledger-Source': op.savedOffline ? 'offline-sync' : 'online',
          // A claim from this device's clock, recorded as such; the server orders by its own time.
          'X-Client-Created-At': new Date(op.createdAt).toISOString(),
        },
      }),
  });
}

/// Starts every automatic trigger. Returns a cleanup function.
export function startSyncTriggers(engine: SyncEngine): () => void {
  const run = () => {
    void engine.drain();
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible') run();
  };

  window.addEventListener('online', run);
  document.addEventListener('visibilitychange', onVisible);
  const stopResume = onAppResume(run);
  const timer = setInterval(run, PERIODIC_MS);
  run();

  return () => {
    window.removeEventListener('online', run);
    document.removeEventListener('visibilitychange', onVisible);
    stopResume();
    clearInterval(timer);
  };
}
