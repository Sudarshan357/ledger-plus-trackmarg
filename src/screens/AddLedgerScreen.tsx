import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useApp } from '../state/AppContext';
import { PageHead, Spinner } from '../components/ui';
import { PersonForm } from '../components/PersonForm';
import { InviteCard } from '../components/InviteCard';

/// ADD LEDGER: a shared partnership, or a private record about someone without an account.
///
/// Only a partnership account sees this. Asking someone who keeps private records which KIND of
/// ledger they want is asking about a product they did not sign up for, so their + goes straight
/// to the person form at /people/new. The form itself is the same component in both places.
export function AddLedgerScreen() {
  const navigate = useNavigate();
  const { me } = useApp();
  const [choice, setChoice] = useState<'partnership' | 'individual' | null>(null);

  if (!me) return <Spinner />;

  return (
    <>
      <PageHead title="Add ledger" variant="close" />
      <div className="screen screen--nonav" style={{ paddingTop: 16 }}>
        {choice !== 'individual' && (
          <>
            <button className={`choice-card${choice === 'partnership' ? ' choice-card--active' : ''}`} onClick={() => setChoice('partnership')}>
              <span className="choice-title">Partnership ledger</span>
              <span className="choice-body">Shared with a partner who also uses Ledger+. Both of you record entries, and settling needs both of you.</span>
            </button>
            <button className="choice-card" onClick={() => setChoice('individual')}>
              <span className="choice-title">Individual record</span>
              <span className="choice-body">A private record for someone who doesn't use Ledger+ — a friend, relative, customer or supplier. Only you see it.</span>
            </button>
          </>
        )}

        {choice === 'partnership' && (
          <div className="card" style={{ marginTop: 12 }}>
            <p style={{ marginTop: 0 }}>
              Each Ledger+ account belongs to one partnership. Yours is <strong>{me.group.name}</strong>.
            </p>
            {me.partners.length < 2 ? (
              <InviteCard />
            ) : (
              <p>Your partner has already joined.</p>
            )}
            <button className="btn" style={{ marginTop: 12 }} onClick={() => navigate('/')}>Open partnership</button>
          </div>
        )}

        {choice === 'individual' && <PersonForm onCancel={() => setChoice(null)} />}
      </div>
    </>
  );
}
