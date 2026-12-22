// SPDX-License-Identifier: AGPL-3.0-only
import type { Locator, Page } from '@playwright/test';
import { Client, test, expect, clientAddress, createClass, demoClient, type Person } from '../support.js';
import { awaitLastingShowcase, listsPlaces, showcase, showcaseFilledAt } from '../boards.js';
import { accessibleLayout } from '../responsive.js';

const entryOrigin = 'https://demo.localhost';
const showcaseNote = 'The showcase is shared and read-only: this timer runs on this screen only. Make your own copy to control it from your phone.';
/** The gym screens card's links beside the leaderboard's own card. */
const screens = [['Gym display', 'display'], ['Creed or rules', 'creed'], ['Round timer', 'timer']] as const;
/** The display's own tiles for the same pages, which carry the seeded names. */
const seededTiles = [['Weekly leaderboard', 'leaderboard'], ['Student creed', 'creed'], ['BJJ rounds', 'timer']] as const;
/** Every board style the switcher offers, by its button's name. */
const styles = [['List', 'list'], ['Podium', 'podium'], ['Pips', 'pips'], ['Week grid', 'week_grid'], ['Race', 'race'], ['Gym pulse', 'pulse']] as const;
const student = 'Alex S.';
/**
 * Checks that `target` is a touch target at least 44 px high. A page opened by a click can be read before its stylesheet
 * applies, with its links still one line high, so the height is read until it passes or the expect timeout runs out.
 */
const expectTouchHeight = (target: Locator) =>
  expect.poll(async () => (await target.boundingBox())?.height ?? 0, { message: `height of ${target}` }).toBeGreaterThanOrEqual(44);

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
/** The student's place on the board, and its avatar. */
const studentPlace = (page: Page) => page.locator('[data-board] li[data-place]').filter({ hasText: student });
const studentAvatar = (page: Page) => studentPlace(page).locator('[data-avatar]');
/**
 * Puts the student on the board `page` shows, whenever it was filled (one filled on a Monday holds no check-in of theirs):
 * one check-in more than the last of ten places has.
 */
async function checkStudentIn(page: Page, owner: Client, undo: (() => Promise<unknown>)[]) {
  await expect(page.locator('[data-board]')).toBeVisible();
  const counts = (await page.locator('[data-board] li[data-place]').getByText(/^\d+ check-ins?$/).allTextContents()).map((text) => parseInt(text, 10));
  await recordStudentVisits(owner, counts.length < 10 ? 1 : Math.min(...counts) + 1, undo);
}
/**
 * Checks the student in `needed` times now, each at a class of its own far ahead (a visit without a class counts once a
 * day). `undo` collects how to take each class and check-in back.
 */
async function recordStudentVisits(owner: Client, needed: number, undo: (() => Promise<unknown>)[]) {
  const member = (await owner.json<{ data: Person[] }>('/api/members?search=Alex')).data
    .find((person) => person.firstName === 'Alex' && person.lastName === 'Student')!;
  for (let index = 0; index < needed; index++) {
    const session = await createClass(owner, `Leaderboard class ${index + 1}`, { leadMinutes: 60 * 24 * 60 });
    undo.push(() => owner.json(`/api/schedule/sessions/${session.id}/cancel`, 'POST', { revision: session.revision }));
    const visit = (await owner.json<{ data: { id: string } }>('/api/attendance', 'POST', { memberId: member.id, sessionId: session.id, programId: null })).data;
    undo.push(() => owner.json(`/api/attendance/${visit.id}/undo`, 'POST'));
  }
}
/** Avatars on the podium's steps whose photos have loaded. */
const podiumPhotos = (page: Page) => page.locator('[data-board="podium"] [data-step] [data-avatar] img').evaluateAll((images) =>
  (images as HTMLImageElement[]).filter((image) => image.complete && image.naturalWidth > 0).length);
const timerPanel = async (page: Page, origin: string) => {
  await page.goto(origin + '/admin/settings#settingsSections.timers.settings');
  const panel = page.getByRole('region', { name: 'BJJ rounds', exact: true });
  await expect(panel.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
  return panel;
};

for (const { gym, width } of [{ gym: 'showcase', width: 1280 }, { gym: 'private copy', width: 360 }] as const) {
  test(`a ${gym} opens its gym displays from the start page and the Demo menu at ${width}px`, async ({ page, sandboxes }, info) => {
    const origin = gym === 'showcase' ? showcase : sandboxes[0]!.origin, anyone = new Client(origin);
    /** Where a start page link, and a private copy's code beside it, lead: asked for as a tablet that scanned it would. */
    const leadsTo = async (screen: string) => {
      const response = await anyone.request('/api/demo/screens/' + screen);
      expect(response.status, response.text).toBe(302);
      return response.location!;
    };
    await visit(page, width);
    // This test holds the showcase's display links from start to end.
    if (gym === 'showcase') await awaitLastingShowcase(90_000);
    const filledAt = gym === 'showcase' ? await showcaseFilledAt() : sandboxes[0]!.askedAt;
    await page.goto(origin + '/demo');
    const start = page.locator('section').filter({ has: page.getByRole('heading', { level: 2, name: 'Gym screens', exact: true }) }).last();
    for (const [name, screen] of screens) {
      const link = start.getByRole('link', { name, exact: true });
      await expect(link).toHaveAttribute('href', '/api/demo/screens/' + screen);
      await expectTouchHeight(link);
      // Only a private copy offers codes: the showcase's display link changes when the showcase is replaced.
      await expect(start.getByRole('img', { name: 'QR code for ' + name, exact: true })).toHaveCount(gym === 'showcase' ? 0 : 1);
    }
    await expect(start.getByText(/the owner can start the timer from a phone/)).toHaveCount(gym === 'showcase' ? 0 : 1);
    await accessibleLayout(page, info, `gym-screens-${width}`);

    // The leaderboard's own card, above the other screens: its podium picture, link, code and a link to each style.
    const featured = page.locator('[data-demo-leaderboard]'), board = origin + await leadsTo('leaderboard');
    await expect(featured.getByRole('heading', { level: 2, name: 'Weekly leaderboard', exact: true })).toBeVisible();
    await featured.scrollIntoViewIfNeeded();
    await expect.poll(() => featured.locator('img[src^="/api/demo/leaderboard-picture/"]').evaluateAll((images) => (images as HTMLImageElement[])
      .filter((image) => image.checkVisibility() && image.complete && image.naturalWidth > 0).length)).toBe(1);
    await expect(featured.getByRole('img', { name: 'QR code for Weekly leaderboard', exact: true })).toHaveCount(gym === 'showcase' ? 0 : 1);
    const styleLinks = featured.getByRole('navigation', { name: 'Try each style', exact: true }).getByRole('link');
    expect(await styleLinks.evaluateAll((links) => links.map((link) => link.getAttribute('href'))))
      .toEqual(styles.map(([, style]) => `/api/demo/screens/leaderboard?style=${style}`));
    const openBoard = featured.getByRole('link', { name: 'Open the leaderboard', exact: true });
    await expectTouchHeight(openBoard);
    await accessibleLayout(page, info, `leaderboard-card-${width}`);
    // A copy's board gets a check-in of its own, so it shows one even once the week of its sample check-ins has turned.
    const undo: (() => Promise<unknown>)[] = [];
    try {
      if (gym !== 'showcase') await recordStudentVisits(await demoClient(sandboxes[0]!, 'owner'), 1, undo);
      await openBoard.click();
      await expect(page).toHaveURL(board);
      // The podium shows the seeded avatars. The showcase's student has one when the board lists them: a board filled on a
      // Monday doesn't.
      if (await listsPlaces(page, filledAt)) {
        await expect.poll(() => podiumPhotos(page)).toBeGreaterThanOrEqual(2);
        if (gym === 'showcase' && await studentPlace(page).count()) await expect(studentAvatar(page).locator('img')).toHaveCount(1);
      } else if (gym !== 'showcase') await expect(studentPlace(page)).toHaveCount(1);
    } finally { for (const step of undo.reverse()) await step(); }
    await page.goto(origin + '/demo');

    const hub = origin + await leadsTo('display'), timer = origin + await leadsTo('timer');
    await start.getByRole('link', { name: 'Gym display', exact: true }).click();
    await expect(page).toHaveURL(hub);
    const tiles = page.getByRole('navigation', { name: 'Pages on this display', exact: true });
    for (const [kind, count] of [['leaderboard', 1], ['document', 3], ['timer', 2]] as const)
      await expect(tiles.locator(`a[data-kind="${kind}"]`)).toHaveCount(count);
    for (const [name, screen] of seededTiles)
      await expect(tiles.getByRole('link', { name: new RegExp('^' + name) })).toHaveAttribute('href', await leadsTo(screen));
    await tiles.locator('a[data-kind="leaderboard"]').click();
    await listsPlaces(page, filledAt);
    await expect(page.getByText('Kenji W.', { exact: true })).toHaveCount(0);
    // The board refreshes by script, with no timed reload, and the screen can pause it.
    await expect(page.locator('meta[http-equiv="refresh"]')).toHaveCount(0);
    const updates = page.getByRole('button', { name: 'Pause updates', exact: true });
    await expect(updates).toBeVisible();
    await expectTouchHeight(updates);
    await accessibleLayout(page, info, `leaderboard-${width}`);
    await updates.click();
    await expect(page.getByRole('button', { name: 'Resume updates', exact: true })).toBeVisible();

    for (const [name, url] of [['Weekly leaderboard', board], ['Gym display', hub], ['Round timer', timer]] as const) {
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
  // As on the start page, the showcase offers no code of an address that stops working when it is replaced.
  await expect(panel.getByRole('link', { name: 'Open timer', exact: true })).toBeVisible();
  await expect(panel.getByRole('img')).toHaveCount(0);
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

test('the showcase leaderboard shows every style through its switcher for this screen only, saving nothing', async ({ page }, info) => {
  await visit(page, 1280);
  const writes: string[] = [];
  page.on('request', (request) => { if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) writes.push(`${request.method()} ${request.url()}`); });
  await awaitLastingShowcase(90_000);
  await page.clock.install();
  await page.goto(showcase + '/api/demo/screens/leaderboard');
  const board = page.url(), path = new URL(board).pathname, shown = page.locator('[data-board]');
  const switcher = page.getByRole('navigation', { name: 'Board styles', exact: true });
  await expect(shown).toHaveAttribute('data-board', 'podium');
  await expect(switcher.getByRole('link', { name: 'Podium', exact: true })).toHaveAttribute('aria-current', 'page');
  for (const [name, style] of styles) {
    const link = switcher.getByRole('link', { name, exact: true });
    await expectTouchHeight(link);
    await link.click();
    await expect(page).toHaveURL(`${board}?style=${style}`);
    await expect(shown).toHaveAttribute('data-board', style);
    await expect(switcher.locator('[aria-current="page"]')).toHaveText(name);
    // The page's own read every minute asks for the same style.
    await expect(page.locator('[data-refresh-url]')).toHaveAttribute('data-refresh-url', `${path}?style=${style}`);
  }
  // A minute on, the page reads its board again in the chosen style. Its script shows the pause button as it sets that
  // timer: moving the clock any earlier would leave the timer a whole minute ahead.
  await expect(page.getByRole('button', { name: 'Pause updates', exact: true })).toBeVisible();
  const refreshed = page.waitForResponse((response) => response.url().endsWith(`${path}?style=pulse`) && response.request().resourceType() === 'fetch');
  await page.clock.runFor(61_000);
  expect((await refreshed).status()).toBe(200);
  await expect(shown).toHaveAttribute('data-board', 'pulse');
  await page.reload();
  await expect(shown).toHaveAttribute('data-board', 'pulse');
  await accessibleLayout(page, info, 'leaderboard-switcher-1280');
  // Nothing was saved: without a style the board is still the gym's own Podium.
  await page.goto(board);
  await expect(shown).toHaveAttribute('data-board', 'podium');
  expect(writes).toEqual([]);
});

test('on a 1080p screen the showcase leaderboard fits under the switcher in every style', async ({ page }, info) => {
  await visit(page, 1920);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await awaitLastingShowcase(90_000);
  const filledAt = await showcaseFilledAt();
  await page.goto(showcase + '/api/demo/screens/leaderboard');
  const board = page.url();
  for (const [, style] of styles) {
    await page.goto(`${board}?style=${style}`);
    const shown = page.locator(`[data-board="${style}"]`);
    await expect(shown).toBeAttached();
    // Gym pulse draws the week's days; every other style ten places.
    if (style === 'pulse') await expect(shown.locator('[data-day]')).toHaveCount(7);
    else await listsPlaces(page, filledAt);
    // The pause button is shown by the page's script, so the height is the whole page's.
    await expect(page.getByRole('button', { name: 'Pause updates', exact: true })).toBeVisible();
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    await info.attach(`leaderboard-${style}-1920`, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    expect(height, style).toBeLessThanOrEqual(1080);
    // Every row shows at once: none waits on a later page.
    await expect(shown.locator('[data-paged-out]'), style).toHaveCount(0);
  }
});

test('an empty showcase board is accepted only once its week has turned since it was filled', async ({ page }) => {
  await page.setContent('<p data-week="2026-12-07">Week</p><div data-board="podium"><section data-empty="">No check-ins</section></div>');
  expect(await listsPlaces(page, Date.parse('2026-12-06T23:59:59Z'))).toBe(false);
  for (const filledAt of [Date.parse('2026-12-07T00:00:00Z'), Date.parse('2026-12-13T23:59:59Z'), undefined])
    await expect(listsPlaces(page, filledAt, 1_000)).rejects.toThrow('toHaveCount');
});

test('in a private copy at 360px, the student turns their photo off and the board shows their initials', async ({ page, sandboxes }, info) => {
  const sandbox = sandboxes[0]!, board = sandbox.origin + (await new Client(sandbox.origin).request('/api/demo/screens/leaderboard')).location!;
  const owner = await demoClient(sandbox, 'owner'), undo: (() => Promise<unknown>)[] = [];
  await visit(page, 360);
  await page.goto(board);
  try {
    await checkStudentIn(page, owner, undo);
    await page.goto(board);
    await expect(studentAvatar(page).locator('img')).toHaveCount(1);
    // The switcher's buttons wrap on a phone.
    await expect(page.getByRole('navigation', { name: 'Board styles', exact: true })).toBeVisible();
    await accessibleLayout(page, info, 'leaderboard-copy-360');
    await (await demoClient(sandbox, 'student')).browser(page.context());
    const photo = async (from: string, to: string) => {
      await page.goto(sandbox.origin + '/portal/household');
      // Each person's choices sit behind their card's disclosure, open from the start only when the page lists one person.
      await page.getByText('Details and settings', { exact: true }).first().waitFor();
      const closed = page.locator('details:not([open]) > summary', { hasText: 'Details and settings' });
      while (await closed.count()) await closed.first().click();
      await page.getByRole('button', { name: from, exact: true }).click();
      await expect(page.getByRole('button', { name: to, exact: true })).toBeVisible();
    };
    await photo('Stop showing my photo', 'Show my photo on the leaderboard');
    try {
      await page.goto(board);
      await expect(studentAvatar(page).locator('img')).toHaveCount(0);
      await expect(studentAvatar(page)).toHaveText('AS');
    } finally { await photo('Show my photo on the leaderboard', 'Stop showing my photo'); }
  } finally { for (const step of undo.reverse()) await step(); }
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
