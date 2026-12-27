import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Where someone lands the first time they get inside the app. Small, but it is the only thing
 * standing between "Create an individual record" on the welcome screen and a partnership
 * dashboard the user never asked about - and it runs exactly once, at a moment (registration
 * completing) that is awkward to reach by hand.
 */

// Node has no DOM. A Map-backed stand-in is enough: the module only ever uses these three.
function installStorage() {
  const store = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  return store;
}

const { setPostAuthLanding, takePostAuthLanding } = await import('./postAuth');

describe('post-auth landing', () => {
  beforeEach(() => installStorage());

  it('has nothing to say for an ordinary sign-in', () => {
    expect(takePostAuthLanding()).toBeNull();
  });

  it('carries the individual-records path across the signed-out to ready transition', () => {
    setPostAuthLanding('/people');
    expect(takePostAuthLanding()).toBe('/people');
  });

  it('is consumed once, so a later reload opens Home like every other session', () => {
    setPostAuthLanding('/people');
    expect(takePostAuthLanding()).toBe('/people');
    expect(takePostAuthLanding()).toBeNull();
  });

  it('survives storage being unavailable rather than failing a registration', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    });
    expect(() => setPostAuthLanding('/people')).not.toThrow();
    // Falls back to the default landing, which is Home - the pre-existing behaviour.
    expect(takePostAuthLanding()).toBeNull();
  });
});
