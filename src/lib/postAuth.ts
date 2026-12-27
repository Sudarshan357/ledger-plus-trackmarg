/// Where to send the user the first time they land inside the app after signing in.
///
/// Signing in always goes to Home (see the Shell in App.tsx) - Home answers "what is the state
/// of the business", which is why almost everyone opens the app. The exception is someone who
/// came in through "Create an individual record" on the welcome screen: they asked for People,
/// and dropping them on a partnership dashboard they never asked about loses the thread.
///
/// sessionStorage rather than router state or a context field: registration replaces the whole
/// signed-out tree (Shell swaps <WelcomeScreen/> for the router), so nothing in React survives
/// the transition. It is read exactly once and cleared, so a later manual reload still opens
/// Home like every other session.
const KEY = 'ledgerplus.postAuthLanding';

export function setPostAuthLanding(path: string): void {
  try {
    sessionStorage.setItem(KEY, path);
  } catch {
    /* Private-mode Safari and a blocked-storage browser both throw; landing on Home is a fine
       fallback and not worth failing a registration over. */
  }
}

/// Returns the pending landing path and forgets it. Null when there is none.
export function takePostAuthLanding(): string | null {
  try {
    const value = sessionStorage.getItem(KEY);
    if (value) sessionStorage.removeItem(KEY);
    return value;
  } catch {
    return null;
  }
}
