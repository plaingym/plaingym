// SPDX-License-Identifier: AGPL-3.0-only
import type { Page } from '@playwright/test';
import { Client, test, expect, addDays, clientAddress, gymOrigin, gymTimezone, localDate, mondayOf, type Program, type RecordId } from '../support.js';
import { awaitLastingShowcase, listsPlaces, showcase, showcaseFilledAt } from '../boards.js';
import { accessibleLayout, horizontalOverflow } from '../responsive.js';

// Every board style as the display link serves it, under the page's own headers: on a TV nobody can scroll, and on a phone.

interface LinkState { link: { token: string } | null; revision: number }
interface Leaderboard { enabled: boolean; includeMinors: boolean; style: string; showPhotos: boolean; revision: number; undatedMembers: number }

const styles = ['list', 'podium', 'pips', 'week_grid', 'race', 'pulse'] as const;
/** Ten members with ordinary names, and each one's check-ins this week. */
const names = ['Christopher', 'Alexandra', 'Samantha', 'Benjamin', 'Isabella', 'Jonathan', 'Gabriella', 'Nathaniel', 'Priyanka', 'Mohammed'];
const counts = [20, 19, 18, 17, 16, 15, 14, 13, 12, 11];
const lastName = 'Walker';
/** Check-ins the last member also has in the week before, so Gym pulse draws its comparison. */
const lastWeek = 5;
const day = 86_400_000;

/** A client with the same sign-in and an address of its own: setting up a full board takes more requests than one address may make in a minute. */
const another = (signedIn: Client) => Object.assign(new Client(signedIn.origin), { cookie: signedIn.cookie });
const leaderboard = async (owner: Client) => (await owner.json<{ data: Leaderboard }>('/api/displays/leaderboard')).data;
const displayLink = async (owner: Client) => (await owner.json<{ data: LinkState }>('/api/displays/link')).data;
async function setLeaderboard(owner: Client, values: Partial<Omit<Leaderboard, 'revision' | 'undatedMembers'>>) {
  // A save doesn't take the count that comes with the settings.
  const { enabled, includeMinors, style, showPhotos, revision } = await leaderboard(owner);
  await owner.json('/api/displays/leaderboard', 'PUT', { enabled, includeMinors, style, showPhotos, revision, ...values });
}

/** The Monday of an instant's week in the gym's zone. */
const weekOf = (instant: number, timezone: string) => mondayOf(localDate(instant, timezone));

/** The first hour of this week in the gym's zone that is still in it, stepping back from `now`. */
function weekBegan(now: number, timezone: string) {
  let first = now;
  while (weekOf(first - 3_600_000, timezone) === weekOf(now, timezone)) first -= 3_600_000;
  return first;
}

/**
 * Waits for the new week when this one would end within `limit`, the test's own time limit, which the wait adds to: a week
 * that turned under the test would empty the board it filled. `before` is the time the test allows itself ahead of this
 * wait, on top of `limit`.
 */
async function awaitWholeWeek(timezone: string, limit: number, before = 0) {
  const current = weekOf(Date.now(), timezone);
  if (weekOf(Date.now() + limit, timezone) === current) return;
  // A few seconds into the new week, in case the server's clock is behind this one.
  const settled = 5_000;
  test.setTimeout(before + 2 * limit + 2 * settled);
  await expect.poll(() => weekOf(Date.now() - settled, timezone), { timeout: limit + 2 * settled, intervals: [1_000] }).not.toBe(current);
}

/** Check a new member in to the class numbered `index` at `instant`. */
type Visit = (index: number, instant: number) => Promise<void>;

/**
 * `size` classes far ahead for check-ins this week (a visit without a class counts once a day). `join` adds a member and
 * returns how to check them in; `first` and `now` bound this week's check-ins, and `undo` takes the check-ins and classes back.
 */
async function weekClasses(owner: Client, program: Program, size: number) {
  const visits: { client: Client; id: string }[] = [], classes: RecordId[] = [];
  const planner = another(owner);
  const undo = async () => {
    for (const visit of visits) await visit.client.json(`/api/attendance/${visit.id}/undo`, 'POST');
    const canceller = another(owner);
    for (const session of classes) await canceller.json(`/api/schedule/sessions/${session.id}/cancel`, 'POST', { revision: session.revision });
  };
  const timezone = await gymTimezone(planner), real = Date.now();
  // A minute ago, but never before this week began: just after it did, a minute ago is still last week.
  const now = Math.max(real - 60_000, weekBegan(real, timezone)), first = weekBegan(now, timezone);
  const ahead = Date.parse(addDays(localDate(now, timezone), 60) + 'T12:00:00Z');
  try {
    for (let index = 0; index < size; index++) {
      const startsAt = ahead + index * day;
      classes.push((await planner.json<{ data: RecordId }>('/api/schedule/sessions', 'POST', { name: `Wallboard class ${index + 1}`,
        startsAt: new Date(startsAt).toISOString(), endsAt: new Date(startsAt + 3_600_000).toISOString(), coachId: null, capacity: 20,
        notes: null, programIds: [program.id], tagIds: [] })).data);
    }
  } catch (error) {
    await undo();
    throw error;
  }
  const join = async (firstName: string): Promise<Visit> => {
    const client = another(owner);
    const home = (await client.json<{ data: RecordId }>('/api/households', 'POST', { name: `${firstName} ${lastName}` })).data;
    const member = (await client.json<{ data: RecordId }>('/api/members', 'POST', { householdId: home.id, firstName, lastName,
      dateOfBirth: '1990-01-01', status: 'active' })).data;
    return async (index, instant) => {
      const recorded = await client.json<{ data: { id: string } }>('/api/attendance', 'POST',
        { memberId: member.id, sessionId: classes[index]!.id, programId: null, occurredAt: new Date(instant).toISOString() });
      visits.push({ client, id: recorded.data.id });
    };
  };
  return { first, now, join, undo };
}

/** Waits for every one of `work`, then throws the first failure, so `undo` sees every visit. */
async function all<T>(work: Promise<T>[]) {
  const settled = await Promise.allSettled(work);
  const failed = settled.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  return settled.map((result) => (result as PromiseFulfilledResult<T>).value);
}

/** Ten members whose check-ins this week are `counts`, spread from Monday to now. Returns how to take them back. */
async function fillBoard(owner: Client, program: Program) {
  const { first, now, join, undo } = await weekClasses(owner, program, Math.max(...counts));
  try {
    // One visit after another within a member; the members side by side.
    await all(names.map(async (firstName, place) => {
      const visit = await join(firstName), count = counts[place]!;
      for (let index = 0; index < count; index++) await visit(index, Math.round(first + (now - first) * (index + 1) / count));
      if (place === names.length - 1) {
        for (let index = 0; index < lastWeek; index++) await visit(count + index, first - (index + 1) * day);
      }
    }));
  } catch (error) {
    await undo();
    throw error;
  }
  return undo;
}

const verticalSize = (page: Page) => page.evaluate(async () => {
  await document.fonts.ready;
  return { page: document.documentElement.scrollHeight, screen: document.documentElement.clientHeight };
});

/** The rows a board holds back for another page; a TV holds none back. */
const pagedOut = (page: Page) => page.locator('[data-board] [data-paged-out]');

test('every leaderboard style fits ten places on a 1080p screen, pages them at 1280×800, and a phone without sideways scroll', async ({ browser, install }, info) => {
  const limit = 240_000;
  test.setTimeout(limit);
  const owner = another(install.clients.owner);
  await awaitWholeWeek(await gymTimezone(owner), limit);
  const linkBefore = await displayLink(owner), before = await leaderboard(owner);
  let emptyBoard: (() => Promise<void>) | undefined;
  const screen = await browser.newContext({ viewport: { width: 1920, height: 1080 }, ignoreHTTPSErrors: true, reducedMotion: 'reduce',
    extraHTTPHeaders: { 'x-forwarded-for': clientAddress() } });
  try {
    const link = linkBefore.link ?? (await owner.json<{ data: LinkState }>('/api/displays/link', 'POST', { revision: linkBefore.revision })).data.link!;
    await setLeaderboard(owner, { enabled: true, includeMinors: false });
    emptyBoard = await fillBoard(install.clients.owner, install.program);
    const page = await screen.newPage();
    for (const style of styles) {
      await setLeaderboard(owner, { style });
      for (const [width, height] of [[1920, 1080], [1280, 800], [360, 740]] as const) {
        await page.setViewportSize({ width, height });
        const response = await page.goto(`${gymOrigin}/display/${link.token}/leaderboard`);
        expect(response!.headers()['content-security-policy'], style).toContain("style-src 'self'");
        const board = page.locator(`[data-board="${style}"]`);
        await expect(board).toBeVisible();
        if (style === 'pulse') {
          await expect(board.locator('[data-day]')).toHaveCount(7);
          await expect(board.locator('[data-last-week-to-date]')).toBeVisible();
        } else {
          const places = board.locator('li[data-place]');
          await expect(places).toHaveCount(10);
          for (const [place, name] of names.entries())
            await expect(places.filter({ hasText: `${name} W.` }), `${style}: ${name}`).toContainText(`${counts[place]} check-ins`);
        }
        await expect(page.getByRole('button', { name: 'Pause updates', exact: true })).toBeVisible();
        if (width > 360) {
          const size = await verticalSize(page);
          expect(size.page, `${style}: the page is ${size.page}px tall on a ${size.screen}px screen`).toBeLessThanOrEqual(size.screen);
        }
        // A TV shows every row at once, and so does a phone, which scrolls.
        if (width !== 1280) await expect(pagedOut(page), `${style} at ${width}`).toHaveCount(0);
        // The list's last place is on a later page of the shorter screen, which the page turns to by itself.
        else if (style === 'list') {
          const last = board.locator('li[data-place]').last();
          // The pages keep turning while a slow run checks the places above, so any page number will do, and the wait
          // is long enough for the turn back to a page without the last place.
          await expect(last).toHaveAttribute('data-paged-out', '', { timeout: 30_000 });
          await expect(page.locator('[data-page-note]')).toHaveText(/^\d+ \/ \d+$/);
          await expect(last).not.toHaveAttribute('data-paged-out', '', { timeout: 30_000 });
        }
        // No sideways scroll, touch targets and contrast, at every width.
        await accessibleLayout(page, info, `leaderboard-${style}-${width}`);
        await info.attach(`leaderboard-${style}-${width}`, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
      }
    }
  } finally {
    await screen.close();
    await emptyBoard?.();
    await setLeaderboard(owner, { enabled: before.enabled, includeMinors: before.includeMinors, style: before.style });
    const link = await displayLink(owner);
    if (!linkBefore.link && link.link) await owner.json('/api/displays/link', 'DELETE', { revision: link.revision });
  }
});

/**
 * The demo showcase's leaderboard page, once the showcase is ready (up to 150 seconds). With `lasting`, of a showcase that
 * lasts that much longer (`awaitLastingShowcase`).
 */
async function showcaseBoard(lasting?: number) {
  const entry = new Client('https://demo.localhost');
  await expect.poll(async () => (await entry.request<{ data?: { showcase?: string } }>('/api/demo')).body?.data?.showcase ?? '',
    { timeout: 150_000, intervals: [2_000], message: 'The showcase is ready' }).not.toBe('');
  if (lasting !== undefined) await awaitLastingShowcase(lasting);
  return showcase + (await new Client(showcase).request('/api/demo/screens/leaderboard')).location!;
}

/** Ten long first names for the boards below. */
const longNames = ['Christopher-Alexander', 'Maria Fernanda Guadalupe', 'Anastasia-Josephine', 'Bartholomew-Sebastian', 'Oluwadamilare',
  'Konstantinos', 'Wilhelmina-Charlotte', 'Muhammad Abdullah', 'Thiruchelvam', 'Maximiliano-Emmanuel'];
const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9V8AAAAASUVORK5CYII=';

/**
 * Boards of those ten: each member's check-ins ahead of the last one's, and how many stand on each step (the rest are in
 * bars). Check-ins are only added, so each board has at least the ones before it.
 */
const boards: { name: string; ahead: number[]; steps: [number, number, number] }[] = [
  { name: '10', ahead: [], steps: [10, 0, 0] },
  { name: '1+9', ahead: [1], steps: [1, 9, 0] },
  { name: '2+8', ahead: [1, 1], steps: [2, 0, 8] },
  { name: '3-and-bars', ahead: [1, 1, 1], steps: [3, 0, 0] },
  { name: '1+6-and-bars', ahead: [2, 1, 1, 1, 1, 1, 1], steps: [1, 6, 0] },
  { name: '1+5-and-bars', ahead: [3, 2, 2, 2, 2, 2, 1], steps: [1, 5, 0] },
  { name: 'ten-counts', ahead: [9, 8, 7, 6, 5, 4, 3, 2, 1], steps: [1, 1, 1] },
];

test('the podium fits a 1080p screen with long names, tied or not, and a phone without sideways scroll', async ({ browser, install }, info) => {
  // The demo showcase may still be seeding.
  const limit = 300_000, seeding = 180_000;
  test.setTimeout(limit + seeding);
  // The style switcher shows only in demo mode, so the showcase's own is put on this gym's board, where the page draws it.
  const demo = await browser.newContext({ ignoreHTTPSErrors: true, extraHTTPHeaders: { 'x-forwarded-for': clientAddress() } });
  const demoPage = await demo.newPage();
  // The photo's classes are read off a full board, so not off one a turned week has emptied.
  await demoPage.goto((await showcaseBoard(30_000)) + '?style=podium');
  const switcher = await demoPage.locator('[data-style-switcher]').evaluate((element) => element.outerHTML);
  const photo = await demoPage.locator('[data-board] img[data-avatar-photo]').first().getAttribute('class');
  await demo.close();

  const owner = another(install.clients.owner);
  await awaitWholeWeek(await gymTimezone(owner), limit, seeding);
  const linkBefore = await displayLink(owner), before = await leaderboard(owner);
  let undo: (() => Promise<void>) | undefined;
  const screen = await browser.newContext({ ignoreHTTPSErrors: true, reducedMotion: 'reduce',
    extraHTTPHeaders: { 'x-forwarded-for': clientAddress() } });
  try {
    const link = linkBefore.link ?? (await owner.json<{ data: LinkState }>('/api/displays/link', 'POST', { revision: linkBefore.revision })).data.link!;
    await setLeaderboard(owner, { enabled: true, includeMinors: false, style: 'podium' });
    // As many check-ins as the least of the ten above, so no other member of this gym gets onto the board.
    const base = Math.min(...counts);
    const most = Math.max(...boards.flatMap((board) => board.ahead));
    const week = await weekClasses(install.clients.owner, install.program, base + most);
    undo = week.undo;
    const visits = await all(longNames.map(async (firstName) => {
      const visit = await week.join(firstName);
      for (let index = 0; index < base; index++) await visit(index, week.now);
      return visit;
    }));
    const page = await screen.newPage();
    const have = longNames.map(() => 0);
    for (const { name, ahead, steps } of boards) {
      await all(visits.map(async (visit, member) => {
        for (; have[member]! < (ahead[member] ?? 0); have[member]!++) await visit(base + have[member]!, week.now);
      }));
      await screen.setExtraHTTPHeaders({ 'x-forwarded-for': clientAddress() });
      for (const photos of [false, true]) {
        for (const [width, height] of [[1920, 1080], [360, 740]] as const) {
          const label = `podium-${name}${photos ? '-photos' : ''}-${width}`;
          await page.setViewportSize({ width, height });
          await page.goto(`${gymOrigin}/display/${link.token}/leaderboard`);
          for (const [index, count] of steps.entries())
            await expect(page.locator(`[data-step="${index + 1}"] li`), label).toHaveCount(count);
          await expect(page.locator('[data-bars] li'), label).toHaveCount(longNames.length - steps[0] - steps[1] - steps[2]);
          await expect(page.getByRole('button', { name: 'Pause updates', exact: true })).toBeVisible();
          await page.evaluate(({ switcher, photos, photo, pixel }) => {
            document.querySelector('[data-refresh-region]')!.insertAdjacentHTML('beforebegin', switcher);
            if (!photos) return;
            for (const avatar of document.querySelectorAll('[data-board] [data-avatar]')) {
              const image = document.createElement('img');
              image.className = photo;
              image.alt = '';
              image.src = pixel;
              avatar.append(image);
            }
          }, { switcher, photos, photo: photo!, pixel });
          await expect(page.locator('[data-style-switcher]')).toBeVisible();
          await expect(page.locator('[data-board] img')).toHaveCount(photos ? longNames.length : 0);
          if (width === 1920) {
            const size = await verticalSize(page);
            expect(size.page, `${label}: the page is ${size.page}px tall on a ${size.screen}px screen`).toBeLessThanOrEqual(size.screen);
            await expect(pagedOut(page), label).toHaveCount(0);
          }
          // At both widths: a board with long names is wider than the page's column on the TV.
          expect(await horizontalOverflow(page), label).toBeUndefined();
          await info.attach(label, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
        }
      }
    }
  } finally {
    await screen.close();
    await undo?.();
    await setLeaderboard(owner, { enabled: before.enabled, includeMinors: before.includeMinors, style: before.style });
    const link = await displayLink(owner);
    if (!linkBefore.link && link.link) await owner.json('/api/displays/link', 'DELETE', { revision: link.revision });
  }
});

test('a leaderboard photo that cannot be read shows the member\'s initials', async ({ page }) => {
  test.setTimeout(180_000);
  // The link is held while the page is set up, so it is a showcase's that outlasts that.
  const board = await showcaseBoard(30_000);
  await page.context().setExtraHTTPHeaders({ 'x-forwarded-for': clientAddress() });
  await page.setViewportSize({ width: 1920, height: 1080 });
  // One photo is asked for under a reference that names nothing, so the app answers as it does for a missing object.
  let broken: string | undefined;
  await page.route('**/leaderboard/photos/*', async (route) => {
    const url = route.request().url();
    broken ??= url;
    await route.continue(url === broken ? { url: url.replace(/[^/]+$/, 'A'.repeat(43)) } : {});
  });
  const filledAt = await showcaseFilledAt();
  const missing = page.waitForResponse((response) => response.request().resourceType() === 'image' && response.status() === 404);
  // An empty board asks for no photo: the wait then ends with the page, which is no failure.
  missing.catch(() => undefined);
  await page.goto(board);
  // Empty only once the showcase's week has turned, and then there is no photo to break.
  if (!await listsPlaces(page, filledAt)) return;
  await missing;
  const hidden = page.locator('[data-board] img[data-avatar-photo][hidden]');
  await expect(hidden).toHaveCount(1);
  await expect(hidden).toBeHidden();
  const avatar = page.locator('[data-board] [data-avatar]').filter({ has: page.locator('img[hidden]') });
  await expect(avatar).toBeVisible();
  await expect(avatar).toHaveText(/^\p{L}{2}$/u);
  // The other photos still show.
  await expect.poll(() => page.locator('[data-board] img[data-avatar-photo]:not([hidden])').evaluateAll((images) =>
    (images as HTMLImageElement[]).filter((image) => image.complete && image.naturalWidth > 0).length)).toBeGreaterThanOrEqual(1);
});
