import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, publicWebOrigin } from '../api/client';
import { formatDateShort } from '../lib/format';
import { ErrorText } from './ui';

interface OpenInvite {
  id: string;
  createdAt: string;
  expiresAt: string;
  createdByName: string;
}

/// Invites a partner into this partnership with a private, single-use link.
///
/// It used to show the group code and say "share this so they can join". The code was four digits,
/// and anyone who had - or guessed - it could join any partnership that had a free seat, and any
/// private individual account. A code now only names the partnership at sign-in. What gets someone
/// in is this link: made on request, good for one person, for 48 hours, and cancellable.
///
/// The link is shown once, right after it is made - the server keeps only a fingerprint of it. A
/// lost link is replaced by making a new one, which cancels the old.
export function InviteCard({ style }: { style?: React.CSSProperties }) {
  const [open, setOpen] = useState<OpenInvite | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setOpen((await api<{ invite: OpenInvite | null }>('/invites')).invite);
    } catch {
      // The card still works without knowing about an earlier invite.
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      const res = await api<{ invite: OpenInvite; token: string }>('/invites', { method: 'POST' });
      setOpen(res.invite);
      setLink(`${publicWebOrigin()}/#/join?invite=${res.token}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create an invite link.');
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    if (!open) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/invites/${open.id}`, { method: 'DELETE' });
      setOpen(null);
      setLink(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not cancel the invite.');
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setError('Copy did not work here - select the link and copy it by hand.');
    }
  };

  const share = async () => {
    if (!link) return;
    try {
      await navigator.share({ title: 'Join my Ledger+ partnership', text: 'Open this link to join my partnership on Ledger+:', url: link });
    } catch {
      // Dismissed, or not supported: the link is still on screen to copy.
    }
  };

  return (
    <div className="card" style={style}>
      <div style={{ fontWeight: 700, marginBottom: 4 }}>Invite your partner</div>
      {link ? (
        <>
          <p style={{ color: 'var(--text-muted)', fontSize: 15, margin: '0 0 10px' }}>
            Send them this link. It works once, until {formatDateShort(open?.expiresAt ?? new Date().toISOString())}, and only
            you can see it now - make a new one if it is lost.
          </p>
          <input className="input" readOnly value={link} aria-label="Invite link" onFocus={(e) => e.currentTarget.select()} />
          <div className="btn-row" style={{ marginTop: 10 }}>
            <button className="btn" onClick={() => void copy()} disabled={busy}>
              {copied ? 'Copied' : 'Copy link'}
            </button>
            {'share' in navigator && (
              <button className="btn btn--ghost" onClick={() => void share()} disabled={busy}>
                Share
              </button>
            )}
          </div>
        </>
      ) : (
        <p style={{ color: 'var(--text-muted)', fontSize: 15, margin: '0 0 12px' }}>
          {open
            ? `An invite link made by ${open.createdByName} is waiting to be used, until ${formatDateShort(open.expiresAt)}. Make a new one if it was lost - the old one stops working.`
            : 'Make a private link and send it to your partner. Each link lets one person join, once.'}
        </p>
      )}
      <ErrorText>{error}</ErrorText>
      <div className="btn-row" style={{ marginTop: link ? 10 : 0 }}>
        <button className={link ? 'btn btn--ghost' : 'btn'} onClick={() => void create()} disabled={busy}>
          {busy ? 'Working…' : open ? 'Make a new link' : 'Create invite link'}
        </button>
        {open && (
          <button className="btn btn--ghost" onClick={() => void revoke()} disabled={busy}>
            Cancel invite
          </button>
        )}
      </div>
    </div>
  );
}
