import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, ApiError } from '../api/client';
import { useApp } from '../state/AppContext';
import { ErrorText, PageHead, SectionLabel, Spinner } from '../components/ui';
import type { IndividualExportBundle, IndividualRecord } from '../lib/types';

type Scope = 'all' | 'one';

/// Exporting private records: asked, not assumed.
///
/// The partnership export is one button because a partnership has exactly one set of books and
/// exporting means "all of it". Private records are not like that - someone with forty people in
/// their book usually wants one of them, for a particular stretch of time, to show that person.
/// So this asks two questions first, and neither has a silent default that quietly narrows what
/// comes out: leaving the dates alone means ALL history, and it says so on the screen.
export function IndividualExportScreen() {
  const navigate = useNavigate();
  const { me } = useApp();
  const [scope, setScope] = useState<Scope>('all');
  const [personId, setPersonId] = useState('');
  const [people, setPeople] = useState<IndividualRecord[] | null>(null);
  const [allHistory, setAllHistory] = useState(true);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState<'pdf' | 'csv' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ records: IndividualRecord[] }>('/individual/records')
      .then((data) => setPeople(data.records))
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load your people.'));
  }, []);

  if (!me) return <Spinner />;

  const rangeValid = allHistory || !from || !to || from <= to;
  const ready = (scope === 'all' || personId !== '') && rangeValid && busy === null;

  const run = async (kind: 'pdf' | 'csv') => {
    if (!ready) return;
    setBusy(kind);
    setError(null);
    try {
      const query = new URLSearchParams();
      if (scope === 'one') query.set('personId', personId);
      if (!allHistory && from) query.set('from', from);
      if (!allHistory && to) query.set('to', to);
      // jsPDF is around half the weight of this app and exporting is occasional, so it is
      // fetched when it is actually needed - the same trade the partnership export makes.
      const [{ exportIndividualPdf, exportIndividualCsv }, bundle] = await Promise.all([
        import('../lib/export'),
        api<IndividualExportBundle>(`/individual/export${query.size ? `?${query}` : ''}`),
      ]);
      if (kind === 'pdf') exportIndividualPdf(bundle);
      else exportIndividualCsv(bundle);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not build the export.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <PageHead title="Export records" variant="close" onClose={() => navigate(-1)} />
      <div className="screen screen--nonav" style={{ paddingTop: 16 }}>
        <p className="screen-subtitle">
          Your private records only. Nothing else is included.
        </p>

        <SectionLabel>What would you like to export?</SectionLabel>
        <div className="segmented segmented--full" role="group" aria-label="What to export" style={{ marginBottom: 14 }}>
          <button aria-pressed={scope === 'one'} onClick={() => setScope('one')}>One person</button>
          <button aria-pressed={scope === 'all'} onClick={() => setScope('all')}>Everyone</button>
        </div>

        {scope === 'one' && (
          <div className="field">
            <label className="field-label" htmlFor="export-person">Person</label>
            {people === null ? (
              <Spinner />
            ) : (
              <select id="export-person" className="input" value={personId} onChange={(e) => setPersonId(e.target.value)}>
                <option value="">Choose a person…</option>
                {people.map((record) => (
                  <option key={record.id} value={record.id}>
                    {record.displayName}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}

        <SectionLabel>Date range</SectionLabel>
        <div className="segmented segmented--full" role="group" aria-label="Date range" style={{ marginBottom: 14 }}>
          <button aria-pressed={allHistory} onClick={() => setAllHistory(true)}>All history</button>
          <button aria-pressed={!allHistory} onClick={() => setAllHistory(false)}>Choose dates</button>
        </div>

        {allHistory ? (
          <p className="edit-window-note" style={{ marginTop: 0 }}>
            Everything from the first entry to the most recent one.
          </p>
        ) : (
          <>
            <div className="field">
              <label className="field-label" htmlFor="export-from">From</label>
              <input id="export-from" type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="export-to">To</label>
              <input id="export-to" type="date" className="input" value={to} onChange={(e) => setTo(e.target.value)} />
            </div>
            {!rangeValid && <p className="error-text">The end date is before the start date.</p>}
            <p className="edit-window-note" style={{ marginTop: 0 }}>
              Leaving one empty is fine — it just means "no limit on that side".
            </p>
          </>
        )}

        <ErrorText>{error}</ErrorText>

        <div className="btn-row" style={{ marginTop: 18 }}>
          <button className="btn" onClick={() => run('pdf')} disabled={!ready}>
            {busy === 'pdf' ? 'Building…' : 'Export PDF'}
          </button>
          <button className="btn btn--ghost" onClick={() => run('csv')} disabled={!ready}>
            {busy === 'csv' ? 'Building…' : 'Export CSV'}
          </button>
        </div>
        {scope === 'one' && personId === '' && (
          <p className="edit-window-note">Choose which person to export.</p>
        )}
      </div>
    </>
  );
}
