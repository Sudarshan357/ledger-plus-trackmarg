import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, ApiError } from '../../api/client';
import { ConfirmSheet, ErrorText, PageHead, SectionLabel, Spinner } from '../../components/ui';
import { formatDateShort } from '../../lib/format';

interface SessionView {
  id: string;
  device: string;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

type Pending = { type: 'sign-out'; session: SessionView } | { type: 'sign-out-others' };

/// Signed-in devices, and the PIN. Signing devices out never asks for anything - it can only ever
/// protect the account.
export function SecurityScreen() {
  const navigate = useNavigate();
  const [sessions, setSessions] = useState<SessionView[] | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setSessions((await api<{ sessions: SessionView[] }>('/account/sessions')).sessions);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load your signed-in devices.');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<void>, done: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(done);
      setPending(null);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That did not work.');
    } finally {
      setBusy(false);
    }
  };

  const confirmPending = () => {
    if (!pending) return;
    if (pending.type === 'sign-out') {
      void act(() => api(`/account/sessions/${pending.session.id}`, { method: 'DELETE' }), `Signed out ${pending.session.device}.`);
    } else {
      void act(() => api('/account/sessions/revoke-others', { method: 'POST' }), 'Every other device has been signed out.');
    }
  };

  if (!sessions) {
    return (
      <>
        <PageHead title="Security" />
        <div className="screen screen--nonav">{error ? <ErrorText>{error}</ErrorText> : <Spinner />}</div>
      </>
    );
  }

  return (
    <>
      <PageHead title="Security" />
      <div className="screen screen--nonav" style={{ paddingTop: 16 }}>
        {notice && <p style={{ color: 'var(--green)', fontWeight: 600, margin: '0 2px 10px' }} role="status">{notice}</p>}
        <ErrorText>{error}</ErrorText>

        <SectionLabel>Signed-in devices</SectionLabel>
        {sessions.map((session) => (
          <div className="card" key={session.id}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 700 }}>
                  {session.device}
                  {session.current && <span className="badge" style={{ marginLeft: 8 }}>This device</span>}
                </div>
                <div className="edit-window-note" style={{ margin: 0 }}>
                  Signed in {formatDateShort(session.createdAt)}
                </div>
              </div>
              {!session.current && (
                <button className="btn btn--ghost btn--sm" onClick={() => setPending({ type: 'sign-out', session })} disabled={busy}>
                  Sign out
                </button>
              )}
            </div>
          </div>
        ))}
        {sessions.length > 1 && (
          <button className="btn btn--ghost" onClick={() => setPending({ type: 'sign-out-others' })} disabled={busy}>
            Sign out every other device
          </button>
        )}

        <SectionLabel>PIN</SectionLabel>
        <p className="edit-window-note" style={{ marginTop: 0 }}>
          You sign in with your phone number and PIN. Changing the PIN signs out every other device.
        </p>
        <button className="btn btn--ghost" onClick={() => navigate('/settings/pin')}>
          Change PIN
        </button>
      </div>

      {pending && (
        <ConfirmSheet
          title={pending.type === 'sign-out' ? 'Sign out this device?' : 'Sign out every other device?'}
          tone="danger"
          body={
            pending.type === 'sign-out'
              ? `${pending.session.device} will need to sign in again with your phone number and PIN.`
              : 'Every device except this one will need to sign in again with your phone number and PIN.'
          }
          confirmLabel="Sign out"
          busy={busy}
          onConfirm={confirmPending}
          onCancel={() => setPending(null)}
        />
      )}
    </>
  );
}
