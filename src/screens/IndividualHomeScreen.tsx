import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, ApiError } from '../api/client';
import { useApp } from '../state/AppContext';
import { UNSYNCED, useSync } from '../state/SyncContext';
import { cacheGet, cachePut } from '../lib/offlineDb';
import { Empty, ErrorText, SectionLabel, Spinner } from '../components/ui';
import { ChevronRightIcon, PlusIcon } from '../components/Icons';
import { decimalToPaise, formatRupeesExact } from '../../backend/src/domain/ledgerDomain';
import type { IndividualSummary } from '../lib/types';

/// The individual dashboard: one person's own money, and nothing else.
///
/// Not the partnership dashboard with different words in it. A partnership's Home answers "how
/// is the business doing" - profit, received, expenses, each partner's share, the settlement
/// between them, and the code to invite the second partner. None of those questions exist here.
/// Someone keeping private records wants four things: what am I owed, what do I owe, who owes me
/// most, and who am I behind with.
///
/// The group that an individual account technically belongs to is an artefact of how sign-in
/// works. It is never shown, never named and never mentioned - not the code, not the members,
/// not the word.
///
/// Figures come from GET /individual/summary, computed by the database over this owner's own
/// records. They are not added up here from a list of people, which would mean fetching every
/// balance to render three numbers and would put the arithmetic somewhere the server cannot
/// vouch for.
export function IndividualHomeScreen() {
  const navigate = useNavigate();
  const { me } = useApp();
  const { ops, individualVersion } = useSync();
  const [summary, setSummary] = useState<IndividualSummary | null>(null);
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const userId = me?.user.id;

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    const cacheKey = `${userId}:summary`;
    api<IndividualSummary>('/individual/summary')
      .then(async (data) => {
        if (cancelled) return;
        setSummary(data);
        setCachedAt(null);
        setError(null);
        await cachePut(cacheKey, data).catch(() => undefined);
      })
      .catch(async (err) => {
        if (cancelled) return;
        const cached = await cacheGet<IndividualSummary>(cacheKey);
        if (err instanceof ApiError && err.status === 0 && cached) {
          setSummary(cached.value);
          setCachedAt(cached.at);
        } else {
          setError(err instanceof ApiError ? err.message : 'Could not load your figures.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [userId, individualVersion]);

  // These figures are the server's, so anything still sitting in this device's outbox is not in
  // them yet. Saying so is the difference between "you are square" and "we have not been told
  // about four entries" - which look identical otherwise, and mean opposite things.
  const unsynced = ops.filter(
    (op) =>
      (op.kind === 'individual.entry.create' || op.kind === 'individual.record.create') &&
      UNSYNCED.includes(op.status),
  ).length;

  if (!me) return <Spinner />;
  if (!summary) {
    return (
      <div className="screen">
        <h1 className="screen-title">My money</h1>
        {error ? <ErrorText>{error}</ErrorText> : <Spinner />}
      </div>
    );
  }

  const net = decimalToPaise(summary.totals.net) ?? 0n;
  const owedToYou = decimalToPaise(summary.totals.owedToYou) ?? 0n;
  const youOwe = decimalToPaise(summary.totals.youOwe) ?? 0n;
  const netTone = net > 0n ? 'record-balance--in' : net < 0n ? 'record-balance--out' : 'record-balance--settled';
  const netWords =
    net > 0n ? 'Owed to you, overall' : net < 0n ? 'You are behind, overall' : 'Everything is square';

  const list = (
    people: IndividualSummary['topOwingYou'],
    tone: 'in' | 'out',
  ) =>
    people.map((entry, index) => (
      <button key={entry.personId} className="person-card" onClick={() => navigate(`/people/${entry.personId}`)}>
        <span className="rank-badge">{index + 1}</span>
        <span className="person-card-text">
          <span className="person-name">{entry.displayName}</span>
        </span>
        <span className={`person-amount ${tone === 'in' ? 'verdict--in' : 'verdict--out'}`}>
          {formatRupeesExact(decimalToPaise(entry.amount) ?? 0n)}
        </span>
        <ChevronRightIcon className="row-chevron" />
      </button>
    ));

  return (
    <>
      <div className="screen">
        <h1 className="screen-title">My money</h1>
        <p className="screen-subtitle">
          Across {summary.counts.people} {summary.counts.people === 1 ? 'person' : 'people'} you keep records for.
          Only you can see these.
        </p>

        {cachedAt && <p className="edit-window-note">Offline — figures as last synced.</p>}
        {unsynced > 0 && (
          <p className="edit-window-note">
            {unsynced} {unsynced === 1 ? 'entry is' : 'entries are'} still syncing and not counted below yet.
          </p>
        )}
        <ErrorText>{error}</ErrorText>

        {/* The headline is the net position, because that is the one number that answers "where
            do I stand". The two sides it is made of sit underneath it, not above. */}
        <section className={`record-balance ${netTone}`} aria-label="Total outstanding">
          <div className="record-balance-label">Net outstanding</div>
          <div className="record-balance-amount">{formatRupeesExact(net < 0n ? -net : net)}</div>
          <div className="record-balance-words">{netWords}</div>
        </section>

        <div className="money-split">
          <div className="money-half">
            <div className="money-label">Owed to you</div>
            <div className="money-value verdict--in">{formatRupeesExact(owedToYou)}</div>
            <div className="money-meta">
              {summary.counts.owingYou} {summary.counts.owingYou === 1 ? 'person' : 'people'}
            </div>
          </div>
          <div className="money-half">
            <div className="money-label">You have to give</div>
            <div className="money-value verdict--out">{formatRupeesExact(youOwe)}</div>
            <div className="money-meta">
              {summary.counts.youOwe} {summary.counts.youOwe === 1 ? 'person' : 'people'}
            </div>
          </div>
        </div>

        <SectionLabel>People who owe you the most</SectionLabel>
        {summary.topOwingYou.length === 0 ? (
          <Empty title="No one currently owes you" />
        ) : (
          <>
            {list(summary.topOwingYou, 'in')}
            {summary.counts.owingYou > summary.topOwingYou.length && (
              <button className="btn btn--ghost" onClick={() => navigate('/people?filter=owes_you')}>
                View all {summary.counts.owingYou}
              </button>
            )}
          </>
        )}

        {summary.topYouOwe.length > 0 && (
          <>
            <SectionLabel>You have to give</SectionLabel>
            {list(summary.topYouOwe, 'out')}
            {summary.counts.youOwe > summary.topYouOwe.length && (
              <button className="btn btn--ghost" onClick={() => navigate('/people?filter=you_owe')}>
                View all {summary.counts.youOwe}
              </button>
            )}
          </>
        )}

        {summary.counts.people === 0 && (
          <Empty title="No records yet">
            Start a record for someone — a friend, relative, customer or supplier.
          </Empty>
        )}
      </div>

      <button className="fab" onClick={() => navigate('/people/new')} aria-label="Add person">
        <PlusIcon size={27} />
      </button>
    </>
  );
}
