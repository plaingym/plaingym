// SPDX-License-Identifier: AGPL-3.0-only
import { createServer } from 'node:http';
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

// Billing, waiver and household pages in the built portal at 360 px, 768 px and 1280 px, as a payer and as an adult member.
const { chromium, expect } = await import(pathToFileURL(resolve('e2e/node_modules/@playwright/test/index.mjs')).href);
const { default: AxeBuilder } = await import(pathToFileURL(resolve('e2e/node_modules/@axe-core/playwright/dist/index.mjs')).href);
const output = resolve('coverage/portal/household-browser'), dist = resolve('apps/web/dist'); await mkdir(output, { recursive: true });
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ids = { gym: id(1), user: id(2), household: id(3), payer: id(4), child: id(5), adult: id(6), invoice: id(7), paid: id(8), template: id(9), signature: id(10) };
const bootstrap = { gym: { id: ids.gym, name: 'A long gym name that must fit on a phone', timezone: 'UTC', currency: 'USD', enabledModules: [] }, session: { userId: ids.user, displayName: 'Test User', roles: [], member: true }, login: { password: true, magicLink: false } };
const person = (memberId: string, firstName: string, dateOfBirth: string | null) => ({ id: memberId, firstName, lastName: 'Rivera-Montgomery', email: firstName.toLowerCase() + '.a.long.address@example.test',
  phone: '555-0100', sms: { phoneValid: false, phoneE164: null, notices: null, announcements: null }, dateOfBirth, photoKey: null, status: 'active', emergencyContacts: [{ name: 'Grandparent with a long name', relationship: null, phone: '555-0101' }], revision: 1 });
// Jordan is an imported adult with no recorded birth date: shown, but the payer may not edit or sign for them.
const people = [person(ids.payer, 'Pat', '1980-04-02'), person(ids.child, 'Kim', '2016-06-01'), person(ids.adult, 'Alex', '1990-01-01'), person(id(11), 'Jordan', null)];
// Kim and Alex have photos. The payer decides photos for themselves, Kim and Jordan (undated, with no payer login of
// their own); Alex decides only their own.
const photos: Record<string, string> = { [ids.child]: 'gym/members/kim/1', [ids.adult]: 'gym/members/alex/1' };
const portalPeople = (self: boolean) => people.map(member => ({ ...member, photoKey: photos[member.id] ?? null, manageable: self ? member.id === ids.adult : member.id !== ids.adult }));
const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const list = <T>(data: T[]) => ({ data, pagination: { limit: 100, offset: 0, total: data.length } });
const invoice = (invoiceId: string, number: number, status: string, paidAt: string | null) => ({ id: invoiceId, number, kind: 'cycle', status, dueOn: '2026-10-20', amountCents: 12_500, currency: 'USD', paidAt });
const template = { id: ids.template, name: 'Participation waiver and release of liability', kind: 'waiver', version: 3, body: 'I agree to the terms.\n'.repeat(20), retiredAt: null, createdAt: '2026-10-01T00:00:00.000Z' };
const snapshot = JSON.stringify({ template: { id: ids.template, name: template.name, kind: 'waiver', version: 3, body: 'I agree.' },
  member: { id: ids.child, firstName: 'Kim', lastName: 'Rivera-Montgomery', dateOfBirth: '2016-06-01' }, signer: { kind: 'guardian', name: 'Pat Rivera-Montgomery', relationship: 'Parent' },
  signedAt: '2026-10-02T00:00:00.000Z', commitmentEndsOn: null, signatureImage: { key: 'k', hash: 'a'.repeat(64) } });
const signature = { id: ids.signature, memberId: ids.child, templateId: ids.template, snapshot, snapshotHash: 'b'.repeat(64), signatureImageKey: 'k', signatureImageHash: 'a'.repeat(64), signedAt: '2026-10-02T00:00:00.000Z' };
let role: 'payer' | 'member' = 'payer';
let manualInvoice: { amountCents: number; currency: string } | undefined;
const api = (path: string): unknown => {
  const self = role === 'member';
  if (path === '/api/demo') return { data: { mode: 'disabled' } };
  if (path === '/api/auth/bootstrap') return { data: bootstrap };
  if (path === '/api/portal/households') return { data: { current: ids.household, households: [{ householdId: ids.household, name: 'Rivera household', role }] } };
  if (path === '/api/portal/context') return { data: self ? { role, householdId: ids.household, memberId: ids.adult } : { role, householdId: ids.household, memberId: ids.payer } };
  if (path === '/api/portal/invoices') return list([{ ...invoice(ids.invoice, 1042, 'past_due', null), ...manualInvoice }, invoice(ids.paid, 1041, 'partially_refunded', '2026-09-21T10:00:00.000Z')]);
  if (path === `/api/portal/invoices/${ids.invoice}`) return { data: { invoice: invoice(ids.invoice, 1042, 'past_due', null), lines: [
    { id: id(20), kind: 'membership', description: 'Unlimited adult membership with a long plan name', amountCents: 10_000, currency: 'USD', quantity: 1, taxRateMillionths: null, taxInclusive: null },
    { id: id(21), kind: 'tax', description: 'Sales tax', amountCents: 2500, currency: 'USD', quantity: 1, taxRateMillionths: 25_000, taxInclusive: false }] } };
  if (path === '/api/portal/payment-methods') return { data: [{ id: id(30), type: 'card', bankName: null, brand: 'visa', last4: '4242', expiryMonth: 4, expiryYear: 2029, isDefault: true }, { id: id(31), type: 'card', bankName: null, brand: null, last4: null, expiryMonth: null, expiryYear: null, isDefault: false }] };
  if (path === '/api/portal/household') return { data: { id: ids.household, name: 'Rivera household', email: 'payer@example.test', phone: null, sms: { phoneValid: false, phoneE164: null, notices: null }, address: { line1: '1 Main St', city: 'Springfield', countryCode: 'US' }, billingDay: 1, revision: 1 } };
  if (path === '/api/portal/members') return list(portalPeople(false));
  if (path === `/api/portal/members/${ids.adult}`) return { data: portalPeople(true)[2] };
  if (path.endsWith('/memberships')) return list([{ id: id(40), memberId: ids.child, planId: id(41), status: 'active', interval: 'monthly', startsOn: '2026-01-01', nextDueOn: '2026-11-01', trialEndsOn: null, commitmentEndsOn: null, revision: 1 }]);
  // Kim's credits for the payer, Alex's own for the adult member.
  if (path === '/api/portal/credits') return { data: [{ memberId: self ? ids.adult : ids.child, firstName: self ? 'Alex' : 'Kim', lastName: 'Rivera-Montgomery', balance: self ? 3 : 5, soonestExpiry: '2026-12-31T00:00:00.000Z' }] };
  if (path === '/api/portal/household/waivers/pending') return list([{ memberId: ids.child, template }, { memberId: ids.payer, template }, { memberId: id(11), template }]);
  if (path === '/api/portal/household/waivers') return list([signature]);
  if (path === '/api/portal/waivers/pending') return list([{ memberId: ids.adult, template }]);
  if (path === '/api/portal/waivers') return list([]);
  return undefined;
};
const server = createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (path.startsWith('/api/portal/members/') && path.endsWith('/photo')) { res.setHeader('Content-Type', 'image/png'); res.end(photo); return; }
  if (path.startsWith('/api/')) {
    // Every portal answer but the household lists names the household it was read for, as the server does.
    const answer = api(path), body = answer !== undefined && path.startsWith('/api/portal/') && path !== '/api/portal/households' ? { ...answer as object, householdId: ids.household } : answer;
    res.setHeader('Content-Type', 'application/json');
    if (body === undefined) res.statusCode = 404;
    res.end(JSON.stringify(body ?? { error: { code: 'not_found', message: 'Not found' } })); return;
  }
  if (path.startsWith('/assets/')) { res.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(await readFile(resolve(dist, 'assets', path.split('/').at(-1)!))); return; }
  if (path.startsWith('/portal/') && /\.(js|webmanifest|png)$/.test(path)) { res.statusCode = 404; res.end(); return; }
  res.setHeader('Content-Type', 'text/html'); res.end(await readFile(resolve(dist, 'index.html')));
});
await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing port');
const profile = await mkdtemp(resolve(output, 'profile-'));
if (!profile.startsWith(output + sep)) throw new Error('Unexpected profile directory');
const origin = `http://127.0.0.1:${address.port}`, browser = await chromium.launchPersistentContext(profile, { channel: process.env.E2E_BROWSER_CHANNEL, headless: true });
const errors: string[] = [];
type FixtureRoute = { request(): { method(): string }; continue(): Promise<void>; fulfill(options: { status?: number; headers?: Record<string, string>; json: unknown }): Promise<void> };
try {
  const page = await browser.newPage(); page.on('pageerror', (error: Error) => errors.push(error.message));
  for (const width of [360, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const check = async (name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name).toBe(true);
      expect(await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('button,input,select,a')].filter(element => !element.classList.contains('sr-only') && element.getClientRects().length
        && element.getBoundingClientRect().height < 44 && !(element instanceof HTMLInputElement && element.type === 'checkbox')).map(element => element.outerHTML.slice(0, 120))), name).toEqual([]);
      expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations, name).toEqual([]);
      await page.screenshot({ path: resolve(output, `${name}-${width}.png`), fullPage: await page.getByRole('dialog').count() === 0 });
    };
    role = 'payer';
    await page.goto(origin + '/portal/billing'); await expect(page.getByText('Invoice #1042')).toBeVisible();
    await page.getByRole('button', { name: 'Details' }).first().focus(); await page.keyboard.press('Enter'); await expect(page.getByText('Sales tax')).toBeVisible();
    await expect(page.getByText('5 classes left')).toBeVisible(); await expect(page.getByText('Something went wrong')).toHaveCount(0);
    await check('billing-payer');
    for (const amount of [{ amountCents: 32, currency: 'USD' }, { amountCents: 1255, currency: 'KWD' }]) {
      manualInvoice = amount;
      await page.reload(); await expect(page.getByText('Contact the gym to arrange a manual payment.', { exact: false })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Pay now' })).toHaveCount(0);
      await check('billing-manual-' + amount.currency);
    }
    for (const currency of ['USD', 'KWD']) {
      manualInvoice = { amountCents: 0, currency };
      await page.reload(); await expect(page.getByText('No payment is needed for this invoice.')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Pay now' })).toHaveCount(0);
      await expect(page.getByText('Contact the gym to arrange a manual payment.', { exact: false })).toHaveCount(0);
      await check('billing-zero-' + currency);
    }
    manualInvoice = undefined;
    await page.goto(origin + '/portal/waivers'); await expect(page.getByText('Signed by Pat Rivera-Montgomery (guardian)')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Review and sign' })).toHaveCount(2);
    await check('waivers-payer');
    await page.getByRole('button', { name: 'Review and sign' }).first().focus(); await page.keyboard.press('Enter'); await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByLabel('Relationship to the member')).toBeVisible(); await check('sign-dialog');
    await page.getByRole('button', { name: 'Close' }).last().click();
    await page.goto(origin + '/portal/household'); await expect(page.getByRole('heading', { name: 'Household contact details' })).toBeVisible();
    // Each person shows their name, role, edit action and SMS consent, with the rest closed.
    await expect(page.getByText('Child', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Text message consent' }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit details' })).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Show memberships' }).first()).toBeHidden();
    await check('household-payer-people');
    const closed = page.locator('details:not([open]) > summary', { hasText: 'Details and settings' });
    while (await closed.count()) await closed.first().click();
    await page.getByRole('button', { name: 'Show memberships' }).nth(1).click(); await expect(page.getByText('Monthly membership')).toBeVisible();
    // Photo pickers for the payer, Kim and Jordan; Alex's photo shows without one.
    await expect(page.getByLabel(/^Choose a photo/)).toHaveCount(3);
    await expect(page.getByRole('img', { name: 'Photo of Alex Rivera-Montgomery' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove Kim Rivera-Montgomery\'s photo' })).toBeVisible();
    await check('household-payer');
    await page.getByRole('button', { name: 'Edit details' }).nth(1).click(); await expect(page.getByRole('dialog')).toBeVisible(); await check('edit-dialog');
    await page.getByRole('button', { name: 'Close' }).last().click();
    if (width === 360) { await page.getByRole('button', { name: 'Menu' }).click(); await expect(page.getByRole('link', { name: 'Billing' })).toBeVisible(); await check('menu-payer'); }
    // A revoked link may leave a picker. Hold recovery to inspect the loading and retained draft in a real browser.
    await page.goto(origin + '/portal/household');
    await page.getByRole('button', { name: 'Edit details' }).first().click();
    await page.getByLabel('First name', { exact: true }).fill('Unsaved draft');
    let recovering = false, fail = true, missing = true, release: (() => void) | undefined;
    await page.route('**/api/portal/members/*', async (route: FixtureRoute) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      recovering = true;
      await route.fulfill(missing ? { status: 404, json: { error: { code: 'not_found' } } }
        : { status: 409, headers: { 'X-Portal-Household': id(90) }, json: { error: { code: 'conflict' } } });
    });
    await page.route('**/api/portal/households', async (route: FixtureRoute) => {
      if (!recovering) return route.continue();
      await new Promise<void>(resolve => { release = resolve; });
      await route.fulfill(fail ? { status: 503, json: { error: { code: 'unavailable' } } } : { json: { data: { current: null, households: [
        { householdId: id(90), name: 'First remaining household', role: 'payer' }, { householdId: id(91), name: 'Second remaining household', role: 'payer' },
      ] } } });
    });
    await page.getByRole('button', { name: 'Save', exact: true }).last().click();
    await expect.poll(() => !!release).toBe(true);
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByLabel('First name', { exact: true })).toHaveValue('Unsaved draft');
    release!();
    await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
    missing = false; release = undefined;
    const save = page.getByRole('button', { name: 'Save', exact: true }).last();
    await save.focus();
    // A scrolled page keeps its offset while hidden, so the loading state must follow the viewport.
    const scrolled = await page.evaluate(() => { scrollTo(0, document.documentElement.scrollHeight); return scrollY; });
    expect(scrolled).toBeGreaterThan(0);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toBeHidden();
    // The header holds the account menu's own status, so the page's is read inside main.
    await expect(page.getByRole('main').getByRole('status')).toContainText('Loading');
    await expect(page.getByRole('main').getByRole('status')).toBeInViewport();
    // A real pointer reaches the shell while the modal is temporarily closed.
    if (width === 360) {
      await page.getByRole('button', { name: 'Menu' }).click();
      await expect(page.getByRole('link', { name: 'Billing' })).toBeVisible();
    } else {
      await page.getByRole('link', { name: 'Household', exact: true }).click();
    }
    await page.screenshot({ path: resolve(output, `recovery-loading-${width}.png`), fullPage: true });
    await expect.poll(() => !!release).toBe(true); release!();
    await expect(page.getByRole('dialog')).toBeVisible();
    // This save was refused while the dialog was closing, so the reopened dialog reveals its error and gives it the focus.
    const refused = page.getByRole('dialog').getByRole('alert');
    await expect(refused).toContainText('We couldn\'t save.');
    await expect(refused).toBeFocused();
    await expect(refused).toBeInViewport();
    await expect(page.getByLabel('First name', { exact: true })).toHaveValue('Unsaved draft');
    await page.locator('[data-dialog-body]').evaluate((element: HTMLElement) => { element.scrollTop = 0; });
    await check('recovery-retained-draft');
    fail = false; release = undefined;
    await page.getByRole('button', { name: 'Save', exact: true }).last().click();
    await expect.poll(() => !!release).toBe(true); release!();
    await expect(page.getByText('Your household changed.', { exact: false })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await check('recovery-picker-notice');
    await page.unroute('**/api/portal/members/*'); await page.unroute('**/api/portal/households');
    // A refetch that finds another household, with the household list failing, hides an open dialog that has no save error.
    // It must come back with its own focus and scroll and no alert.
    await page.goto(origin + '/portal/household');
    await page.getByRole('button', { name: 'Edit details' }).first().click(); await expect(page.getByRole('dialog')).toBeVisible();
    const field = page.getByLabel('First name', { exact: true }); await field.fill('Scrolled draft');
    const body = page.locator('[data-dialog-body]');
    await body.evaluate((element: HTMLElement) => { const filler = document.createElement('div'); filler.style.height = '2000px'; element.append(filler); element.scrollTop = 120; });
    const keptScroll = await body.evaluate((element: HTMLElement) => element.scrollTop);
    expect(keptScroll).toBeGreaterThan(0);
    await field.focus();
    let moved = false, armed = false; const held: Array<() => void> = [];
    // Both the shell's and the page's context reads name another household while the check holds the household list.
    await page.route('**/api/portal/context', async (route: FixtureRoute) => {
      if (!armed || moved) return route.continue();
      await route.fulfill({ json: { data: { role: 'payer', householdId: id(90), memberId: ids.payer }, householdId: id(90) } });
    });
    await page.route('**/api/portal/households', async (route: FixtureRoute) => {
      if (!armed) return route.continue();
      await new Promise<void>(resolve => { held.push(resolve); });
      await route.fulfill({ status: 503, json: { error: { code: 'unavailable' } } });
    });
    armed = true;
    // The page looks hidden and then visible again, as when a member returns to the tab, so the open reads are fetched again.
    await page.evaluate(`for (const state of ['hidden', 'visible']) { Object.defineProperty(document, 'visibilityState', { configurable: true, get() { return state; } }); document.dispatchEvent(new Event('visibilitychange', { bubbles: true })); }`);
    await expect.poll(() => held.length).toBeGreaterThan(0);
    await expect(page.getByRole('dialog')).toBeHidden();
    moved = true; for (const release of held) release();
    await expect(page.getByRole('dialog')).toBeVisible();
    // The dialog shows the recovery's own failure, not a save error.
    await expect(page.getByRole('dialog').getByText('We couldn\'t save.')).toHaveCount(0);
    await expect(page.getByRole('dialog').getByText('Something went wrong', { exact: false })).toBeVisible();
    await expect(field).toHaveValue('Scrolled draft');
    await expect(field).toBeFocused();
    expect(await body.evaluate((element: HTMLElement) => element.scrollTop)).toBe(keptScroll);
    await check('recovery-dialog-notice');
    await page.unroute('**/api/portal/context'); await page.unroute('**/api/portal/households');
    role = 'member';
    await page.goto(origin + '/portal/household'); await expect(page.getByRole('heading', { name: 'My profile' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit details' })).toHaveCount(0);
    await expect(page.getByLabel('Choose a photo', { exact: true })).toBeVisible(); await check('household-member');
    await page.goto(origin + '/portal/waivers'); await expect(page.getByRole('button', { name: 'Review and sign' })).toBeVisible(); await check('waivers-member');
    // An adult member has Billing too, for their own class credits.
    await page.goto(origin + '/portal/billing'); await expect(page.getByText('3 classes left')).toBeVisible();
    await expect(page.getByText('Something went wrong')).toHaveCount(0); await check('billing-member');
    if (width === 360) { await page.getByRole('button', { name: 'Menu' }).click(); await expect(page.getByRole('link', { name: 'Billing' })).toBeVisible(); await check('menu-member'); }
  }
  if (errors.length) throw new Error(errors.join('\n'));
  console.log('Portal billing, waivers and household browser checks passed; screenshots in ' + output);
} finally {
  await browser.close(); server.close(); await rm(profile, { recursive: true, force: true });
}
