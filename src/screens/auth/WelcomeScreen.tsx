import { useEffect, useState } from 'react';
import { ApiError } from '../../api/client';
import { useApp } from '../../state/AppContext';
import { ErrorText } from '../../components/ui';
import { BackToTrackmarg } from '../../components/BackToTrackmarg';
import { setPostAuthLanding } from '../../lib/postAuth';
import { PinDots, PinPad } from './PinPad';

/// Paths through this screen:
///   choose      the front door: sign in, or start / join / keep individual records
///   signin      phone number + PIN (+ which account, when they open more than one)
///   create, join, individual   sign-up: details, then a PIN chosen and confirmed
type Mode = 'choose' | 'signin' | 'create' | 'join' | 'individual';
type Step = 'details' | 'pin' | 'confirm';

/// One of the accounts a phone number and PIN opened, as the server lists them.
interface AccountChoice {
  id: string;
  type: 'partnership' | 'individual';
  name: string;
  createdAt: string;
}

/// The token from a pasted invite: either the bare token or the whole link.
function extractInvite(value: string): string {
  const fromLink = /[?&]invite=([A-Za-z0-9_-]+)/.exec(value);
  return fromLink ? fromLink[1] : value.trim();
}

function inviteFromAddress(): string {
  const match = /[?&]invite=([A-Za-z0-9_-]+)/.exec(window.location.hash || window.location.search);
  return match ? match[1] : '';
}

/// First-run and returning-user entry. An account signs in with its phone number and PIN.
export function WelcomeScreen() {
  const { register, signIn } = useApp();
  const [inviteToken, setInviteToken] = useState(() => inviteFromAddress());
  const [mode, setMode] = useState<Mode>(() => (inviteFromAddress() ? 'join' : 'choose'));
  const [step, setStep] = useState<Step>('details');

  const [name, setName] = useState('');
  const [businessName, setBusinessName] = useState('');
  const [phone, setPhone] = useState('');
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  // Sign-in, when the phone number and PIN open more than one account: which one.
  const [choices, setChoices] = useState<AccountChoice[] | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // An invite link opened while this screen is already showing changes only the address's hash -
  // no reload - so the link's token has to be picked up here, or the join form would stay empty.
  useEffect(() => {
    const onHash = () => {
      const invite = inviteFromAddress();
      if (!invite) return;
      setInviteToken(invite);
      setMode('join');
      setStep('details');
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const reset = (next: Mode) => {
    setMode(next);
    setStep('details');
    setError(null);
    setPin('');
    setConfirmPin('');
    setChoices(null);
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  const phoneValid = /^[0-9]{10,15}$/.test(phone);
  const detailsValid = () => {
    if (!name.trim() || !phoneValid) return false;
    if (mode === 'join') return extractInvite(inviteToken).length >= 20;
    return true;
  };

  /// Sign-up's last step: the account is made with its PIN.
  const finishSignUp = () =>
    run(async () => {
      // They asked for People, so that is where they should arrive. Set before the await: the
      // Shell reads it the moment registration flips the app to ready.
      if (mode === 'individual') setPostAuthLanding('/people');
      try {
        await register({
          mode: mode === 'join' ? 'join' : 'create',
          ledgerMode: mode === 'individual' ? 'individual' : 'partnership',
          name: name.trim(),
          phone,
          inviteToken: mode === 'join' ? extractInvite(inviteToken) : undefined,
          businessName: businessName.trim(),
          pin,
          confirmPin,
        });
      } catch (err) {
        // Back to the start of the PIN step, cleared, rather than stranded on a confirm screen.
        setPin('');
        setConfirmPin('');
        setStep('pin');
        throw err;
      }
    });

  // ── Front door ───────────────────────────────────────────────────────────
  if (mode === 'choose') {
    return (
      <div className="auth">
        <BackToTrackmarg />
        <h1 className="auth-logo">Ledger+</h1>
        <p className="auth-tag">Keep track of money, together or individually.</p>

        <section className="auth-section">
          <h2 className="auth-section-title">Already have an account?</h2>
          <p className="auth-section-body">Sign in with your phone number and PIN.</p>
          <button className="btn" onClick={() => reset('signin')}>
            Sign in
          </button>
        </section>

        <section className="auth-section">
          <h2 className="auth-section-title">Partnership</h2>
          <p className="auth-section-body">Manage a shared ledger with another Ledger+ user.</p>
          <button className="btn btn--ghost" onClick={() => reset('create')}>
            Start a new partnership
          </button>
          <div style={{ height: 10 }} />
          <button className="btn btn--ghost" onClick={() => reset('join')}>
            Join with an invite link
          </button>
        </section>

        <section className="auth-section">
          <h2 className="auth-section-title">Individual record</h2>
          <p className="auth-section-body">Keep private records for friends, relatives, customers, and others.</p>
          <button className="btn btn--ghost" onClick={() => reset('individual')}>
            Create an individual record
          </button>
        </section>
      </div>
    );
  }

  // ── Sign in: phone number + PIN ──────────────────────────────────────────
  if (mode === 'signin') {
    const ready = phoneValid && pin.length >= 4;
    const submit = (accountId?: string) => {
      if (!ready || busy) return;
      void run(async () => {
        try {
          await signIn(accountId ? { phone, pin, accountId } : { phone, pin });
        } catch (err) {
          // The number and PIN open more than one account: keep the PIN, and ask which.
          const listed = err instanceof ApiError && err.code === 'GROUP_CODE_REQUIRED' ? err.body?.accounts : undefined;
          if (Array.isArray(listed) && listed.length > 0) {
            setChoices(listed as AccountChoice[]);
            return;
          }
          setPin('');
          throw err;
        }
      });
    };

    if (choices) {
      return (
        <div className="auth">
          <BackToTrackmarg />
          <h1 style={{ fontSize: 26, fontWeight: 800, margin: 0 }}>Which account?</h1>
          <p className="auth-tag" style={{ marginBottom: 12 }}>This phone number and PIN open more than one account.</p>
          <ErrorText>{error}</ErrorText>
          {choices.map((choice) => (
            <div key={choice.id} style={{ marginBottom: 10 }}>
              <button className="btn btn--ghost" onClick={() => submit(choice.id)} disabled={busy}>
                {choice.name} · {choice.type === 'individual' ? 'Individual record' : 'Partnership'} · created{' '}
                {new Date(choice.createdAt).toLocaleDateString()}
              </button>
            </div>
          ))}
          <button
            className="btn btn--ghost"
            onClick={() => {
              setChoices(null);
              setPin('');
              setError(null);
            }}
            disabled={busy}
          >
            Back
          </button>
        </div>
      );
    }

    return (
      <div className="auth">
        <BackToTrackmarg />
        <h1 style={{ fontSize: 26, fontWeight: 800, margin: 0 }}>Sign in</h1>
        <p className="auth-tag" style={{ marginBottom: 12 }}>Your phone number and PIN.</p>
        <div className="field">
          <label className="field-label" htmlFor="signin-phone">Phone number</label>
          <input
            id="signin-phone"
            className="input"
            inputMode="numeric"
            autoComplete="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value.replace(/[^0-9]/g, ''))}
            placeholder="Phone number"
          />
        </div>

        <PinDots filled={pin.length} />
        <ErrorText>{error}</ErrorText>
        <PinPad value={pin} onChange={setPin} onSubmit={() => submit()} />
        <div style={{ height: 18 }} />
        <button className="btn" onClick={() => submit()} disabled={busy || !ready}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        <div style={{ height: 10 }} />
        <button className="btn btn--ghost" onClick={() => reset('choose')} disabled={busy}>
          Back
        </button>
      </div>
    );
  }

  // ── PIN steps (sign-up) ──────────────────────────────────────────────────
  if (step === 'pin' || step === 'confirm') {
    const isConfirm = step === 'confirm';
    const value = isConfirm ? confirmPin : pin;
    const setValue = isConfirm ? setConfirmPin : setPin;
    const title = isConfirm ? 'Confirm your PIN' : 'Choose a PIN';

    const advance = () => {
      setError(null);
      if (!isConfirm) {
        if (pin.length < 4) return setError('Choose a PIN of 4 to 6 digits');
        return setStep('confirm');
      }
      if (confirmPin !== pin) {
        setConfirmPin('');
        return setError('The two PINs do not match');
      }
      return void finishSignUp();
    };

    return (
      <div className="auth">
        <BackToTrackmarg />
        <h1 style={{ fontSize: 26, fontWeight: 800, margin: 0 }}>{title}</h1>
        <p className="auth-tag" style={{ marginBottom: 0 }}>
          {isConfirm
            ? 'Type it once more. You will sign in with your phone number and this PIN.'
            : '4 to 6 digits. You sign in with your phone number and this PIN - keep it to yourself.'}
        </p>

        <PinDots filled={value.length} />
        <ErrorText>{error}</ErrorText>

        <PinPad value={value} onChange={setValue} onSubmit={advance} />

        <div style={{ height: 18 }} />
        <button className="btn" onClick={advance} disabled={busy || value.length < 4}>
          {busy ? 'Creating your account…' : isConfirm ? 'Create account' : 'Next'}
        </button>
        <div style={{ height: 10 }} />
        <button
          className="btn btn--ghost"
          onClick={() => {
            setError(null);
            if (isConfirm) {
              setConfirmPin('');
              setStep('pin');
            } else {
              setPin('');
              setStep('details');
            }
          }}
          disabled={busy}
        >
          Back
        </button>
      </div>
    );
  }

  // ── Details ──────────────────────────────────────────────────────────────
  const heading = {
    create: 'Start a partnership',
    join: 'Join a partnership',
    individual: 'Create an individual record',
  }[mode];

  return (
    <div className="auth">
      <BackToTrackmarg />
      <h1 style={{ fontSize: 28, fontWeight: 800, margin: '0 0 4px' }}>{heading}</h1>
      <p className="auth-tag">
        {mode === 'create'
          ? 'Once you are in, you can send your partner a private invite link.'
          : mode === 'join'
            ? 'Open the invite link your partner sent you, or paste it here. Each link works once.'
            : 'First, your own Ledger+ account — the records you keep are private to it. The people you add need no account of their own.'}
      </p>

      <ErrorText>{error}</ErrorText>

      <div className="field">
        <label className="field-label" htmlFor="name">Full name</label>
        <input id="name" className="input" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" placeholder="Your name" />
      </div>

      {mode === 'create' && (
        <div className="field">
          <label className="field-label" htmlFor="business">Business name (optional)</label>
          <input id="business" className="input" value={businessName} onChange={(e) => setBusinessName(e.target.value)} placeholder="Business name (optional)" />
        </div>
      )}

      {mode === 'join' && (
        <div className="field">
          <label className="field-label" htmlFor="invite">Invite link</label>
          <input
            id="invite"
            className="input"
            value={inviteToken}
            onChange={(e) => setInviteToken(e.target.value.trim())}
            placeholder="Paste the link your partner sent"
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
          />
        </div>
      )}

      <div className="field">
        <label className="field-label" htmlFor="phone">Phone number</label>
        <input
          id="phone"
          className="input"
          value={phone}
          inputMode="numeric"
          onChange={(e) => setPhone(e.target.value.replace(/[^0-9]/g, ''))}
          autoComplete="tel"
          placeholder="Phone number"
        />
      </div>

      <button className="btn" onClick={() => setStep('pin')} disabled={!detailsValid() || busy}>
        Continue
      </button>
      <div style={{ height: 10 }} />
      <button className="btn btn--ghost" onClick={() => reset('choose')}>Back</button>
    </div>
  );
}
