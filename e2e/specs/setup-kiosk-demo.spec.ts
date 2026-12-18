// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, Client, demoClient, gymOrigin, password, type Person, type RecordId } from '../support.js';
import { awaitLastingShowcase } from '../boards.js';
import { accessibleLayout, sizes } from '../responsive.js';
import type { Request } from '@playwright/test';
test.use({ trace: 'off' });

test('login at phone, tablet and desktop widths supports errors and password sign-in', async ({ page }, info) => {
  test.setTimeout(120_000);
  for (const size of sizes) {
    await page.setViewportSize(size);
    await page.goto(gymOrigin + '/login');
    await expect(page.getByRole('heading', { name: 'Sign in to your gym', exact: true })).toBeVisible();
    await accessibleLayout(page, info, 'login-' + size.width);
    await page.screenshot({ path: info.outputPath('login-' + size.width + '.png'), fullPage: true });
    await page.goto(gymOrigin + '/demo');
    await expect(page.getByRole('heading', { name: 'PlainGym demo', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Try the demo', exact: true })).toHaveCount(0);
    await accessibleLayout(page, info, 'ordinary-demo-page-' + size.width);
  }
  await page.setViewportSize(sizes[0]!);
  await page.goto(gymOrigin + '/login');
  await page.getByLabel('Email address', { exact: true }).fill('owner@example.invalid');
  await page.getByLabel('Password', { exact: true }).fill('wrong-test-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByLabel('Email address', { exact: true })).toHaveValue('owner@example.invalid');
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
  await accessibleLayout(page, info, 'login-error');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
  expect((await page.context().cookies(gymOrigin)).some((cookie) => cookie.name.includes('session_token'))).toBe(true);
});

test('a stale tablet stays usable after one reload at phone and desktop widths', async ({ page, sandboxes }, info) => {
  const sandbox = sandboxes[0]!;
  const owner = await demoClient(sandbox, 'owner');
  const member = (await owner.json<{ data: Person[] }>('/api/members?search=Marcus')).data.find(person => person.firstName === 'Marcus' && person.lastName === 'Rivera')!;
  const home = (await owner.json<{ data: RecordId }>('/api/households/' + member.householdId)).data;
  // Another spec can change this shared household's PIN before this file runs.
  await owner.json('/api/households/' + member.householdId + '/pin', 'PUT', { revision: home.revision, pin: '2468' });
  let releaseChecks = 0;
  await page.route('**/healthz', async route => {
    releaseChecks++;
    await route.fulfill({ json: { version: '0.0.0-stale-fixture', commit: 'f'.repeat(40) } });
  });
  await page.goto(sandbox.origin + '/kiosk#token=' + sandbox.kioskToken);
  await expect(page.getByText('This tablet is running an older version. Reload this tablet to get the latest version.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Name and PIN', exact: true })).toBeVisible();
  expect(releaseChecks).toBe(2);
  for (const size of sizes) {
    await page.setViewportSize(size);
    await accessibleLayout(page, info, 'kiosk-stale-' + size.width);
    await page.screenshot({ path: info.outputPath('kiosk-stale-' + size.width + '.png'), fullPage: true });
  }
  await page.getByRole('button', { name: 'Name and PIN', exact: true }).click();
  await page.getByLabel('Your name', { exact: true }).fill('Marcus Rivera');
  await page.getByLabel('Household PIN', { exact: true }).fill('2468');
  await page.getByRole('button', { name: 'Find me', exact: true }).click();
  await expect(page.getByRole('heading', { name: "Who's checking in?", exact: true })).toBeVisible();
  expect(releaseChecks).toBe(2);
});

test('demo entry opens the showcase, private copy menu and kiosk work at every size', async ({ page }, info) => {
  test.setTimeout(180_000);
  await page.goto('https://demo.localhost/');
  for (const size of sizes) {
    await page.setViewportSize(size);
    await expect(page.getByRole('link', { name: 'Try the demo', exact: true }).first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'PlainGym', exact: true })).toHaveCount(1);
    await accessibleLayout(page, info, 'demo-entry-' + size.width);
  }
  await page.setViewportSize(sizes[0]!);
  await page.getByRole('link', { name: 'Try the demo', exact: true }).first().click();
  await page.waitForURL(url => url.hostname === 'showcase.demo.localhost');
  // The showcase is replaced when the date turns, which would lose the signed-in gym.
  await awaitLastingShowcase(90_000);
  await expect(page.getByText('This demo is shared. Make your own copy to change things.')).toBeVisible();
  const created = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/demo/sandboxes' && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Make my own copy', exact: true }).click();
  const creation = await created;
  expect(creation.status()).toBe(201);
  await page.waitForURL((url) => url.hostname.endsWith('.demo.localhost') && url.hostname !== 'showcase.demo.localhost' && !url.hash);
  const sandbox = { origin: new URL(page.url()).origin };
  const banner = page.getByRole('complementary', { name: 'Demo controls', exact: true });
  const menuButton = banner.getByRole('button', { name: 'Demo menu', exact: true }), menu = page.getByRole('dialog', { name: 'Demo menu', exact: true });
  // One slim floating pill: the sandbox, its expiry and the demo menu. The kiosk's sample household shows only on the kiosk's name search.
  await expect(menuButton).toBeVisible();
  await expect(page.getByText(/Marcus Rivera/)).toHaveCount(0);
  await expect(page).not.toHaveURL(/#/);
  await expect(page.getByRole('button', { name: 'Try the demo', exact: true })).toHaveCount(0);
  // Follow the public visitor path through the demo menu; sandbox creation provisions the device.
  const kioskRequests: Request[] = [];
  page.on('request', (request) => {
    if (/^\/api\/kiosk\/(lookup|checkin)(\/|$)/.test(new URL(request.url()).pathname)) kioskRequests.push(request);
  });
  await menuButton.click();
  await menu.getByRole('navigation', { name: 'Go to' }).getByRole('link', { name: 'Kiosk', exact: true }).click();
  await expect(page.getByLabel('Device token', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Name and PIN', exact: true })).toBeVisible();
  await expect(page.getByText(/Marcus Rivera/)).toHaveCount(0);
  for (const size of sizes) {
    await page.setViewportSize(size);
    expect((await banner.boundingBox())!.height, 'the demo controls stay one slim pill').toBeLessThanOrEqual(56);
    // The start screen offers the two ways in and shows neither flow.
    for (const name of ['Scan a QR code', 'Name and PIN']) {
      const choice = page.getByRole('button', { name, exact: true });
      await expect(choice).toBeVisible();
      expect((await choice.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await expect(page.getByLabel('Your name', { exact: true })).toHaveCount(0);
    await accessibleLayout(page, info, 'kiosk-choice-' + size.width);
  }
  // Exercise both camera failures on the real kiosk at phone, tablet and desktop widths.
  for (const enumerationFails of [true, false]) {
    await page.evaluate((fails) => {
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
        enumerateDevices: async () => { if (fails) throw new Error('unavailable'); return [{ kind: 'videoinput' }]; },
        getUserMedia: async () => { throw new Error('permission denied'); },
      } });
    }, enumerationFails);
    await page.getByRole('button', { name: 'Scan a QR code', exact: true }).click();
    await expect(page.getByText(/Allow camera access/)).toBeVisible();
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(page.getByText(/Allow camera access/)).toBeVisible();
    for (const size of sizes) {
      await page.setViewportSize(size);
      await accessibleLayout(page, info, 'kiosk-camera-' + enumerationFails + '-' + size.width);
      await page.screenshot({ path: info.outputPath('kiosk-camera-' + enumerationFails + '-' + size.width + '.png'), fullPage: true });
    }
    await page.getByRole('button', { name: 'Start over', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Name and PIN', exact: true }).click();
  await expect(page.getByText(/Search the full name Marcus Rivera with household PIN 2468/)).toHaveCount(1);
  for (const size of sizes) {
    await page.setViewportSize(size);
    await expect(page.getByLabel('Your name', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Scan a QR code', exact: true })).toHaveCount(0);
    await accessibleLayout(page, info, 'kiosk-search-' + size.width);
    await page.screenshot({ path: info.outputPath('kiosk-search-' + size.width + '.png'), fullPage: true });
  }
  await page.setViewportSize(sizes[0]!);
  await page.getByLabel('Your name', { exact: true }).fill('Marcus Rivera');
  for (const digit of '2468') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Find me', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: /Marcus/ })).toBeVisible();
  for (const size of sizes) {
    await page.setViewportSize(size);
    await accessibleLayout(page, info, 'kiosk-family-' + size.width);
  }
  await page.setViewportSize(sizes[0]!);
  await page.getByRole('button', { name: 'Check in', exact: true }).click();
  // Explicit open training selection makes this independent of the gym's current timetable.
  await expect(page.getByRole('button', { name: 'Open training', exact: true }).first()).toBeVisible();
  for (const button of await page.getByRole('button', { name: 'Open training', exact: true }).all()) await button.click();
  await expect(page.getByText(/Checked in|Already checked in/, { exact: true }).first()).toBeVisible();
  for (const size of sizes) {
    await page.setViewportSize(size);
    await accessibleLayout(page, info, 'kiosk-results-' + size.width);
  }
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Name and PIN', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Name and PIN', exact: true }).click();
  await expect(page.getByLabel('Your name', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Household PIN', { exact: true })).toHaveValue('');
  // Copy handoff signs in the visitor, but the kiosk must still use only its device credentials.
  expect((await page.context().cookies(sandbox.origin)).some((cookie) => cookie.name.includes('session_token'))).toBe(true);
  expect(kioskRequests.length).toBeGreaterThan(0);
  for (const request of kioskRequests) expect((await request.allHeaders()).cookie).toBeUndefined();
  // A sandbox's /demo is its start page: every role, the join walkthrough with the test card, and the kiosk.
  await page.goto(sandbox.origin + '/demo');
  const start = page.getByRole('main');
  for (const size of sizes) {
    await page.setViewportSize(size);
    await expect(page.getByRole('heading', { name: 'Your demo gym', exact: true })).toBeVisible();
    for (const role of ['Owner', 'Coach', 'Student']) await expect(start.getByRole('heading', { name: role, exact: true })).toBeVisible();
    await expect(start.getByText('4242 4242 4242 4242')).toBeVisible();
    await expect(start.getByRole('link', { name: 'Open the join page', exact: true })).toHaveAttribute('href', '/join');
    await accessibleLayout(page, info, 'sandbox-demo-page-' + size.width);
    const deletion = start.locator('[data-demo-deletion]');
    await expect(deletion).toContainText('Using it moves that time later');
    expect(await deletion.evaluate(element => element === element.parentElement?.lastElementChild)).toBe(true);
    await page.screenshot({ path: info.outputPath('sandbox-demo-page-' + size.width + '.png'), fullPage: true });
  }
  // A readiness flag can change while the student's seeded paid invoices remain available.
  await page.route('**/api/demo', async route => {
    const response = await route.fetch(), body = await response.json();
    await route.fulfill({ response, json: { ...body, data: { ...body.data, join: false } } });
  });
  await page.reload();
  for (const size of sizes) {
    await page.setViewportSize(size);
    await expect(start.getByText("Joining online isn't available in this demo gym right now.")).toBeVisible();
    await expect(start.getByText(/check-in QR code and paid invoices/)).toBeVisible();
    await expect(start.getByRole('link', { name: 'Open the join page', exact: true })).toHaveCount(0);
    await accessibleLayout(page, info, 'sandbox-demo-join-unavailable-' + size.width);
    await page.screenshot({ path: info.outputPath('sandbox-demo-join-unavailable-' + size.width + '.png'), fullPage: true });
  }
  await page.unroute('**/api/demo');
  await page.goto(sandbox.origin + '/admin');
  await menuButton.click();
  // A bottom sheet on a phone and a side panel on wider screens, with its three labelled groups and no hints.
  await expect(menu.getByRole('region', { name: 'Sign in as', exact: true }).getByRole('button', { name: 'Sign in as owner', exact: true })).toBeVisible();
  await expect(menu.getByRole('navigation', { name: 'Go to', exact: true }).getByRole('link', { name: 'Demo outbox', exact: true })).toHaveAttribute('href', '/admin/outbox');
  await expect(menu.getByRole('region', { name: 'About this demo', exact: true }).getByText(/^Expires: /)).toBeVisible();
  await expect(menu.getByText(/Marcus Rivera|4242/)).toHaveCount(0);
  for (const size of sizes) {
    await page.setViewportSize(size);
    const box = (await menu.boundingBox())!;
    if (size.width < 640) expect(Math.round(box.y + box.height)).toBe(size.height);
    else expect([Math.round(box.x + box.width), Math.round(box.height)]).toEqual([size.width, size.height]);
    await accessibleLayout(page, info, 'demo-menu-' + size.width);
  }
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(menuButton).toBeFocused();
  for (const role of ['owner', 'coach', 'owner']) {
    await menuButton.click();
    await Promise.all([page.waitForNavigation(), menu.getByRole('button', { name: 'Sign in as ' + role, exact: true }).click()]);
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
  }
  const owner = new Client(sandbox.origin);
  owner.cookie = (await page.context().cookies(sandbox.origin)).map((cookie) => cookie.name + '=' + cookie.value).join('; ');
  await owner.json('/api/staff/invitations', 'POST', { email: 'phone-preview@example.invalid', role: 'coach', delivery: 'email', sendGeneration: crypto.randomUUID() });
  await page.goto(sandbox.origin + '/admin/outbox');
  await expect(page.getByRole('button', { name: 'Preview HTML', exact: true }).first()).toBeVisible();
  for (const size of sizes) {
    await page.setViewportSize(size);
    await accessibleLayout(page, info, 'outbox-' + size.width);
  }
  const previewButton = page.getByRole('button', { name: 'Preview HTML', exact: true }).first();
  await previewButton.click();
  const preview = page.getByRole('dialog');
  await expect(preview.locator('iframe')).toHaveAttribute('sandbox', '');
  await expect(preview.locator('iframe')).toHaveAttribute('title', 'Your staff invitation');
  for (const size of sizes) {
    await page.setViewportSize(size);
    await accessibleLayout(page, info, 'outbox-preview-' + size.width);
  }
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  await expect(previewButton).toBeFocused();

  await page.addInitScript(() => {
    Storage.prototype.setItem = () => { throw new Error('Storage blocked'); };
  });
  await page.goto(sandbox.origin + '/demo#kioskToken=blocked-demo-device');
  await expect(page.getByRole('alert')).toContainText("couldn't save");
  expect(new URL(page.url()).hash).toContain('kioskToken=blocked-demo-device');
  await expect(page.getByRole('button', { name: 'Try again', exact: true })).toBeVisible();
  for (const size of sizes) {
    await page.setViewportSize(size);
    await accessibleLayout(page, info, 'demo-token-save-error-' + size.width);
    await page.screenshot({ path: info.outputPath('demo-token-save-error-' + size.width + '.png'), fullPage: true });
  }

});
