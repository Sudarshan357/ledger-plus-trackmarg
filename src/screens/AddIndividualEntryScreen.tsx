import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { api, normalizeAmountInput } from '../api/client';
import { useSync } from '../state/SyncContext';
import { useApp } from '../state/AppContext';
import { cacheGet } from '../lib/offlineDb';
import { todayIso } from '../lib/format';
import { ErrorText, PageHead } from '../components/ui';
import { ArrowDownIcon, ArrowUpIcon, SwapIcon } from '../components/Icons';
import { entryLabel, type IndividualEntryKind } from '../../backend/src/domain/ledgerDomain';
import type { IndividualRecord } from '../lib/types';

type Choice = 'expense' | 'incoming' | 'payment';

/// Adds an entry to an individual record. Always saved to this device first, then synced.
export function AddIndividualEntryScreen() {
  const { id = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const { me } = useApp();
  const { queueIndividualEntry, online } = useSync();
  const navState = location.state as { name?: string; sessionId?: string | null } | null;
  const [name, setName] = useState<string>(navState?.name ?? '');
  // The period this entry is being written into, as this device last saw it. Handed over by the
  // record screen; read from the cache when the form is opened cold (a reload, a deep link).
  const [sessionId, setSessionId] = useState<string | null>(navState?.sessionId ?? null);
  const [choice, setChoice] = useState<Choice>('expense');
  const [paymentFrom, setPaymentFrom] = useState<'person' | 'you'>('person');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(todayIso());
  const [notes, setNotes] = useState('');
  const [category, setCategory] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedOffline, setSavedOffline] = useState(false);

  useEffect(() => {
    if (!me || (name && sessionId)) return;
    let cancelled = false;
    void (async () => {
      const cached = await cacheGet<{ record: IndividualRecord }>(`${me.user.id}:record:${id}:all`).catch(() => null);
      let record = cached?.value.record ?? null;
      // Opened cold with nothing cached: online, the server can say which session is open. The
      // entry is stamped with it, so it can never be filed into a different period later.
      if (!record?.session && online) {
        record = await api<{ record: IndividualRecord }>(`/individual/records/${id}`).then((r) => r.record).catch(() => record);
      }
      if (cancelled || !record) return;
      setName((current) => current || record!.displayName);
      setSessionId((current) => current ?? record!.session?.id ?? null);
    })();
    return () => {
      cancelled = true;
    };
  }, [name, sessionId, me, id, online]);

  const kind: IndividualEntryKind =
    choice === 'payment' ? (paymentFrom === 'person' ? 'payment_received' : 'payment_made') : choice;
  const who = name || 'them';
  const effect =
    kind === 'expense' || kind === 'payment_made'
      ? `Adds to what ${who} owes you (or reduces what you owe ${who}).`
      : `Reduces what ${who} owes you (or adds to what you owe ${who}).`;

  const exact = normalizeAmountInput(amount);
  const canSave = exact !== null && /^\d{4}-\d{2}-\d{2}$/.test(date) && !busy;

  const save = async () => {
    if (!canSave || exact === null) return;
    setBusy(true);
    setError(null);
    try {
      await queueIndividualEntry(
        id,
        { kind, amount: exact, date, notes: notes.trim(), category: category.trim() },
        sessionId,
      );
      if (!online) {
        setSavedOffline(true);
        setBusy(false);
      } else {
        navigate(-1);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save on this device.');
      setBusy(false);
    }
  };

  if (savedOffline) {
    return (
      <>
        <PageHead title="Saved" variant="close" onClose={() => navigate(-1)} />
        <div className="screen screen--nonav" style={{ paddingTop: 18 }}>
          <div className="edit-sent">
            <div className="edit-sent-title">Saved on this device</div>
            <p className="edit-sent-body">You're offline. This entry will sync automatically when you're back online.</p>
          </div>
          <button className="btn" onClick={() => navigate(-1)}>Back to {who}</button>
        </div>
      </>
    );
  }

  return (
    <>
      <PageHead title={name ? `Entry for ${name}` : 'Add entry'} variant="close" />
      <div
        className={`screen screen--nonav ${choice === 'incoming' ? 'screen--tint-in' : choice === 'expense' ? 'screen--tint-out' : ''}`}
        style={{ paddingTop: 18 }}
      >
        {/* The same control the partnership form uses - .type-toggle with .type-out and
            .type-in - so red means the same thing on both screens and green means the same
            thing on both screens. Not a copy of its colours: the same classes, reading the
            same tokens. Payment is the one type this record has and a partnership does not,
            and it takes the design system's neutral emphasis rather than a third colour,
            because its direction is not decided until the next row says which way it went. */}
        <div className="type-toggle" role="radiogroup" aria-label="Entry type">
          <button
            role="radio"
            aria-checked={choice === 'expense'}
            aria-pressed={choice === 'expense'}
            className="type-out"
            onClick={() => setChoice('expense')}
          >
            <ArrowUpIcon size={19} /> Expense
          </button>
          <button
            role="radio"
            aria-checked={choice === 'incoming'}
            aria-pressed={choice === 'incoming'}
            className="type-in"
            onClick={() => setChoice('incoming')}
          >
            <ArrowDownIcon size={19} /> Incoming
          </button>
          <button
            role="radio"
            aria-checked={choice === 'payment'}
            aria-pressed={choice === 'payment'}
            className="type-neutral"
            onClick={() => setChoice('payment')}
          >
            <SwapIcon size={19} /> Payment
          </button>
        </div>

        {choice === 'payment' && (
          <div className="type-toggle" role="radiogroup" aria-label="Who paid">
            <button
              role="radio"
              aria-checked={paymentFrom === 'person'}
              aria-pressed={paymentFrom === 'person'}
              className="type-in"
              onClick={() => setPaymentFrom('person')}
            >
              {who} paid you
            </button>
            <button
              role="radio"
              aria-checked={paymentFrom === 'you'}
              aria-pressed={paymentFrom === 'you'}
              className="type-out"
              onClick={() => setPaymentFrom('you')}
            >
              You paid {who}
            </button>
          </div>
        )}

        <p className="owner-note" data-testid="entry-meaning">
          <strong>{entryLabel(kind, who)}.</strong> {effect}
        </p>

        <div className="field">
          <label className="field-label" htmlFor="ind-amount">Amount</label>
          <div className="amount-input">
            <span>₹</span>
            <input
              id="ind-amount"
              inputMode="decimal"
              value={amount}
              placeholder="0"
              autoFocus
              onChange={(e) => {
                const next = e.target.value.replace(/[^0-9.]/g, '');
                if (/^[0-9]{0,12}\.?[0-9]{0,2}$/.test(next)) setAmount(next);
              }}
            />
          </div>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="ind-date">Date</label>
          <input id="ind-date" type="date" className="input" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="ind-notes">Note (optional)</label>
          <input id="ind-notes" className="input" value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="ind-category">Category (optional)</label>
          <input id="ind-category" className="input" value={category} maxLength={40} onChange={(e) => setCategory(e.target.value)} />
        </div>
        <ErrorText>{error}</ErrorText>
      </div>
      <div className="sticky-footer">
        <button className="btn" onClick={save} disabled={!canSave}>
          {busy ? 'Saving…' : 'Save entry'}
        </button>
      </div>
    </>
  );
}
