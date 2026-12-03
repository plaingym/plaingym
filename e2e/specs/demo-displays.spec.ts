// SPDX-License-Identifier: AGPL-3.0-only
import type { Page } from '@playwright/test';
import { Client, test, expect, clientAddress, demoClient } from '../support.js';
import { accessibleLayout } from '../responsive.js';

const entryOrigin = 'https://demo.localhost';
const showcase = 'https://showcase.demo.localhost';
const showcaseNote = 'The showcase is shared and read-only: this timer runs on this screen only. Make your own copy to control it from your phone.';
const screens = [['Gym display', 'display'], ['Weekly leaderboard', 'leaderboard'], ['Student creed', 'creed'], ['BJJ rounds', 'timer']] as const;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  const client = new Client(entryOrigin);
  await expect.poll(async () => (await client.request<{ data?: { showcase?: string } }>('/api/demo')).body?.data?.showcase ?? '',
    { timeout: 150_000, intervals: [2_000], message: 'The showcase is ready' }).not.toBe('');
});

async function visit(page: Page, width: number) {
  await page.context().setExtraHTTPHeaders({ 'x-forwarded-for': clientAddress() });
  await page.setViewportSize({ width, height: 900 });
}
const timerPanel = async (page: Page, origin: string) => {
  await page.goto(origin + '/admin/settings#settingsSections.timers.settings');
  const panel = page.getByRole('region', { name: 'BJJ rounds', exact: true });
  await expect(panel.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
  return panel;
};

for (const { gym, width } of [{ gym: 'showcase', width: 1280 }, { gym: 'private copy', width: 360 }] as const) {
  test(`a ${gym} opens its gym displays from the start page and the Demo menu at ${width}px`, async ({ page, sandboxes }, info) => {
    const origin = gym === 'showcase' ? showcase : sandboxes[0]!.origin, anyone = new Client(origin);
    /** Where a start page link, and the code beside it, lead: asked for as a tablet that scanned the code would. */
    const leadsTo = async (screen: string) => {
      const response = await anyone.request('/api/demo/screens/' + screen);
      expect(response.status, response.text).toBe(302);
      return response.location!;
    };
    await visit(page, width);
    await page.goto(origin + '/demo');
    const start = page.locator('section').filter({ has: page.getByRole('heading', { level: 2, name: 'Gym screens', exact: true }) }).last();
    for (const [name, screen] of screens) {
      const link = start.getByRole('link', { name, exact: true });
      await expect(link).toHaveAttribute('href', '/api/demo/screens/' + screen);
      expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await expect(start.getByRole('img', { name: 'QR code for ' + name, exact: true })).toBeVisible();
    }
    await expect(start.getByText(/the owner can start the timer from a phone/)).toHaveCount(gym === 'showcase' ? 0 : 1);
    await accessibleLayout(page, info, `gym-screens-${width}`);

    const hub = origin + await leadsTo('display'), timer = origin + await leadsTo('timer');
    await start.getByRole('link', { name: 'Gym display', exact: true }).click();
    await expect(page).toHaveURL(hub);
    const tiles = page.getByRole('navigation', { name: 'Pages on this display', exact: true });
    for (const [kind, count] of [['leaderboard', 1], ['document', 3], ['timer', 2]] as const)
      await expect(tiles.locator(`a[data-kind="${kind}"]`)).toHaveCount(count);
    for (const [name, screen] of screens.slice(1))
      await expect(tiles.getByRole('link', { name: new RegExp('^' + name) })).toHaveAttribute('href', await leadsTo(screen));
    await tiles.locator('a[data-kind="leaderboard"]').click();
    await expect(page.locator('li[data-place]')).toHaveCount(10);
    await expect(page.getByText('Kenji W.', { exact: true })).toHaveCount(0);
    // The board refreshes by script, with no timed reload, and the screen can pause it.
    await expect(page.locator('meta[http-equiv="refresh"]')).toHaveCount(0);
    const updates = page.getByRole('button', { name: 'Pause updates', exact: true });
    await expect(updates).toBeVisible();
    expect((await updates.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await accessibleLayout(page, info, `leaderboard-${width}`);
    await updates.click();
    await expect(page.getByRole('button', { name: 'Resume updates', exact: true })).toBeVisible();

    for (const [name, url] of [['Gym display', hub], ['Round timer', timer]] as const) {
      await page.goto(origin + '/demo');
      await page.getByRole('button', { name: 'Demo menu', exact: true }).click();
      await page.getByRole('dialog', { name: 'Demo menu', exact: true }).getByRole('navigation', { name: 'Go to', exact: true })
        .getByRole('link', { name, exact: true }).click();
      await expect(page).toHaveURL(url);
    }
    await expect(page.getByRole('heading', { level: 1, name: 'BJJ rounds', exact: true })).toBeVisible();
    // A copy's display link is its own.
    if (gym !== 'showcase') expect(new URL(hub).pathname).not.toBe((await new Client(showcase).request('/api/demo/screens/display')).location);
  });
}

test('the showcase timer runs only on the screen that starts it, and says so', async ({ page }, info) => {
  await visit(page, 360);
  await page.goto(showcase + '/api/demo/screens/timer');
  const screen = page.locator('[data-timer-screen]');
  await expect(screen).toHaveAttribute('data-phase', 'idle');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(screen).toHaveAttribute('data-phase', 'get_ready');
  await expect(page.locator('[data-timer-note]')).toHaveText(showcaseNote);

  await page.goto(showcase + '/demo');
  await page.getByRole('button', { name: 'Sign in as owner', exact: true }).click();
  await page.waitForURL(showcase + '/admin');
  const panel = await timerPanel(page, showcase);
  await panel.getByRole('button', { name: 'Start', exact: true }).click();
  // Every refused write offers a private copy; the countdown runs behind the offer.
  const offer = page.getByRole('dialog', { name: 'Shared demo', exact: true });
  await expect(offer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(offer).toBeHidden();
  await expect(panel.getByText(showcaseNote, { exact: true })).toBeVisible();
  await expect(panel.getByText('Get ready', { exact: true })).toBeVisible();
  await accessibleLayout(page, info, 'showcase-timers-360');
});

test('in a private copy, Start in Settings starts the public timer page in another browser', async ({ page, browser, sandboxes }, info) => {
  const sandbox = sandboxes[0]!, owner = await demoClient(sandbox, 'owner');
  const timers = (await owner.json<{ data: { name: string; publicKey: string }[] }>('/api/timers')).data;
  const publicKey = timers.find((timer) => timer.name === 'BJJ rounds')!.publicKey;
  const wall = await browser.newContext({ viewport: { width: 1280, height: 800 }, ignoreHTTPSErrors: true,
    extraHTTPHeaders: { 'x-forwarded-for': clientAddress() } });
  try {
    const television = await wall.newPage();
    await television.goto(sandbox.origin + '/timer/' + publicKey);
    const screen = television.locator('[data-timer-screen]');
    await expect(screen).toHaveAttribute('data-phase', 'idle');
    await visit(page, 360);
    await owner.browser(page.context());
    const panel = await timerPanel(page, sandbox.origin);
    await accessibleLayout(page, info, 'copy-timers-360');
    await panel.getByRole('button', { name: 'Start', exact: true }).click();
    // The screen reads the shared run each second.
    await expect(screen).toHaveAttribute('data-phase', 'get_ready', { timeout: 3_000 });
    await expect(panel.getByText(showcaseNote, { exact: true })).toHaveCount(0);
    await panel.getByRole('button', { name: 'Reset', exact: true }).click();
    await expect(screen).toHaveAttribute('data-phase', 'idle');
  } finally { await wall.close(); }
});

for (const width of [360, 1280]) for (const colorScheme of ['light', 'dark'] as const) {
  test(`the product page shows gym displays at ${width}px in ${colorScheme}`, async ({ page }, info) => {
    await visit(page, width);
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await page.goto(entryOrigin + '/');
    const section = page.locator('#feature-displays');
    await section.scrollIntoViewIfNeeded();
    await expect(section.getByRole('heading', { level: 2, name: 'Gym displays', exact: true })).toBeVisible();
    const image = section.locator('figure img').first();
    await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0 ? element.currentSrc : ''))
      .toContain(`/demo-assets/displays-${colorScheme}-`);
    await info.attach('product-gym-displays', { body: await section.screenshot(), contentType: 'image/png' });
  });
}
