import { useRef, useState } from 'react';
import { api, ApiError, newIdempotencyKey } from '../api/client';
import { useApp } from '../state/AppContext';
import { ErrorText } from './ui';
import { formatDateTime, formatRupees } from '../lib/format';
import type { EditSnapshot, PendingApproval } from '../lib/types';

/// Amounts in approval payloads are exact decimal strings; converted to a number only to render.
const money = (value?: string) => formatRupees(Number(value ?? 0));

function describeEntry(entry?: EditSnapshot | null): string {
  if (!entry) return '';
  return `${entry.type === 'received' ? 'Received' : 'Expense'} · ${entry.category} · ${money(entry.amount)} on ${entry.date}`;
}

/// The one thing on Home that outranks the balances: a change your partner is waiting on you to
/// agree to. Approving applies it only if nothing has changed since it was requested - otherwise
/// the server refuses it as stale and it has to be asked again against the current figures.
export function ApprovalBanner({ approval }: { approval: PendingApproval }) {
  const { refresh } = useApp();
  const [busy, setBusy] = useState<'approve' | 'reject' | 'cancel' | null>(null);
  const [error, setError] = useState<string | null>(null);
  // One key per decision on this request, so a retry after a lost response is replayed.
  const keys = useRef({ approve: newIdempotencyKey(), reject: newIdempotencyKey(), cancel: newIdempotencyKey() });

  const act = async (action: 'approve' | 'reject' | 'cancel') => {
    setBusy(action);
    setError(null);
    try {
      await api(`/approvals/${approval.id}/${action}`, { method: 'POST', idempotencyKey: keys.current[action] });
      await refresh();
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === 'APPROVAL_STALE'
          ? 'The figures changed after this was requested, so it was not applied. Ask again if it is still needed.'
          : err instanceof ApiError
            ? err.message
            : 'Could not complete that.',
      );
      await refresh();
    } finally {
      setBusy(null);
    }
  };

  const p = approval.payload;

  const titles: Record<PendingApproval['kind'], string> = {
    close_session: `Start a fresh session (close #${String(p.sessionSeq ?? 0).padStart(3, '0')})`,
    mark_paid: `Confirm payment for ${p.settlementLabel ?? 'a settlement'}`,
    unmark_paid: `Undo the payment confirmation for ${p.settlementLabel ?? 'a settlement'}`,
    edit_transaction: 'Edit an entry',
    delete_transaction: 'Delete an entry',
    correct_transaction: `Correct an entry in settled session #${String(p.settledSessionSeq ?? 0).padStart(3, '0')}`,
    amend_settlement: `Add an entry to ${p.settlementLabel ?? 'a settled session'}`,
  };

  const body = (() => {
    switch (approval.kind) {
      case 'close_session':
        return (
          <>
            {p.transactionCount} {p.transactionCount === 1 ? 'entry' : 'entries'} will be settled
            {p.fromUserName ? (
              <>
                {' '}- <strong>{p.fromUserName}</strong> pays <strong>{p.toUserName}</strong>{' '}
                <strong>{money(p.amount)}</strong>
              </>
            ) : ' - all square'}
            , then a new session starts from ₹0. Nothing is deleted.
          </>
        );
      case 'mark_paid':
        return (
          <>
            {approval.requestedByName} says <strong>{money(p.amount)}</strong> has been paid from{' '}
            {p.fromUserName} to {p.toUserName}. Approving records that the money actually changed hands.
          </>
        );
      case 'unmark_paid':
        return (
          <>
            {approval.requestedByName} wants to record that <strong>{money(p.amount)}</strong> was not
            paid after all. Reason: <em>{approval.reason ?? p.reason}</em>
          </>
        );
      case 'edit_transaction':
        return (
          <>
            {describeEntry(p.original)} will change to <strong>{describeEntry(p.proposed)}</strong>
            {p.proposed?.notes ? ` — ${p.proposed.notes}` : ''}.
          </>
        );
      case 'delete_transaction':
        return (
          <>
            <strong>{describeEntry(p.original)}</strong> will move to Deleted Records and stop counting
            towards this session.
          </>
        );
      case 'correct_transaction':
        return (
          <>
            {describeEntry(p.original)} stays in its settled session unchanged. A reversal
            {p.replacement ? (
              <>
                {' '}and the corrected entry <strong>{describeEntry(p.replacement)}</strong>
              </>
            ) : null}{' '}
            will be added to the current session. Reason: <em>{approval.reason ?? p.reason}</em>
          </>
        );
      default:
        return (
          <>
            {p.type === 'received' ? 'Received' : 'Expense'} · {p.category} · <strong>{money(p.amount)}</strong> on{' '}
            {p.date}
            {p.notes ? ` — ${p.notes}` : ''}. The settlement figures will be recalculated.
          </>
        );
    }
  })();

  return (
    <div className="approval">
      <div className="approval-tag">{approval.isMine ? 'Waiting for your partner' : 'Needs your approval'}</div>

      <div className="approval-title">{titles[approval.kind]}</div>

      <div className="approval-body">{body}</div>

      <div className="approval-meta">
        Asked by {approval.requestedByName} · {formatDateTime(approval.requestedAt)}
      </div>

      <ErrorText>{error}</ErrorText>

      {approval.isMine ? (
        <button className="btn btn--ghost btn--sm" onClick={() => act('cancel')} disabled={busy !== null}>
          {busy === 'cancel' ? 'Withdrawing…' : 'Withdraw request'}
        </button>
      ) : (
        <div className="btn-row">
          <button className="btn btn--ghost btn--sm" onClick={() => act('reject')} disabled={busy !== null}>
            {busy === 'reject' ? 'Rejecting…' : 'Reject'}
          </button>
          <button className="btn btn--green btn--sm" onClick={() => act('approve')} disabled={busy !== null}>
            {busy === 'approve' ? 'Approving…' : 'Approve'}
          </button>
        </div>
      )}
    </div>
  );
}
