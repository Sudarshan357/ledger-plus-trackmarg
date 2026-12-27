import { useNavigate } from 'react-router-dom';
import { PageHead } from '../components/ui';
import { PersonForm } from '../components/PersonForm';

/// Add a person to your own records.
///
/// There is no "what kind of ledger is this?" question here, and there should not be: someone
/// inside their own records has already answered it, and offering "Partnership" would be
/// offering a product they did not sign up for. The partnership account keeps its chooser -
/// there the question is real.
export function AddPersonScreen() {
  const navigate = useNavigate();
  return (
    <>
      <PageHead title="Add person" variant="close" onClose={() => navigate(-1)} />
      <div className="screen screen--nonav" style={{ paddingTop: 16 }}>
        <p className="screen-subtitle">
          A private record for someone who doesn't use Ledger+ — a friend, relative, customer or
          supplier. They need no account of their own, and only you can see it.
        </p>
        <PersonForm />
      </div>
    </>
  );
}
