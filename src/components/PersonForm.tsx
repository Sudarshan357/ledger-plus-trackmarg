import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSync } from '../state/SyncContext';
import { ErrorText } from './ui';

/// The one form that starts a private record about someone.
///
/// Extracted so the two places that offer it - the individual account's "Add person", and the
/// partnership's Add-ledger chooser - are the same form rather than two that drift apart. The
/// wording belongs to the person, not to any ledger type: nothing here asks about partnerships,
/// because a record is about someone who has no Ledger+ account at all.
export function PersonForm({ onCancel, cancelLabel = 'Back' }: { onCancel?: () => void; cancelLabel?: string }) {
  const navigate = useNavigate();
  const { createIndividualRecord } = useSync();
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const phoneDigits = phone.replace(/[\s()+-]/g, '');
  const phoneOk = phoneDigits === '' || /^[0-9]{10,15}$/.test(phoneDigits);
  const canCreate = name.trim().length > 0 && name.trim().length <= 60 && phoneOk && !busy;

  const create = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    try {
      const id = await createIndividualRecord({
        displayName: name.trim(),
        phone: phoneDigits || undefined,
        notes: notes.trim(),
      });
      navigate(`/people/${id}`, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save this record on the device.');
      setBusy(false);
    }
  };

  return (
    <div className="card">
      <div className="field">
        <label className="field-label" htmlFor="person-name">Name</label>
        <input
          id="person-name"
          className="input"
          value={name}
          maxLength={60}
          autoFocus
          onChange={(e) => setName(e.target.value)}
          placeholder="Who is this record for?"
        />
      </div>
      <div className="field">
        <label className="field-label" htmlFor="person-phone">Phone (optional)</label>
        <input id="person-phone" className="input" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
        {!phoneOk && <p className="error-text">Enter a 10–15 digit phone number, or leave it empty.</p>}
      </div>
      <div className="field">
        <label className="field-label" htmlFor="person-notes">Notes (optional)</label>
        <textarea id="person-notes" className="input" value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} />
      </div>
      <ErrorText>{error}</ErrorText>
      <div className="btn-row">
        {onCancel && (
          <button className="btn btn--ghost" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
        )}
        <button className="btn" onClick={create} disabled={!canCreate}>
          {busy ? 'Saving…' : 'Create record'}
        </button>
      </div>
    </div>
  );
}
