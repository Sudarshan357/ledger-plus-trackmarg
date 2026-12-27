import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, ApiError, isValidAmount, newIdempotencyKey, normalizeAmountInput } from '../api/client';
import { useApp } from '../state/AppContext';
import { NEEDS_REVIEW, provisionalFor, UNSYNCED, useSync } from '../state/SyncContext';
import { cacheGet, cachePut } from '../lib/offlineDb';
import { ConfirmSheet, Empty, ErrorText, PageHead, SectionLabel, Spinner } from '../components/ui';
import { formatDate, formatDateShort } from '../lib/format';
import {
  decimalToPaise,
  entryLabel,
  formatRupeesExact,
  individualVerdict,
  type IndividualEntryKind,
} from '../../backend/src/domain/ledgerDomain';
import type { IndividualEntry, IndividualRecord, IndividualSessionView, SessionHistory, SettlementMethod } from '../lib/types';

type KindFilter = 'all' | IndividualEntryKind;

/// What the confirmation sheet is asking about. These are deliberately separate operations and read
/// as such: correcting and voiding are about ONE entry; settling and writing off are about the
/// balance, and say what happened to it; a new session is only for a period that came to zero.
type Pending =
  | { type: 'void' | 'correct'; entry: IndividualEntry }
  | { type: 'settle' }
  | { type: 'write-off' }
  | { type: 'new-session' };

const METHODS: ReadonlyArray<[SettlementMethod, string]> = [
  ['cash', 'Cash'],
  ['upi', 'UPI'],
  ['bank_transfer', 'Bank transfer'],
  ['cheque', 'Cheque'],
  ['other', 'Other'],
];

interface Loaded {
  record: IndividualRecord;
  entries: IndividualEntry[];
  nextCursor: string | null;
  sessions: SessionHistory | null;
}

/// One person's private record.
///
/// This is NOT the partnership ledger with the words changed. A partnership is two Ledger+ users
/// sharing a group, a settlement that splits profit, and decisions that need both of them. This
/// is one owner's private record about someone who has no account here at all - no partner, no
/// group, no code, nobody to ask. So the screen leads with the person's name and what is
/// outstanding between the two of them, and the period it belongs to is stated plainly rather
/// than dressed up as a settlement.
///
/// What it DOES share with partnerships is the session machinery underneath - one live period at
/// a time, closing freezes a result, closed periods are immutable - because that safety is worth
/// exactly as much here. See backend/src/services/individualSessions.ts.
export function PersonScreen() {
  const { id = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { me } = useApp();
  const { ops, individualVersion, online } = useSync();
  const [data, setData] = useState<Loaded | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [kind, setKind] = useState<KindFilter>('all');
  const [showPast, setShowPast] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [reason, setReason] = useState('');
  const [newAmount, setNewAmount] = useState('');
  // Particulars of a settlement or write-off.
  const [method, setMethod] = useState<SettlementMethod | ''>('');
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  // Kept apart from `error`: the screen's error line sits behind the sheet, where a failed
  // action would never be read.
  const [actionError, setActionError] = useState<string | null>(null);
  // One key per attempt, so a retry after a timeout replays the original request on the server
  // instead of applying it a second time. Created when the sheet opens, held until it closes.
  const [actionKey, setActionKey] = useState('');
  const userId = me?.user.id;

  const load = useCallback(async () => {
    if (!userId) return;
    const cacheKey = `${userId}:record:${id}:${kind}`;
    try {
      const [recordRes, entriesRes, sessionsRes] = await Promise.all([
        api<{ record: IndividualRecord }>(`/individual/records/${id}`),
        api<{ entries: IndividualEntry[]; nextCursor: string | null }>(`/individual/records/${id}/entries?limit=50${kind === 'all' ? '' : `&kind=${kind}`}`),
        api<SessionHistory>(`/individual/records/${id}/sessions`),
      ]);
      const loaded = {
        record: recordRes.record,
        entries: entriesRes.entries,
        nextCursor: entriesRes.nextCursor,
        sessions: sessionsRes,
      };
      setData(loaded);
      setNotFound(false);
      setCachedAt(null);
      setError(null);
      await cachePut(cacheKey, loaded).catch(() => undefined);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setNotFound(true);
        return;
      }
      const cached = await cacheGet<Loaded>(cacheKey);
      if (err instanceof ApiError && err.status === 0 && cached) {
        setData(cached.value);
        setCachedAt(cached.at);
      } else if (err instanceof ApiError && err.status === 0) {
        setNotFound(true);
      } else {
        setError(err instanceof ApiError ? err.message : 'Could not load this record.');
      }
    }
  }, [userId, id, kind]);

  useEffect(() => {
    void load();
  }, [load, individualVersion]);

  const loadMore = async () => {
    if (!data?.nextCursor) return;
    const page = await api<{ entries: IndividualEntry[]; nextCursor: string | null }>(
      `/individual/records/${id}/entries?limit=50&cursor=${encodeURIComponent(data.nextCursor)}${kind === 'all' ? '' : `&kind=${kind}`}`,
    );
    setData({ ...data, entries: [...data.entries, ...page.entries], nextCursor: page.nextCursor });
  };

  const queuedCreate = ops.find((o) => o.kind === 'individual.record.create' && o.body.id === id);
  const name = data?.record.displayName ?? (queuedCreate ? String(queuedCreate.body.displayName) : '');

  if (!me) return <Spinner />;
  if (!data && !queuedCreate) {
    return (
      <>
        <PageHead title="Record" />
        {notFound ? (
          <div className="screen screen--nonav"><Empty title="Record not found">It may not exist, or it isn't yours.</Empty></div>
        ) : error ? (
          <div className="screen screen--nonav"><ErrorText>{error}</ErrorText></div>
        ) : (
          <Spinner />
        )}
      </>
    );
  }

  const view = provisionalFor(ops, id, data?.record.outstanding ?? null, name);
  const unsynced = view.pending.filter((o) => UNSYNCED.includes(o.status));
  const expected = individualVerdict(decimalToPaise(view.expectedOutstanding) ?? 0n);
  const words =
    expected.status === 'person_owes_you'
      ? `${name} owes you`
      : expected.status === 'you_owe_person'
        ? `You owe ${name}`
        : 'Settled — no outstanding amount';
  const tone =
    expected.status === 'person_owes_you'
      ? 'record-balance--in'
      : expected.status === 'you_owe_person'
        ? 'record-balance--out'
        : 'record-balance--settled';
  const pendingAbs = view.pendingEffectPaise < 0n ? -view.pendingEffectPaise : view.pendingEffectPaise;

  const current = data?.sessions?.current ?? null;
  const past = data?.sessions?.past ?? [];
  // Activity lists the whole history, so a row from a period that has been closed says which
  // one. Without it the list appears to contradict the session header, which counts only the
  // open period's entries.
  const seqBySession = new Map<string, number>(past.map((session) => [session.id, session.seq]));
  const archived = data?.record.archived ?? false;
  // A session boundary is not something a device may decide on its own and reconcile later, so
  // all of these need the server. Entries do not: those still queue offline as before.
  //
  // And not while this device still has entries for the period: a close freezes what the SERVER
  // holds, so closing now would agree to a figure that leaves them out - and they would then come
  // back refused, as entries for a period that has ended.
  const confirmedPaise = decimalToPaise(data?.record.outstanding ?? '0.00') ?? 0n;
  const confirmed = individualVerdict(confirmedPaise);
  const canCloseSession = Boolean(online && current && !archived && current.entryCount > 0 && unsynced.length === 0);
  const canSettle = canCloseSession && confirmedPaise !== 0n;
  // A balance never disappears by starting over: a new session is for a period that came to zero.
  const canStartFresh = canCloseSession && confirmedPaise === 0n;

  const closeAction = () => {
    setPending(null);
    setReason('');
    setNewAmount('');
    setMethod('');
    setReference('');
    setNote('');
    setActionError(null);
    setActionKey('');
  };

  const openEntryAction = (type: 'void' | 'correct', entry: IndividualEntry) => {
    setPending({ type, entry });
    setReason('');
    setActionError(null);
    setNewAmount(type === 'correct' ? entry.amountExact : '');
    setActionKey(newIdempotencyKey());
  };

  const openRecordAction = (type: 'settle' | 'write-off' | 'new-session') => {
    setPending({ type });
    setReason('');
    setNewAmount('');
    setMethod('');
    setReference('');
    setNote('');
    setActionError(null);
    setActionKey(newIdempotencyKey());
  };

  const correctedAmount = normalizeAmountInput(newAmount);
  const amountReady = correctedAmount !== null && isValidAmount(correctedAmount);
  const isEntryAction = pending?.type === 'void' || pending?.type === 'correct';
  const actionReady =
    pending !== null &&
    (pending.type === 'write-off'
      ? reason.trim().length >= 3
      : !isEntryAction || (reason.trim().length >= 3 && (pending.type === 'void' || amountReady)));

  const runAction = async () => {
    if (!pending || busy) return;
    setBusy(true);
    setError(null);
    setActionError(null);
    try {
      if (pending.type === 'settle' || pending.type === 'write-off' || pending.type === 'new-session') {
        // The session and digest the figures on screen were drawn from - required: the server
        // refuses a close nobody confirmed, and one whose entries moved since it was shown.
        if (!current) throw new ApiError(0, 'Reload this record and try again.');
        const binding = { expectedSessionId: current.id, expectedDigest: current.digest };
        const path = pending.type === 'settle' ? 'settle' : pending.type === 'write-off' ? 'write-off' : 'sessions/close';
        const particulars =
          pending.type === 'settle'
            ? { method: method || undefined, reference: reference.trim(), note: note.trim() }
            : pending.type === 'write-off'
              ? { reason: reason.trim(), note: note.trim() }
              : {};
        await api(`/individual/records/${id}/${path}`, { method: 'POST', body: { ...binding, ...particulars }, idempotencyKey: actionKey });
      } else {
        const base = `/individual/records/${id}/entries/${pending.entry.id}`;
        if (pending.type === 'void') {
          await api(`${base}/void`, { method: 'POST', body: { reason: reason.trim() }, idempotencyKey: actionKey });
        } else {
          await api(`${base}/correct`, {
            method: 'POST',
            idempotencyKey: actionKey,
            body: {
              reason: reason.trim(),
              replacement: { kind: pending.entry.kind, amount: correctedAmount, date: pending.entry.date, notes: pending.entry.notes, category: pending.entry.category },
            },
          });
        }
      }
      closeAction();
      await load();
    } catch (err) {
      // The sheet stays open with the message inside it, so what was already typed is not lost
      // and the unchanged idempotency key covers the retry.
      setActionError(err instanceof ApiError ? err.message : 'Could not complete that.');
    } finally {
      setBusy(false);
    }
  };

  const toggleArchive = async () => {
    if (!data) return;
    try {
      await api(`/individual/records/${id}/${data.record.archived ? 'unarchive' : 'archive'}`, { method: 'POST', idempotencyKey: newIdempotencyKey() });
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update this record.');
    }
  };

  const sheet = () => {
    if (!pending) return null;
    // The CONFIRMED figure - the one the server will freeze - never the provisional one, which can
    // include entries still waiting on this device.
    const confirmedTone =
      confirmed.status === 'person_owes_you' ? 'record-balance--in' : confirmed.status === 'you_owe_person' ? 'record-balance--out' : 'record-balance--settled';
    const confirmedWords =
      confirmed.status === 'person_owes_you' ? `${name} owes you` : confirmed.status === 'you_owe_person' ? `You owe ${name}` : 'Nothing outstanding';
    const confirmedAmount = formatRupeesExact(confirmed.amountPaise);
    const outstandingLine = (
      <span className={`sheet-figure ${confirmedTone}`}>
        {confirmed.status === 'settled' ? 'Nothing outstanding' : `${confirmedWords} ${confirmedAmount}`}
      </span>
    );
    // What a settlement says happened, in plain words: who paid whom, how much.
    const paidLine = confirmed.status === 'person_owes_you' ? `${name} paid you ${confirmedAmount}` : `You paid ${name} ${confirmedAmount}`;
    const noteField = (
      <>
        <label className="field-label" htmlFor="close-note" style={{ marginTop: 12 }}>
          Note (optional)
        </label>
        <input id="close-note" className="input" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      </>
    );

    if (pending.type === 'settle') {
      return (
        <ConfirmSheet
          title="Record this as paid?"
          tone="green"
          body={
            <>
              This records that the balance below has been paid, and closes the current session. The
              payment is kept with the session; the entries behind it stay in history, exactly as they are.
              <div className="sheet-figure-row">
                <span className="sheet-figure-label">Paid</span>
                <span className={`sheet-figure ${confirmedTone}`}>{paidLine}</span>
              </div>
              <label className="field-label" htmlFor="settle-method" style={{ marginTop: 12 }}>
                How was it paid? (optional)
              </label>
              <select id="settle-method" className="input" value={method} onChange={(e) => setMethod(e.target.value as SettlementMethod | '')}>
                <option value="">Not specified</option>
                {METHODS.map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
              <label className="field-label" htmlFor="settle-reference" style={{ marginTop: 12 }}>
                Reference (optional)
              </label>
              <input
                id="settle-reference"
                className="input"
                value={reference}
                maxLength={120}
                placeholder="UPI ref, cheque number…"
                onChange={(e) => setReference(e.target.value)}
              />
              {noteField}
              <ErrorText>{actionError}</ErrorText>
            </>
          }
          confirmLabel="Record payment"
          busy={busy}
          onConfirm={runAction}
          onCancel={closeAction}
        />
      );
    }

    if (pending.type === 'write-off') {
      return (
        <ConfirmSheet
          title="Write off this balance?"
          tone="danger"
          body={
            <>
              Writing off says this amount will not be paid. It is recorded, with your reason, and the
              current session closes. Nothing is deleted - the entries and the write-off stay in history.
              <div className="sheet-figure-row">
                <span className="sheet-figure-label">Writing off</span>
                {outstandingLine}
              </div>
              <label className="field-label" htmlFor="writeoff-reason" style={{ marginTop: 12 }}>
                Reason
              </label>
              <input
                id="writeoff-reason"
                className="input"
                value={reason}
                maxLength={500}
                placeholder="Why will this not be paid?"
                onChange={(e) => setReason(e.target.value)}
              />
              {noteField}
              {!actionReady && <p className="edit-window-note" style={{ marginTop: 8 }}>Enter a reason of at least 3 characters.</p>}
              <ErrorText>{actionError}</ErrorText>
            </>
          }
          confirmLabel="Write off"
          busy={busy}
          disabled={!actionReady}
          onConfirm={runAction}
          onCancel={closeAction}
        />
      );
    }

    if (pending.type === 'new-session') {
      return (
        <ConfirmSheet
          title="Start a new session?"
          tone="primary"
          body={
            <>
              This session came to zero, so nothing is owed either way. It is closed as it stands and a
              fresh one begins. Everything recorded so far stays in history and can still be read.
              <div className="sheet-figure-row">
                <span className="sheet-figure-label">Closing at</span>
                {outstandingLine}
              </div>
              <ErrorText>{actionError}</ErrorText>
            </>
          }
          confirmLabel="Start new session"
          busy={busy}
          onConfirm={runAction}
          onCancel={closeAction}
        />
      );
    }

    return (
      <ConfirmSheet
        title={pending.type === 'void' ? 'Void this entry?' : 'Correct this entry?'}
        body={
          <>
            {pending.type === 'void'
              ? 'It stays in the history, marked as voided, and stops counting.'
              : 'The original stays in the history, marked as corrected, and the corrected amount replaces it.'}
            {pending.type === 'correct' && (
              <>
                <label className="field-label" htmlFor="correct-amount" style={{ marginTop: 12 }}>
                  Corrected amount
                </label>
                <input
                  id="correct-amount"
                  className="input"
                  inputMode="decimal"
                  value={newAmount}
                  placeholder="Amount"
                  onChange={(e) => setNewAmount(e.target.value.replace(/[^0-9.]/g, ''))}
                />
              </>
            )}
            <label className="field-label" htmlFor="correct-reason" style={{ marginTop: 12 }}>
              Reason
            </label>
            <input
              id="correct-reason"
              className="input"
              value={reason}
              maxLength={500}
              placeholder="Why are you changing this?"
              onChange={(e) => setReason(e.target.value)}
            />
            {/* Says why the button is greyed out. Without it the only feedback was a dead
                button, which reads as an app that has stopped responding. */}
            {!actionReady && (
              <p className="edit-window-note" style={{ marginTop: 8 }}>
                {pending.type === 'correct' && !amountReady
                  ? 'Enter the corrected amount, and a reason of at least 3 characters.'
                  : 'Enter a reason of at least 3 characters.'}
              </p>
            )}
            <ErrorText>{actionError}</ErrorText>
          </>
        }
        confirmLabel={pending.type === 'void' ? 'Void' : 'Save correction'}
        busy={busy}
        disabled={!actionReady}
        onConfirm={runAction}
        onCancel={closeAction}
      />
    );
  };

  return (
    <>
      <PageHead title={name} />
      <div className="screen screen--nonav" style={{ paddingTop: 16 }}>
        {/* The person's name, as a name. Nothing here suggests they hold an account, because
            they do not: they were never asked, and never will be. */}
        <header className="record-head">
          <h1 className="record-name">{name}</h1>
          <p className="record-kind">Personal record — private to you</p>
        </header>

        <section className={`record-balance ${tone}`} aria-label="Outstanding">
          <div className="record-balance-label">Outstanding</div>
          <div className="record-balance-amount">{formatRupeesExact(expected.amountPaise)}</div>
          <div className="record-balance-words">{words}</div>
          {unsynced.length > 0 && (
            <div className="record-balance-note">
              {pendingAbs > 0n ? `${formatRupeesExact(pendingAbs)} pending sync` : `${unsynced.length} pending sync`}
              {data ? ` · Confirmed: ${data.record.verdict.summary}` : ' · Not yet on the server'}
            </div>
          )}
          {cachedAt && <div className="record-balance-note">Offline — confirmed figures as last synced.</div>}
        </section>

        <ErrorText>{error}</ErrorText>

        <div className="btn-row" style={{ margin: '14px 0 4px' }}>
          <button className="btn" onClick={() => navigate(`/people/${id}/add`, { state: { name, sessionId: current?.id ?? null } })} disabled={archived}>
            Add entry
          </button>
          <button className="btn btn--green" onClick={() => openRecordAction('settle')} disabled={!canSettle}>
            Settle
          </button>
        </div>
        {!archived && !canSettle && online && (
          <p className="edit-window-note">
            {current && current.entryCount === 0
              ? 'Nothing recorded in this session yet.'
              : unsynced.length > 0
                ? 'Waiting for entries on this device to sync before this session can be closed.'
                : 'Nothing outstanding to settle.'}
          </p>
        )}
        {!online && <p className="edit-window-note">Settling and starting a session need a connection — entries can still be saved offline.</p>}
        {archived && <p className="edit-window-note">Archived — history is kept, but new entries are off until you unarchive.</p>}

        {/* The period these figures belong to, stated plainly. A fresh one is never started for
            you: it happens when you ask for it, and only after you confirm. */}
        {current && (
          <section className="record-session">
            <div className="record-session-head">
              <div>
                <div className="record-session-title">Current session</div>
                {/* formatDateShort, not formatDate: a session's start is a real instant with a
                    time on it, while an entry's date is a plain day the user typed. */}
                <div className="record-session-meta">
                  Started {formatDateShort(current.startedAt)} · {current.entryCount}{' '}
                  {current.entryCount === 1 ? 'entry' : 'entries'}
                  {/* Counted separately rather than added in: an entry still on this device is
                      not part of what a close would freeze, and closing stays off until it is. */}
                  {unsynced.length > 0 ? ` · ${unsynced.length} not yet synced` : ''}
                </div>
              </div>
            </div>
            <div className="btn-row">
              <button className="btn btn--ghost btn--sm" onClick={() => openRecordAction('new-session')} disabled={!canStartFresh}>
                Start new session
              </button>
              {canSettle && (
                <button className="btn btn--ghost btn--sm" onClick={() => openRecordAction('write-off')}>
                  Write off
                </button>
              )}
            </div>
            {/* Says why "Start new session" is off when a balance is outstanding: starting over
                must never be how money owed quietly disappears. */}
            {/* The amount itself is in the balance card above; this only says what to do about it. */}
            {canCloseSession && confirmedPaise !== 0n && (
              <p className="edit-window-note" style={{ marginBottom: 0 }}>
                Record it as paid, or write it off, before starting a new session.
              </p>
            )}
          </section>
        )}

        <SectionLabel>Activity</SectionLabel>
        <div className="pill-row" style={{ marginBottom: 12 }}>
          {(
            [
              ['all', 'All'],
              ['expense', 'You paid for'],
              ['incoming', 'Received'],
              ['payment_received', 'They paid you'],
              ['payment_made', 'You paid them'],
            ] as const
          ).map(([value, label]) => (
            <button key={value} className={`pill${kind === value ? ' pill--active' : ''}`} onClick={() => setKind(value)}>
              {label}
            </button>
          ))}
        </div>

        {view.pending
          .filter((o) => kind === 'all' || o.body.kind === kind)
          .map((op) => (
            <div key={op.id} className="entry-row entry-row--pending">
              <div className="entry-main">
                <div className="entry-label">{entryLabel(op.body.kind as IndividualEntryKind, name)}</div>
                <div className="entry-meta">
                  {formatDate(String(op.body.date))} ·{' '}
                  {NEEDS_REVIEW.includes(op.status) ? (
                    <button className="link-button" onClick={() => navigate('/sync')}>Couldn't sync — review</button>
                  ) : op.status === 'syncing' ? 'Syncing…' : online ? 'Pending sync' : 'Saved on this device — waiting for internet'}
                </div>
              </div>
              <div className="entry-amount">{formatRupeesExact(decimalToPaise(String(op.body.amount)) ?? 0n)}</div>
            </div>
          ))}

        {data && data.entries.length === 0 && view.pending.length === 0 && (
          <Empty title="Nothing in this session yet">Record what you paid for {name}, what you received, or a payment.</Empty>
        )}

        {data?.entries.map((entry) => (
          <div key={entry.id} className={`entry-row${entry.voided ? ' entry-row--voided' : ''}`}>
            <div className="entry-main">
              <div className="entry-label">
                {entry.label}
                {entry.sessionId !== current?.id && (
                  <span className="txn-tag">Session {seqBySession.get(entry.sessionId) ?? '—'}</span>
                )}
              </div>
              <div className="entry-meta">
                {formatDate(entry.date)}
                {entry.notes ? ` · ${entry.notes}` : ''}
                {entry.replacesEntryId ? ' · correction' : ''}
                {entry.voided ? ` · voided: ${entry.voidReason}` : ''}
              </div>
              {/* Correct and Void act on THIS entry. Settling, above, acts on the balance -
                  three different things, and never presented as variations of one. */}
              {!entry.voided && online && !archived && entry.sessionId === current?.id && (
                <div className="entry-actions">
                  <button className="link-button" onClick={() => openEntryAction('correct', entry)}>Correct</button>
                  <button className="link-button" onClick={() => openEntryAction('void', entry)}>Void</button>
                </div>
              )}
            </div>
            <div className="entry-amount">{formatRupeesExact(decimalToPaise(entry.amountExact) ?? 0n)}</div>
          </div>
        ))}

        {data?.nextCursor && (
          <button className="btn btn--ghost" onClick={() => void loadMore()} style={{ marginTop: 12 }}>
            Load older entries
          </button>
        )}

        {past.length > 0 && (
          <>
            <SectionLabel>Past sessions</SectionLabel>
            <p className="edit-window-note" style={{ marginTop: 0 }}>
              Closed periods. Their results are final and their entries can no longer be changed.
            </p>
            {(showPast ? past : past.slice(0, 3)).map((session: IndividualSessionView) => (
              <div key={session.id} className="session-card">
                <div className="session-card-head">
                  <span className="session-card-title">Session {session.seq}</span>
                  <span className={`session-tag${session.settled ? ' session-tag--settled' : ''}`}>
                    {session.closeReason === 'written_off' ? 'Written off' : session.settled ? 'Paid' : 'Closed'}
                  </span>
                </div>
                <div className="session-card-result">{session.result ?? '—'}</div>
                {session.closingEvent && (
                  <div className="session-card-meta">
                    {session.closingEvent.kind === 'written_off'
                      ? `Written off: ${session.closingEvent.reason}`
                      : `Paid${session.closingEvent.method ? ` by ${METHODS.find(([m]) => m === session.closingEvent!.method)?.[1] ?? session.closingEvent.method}` : ''}${session.closingEvent.reference ? ` · ${session.closingEvent.reference}` : ''}`}
                    {session.closingEvent.note ? ` · ${session.closingEvent.note}` : ''}
                  </div>
                )}
                <div className="session-card-meta">
                  {session.closedAt ? `Closed ${formatDateShort(session.closedAt)}` : ''}
                  {session.entryCount !== null ? ` · ${session.entryCount} ${session.entryCount === 1 ? 'entry' : 'entries'}` : ''}
                </div>
              </div>
            ))}
            {past.length > 3 && (
              <button className="link-button" onClick={() => setShowPast((v) => !v)}>
                {showPast ? 'Show fewer' : `Show all ${past.length} sessions`}
              </button>
            )}
          </>
        )}

        {data && (
          <button className="btn btn--ghost" onClick={toggleArchive} disabled={!online} style={{ marginTop: 22 }}>
            {archived ? 'Unarchive this record' : 'Archive this record'}
          </button>
        )}
      </div>

      {sheet()}
    </>
  );
}
