import { useState } from 'react';
import { Empty, PageHead } from '../components/ui';
import { useSync, NEEDS_REVIEW, UNSYNCED } from '../state/SyncContext';
import { formatDateTime } from '../lib/format';
import { formatRupeesExact, decimalToPaise } from '../../backend/src/domain/ledgerDomain';
import type { OutboxOp } from '../lib/outbox';

const STATUS_LABEL: Record<OutboxOp['status'], string> = {
  pending: 'Pending sync',
  syncing: 'Syncing',
  retry_wait: 'Will retry',
  synced: 'Synced',
  failed: 'Sync failed',
  conflict: 'Needs review',
};

function describe(op: OutboxOp): string {
  const d = op.display as Record<string, unknown>;
  const amount = typeof d.amount === 'string' ? formatRupeesExact(decimalToPaise(d.amount) ?? 0n) : '';
  if (op.kind === 'individual.record.create') return `New record: ${String(d.displayName ?? '')}`;
  if (op.kind === 'individual.entry.create') return `${String(d.kind ?? 'Entry').replace('_', ' ')} ${amount}`;
  return `${d.type === 'received' ? 'Received' : 'Expense'} ${amount} · ${String(d.category ?? '')}`;
}

/// Every entry saved on this device that has not been confirmed, and why.
export function SyncReviewScreen() {
  const { ops, retryOperation, discardOperation, syncNow, online } = useSync();
  const [confirmDiscard, setConfirmDiscard] = useState<string | null>(null);
  const visible = ops.filter((o) => o.status !== 'synced');

  return (
    <>
      <PageHead title="Sync" />
      <div className="screen screen--nonav" style={{ paddingTop: 16 }}>
        {visible.length === 0 ? (
          <Empty title="Everything is synced">Nothing is waiting on this device.</Empty>
        ) : (
          <>
            {online && visible.some((o) => UNSYNCED.includes(o.status)) && (
              <button className="btn btn--ghost" style={{ marginBottom: 12 }} onClick={() => void syncNow()}>
                Sync now
              </button>
            )}
            {visible.map((op) => (
              <div className="card" key={op.id}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <strong>{describe(op)}</strong>
                  <span className={`badge${NEEDS_REVIEW.includes(op.status) ? ' badge--warn' : ''}`}>{STATUS_LABEL[op.status]}</span>
                </div>
                <div style={{ color: 'var(--text-muted)', fontSize: 13, marginTop: 4 }}>
                  Saved {formatDateTime(new Date(op.createdAt).toISOString())}
                  {op.attempts > 0 ? ` · ${op.attempts} ${op.attempts === 1 ? 'attempt' : 'attempts'}` : ''}
                </div>
                {op.lastError && NEEDS_REVIEW.includes(op.status) && (
                  <p style={{ margin: '8px 0 0', fontSize: 14 }}>{op.lastError}</p>
                )}
                {NEEDS_REVIEW.includes(op.status) && (
                  <div className="btn-row" style={{ marginTop: 10 }}>
                    {confirmDiscard === op.id ? (
                      <>
                        <button className="btn btn--ghost btn--sm" onClick={() => setConfirmDiscard(null)}>Keep</button>
                        <button className="btn btn--red btn--sm" onClick={() => void discardOperation(op.id)}>Discard from this device</button>
                      </>
                    ) : (
                      <>
                        <button className="btn btn--ghost btn--sm" onClick={() => setConfirmDiscard(op.id)}>Discard</button>
                        <button className="btn btn--sm" onClick={() => void retryOperation(op.id)} disabled={!online}>Try again</button>
                      </>
                    )}
                  </div>
                )}
              </div>
            ))}
          </>
        )}
      </div>
    </>
  );
}
