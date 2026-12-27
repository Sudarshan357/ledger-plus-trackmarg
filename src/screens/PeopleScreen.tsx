import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api, ApiError } from '../api/client';
import { useApp } from '../state/AppContext';
import { provisionalFor, useSync } from '../state/SyncContext';
import { cacheGet, cachePut } from '../lib/offlineDb';
import { Empty, ErrorText, Spinner } from '../components/ui';
import { ChevronRightIcon, PlusIcon } from '../components/Icons';
import { decimalToPaise, formatRupeesExact } from '../../backend/src/domain/ledgerDomain';
import type { IndividualRecord } from '../lib/types';

type Filter = 'all' | 'owes_you' | 'you_owe' | 'settled';

export function verdictTone(summary: string, status: string): string {
  if (status === 'person_owes_you') return 'verdict--in';
  if (status === 'you_owe_person') return 'verdict--out';
  return summary ? 'verdict--settled' : '';
}

/// Private records about people who do not use Ledger+. Only ever the signed-in user's own.
export function PeopleScreen() {
  const navigate = useNavigate();
  const { me } = useApp();
  const { ops, individualVersion } = useSync();
  const [records, setRecords] = useState<IndividualRecord[] | null>(null);
  const initialFilter = new URLSearchParams(useLocation().search).get('filter');
  const [filter, setFilter] = useState<Filter>(
    initialFilter === 'owes_you' || initialFilter === 'you_owe' || initialFilter === 'settled' ? initialFilter : 'all',
  );
  const [archived, setArchived] = useState(false);
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const userId = me?.user.id;

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    const query = `?archived=${archived}${filter === 'all' ? '' : `&status=${filter}`}`;
    const cacheKey = `${userId}:records${query}`;
    api<{ records: IndividualRecord[] }>(`/individual/records${query}`)
      .then(async (data) => {
        if (cancelled) return;
        setRecords(data.records);
        setCachedAt(null);
        setError(null);
        await cachePut(cacheKey, data.records).catch(() => undefined);
      })
      .catch(async (err) => {
        if (cancelled) return;
        const cached = await cacheGet<IndividualRecord[]>(cacheKey);
        if (err instanceof ApiError && err.status === 0 && cached) {
          setRecords(cached.value);
          setCachedAt(cached.at);
        } else {
          setError(err instanceof ApiError ? err.message : 'Could not load records.');
          setRecords((prev) => prev ?? []);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [userId, filter, archived, individualVersion]);

  if (!me) return <Spinner />;

  // People created on this device and not yet confirmed by the server.
  const known = new Set((records ?? []).map((r) => r.id));
  const queuedPeople = archived
    ? []
    : ops.filter((o) => o.kind === 'individual.record.create' && o.status !== 'synced' && !known.has(String(o.body.id)));

  return (
    <div className="screen">
      <h1 className="screen-title">People</h1>
      <p className="screen-subtitle">Private records for people who don't use Ledger+. Only you can see these.</p>

      <div className="pill-row" style={{ marginBottom: 12 }}>
        {(
          [
            ['all', 'All'],
            ['owes_you', 'They owe you'],
            ['you_owe', 'You owe'],
            ['settled', 'Settled'],
          ] as const
        ).map(([value, label]) => (
          <button key={value} className={`pill${filter === value ? ' pill--active' : ''}`} onClick={() => setFilter(value)}>
            {label}
          </button>
        ))}
        <button className={`pill${archived ? ' pill--active' : ''}`} onClick={() => setArchived((a) => !a)}>
          Archived
        </button>
      </div>

      {cachedAt && <p className="edit-window-note">Offline — confirmed figures as last synced.</p>}
      <ErrorText>{error}</ErrorText>

      {records === null ? (
        <Spinner />
      ) : records.length === 0 && queuedPeople.length === 0 ? (
        <Empty title={archived ? 'No archived records' : 'No records yet'}>
          {archived ? null : 'Tap + to start a record for someone — a friend, relative, customer or supplier.'}
        </Empty>
      ) : (
        <>
          {queuedPeople.map((op) => {
            const view = provisionalFor(ops, String(op.body.id), null, String(op.body.displayName));
            return (
              <button key={op.id} className="person-card" onClick={() => navigate(`/people/${String(op.body.id)}`)}>
                <span className="person-card-text">
                  <span className="person-name">{String(op.body.displayName)}</span>
                  <span className="verdict-line">{view.expectedSummary}</span>
                  <span className="txn-tag txn-tag--pending">{op.status === 'failed' || op.status === 'conflict' ? 'Sync failed' : 'Pending sync'}</span>
                </span>
                <ChevronRightIcon className="row-chevron" />
              </button>
            );
          })}
          {records.map((record) => {
            const view = provisionalFor(ops, record.id, record.outstanding, record.displayName);
            const hasPending = view.pending.some((o) => o.status !== 'failed' && o.status !== 'conflict');
            const pendingAbs = view.pendingEffectPaise < 0n ? -view.pendingEffectPaise : view.pendingEffectPaise;
            return (
              <button key={record.id} className="person-card" onClick={() => navigate(`/people/${record.id}`)}>
                <span className="person-card-text">
                  <span className="person-name">{record.displayName}</span>
                  <span className={`verdict-line ${verdictTone(record.verdict.summary, record.verdict.status)}`}>
                    {hasPending ? view.expectedSummary : record.verdict.summary}
                  </span>
                  {hasPending && (
                    <span className="txn-tag txn-tag--pending">
                      {pendingAbs > 0n ? `${formatRupeesExact(pendingAbs)} pending sync` : 'Pending sync'}
                    </span>
                  )}
                  {hasPending && (
                    <span className="person-sub">Confirmed: {record.verdict.summary}</span>
                  )}
                  {!hasPending && decimalToPaise(record.outstanding) === 0n && null}
                </span>
                <ChevronRightIcon className="row-chevron" />
              </button>
            );
          })}
        </>
      )}

      {/* An individual account is already inside its one product, so + goes straight to the
          person form. A partnership account still gets the chooser, where "a shared ledger or a
          private record?" is a real question with two real answers. */}
      <button
        className="fab"
        onClick={() => navigate(me.mode === 'individual' ? '/people/new' : '/add-ledger')}
        aria-label="Add person"
      >
        <PlusIcon size={27} />
      </button>
    </div>
  );
}
