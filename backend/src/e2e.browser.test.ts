// Real browser (Chromium via Playwright) driving the BUILT app against the real API and
// PostgreSQL: offline saving, browser restart, network flapping, reconnect, and a stale session.
//
// Run with `npm run test:e2e` (builds the web app first). Skipped in the normal `npm test` run
// because it needs the built bundle and a downloaded browser.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import request from 'supertest';
import { buildApp } from './app.js';
import { prisma } from './db/prisma.js';
import { config } from './env.js';
import { addEntryOk, authed, createIndividual, createSolo, key, purgeGroup, uniquePhone } from './test/helpers.js';

const enabled = process.env.E2E === '1' && fs.existsSync(path.join(config.distDir, 'index.html'));

describe.skipIf(!enabled)('browser: offline-first ledger', () => {
  let server: Server;
  let base = '';
  const groups: string[] = [];
  const profiles: string[] = [];

  beforeAll(async () => {
    server = buildApp().listen(0);
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server?.close();
    for (const g of groups) await purgeGroup(g).catch(() => undefined);
    for (const dir of profiles) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      } catch {
        /* Chromium can hold a profile file briefly after close on Windows; it is in the temp dir. */
      }
    }
    await prisma.$disconnect();
  });

  async function launch(profile: string, token: string) {
    const { chromium } = await import('playwright');
    const context = await chromium.launchPersistentContext(profile, { headless: true, baseURL: base });
    // A signed-in device: the stored token plus the one-shot unlock grant the app already
    // supports, set before any page script runs, on every load.
    await context.addInitScript((t: string) => {
      localStorage.setItem('ledgerplus.token', t);
      sessionStorage.setItem('ledgerplus.unlockGrant', '1');
    }, token);
    const page = context.pages()[0] ?? (await context.newPage());
    return { context, page };
  }

  /// Makes only the API unreachable while the page itself still loads - what the packaged Android
  /// app sees, since its UI is bundled on the device.
  async function blockApi(context: import('playwright').BrowserContext, blocked: boolean) {
    if (blocked) await context.route('**/api/**', (route) => route.abort('internetdisconnected'));
    else await context.unroute('**/api/**');
  }

  /// The app sends every fresh load to Home once unlocked, so tests open Home, wait for the app to
  /// be ready, and then navigate inside it the way a tap would (through the router).
  async function openApp(page: import('playwright').Page) {
    await page.goto('/');
    await page.getByRole('navigation', { name: 'Main' }).waitFor();
  }

  async function appNavigate(page: import('playwright').Page, to: string) {
    await page.evaluate((target: string) => {
      window.history.pushState({}, '', target);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, to);
  }

  async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 30_000): Promise<T> {
    const start = Date.now();
    let value = await fn();
    while (!ok(value)) {
      if (Date.now() - start > ms) throw new Error(`Timed out; last value ${JSON.stringify(value)}`);
      await new Promise((r) => setTimeout(r, 250));
      value = await fn();
    }
    return value;
  }

  it('individual record: offline save survives a browser restart and network flapping, then syncs exactly once', { timeout: 300_000 }, async () => {
    const owner = await createSolo('Browser Owner');
    groups.push(owner.groupId);
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-e2e-'));
    profiles.push(profile);

    let { context, page } = await launch(profile, owner.a.token);
    await openApp(page);
    await appNavigate(page, '/add-ledger');
    await page.getByText('Individual record').click();
    await page.fill('#person-name', 'Rahul');
    await page.getByRole('button', { name: 'Create record' }).click();
    await page.waitForURL(/\/people\/[A-Za-z0-9-]+$/);
    const personId = page.url().split('/').pop()!;
    await waitFor(() => prisma.ledgerPerson.count({ where: { id: personId } }), (n) => n === 1);
    await page.getByText('No outstanding amount').waitFor();

    // Offline: record an expense.
    await context.setOffline(true);
    await page.getByRole('button', { name: 'Add entry' }).click();
    await page.fill('#ind-amount', '500');
    await page.getByRole('button', { name: 'Save entry' }).click();
    await page.getByText('Saved on this device').first().waitFor();
    await page.getByRole('button', { name: /Back to/ }).click();
    await page.getByText('Rahul owes you').waitFor();
    await page.getByText('₹500 pending sync').waitFor();
    expect(await prisma.individualEntry.count({ where: { ownerUserId: owner.a.userId } })).toBe(0);

    // Browser restart while the API is still unreachable: the entry is still there.
    await context.close();
    ({ context, page } = await launch(profile, owner.a.token));
    await blockApi(context, true);
    await openApp(page);
    await appNavigate(page, `/people/${personId}`);
    await page.getByText('₹500 pending sync').waitFor();
    expect(await prisma.individualEntry.count({ where: { ownerUserId: owner.a.userId } })).toBe(0);

    // Two more offline entries, then the network flaps before settling online.
    await context.setOffline(true);
    for (const amount of ['200', '150']) {
      await page.getByRole('button', { name: 'Add entry' }).click();
      if (amount === '150') {
        await page.getByRole('radio', { name: 'Payment' }).click();
        await page.getByRole('radio', { name: /Rahul paid you/ }).click();
      }
      await page.fill('#ind-amount', amount);
      await page.getByRole('button', { name: 'Save entry' }).click();
      await page.getByRole('button', { name: /Back to/ }).click();
    }
    await blockApi(context, false);
    for (let i = 0; i < 6; i++) {
      await context.setOffline(i % 2 === 0);
      await new Promise((r) => setTimeout(r, 150));
    }
    await context.setOffline(false);

    // Reconnected: everything syncs automatically, exactly once.
    await waitFor(() => prisma.individualEntry.count({ where: { ownerUserId: owner.a.userId } }), (n) => n === 3, 60_000);
    await new Promise((r) => setTimeout(r, 3000));
    expect(await prisma.individualEntry.count({ where: { ownerUserId: owner.a.userId } })).toBe(3);
    const record = (await request(buildApp()).get(`/api/individual/records/${personId}`).set(authed(owner.a.token))).body.record;
    expect(record.verdict.summary).toBe('Rahul owes you ₹550');
    await openApp(page);
    await appNavigate(page, `/people/${personId}`);
    await page.getByText('Rahul owes you').waitFor();
    await page.getByText('₹550', { exact: true }).waitFor();
    expect(await page.getByText('pending sync').count()).toBe(0);
    await context.close();
  });

  /// The individual-record screens existed long before anything pointed at them: the welcome
  /// screen offered a partnership or nothing, so the only way to People was to already be
  /// inside. This walks the whole path a new user actually takes - landing screen, register,
  /// add a person, record money - with no token planted and no URL typed by hand.
  it('welcome screen: a new user reaches individual records without a partner or a group code', { timeout: 300_000 }, async () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-e2e-'));
    profiles.push(profile);
    const { chromium } = await import('playwright');
    const context = await chromium.launchPersistentContext(profile, { headless: true, baseURL: base });
    const page = context.pages()[0] ?? (await context.newPage());
    const phone = uniquePhone();

    // Signed out: both ways in are named and explained before either is chosen.
    await page.goto('/');
    await page.getByText('Keep track of money, together or individually.').waitFor();
    await page.getByRole('button', { name: 'Start a new partnership' }).waitFor();
    await page.getByRole('button', { name: 'Join with an invite link' }).waitFor();
    await page.getByRole('button', { name: 'Create an individual record' }).click();

    // Identity only - no group code is asked for, because none is theirs to know.
    await page.getByRole('heading', { name: 'Create an individual record' }).waitFor();
    expect(await page.locator('#code').count()).toBe(0);
    await page.fill('#name', 'Solo Owner');
    await page.fill('#phone', phone);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.keyboard.type('1234');
    await page.getByRole('button', { name: 'Next' }).click();
    await page.keyboard.type('1234');
    await page.getByRole('button', { name: 'Create account' }).click();

    // Registration lands them on People, not the partnership dashboard.
    await page.waitForURL(/\/people$/, { timeout: 60_000 });
    await page.getByText("Private records for people who don't use Ledger+").waitFor();
    const owner = await prisma.user.findFirstOrThrow({ where: { phone } });
    groups.push(owner.groupId);

    // Add a person who has no Ledger+ account of their own. No "what kind of ledger?" step:
    // they registered for individual records, so + is already the person form.
    await page.getByRole('button', { name: 'Add person' }).click();
    await page.waitForURL(/\/people\/new$/);
    expect(await page.getByText('Partnership ledger').count()).toBe(0);
    await page.fill('#person-name', 'Sarthak');
    await page.getByRole('button', { name: 'Create record' }).click();
    // Not just /people/<something>: the form itself lives at /people/new, which matches that.
    await page.waitForURL(/\/people\/(?!new$)[A-Za-z0-9-]+$/);
    const personId = page.url().split('/').pop()!;
    await page.getByText('No outstanding amount').waitFor();
    await waitFor(() => prisma.ledgerPerson.count({ where: { id: personId } }), (n) => n === 1);
    // The person is a record, not an account: nobody was signed up on their behalf.
    expect(await prisma.user.count({ where: { name: 'Sarthak' } })).toBe(0);

    // Money moves, and the verdict says plainly which way.
    await page.getByRole('button', { name: 'Add entry' }).click();
    await page.fill('#ind-amount', '2500');
    await page.getByRole('button', { name: 'Save entry' }).click();
    await page.getByText('Sarthak owes you').waitFor();
    // Scoped to the hero: the same figure also appears in the entry row below it.
    await page.locator('.record-balance').getByText('₹2,500', { exact: true }).waitFor();
    await waitFor(
      () => prisma.individualEntry.count({ where: { ownerUserId: owner.id } }),
      (n) => n === 1,
      60_000,
    );

    // Nobody can join an individual account - not with its internal code, not at all. (This used
    // to succeed, and turned the account into a "partnership" with a stranger in it: audit C-2.)
    const joiner = await request(buildApp()).post('/api/auth/register').send({
      mode: 'join',
      name: 'Would-be Partner',
      phone: uniquePhone(),
      groupCode: (await prisma.group.findFirstOrThrow({ where: { id: owner.groupId } })).code,
      pin: '1234',
      confirmPin: '1234',
    });
    expect(joiner.status).toBe(400);
    expect(joiner.body.code).toBe('INVITE_REQUIRED');
    expect(await prisma.ledgerMember.count({ where: { groupId: owner.groupId } })).toBe(1);
    // ...and the screen in front of the owner is still their own records.
    await page.locator('.record-balance').getByText('₹2,500', { exact: true }).waitFor();

    await context.close();
  });

  /// Correcting an entry used to end at a button reading "Working…" that never came back: the
  /// sheet was handed one flag for both "a request is in flight" and "this form is not filled in
  /// yet", so an empty reason box rendered as a request that had hung. This drives the whole
  /// path in a real browser - open, retype the amount, give a reason, submit - and then checks
  /// what the server actually holds.
  it('individual record: a correction completes, closes the sheet, and moves the verdict', { timeout: 300_000 }, async () => {
    const owner = await createSolo('Correction Owner');
    groups.push(owner.groupId);
    const api = request(buildApp());
    const person = await api
      .post('/api/individual/records')
      .set(authed(owner.a.token))
      .set('Idempotency-Key', key())
      .send({ displayName: 'Meena' });
    expect(person.status).toBe(201);
    const personId = person.body.record.id as string;
    const entry = await api
      .post(`/api/individual/records/${personId}/entries`)
      .set(authed(owner.a.token))
      .set('Idempotency-Key', key())
      .send({ kind: 'expense', amount: '1000', date: '2026-09-19', notes: 'materials' });
    expect(entry.status).toBe(201);

    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-e2e-'));
    profiles.push(profile);
    const { context, page } = await launch(profile, owner.a.token);
    await openApp(page);

    // Every tab of the bottom bar sits on one row. Settings used to fall below Home, because the
    // grid named four columns while the bar had five tabs. Checked on a tabbed screen - a
    // person's record is pushed on top of them and carries no bar by design.
    const tabs = page.getByRole('navigation', { name: 'Main' }).getByRole('link');
    expect(await tabs.count()).toBe(5);
    const tops = await tabs.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1);
    const settings = await page.getByRole('link', { name: 'Settings' }).boundingBox();
    const home = await page.getByRole('link', { name: 'Home' }).boundingBox();
    expect(Math.round(settings!.y)).toBe(Math.round(home!.y));
    expect(settings!.x).toBeGreaterThan(home!.x);

    await appNavigate(page, `/people/${personId}`);
    await page.locator('.record-balance').getByText('₹1,000', { exact: true }).waitFor();

    await page.getByRole('button', { name: 'Correct' }).first().click();
    await page.getByRole('heading', { name: 'Correct this entry?' }).waitFor();

    // Before a reason is typed the button is unavailable - but it says what it does, and says
    // why it cannot be pressed yet. It must never claim to be working.
    const save = page.getByRole('button', { name: 'Save correction' });
    await save.waitFor();
    expect(await save.isDisabled()).toBe(true);
    expect(await page.getByRole('button', { name: 'Working…' }).count()).toBe(0);
    await page.getByText('Enter a reason of at least 3 characters.').waitFor();

    await page.fill('#correct-amount', '1500');
    await page.fill('#correct-reason', 'wrong amount on the bill');
    expect(await save.isEnabled()).toBe(true);
    await save.click();

    // The request completes: the sheet closes on its own and the verdict is the corrected figure.
    await page.getByRole('heading', { name: 'Correct this entry?' }).waitFor({ state: 'detached', timeout: 60_000 });
    await page.locator('.record-balance').getByText('₹1,500', { exact: true }).waitFor({ timeout: 60_000 });
    await page.getByText('Meena owes you').waitFor();
    await page.getByText('· correction').first().waitFor();

    // History keeps the original, voided with its reason, and adds the replacement. One
    // correction, one new row - the retry guard did not let a second through.
    const entries = await prisma.individualEntry.findMany({
      where: { ownerUserId: owner.a.userId },
      orderBy: { createdAt: 'asc' },
    });
    expect(entries).toHaveLength(2);
    expect(entries[0].voidedAt).not.toBeNull();
    expect(entries[0].voidReason).toBe('wrong amount on the bill');
    expect(Number(entries[1].amount)).toBe(1500);
    expect(entries[1].replacesEntryId).toBe(entries[0].id);
    expect(
      (await api.get(`/api/individual/records/${personId}`).set(authed(owner.a.token))).body.record.verdict.summary,
    ).toBe('Meena owes you ₹1,500');

    // A correction that fails comes back to a usable sheet: the message is in it, the button
    // reads its own label again, and nothing was written.
    await page.getByRole('button', { name: 'Correct' }).first().click();
    await page.fill('#correct-amount', '1700');
    await page.fill('#correct-reason', 'this one will fail');
    await context.route('**/api/individual/records/*/entries/*/correct', (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Server error. Try again.' }) }),
    );
    await page.getByRole('button', { name: 'Save correction' }).click();
    await page.getByText('Server error. Try again.').waitFor({ timeout: 30_000 });
    await page.getByRole('heading', { name: 'Correct this entry?' }).waitFor();
    expect(await page.getByRole('button', { name: 'Working…' }).count()).toBe(0);
    expect(await page.getByRole('button', { name: 'Save correction' }).isEnabled()).toBe(true);
    expect(await prisma.individualEntry.count({ where: { ownerUserId: owner.a.userId } })).toBe(2);

    // Cancel is still a way out, and the failed attempt left nothing behind.
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('heading', { name: 'Correct this entry?' }).waitFor({ state: 'detached' });
    await context.unroute('**/api/individual/records/*/entries/*/correct');
    await context.close();
  });

  /// Signing in was a group-code form and nothing else, which locked out the very people the
  /// individual path was built for: their group code is made for them and never shown. This is
  /// the whole return journey - register, sign out, sign back in with phone number and PIN.
  it('sign-in: an account created here signs back in with its phone number and PIN, and lands on its own dashboard', { timeout: 300_000 }, async () => {
    const phone = uniquePhone();
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-e2e-'));
    profiles.push(profile);
    const { chromium } = await import('playwright');
    const context = await chromium.launchPersistentContext(profile, { headless: true, baseURL: base });
    const page = context.pages()[0] ?? (await context.newPage());

    // Create an individual account in the browser: details, then a PIN chosen and confirmed.
    await page.goto('/');
    await page.getByRole('button', { name: 'Create an individual record' }).click();
    await page.fill('#name', 'Returning Solo');
    await page.fill('#phone', phone);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.keyboard.type('2468');
    await page.getByRole('button', { name: 'Next' }).click();
    await page.keyboard.type('2468');
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.waitForURL(/\/people$/, { timeout: 60_000 });
    const owner = await prisma.user.findFirstOrThrow({ where: { phone } });
    groups.push(owner.groupId);

    // Sign out.
    await appNavigate(page, '/settings');
    await page.getByText('Logout').click();
    await page.getByRole('button', { name: 'Log out' }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    // A wrong PIN is refused, and says so.
    await page.fill('#signin-phone', phone);
    await page.locator('#signin-phone').blur();
    await page.keyboard.type('1111');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByText('Wrong phone number or PIN').waitFor({ timeout: 60_000 });

    // The right one signs in. Typed on the keypad's own buttons this time.
    for (const digit of '2468') await page.locator('.keypad').getByRole('button', { name: digit, exact: true }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('heading', { name: 'My money' }).waitFor({ timeout: 60_000 });
    expect(new URL(page.url()).pathname).toBe('/');
    expect(await page.getByText('Invite your partner').count()).toBe(0);
    const session = await prisma.session.findFirstOrThrow({ where: { userId: owner.id, revokedAt: null }, orderBy: { createdAt: 'desc' } });
    expect(session.authMethod).toBe('pin');

    // Three tabs, on one row, all of them this product's.
    const tabs = page.getByRole('navigation', { name: 'Main' }).getByRole('link');
    expect(await tabs.evaluateAll((els) => els.map((el) => el.textContent?.trim()))).toEqual([
      'My money',
      'People',
      'Settings',
    ]);
    const navTops = await tabs.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
    expect(Math.max(...navTops) - Math.min(...navTops)).toBeLessThanOrEqual(1);

    await page.getByRole('link', { name: 'People' }).click();
    await page.getByText("Private records for people who don't use Ledger+").waitFor();
    await context.close();
  });

  /// A device that is already signed in opens on the lock screen, and the PIN typed there opens the
  /// books.
  it('a signed-in device: PIN at the lock screen, then the dashboard', { timeout: 300_000 }, async () => {
    const solo = await createSolo('Lock Screen Owner');
    groups.push(solo.groupId);

    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-e2e-'));
    profiles.push(profile);
    const { chromium } = await import('playwright');
    const context = await chromium.launchPersistentContext(profile, { headless: true, baseURL: base });
    // Only the stored token - no unlock grant: this is a plain app launch.
    await context.addInitScript((t: string) => localStorage.setItem('ledgerplus.token', t), solo.a.token);
    const page = context.pages()[0] ?? (await context.newPage());

    // Headings on the dark auth photo are light text, in the light theme too. (They inherited
    // body's near-black and were all but invisible.)
    const lightText = async (name: string) => {
      const rgb = await page.getByRole('heading', { name }).evaluate((el) => getComputedStyle(el).color);
      const [r, g, b] = (rgb.match(/\d+/g) ?? []).map(Number);
      expect(0.2126 * r + 0.7152 * g + 0.0722 * b, `${name} heading colour ${rgb}`).toBeGreaterThan(180);
    };
    await page.goto('/');
    await page.getByText('Enter your PIN to unlock.').waitFor();
    await lightText('Ledger+');
    await page.keyboard.type('4821');
    await page.getByRole('button', { name: 'Unlock' }).click();
    await page.getByText('Total business profit').waitFor({ timeout: 60_000 });
    await context.close();
  });

  /// An individual record is a different product from a partnership, and the screen has to say
  /// so on its own: a person's name, one outstanding figure, the period it belongs to, and no
  /// word anywhere implying the person holds an account or shares a group. This walks the whole
  /// lifecycle the redesign introduced - settle, start a new session, and what each leaves
  /// behind - and checks the vocabulary while it is there.
  it('individual record: reads as a private record, and its session lifecycle is confirmed and safe', { timeout: 300_000 }, async () => {
    const owner = await createSolo('Lifecycle Owner');
    groups.push(owner.groupId);
    const api = request(buildApp());
    const person = await api.post('/api/individual/records').set(authed(owner.a.token)).set('Idempotency-Key', key())
      .send({ displayName: 'Sarthak Kadam' });
    const personId = person.body.record.id as string;
    const entry = await api.post(`/api/individual/records/${personId}/entries`).set(authed(owner.a.token)).set('Idempotency-Key', key())
      .send({ kind: 'expense', amount: '1500', date: '2026-09-19', notes: 'parts' });
    expect(entry.status).toBe(201);

    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-e2e-'));
    profiles.push(profile);
    const { context, page } = await launch(profile, owner.a.token);
    await openApp(page);

    // The People tab does not borrow the partnership's two-figure symbol: its glyph is one
    // person beside the card you keep about them, which is a different thing and looks it.
    expect(await page.locator('nav.bottom-nav a[href="/people"] rect').count()).toBe(1);
    expect(await page.locator('nav.bottom-nav a[href="/people"] circle').count()).toBe(1);

    await appNavigate(page, `/people/${personId}`);

    // ── A. It reads as a personal record, not a partnership ledger ──────────
    await page.locator('h1.record-name').getByText('Sarthak Kadam').waitFor();
    await page.getByText('Personal record').waitFor();
    await page.getByText('Outstanding').first().waitFor();
    await page.locator('.record-balance').getByText('₹1,500', { exact: true }).waitFor();
    await page.getByText('Sarthak Kadam owes you').waitFor();

    // The person's name is a name. Nothing on this screen calls them a partner, mentions a
    // partnership or a group, or shows a code - none of which they have.
    const words = (await page.locator('.screen').innerText()).toLowerCase();
    for (const forbidden of ['partner', 'partnership', 'group code', 'shared ledger', 'group']) {
      expect(words, `individual record must not say "${forbidden}"`).not.toContain(forbidden);
    }
    for (const action of ['Add entry', 'Settle', 'Start new session', 'Write off']) {
      await page.getByRole('button', { name: action, exact: true }).waitFor();
    }
    await page.getByText('Current session').waitFor();
    await page.getByText(/Started .* · 1 entry/).waitFor();
    await page.getByText('Activity').waitFor();

    // ── B. A balance never disappears by starting a new session (audit H-3) ──
    // Off while ₹1,500 is owed, and the screen says what to do instead.
    const sessionsBefore = await prisma.individualSession.count({ where: { ownerUserId: owner.a.userId } });
    expect(await page.getByRole('button', { name: 'Start new session', exact: true }).isDisabled()).toBe(true);
    await page.getByText('Record it as paid, or write it off, before starting a new session.').waitFor();

    // Writing off is asked first, needs a reason, and cancelling changes nothing.
    await page.getByRole('button', { name: 'Write off', exact: true }).click();
    await page.getByRole('heading', { name: 'Write off this balance?' }).waitFor();
    expect(await page.getByRole('button', { name: 'Write off', exact: true }).last().isDisabled()).toBe(true);
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('heading', { name: 'Write off this balance?' }).waitFor({ state: 'detached' });
    expect(await prisma.individualSession.count({ where: { ownerUserId: owner.a.userId } })).toBe(sessionsBefore);
    await page.locator('.record-balance').getByText('₹1,500', { exact: true }).waitFor();

    // ── C. Recording the payment: asked first, cancelling does nothing, confirming squares it ──
    await page.getByRole('button', { name: 'Settle', exact: true }).click();
    await page.getByRole('heading', { name: 'Record this as paid?' }).waitFor();
    await page.getByText('Sarthak Kadam paid you ₹1,500').waitFor();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('heading', { name: 'Record this as paid?' }).waitFor({ state: 'detached' });
    expect(await prisma.individualSession.count({ where: { ownerUserId: owner.a.userId, status: 'closed' } })).toBe(0);

    await page.getByRole('button', { name: 'Settle', exact: true }).click();
    await page.getByRole('heading', { name: 'Record this as paid?' }).waitFor();
    await page.selectOption('#settle-method', 'upi');
    await page.fill('#settle-reference', 'UPI 9911');
    await page.getByRole('button', { name: 'Record payment', exact: true }).click();
    await page.getByRole('heading', { name: 'Record this as paid?' }).waitFor({ state: 'detached', timeout: 60_000 });

    await page.locator('.record-balance').getByText('Settled — no outstanding amount').waitFor({ timeout: 60_000 });
    await page.locator('.record-balance').getByText('₹0', { exact: true }).waitFor();
    // The payment is a recorded event, not a flag.
    const event = await prisma.individualSettlement.findFirstOrThrow({ where: { ownerUserId: owner.a.userId } });
    expect(event).toMatchObject({ kind: 'settlement', direction: 'person_to_owner', method: 'upi', reference: 'UPI 9911' });
    expect(event.amount.toFixed(2)).toBe('1500.00');

    // The closed period is history, with its result and how it was paid, and the entry behind it
    // is still there.
    await page.getByText('Past sessions').waitFor();
    // Scoped to the card: entries from a closed period carry the same words as a tag, which is
    // how the activity list stays legible once there is more than one period to read.
    await page.locator('.session-card').getByText('Session 1').waitFor();
    await page.locator('.session-card').getByText('Paid', { exact: true }).waitFor();
    await page.locator('.session-card').getByText('Paid by UPI · UPI 9911').waitFor();
    await page.locator('.session-card').getByText('Sarthak Kadam owes you ₹1,500').waitFor();
    expect(await prisma.individualEntry.count({ where: { ownerUserId: owner.a.userId, voidedAt: null } })).toBe(1);

    // ── F. A closed session takes no more entries and cannot be edited ──────
    const closed = await prisma.individualSession.findFirstOrThrow({
      where: { ownerUserId: owner.a.userId, status: 'closed' },
    });
    const refused = await api.post(`/api/individual/records/${personId}/entries`).set(authed(owner.a.token))
      .set('Idempotency-Key', key())
      .send({ kind: 'expense', amount: '10', date: '2026-09-19', expectedSessionId: closed.id });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('SESSION_CHANGED');
    // Refused, not re-filed: the new period is still empty.
    expect(await prisma.individualEntry.count({ where: { sessionId: { not: closed.id }, ownerUserId: owner.a.userId } })).toBe(0);
    // And the entry of the closed period no longer offers Correct or Void. (A fresh load always
    // opens Home, so the record is re-entered through the router the way a tap would.)
    await openApp(page);
    await appNavigate(page, `/people/${personId}`);
    await page.getByText('Past sessions').waitFor();
    expect(await page.getByRole('button', { name: 'Correct' }).count()).toBe(0);
    expect(await page.getByRole('button', { name: 'Void' }).count()).toBe(0);

    // ── B (continued). The new period starts at zero and only counts its own ──
    await page.getByRole('button', { name: 'Add entry' }).click();
    await page.fill('#ind-amount', '300');
    await page.getByRole('button', { name: 'Save entry' }).click();
    // Scoped to the balance block: the same sentence also appears on the closed session's card.
    await page.locator('.record-balance').getByText('Sarthak Kadam owes you').waitFor({ timeout: 60_000 });
    await page.locator('.record-balance').getByText('₹300', { exact: true }).waitFor({ timeout: 60_000 });
    // 300, not 1,800: the settled period did not come along.
    expect(await page.locator('.record-balance').getByText('₹1,800').count()).toBe(0);

    // ── E. Voiding: the entry stays, struck through, and the balance follows ──
    await page.getByRole('button', { name: 'Void' }).first().click();
    await page.getByRole('heading', { name: 'Void this entry?' }).waitFor();
    await page.fill('#correct-reason', 'recorded twice');
    await page.getByRole('button', { name: 'Void', exact: true }).last().click();
    await page.getByRole('heading', { name: 'Void this entry?' }).waitFor({ state: 'detached', timeout: 60_000 });
    await page.locator('.record-balance').getByText('Settled — no outstanding amount').waitFor({ timeout: 60_000 });
    await page.getByText('voided: recorded twice').waitFor();
    expect(await page.locator('.entry-row--voided').count()).toBe(1);

    await context.close();
  });

  /// The Add Entry form's type selector is the partnership control, not a lookalike: same
  /// classes, same tokens, so red means the same thing on both screens. Compared by reading the
  /// colours the browser actually computes on each, rather than by trusting the class names.
  it('add entry: the individual type selector renders in the partnership colours', { timeout: 300_000 }, async () => {
    const owner = await createSolo('Palette Owner');
    groups.push(owner.groupId);
    const person = await request(buildApp()).post('/api/individual/records').set(authed(owner.a.token))
      .set('Idempotency-Key', key()).send({ displayName: 'Palette Person' });
    const personId = person.body.record.id as string;

    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-e2e-'));
    profiles.push(profile);
    const { context, page } = await launch(profile, owner.a.token);

    const shade = (selector: string) =>
      page.locator(selector).evaluate((el) => {
        const style = getComputedStyle(el as Element);
        return { background: style.backgroundColor, color: style.color };
      });

    // What the partnership form does with its two types.
    await openApp(page);
    await appNavigate(page, '/add');
    await page.locator('.type-toggle').waitFor();
    const partnershipIn = await shade(".type-toggle button.type-in[aria-pressed='true']");
    await page.getByRole('button', { name: 'Expense' }).click();
    const partnershipOut = await shade(".type-toggle button.type-out[aria-pressed='true']");
    expect(partnershipIn.background).not.toBe(partnershipOut.background);

    // The individual form, reached the way a person reaches it, so leaving it lands back on the
    // record rather than wherever this test happened to come from.
    await appNavigate(page, `/people/${personId}`);
    await page.getByRole('button', { name: 'Add entry' }).click();
    await page.waitForURL(/\/people\/[A-Za-z0-9-]+\/add$/);
    await page.locator('.type-toggle').waitFor();
    const expense = await shade(".type-toggle button.type-out[aria-pressed='true']");
    expect(expense).toEqual(partnershipOut);

    await page.getByRole('radio', { name: 'Incoming' }).click();
    const incoming = await shade(".type-toggle button.type-in[aria-pressed='true']");
    expect(incoming).toEqual(partnershipIn);

    // Only the chosen type is coloured; the others sit in the neutral state.
    expect(await page.locator(".type-toggle button[aria-pressed='true']").count()).toBe(1);

    await page.getByRole('radio', { name: 'Payment' }).click();
    const payment = await shade(".type-toggle button.type-neutral[aria-pressed='true']");
    expect(payment.background).not.toBe(partnershipIn.background);
    expect(payment.background).not.toBe(partnershipOut.background);
    // Its direction is asked separately, in the same control and the same two colours.
    expect(await shade(".type-toggle button.type-in[aria-pressed='true']")).toEqual(partnershipIn);

    // Switching type does not disturb saving.
    await page.getByRole('radio', { name: 'Expense' }).click();
    await page.fill('#ind-amount', '75');
    await page.getByRole('button', { name: 'Save entry' }).click();
    await page.getByText('Palette Person owes you').waitFor({ timeout: 60_000 });
    await waitFor(
      () => prisma.individualEntry.count({ where: { ownerUserId: owner.a.userId } }),
      (n) => n === 1,
      60_000,
    );
    await context.close();
  });

  /// The separation, checked from both sides at once.
  ///
  /// An individual account was being handed the partnership dashboard: business profit, partner
  /// cards, and a card inviting them to share "this Trackmarg group code" with a partner they do
  /// not have. The group behind an individual account exists so that signing in works; it is not
  /// something they have, and it must never appear. What makes this test worth having is the
  /// second half - the same words must still be there for a partnership, or the fix would just
  /// be a deletion.
  it('individual mode: no partnership anywhere, while a partnership keeps every bit of it', { timeout: 300_000 }, async () => {
    const solo = await createIndividual('Private Owner');
    groups.push(solo.groupId);
    const api = request(buildApp());
    // Never sent to an individual client at all now; read from the database to prove it is not
    // printed anywhere either.
    const internalCode = (await prisma.group.findFirstOrThrow({ where: { id: solo.groupId } })).code;

    // Two people with money between them, so the dashboard has something to say.
    const owing = await api.post('/api/individual/records').set(authed(solo.a.token)).set('Idempotency-Key', key())
      .send({ displayName: 'Sarthak Kadam' });
    const owed = await api.post('/api/individual/records').set(authed(solo.a.token)).set('Idempotency-Key', key())
      .send({ displayName: 'Priya' });
    await api.post(`/api/individual/records/${owing.body.record.id}/entries`).set(authed(solo.a.token))
      .set('Idempotency-Key', key()).send({ kind: 'expense', amount: '5000', date: '2026-09-19' });
    await api.post(`/api/individual/records/${owed.body.record.id}/entries`).set(authed(solo.a.token))
      .set('Idempotency-Key', key()).send({ kind: 'incoming', amount: '1500', date: '2026-09-19' });

    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-e2e-'));
    profiles.push(profile);
    const { context, page } = await launch(profile, solo.a.token);
    await openApp(page);

    // ── The dashboard is a personal one ────────────────────────────────────
    await page.getByRole('heading', { name: 'My money' }).waitFor();
    await page.getByText('Net outstanding').waitFor();
    await page.locator('.record-balance').getByText('₹3,500', { exact: true }).waitFor();
    await page.locator('.money-half').filter({ hasText: 'Owed to you' }).getByText('₹5,000').waitFor();
    await page.locator('.money-half').filter({ hasText: 'You have to give' }).getByText('₹1,500').waitFor();
    await page.getByText('People who owe you the most').waitFor();
    await page.getByRole('button', { name: /Sarthak Kadam/ }).waitFor();
    await page.getByText('You have to give').first().waitFor();
    await page.getByRole('button', { name: /Priya/ }).waitFor();

    // ── Nothing partnership-shaped on any screen this account can reach ────
    const FORBIDDEN = [
      'invite your partner',
      'trackmarg group code',
      'group code',
      'shared ledger',
      'join with a group',
      'partner',
      'partnership',
      'business profit',
    ];
    const sweep = async (label: string) => {
      const text = (await page.locator('.shell').innerText()).toLowerCase();
      for (const word of FORBIDDEN) {
        expect(text, `${label} must not say "${word}"`).not.toContain(word);
      }
      // The code itself, not just the words for it.
      expect(text, `${label} must not print the group code`).not.toContain(internalCode.toLowerCase());
    };
    await sweep('the individual dashboard');

    // The tab bar offers this product's screens and no others.
    const tabs = await page.getByRole('navigation', { name: 'Main' }).getByRole('link')
      .evaluateAll((els) => els.map((el) => el.textContent?.trim()));
    expect(tabs).toEqual(['My money', 'People', 'Settings']);

    await appNavigate(page, '/people');
    await page.getByRole('heading', { name: 'People' }).waitFor();
    await sweep('People');

    await appNavigate(page, `/people/${owing.body.record.id}`);
    await page.locator('.record-balance').waitFor();
    await sweep('a person record');

    await appNavigate(page, '/settings');
    await page.getByRole('heading', { name: 'Settings' }).waitFor();
    await sweep('Settings');
    await page.getByText('Export records').waitFor();

    // ── Partnership screens are not reachable, however they are asked for ──
    for (const path of ['/ledger', '/reports', '/add-ledger', '/settle', '/settings/partners']) {
      await appNavigate(page, path);
      // Wait for the redirect itself: the 'My money' heading may still be on screen from the last
      // iteration, so waiting for it alone races the router on a slow machine.
      await expect.poll(() => new URL(page.url()).pathname, { message: `${path} must not open in individual mode`, timeout: 15_000 }).toBe('/');
      await page.getByRole('heading', { name: 'My money' }).waitFor();
    }

    // ── Adding a person asks nothing about ledgers ─────────────────────────
    await appNavigate(page, '/people');
    await page.getByRole('button', { name: 'Add person' }).click();
    await page.waitForURL(/\/people\/new$/);
    await page.locator('#person-name').waitFor();
    expect(await page.getByText('Partnership ledger').count()).toBe(0);
    await sweep('Add person');
    await context.close();

    // ── The partnership still has all of it ────────────────────────────────
    const firm = await createSolo('Firm Owner');
    groups.push(firm.groupId);
    await addEntryOk(firm.a.token, { type: 'received', amount: '1000.00' });
    const firmProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-e2e-'));
    profiles.push(firmProfile);
    const firmSession = await launch(firmProfile, firm.a.token);
    await openApp(firmSession.page);

    await firmSession.page.getByText('Total business profit').waitFor();
    // Inviting a partner is a private, single-use link now - not a code anyone can type (C-2).
    await firmSession.page.getByText('Invite your partner').waitFor();
    await firmSession.page.getByRole('button', { name: 'Create invite link' }).click();
    const inviteLink = await firmSession.page.getByLabel('Invite link').inputValue({ timeout: 60_000 });
    expect(inviteLink).toMatch(/\/#\/join\?invite=[A-Za-z0-9_-]{43}$/);
    await firmSession.page.getByText('Partners').first().waitFor();

    // The link is the whole of joining: opening it signs a new partner straight into this
    // partnership, in a fresh browser, with nothing typed but a name, phone and PIN.
    const joinProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-e2e-'));
    profiles.push(joinProfile);
    const { chromium } = await import('playwright');
    const joinContext = await chromium.launchPersistentContext(joinProfile, { headless: true, baseURL: base });
    const joinPage = joinContext.pages()[0] ?? (await joinContext.newPage());
    await joinPage.goto(`/${new URL(inviteLink).hash}`);
    await joinPage.getByRole('heading', { name: 'Join a partnership' }).waitFor();
    expect(await joinPage.locator('#invite').inputValue()).toContain(inviteLink.split('invite=')[1]);
    await joinPage.fill('#name', 'Firm Partner');
    await joinPage.fill('#phone', uniquePhone());
    await joinPage.getByRole('button', { name: 'Continue' }).click();
    await joinPage.keyboard.type('2580');
    await joinPage.getByRole('button', { name: 'Next' }).click();
    await joinPage.keyboard.type('2580');
    await joinPage.getByRole('button', { name: 'Create account' }).click();
    await joinPage.getByText('Total business profit').waitFor({ timeout: 60_000 });
    expect(await prisma.ledgerMember.count({ where: { groupId: firm.groupId } })).toBe(2);
    await joinContext.close();

    const firmTabs = await firmSession.page.getByRole('navigation', { name: 'Main' }).getByRole('link')
      .evaluateAll((els) => els.map((el) => el.textContent?.trim()));
    expect(firmTabs).toEqual(['Home', 'Ledger', 'People', 'Reports', 'Settings']);

    // And its Settings still configure a partnership.
    await appNavigate(firmSession.page, '/settings');
    await firmSession.page.getByText('Group code').waitFor();
    await firmSession.page.getByText('Manage Partners').waitFor();
    await firmSession.page.getByText('Export as PDF').waitFor();
    await firmSession.context.close();
  });

  it('partnership: an offline entry for a session settled meanwhile is flagged for review, not filed', { timeout: 300_000 }, async () => {
    const solo = await createSolo('Browser Partner');
    groups.push(solo.groupId);
    const api = request(buildApp());
    await api.post('/api/transactions').set(authed(solo.a.token)).set('Idempotency-Key', key())
      .send({ type: 'received', category: 'Sales', amount: '100.00', date: '2026-09-10' });

    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-e2e-'));
    profiles.push(profile);
    const { context, page } = await launch(profile, solo.a.token);
    await page.goto('/');
    await page.getByRole('button', { name: 'Add transaction' }).waitFor();

    await context.setOffline(true);
    await page.getByRole('button', { name: 'Add transaction' }).click();
    await page.fill('#amount', '75');
    await page.getByRole('button', { name: /Save Transaction/ }).click();
    await page.getByText(/saved offline/i).waitFor();

    // Elsewhere, the session is settled.
    expect((await api.post('/api/settlement/close').set(authed(solo.a.token))).status).toBe(201);

    await context.setOffline(false);
    await page.getByText(/Couldn't sync 1 entry/).waitFor({ timeout: 60_000 });
    expect(await prisma.ledgerTransaction.count({ where: { groupId: solo.groupId, amount: '75' } })).toBe(0);
    await context.close();
  });
});
