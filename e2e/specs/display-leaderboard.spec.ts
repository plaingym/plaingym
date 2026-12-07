// SPDX-License-Identifier: AGPL-3.0-only
import type { Page } from '@playwright/test';
import { Client, test, expect, addDays, clientAddress, gymOrigin, gymTimezone, localDate, mondayOf, type Program, type RecordId } from '../support.js';
import { accessibleLayout } from '../responsive.js';

// Every board style as the display link serves it, under the page's own headers: on a TV nobody can scroll, and on a phone.

interface LinkState { link: { token: string } | null; revision: number }
interface Leaderboard { enabled: boolean; includeMinors: boolean; style: string; showPhotos: boolean; revision: number }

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
async function setLeaderboard(owner: Client, values: Partial<Omit<Leaderboard, 'revision'>>) {
  const current = await leaderboard(owner);
  await owner.json('/api/displays/leaderboard', 'PUT', { ...current, ...values });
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
 * that turned under the test would empty the board it filled.
 */
async function awaitWholeWeek(timezone: string, limit: number) {
  const current = weekOf(Date.now(), timezone);
  if (weekOf(Date.now() + limit, timezone) === current) return;
  // A few seconds into the new week, in case the server's clock is behind this one.
  const settled = 5_000;
  test.setTimeout(2 * limit + 2 * settled);
  await expect.poll(() => weekOf(Date.now() - settled, timezone), { timeout: limit + 2 * settled, intervals: [1_000] }).not.toBe(current);
}

/**
 * Ten members whose check-ins this week are `counts`, spread from Monday to now, each at a class of its own far ahead
 * (a visit without a class counts once a day). Returns how to take the check-ins and classes back.
 */
async function fillBoard(owner: Client, program: Program) {
  const visits: { client: Client; id: string }[] = [], classes: RecordId[] = [];
  const planner = another(owner);
  const undo = async () => {
    for (const visit of visits) await visit.client.json(`/api/attendance/${visit.id}/undo`, 'POST');
    const canceller = another(owner);
    for (const session of classes) await canceller.json(`/api/schedule/sessions/${session.id}/cancel`, 'POST', { revision: session.revision });
  };
  try {
    const timezone = await gymTimezone(planner), real = Date.now();
    // A minute ago, but never before this week began: just after it did, a minute ago is still last week.
    const now = Math.max(real - 60_000, weekBegan(real, timezone)), first = weekBegan(now, timezone);
    const ahead = Date.parse(addDays(localDate(now, timezone), 60) + 'T12:00:00Z');
    for (let index = 0; index < Math.max(...counts); index++) {
      const startsAt = ahead + index * day;
      classes.push((await planner.json<{ data: RecordId }>('/api/schedule/sessions', 'POST', { name: `Wallboard class ${index + 1}`,
        startsAt: new Date(startsAt).toISOString(), endsAt: new Date(startsAt + 3_600_000).toISOString(), coachId: null, capacity: 20,
        notes: null, programIds: [program.id], tagIds: [] })).data);
    }
    // One member after another within a member; the members side by side. A failure waits for the others, so `undo` sees every visit.
    const filled = await Promise.allSettled(names.map(async (firstName, place) => {
      const client = another(owner);
      const home = (await client.json<{ data: RecordId }>('/api/households', 'POST', { name: `${firstName} ${lastName}` })).data;
      const member = (await client.json<{ data: RecordId }>('/api/members', 'POST', { householdId: home.id, firstName, lastName,
        dateOfBirth: '1990-01-01', status: 'active' })).data;
      const visit = async (session: RecordId, instant: number) => {
        const recorded = await client.json<{ data: { id: string } }>('/api/attendance', 'POST',
          { memberId: member.id, sessionId: session.id, programId: null, occurredAt: new Date(instant).toISOString() });
        visits.push({ client, id: recorded.data.id });
      };
      const count = counts[place]!;
      for (let index = 0; index < count; index++) await visit(classes[index]!, Math.round(first + (now - first) * (index + 1) / count));
      if (place === names.length - 1) {
        for (let index = 0; index < lastWeek; index++) await visit(classes[count + index]!, first - (index + 1) * day);
      }
    }));
    const failed = filled.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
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

test('every leaderboard style fits ten places on a 1080p screen, and a phone without sideways scroll', async ({ browser, install }, info) => {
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
      for (const [width, height] of [[1920, 1080], [360, 740]] as const) {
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
        if (width === 1920) {
          const size = await verticalSize(page);
          expect(size.page, `${style}: the page is ${size.page}px tall on a ${size.screen}px screen`).toBeLessThanOrEqual(size.screen);
        }
        // No sideways scroll, touch targets and contrast, at both widths.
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

test('a leaderboard photo that cannot be read shows the member\'s initials', async ({ page }) => {
  const showcase = 'https://showcase.demo.localhost';
  const entry = new Client('https://demo.localhost');
  test.setTimeout(180_000);
  await expect.poll(async () => (await entry.request<{ data?: { showcase?: string } }>('/api/demo')).body?.data?.showcase ?? '',
    { timeout: 150_000, intervals: [2_000], message: 'The showcase is ready' }).not.toBe('');
  const board = showcase + (await new Client(showcase).request('/api/demo/screens/leaderboard')).location!;
  await page.context().setExtraHTTPHeaders({ 'x-forwarded-for': clientAddress() });
  await page.setViewportSize({ width: 1920, height: 1080 });
  // One photo is asked for under a reference that names nothing, so the app answers as it does for a missing object.
  let broken: string | undefined;
  await page.route('**/leaderboard/photos/*', async (route) => {
    const url = route.request().url();
    broken ??= url;
    await route.continue(url === broken ? { url: url.replace(/[^/]+$/, 'A'.repeat(43)) } : {});
  });
  const missing = page.waitForResponse((response) => response.request().resourceType() === 'image' && response.status() === 404);
  await page.goto(board);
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
