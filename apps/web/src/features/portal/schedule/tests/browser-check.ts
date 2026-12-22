// SPDX-License-Identifier: AGPL-3.0-only
// Browser check for the portal schedule, check-in and progress pages against the built app and fixture API replies.
import { createServer } from 'node:http';
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GymBranding } from '@plaingym/shared/contracts';
import { brandCss, brandScheme } from '../../../../../../server/src/public/pages/theme.js';

const { chromium, expect } = await import(pathToFileURL(resolve('e2e/node_modules/@playwright/test/index.mjs')).href);
const { default: AxeBuilder } = await import(pathToFileURL(resolve('e2e/node_modules/@axe-core/playwright/dist/index.mjs')).href);
const output = resolve('coverage/portal/schedule-browser'), dist = resolve('apps/web/dist'); await mkdir(output, { recursive: true });
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const gym = id(1), household = id(2), parent = id(3), child = id(4), userId = id(5), program = id(6), first = id(7), second = id(8);
const bootstrap = { gym: { id: gym, name: 'A long gym name that must fit on a phone', timezone: 'UTC', currency: 'USD', enabledModules: [] },
  session: { userId, displayName: 'Test User', roles: [], member: true }, login: { password: true, magicLink: false } };
const day = 86_400_000, start = Date.parse('2026-11-17T00:00:00Z');
const at = (offset: number) => new Date(start + offset).toISOString();
let role: 'payer' | 'member' = 'payer';
const bookings = new Map<string, { id: string; memberId: string; sessionId: string; status: 'booked' | 'waitlisted' }>();
bookings.set('locked', { id: id(20), memberId: parent, sessionId: id(11), status: 'booked' });
const sessions = [
  { id: id(10), name: 'Fundamentals with a long class name that wraps on a phone', starts: 18 * 3_600_000, capacity: 12, places: 3, cancelBefore: 17 * 3_600_000 },
  { id: id(11), name: 'Early class', starts: 2 * 3_600_000 + 1, capacity: 10, places: 0, cancelBefore: -day },
  { id: id(12), name: 'OpenTraining'.padEnd(56, 'x'), starts: day + 19 * 3_600_000, capacity: null, places: null, cancelBefore: day + 18 * 3_600_000 },
  { id: id(13), name: 'Later full class', starts: 20 * 3_600_000, capacity: 10, places: 0, cancelBefore: 19 * 3_600_000 },
];
const members = () => role === 'payer' ? [{ id: parent, name: 'Pat Parent' }, { id: child, name: 'Casey Parent-Longname' }] : [{ id: child, name: 'Casey Parent-Longname' }];
const view = (row: { id: string; memberId: string; sessionId: string; status: 'booked' | 'waitlisted' }) => ({ ...row, createdAt: at(-day),
  waitlistPosition: row.status === 'waitlisted' ? 4 : null, queueRank: row.status === 'waitlisted' ? 2 : null, cancelledAt: null });
const schedule = () => sessions.map(session => ({ id: session.id, name: session.name, startsAt: at(session.starts), endsAt: at(session.starts + 3_600_000),
  coachId: null, capacity: session.capacity, status: 'scheduled', revision: 1, bookingOpensAt: at(-7 * day), cancelBefore: at(session.cancelBefore),
  placesLeft: session.places, bookings: [...bookings.values()].filter(row => row.sessionId === session.id && members().some(member => member.id === row.memberId)).map(view) }));
let code: string | null = null, revision = 3;
/** The twelve months up to the page's own day, with a visit every other day and now and then two or three. */
const today = at(-day).slice(0, 10), yearAgo = at(-365 * day).slice(0, 10);
const noVisits = { from: yearAgo, to: today, days: [], total: 0, thisWeek: 0, streakWeeks: 0 };
const visitDays = Array.from({ length: 180 }, (_, n) => ({ date: at((2 * n - 359) * day).slice(0, 10), count: n % 17 === 0 ? 3 : n % 5 === 0 ? 2 : 1 }));
const activity = { ...noVisits, days: visitDays, total: visitDays.reduce((sum, row) => sum + row.count, 0), thisWeek: 1, streakWeeks: 51 };
/** The brand the page's gym answers with; its stylesheet is the server's own. */
let branding: GymBranding | null = null;
const progress = { hasRankedPrograms: true, activity, history: [{ id: id(30), memberId: child, programId: program, rankId: first, rankSystemId: id(9), subRank: 1, promotedAt: at(-30 * day), certificateNumber: 'REG-2026-0412' }],
  programs: [{ id: program, name: 'Fundamentals program', current: { rankId: first, subRank: 1 }, next: { rankId: second, subRank: 0 } }],
  ranks: [{ id: first, name: 'First rank', color: '#f5f5f5', subRanks: [{ id: 'one', name: 'One stripe' }] }, { id: second, name: 'Second rank', color: '#1d4ed8', subRanks: [] }],
  criteria: [{ programId: program, rankId: second, criterionId: 'classes-since-promotion', labelKey: 'ranks/ranks:classes', current: 14, required: 30, eligible: false },
    { programId: program, rankId: second, criterionId: 'time-at-rank', labelKey: 'ranks/ranks:days', current: 30, required: 90, eligible: false }] };
const json = async (req: AsyncIterable<Buffer>) => { let body = ''; for await (const chunk of req) body += chunk; return body ? JSON.parse(body) as Record<string, unknown> : {}; };
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost'), path = url.pathname;
  if (path.startsWith('/api/')) {
    res.setHeader('Content-Type', 'application/json');
    // Portal answers name the household they were read for, as the server does; the household lists and booking answers name none.
    const named = path.startsWith('/api/portal/') && path !== '/api/portal/households' && !path.includes('/bookings');
    const send = (data: unknown) => res.end(JSON.stringify(named ? { ...data as object, householdId: household } : data));
    if (path === '/api/demo') return send({ data: { mode: 'disabled' } });
    if (path === '/api/auth/bootstrap') return send({ data: branding ? { ...bootstrap, gym: { ...bootstrap.gym, brand: { version: 1, scheme: brandScheme(branding, 'app') } } } : bootstrap });
    if (path === '/api/portal/households') return send({ data: { current: household, households: [{ householdId: household, name: 'Parent household', role }] } });
    if (path === '/api/portal/context') return send({ data: role === 'payer' ? { role, householdId: household, memberId: parent } : { role, householdId: household, memberId: child } });
    if (path === '/api/portal/schedule/members') return send({ data: members() });
    if (path === '/api/portal/schedule') { const data = schedule(); return send({ data, pagination: { limit: 100, offset: 0, total: data.length } }); }
    const booking = /^\/api\/portal\/(?:members\/([^/]+)\/)?bookings(?:\/([^/]+)\/cancel)?$/.exec(path);
    if (booking && req.method === 'POST') {
      const memberId = booking[1] ?? child, body = await json(req);
      if (booking[2]) { const row = [...bookings.values()].find(item => item.id === booking[2])!; bookings.delete(row.id); return send({ data: { ...view(row), status: 'cancelled', waitlistPosition: null, queueRank: null, cancelledAt: new Date().toISOString() } }); }
      const session = sessions.find(item => item.id === body.sessionId)!;
      const row = { id: id(40 + bookings.size), memberId, sessionId: session.id, status: session.places === 0 ? 'waitlisted' as const : 'booked' as const };
      bookings.set(row.id, row); return send({ data: view(row) });
    }
    if (path.endsWith('/checkin-code')) {
      if (req.method === 'POST') { await json(req); revision++; code = 'pgci1_' + String(revision).repeat(43).slice(0, 43); }
      return send({ data: { memberId: url.pathname.split('/')[4], code, version: revision, revision } });
    }
    if (path.endsWith('/progress')) return send({ data: path.includes(child) ? progress : { history: [], programs: [], ranks: [], criteria: [], hasRankedPrograms: true, activity: noVisits } });
    if (path.endsWith('/attendance')) {
      const visits = Array.from({ length: 25 }, (_, n) => ({ id: id(100 + n), memberId: child, sessionId: n % 4 ? id(200 + n) : null, programId: n % 3 ? program : null, programName: n % 3 ? 'Fundamentals program' : null, occurredAt: at(-(n + 1) * day), source: n % 8 === 4 ? 'import' : 'kiosk' }));
      const offset = Number(url.searchParams.get('offset') ?? 0), limit = Number(url.searchParams.get('limit') ?? 20);
      return send({ data: visits.slice(offset, offset + limit), pagination: { limit, offset, total: visits.length } });
    }
    res.statusCode = 404; return send({ error: { code: 'not_found' } });
  }
  if (path.startsWith('/assets/')) { res.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(await readFile(resolve(dist, 'assets', path.split('/').at(-1)!))); return; }
  if (path === '/public/pages/theme.css') { res.setHeader('Content-Type', 'text/css'); res.end(branding ? brandCss(branding, 'app') : ''); return; }
  if (path.startsWith('/portal/sw.js') || path.startsWith('/portal/manifest')) { res.statusCode = 404; res.end(); return; }
  res.setHeader('Content-Type', 'text/html'); res.end(await readFile(resolve(dist, 'index.html')));
});
const loopback = process.env.E2E_LOOPBACK ?? '127.0.0.1';
await new Promise<void>(done => server.listen(0, loopback, done)); const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing port');
const profile = await mkdtemp(resolve(output, 'profile-'));
if (!profile.startsWith(output + sep)) throw new Error('Unexpected profile directory');
const origin = `http://${loopback}:${address.port}`;
const browser = await chromium.launchPersistentContext(profile, { channel: process.env.E2E_BROWSER_CHANNEL, headless: true });
const errors: string[] = [];
try {
  const page = await browser.newPage(); page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.clock.setFixedTime(new Date(start - 3_600_000));
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const check = async (name: string) => {
      // Measure the final colors after a booking control transitions back to its enabled state.
      await page.evaluate(async () => {
        await new Promise<void>(done => requestAnimationFrame(() => done()));
        const animations = document.getAnimations().filter(animation => animation.playState === 'running'
          && Number.isFinite(Number(animation.effect?.getComputedTiming().endTime)));
        await Promise.allSettled(animations.map(animation => animation.finished));
      });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name).toBe(true);
      expect(await page.evaluate(() => {
        const root = document.querySelector('dialog:modal') ?? document;
        return [...root.querySelectorAll<HTMLElement>('button,input,select,a[href]')].filter(element => {
          const { width, height } = element.getBoundingClientRect();
          return width > 0 && height > 0 && (width < 44 || height < 44) && !element.classList.contains('sr-only');
        }).map(element => element.textContent || element.getAttribute('aria-label'));
      }), name).toEqual([]);
      expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations, name).toEqual([]);
      await page.screenshot({ path: resolve(output, `${name}-${width}.png`), fullPage: true });
    };
    role = 'payer'; bookings.clear(); bookings.set('locked', { id: id(20), memberId: parent, sessionId: id(11), status: 'booked' }); code = null;
    await page.goto(origin + '/portal/schedule');
    await expect(page.getByRole('heading', { name: 'Class schedule' })).toBeVisible();
    const dialog = page.getByRole('dialog');
    const close = dialog.getByRole('button', { name: 'Close', exact: true });
    const early = page.getByRole('button', { name: /^Early class, / });
    const fundamentals = page.getByRole('button', { name: /^Fundamentals with a long class name/ });
    const later = page.getByRole('button', { name: /^Later full class, / });
    // The portal has one width, so the week is the list of its days at every size.
    await expect(page.getByRole('list', { name: 'Class schedule' }).locator(':scope > li')).toHaveCount(2);
    await early.click();
    await expect(dialog.getByText(/cancellation cutoff has passed/)).toBeVisible();
    await close.click();
    await page.getByLabel('Booking for').selectOption(child);
    await fundamentals.focus();
    await page.keyboard.press('Enter');
    await dialog.getByRole('button', { name: /^Book Fundamentals with a long class name/ }).focus();
    await page.keyboard.press('Enter');
    await expect(dialog.getByText('Casey Parent-Longname is booked.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^Cancel booking: Fundamentals/ })).toBeEnabled();
    await close.click();
    await expect(fundamentals).toBeFocused();
    await expect(fundamentals).toHaveAccessibleName(/: Booked$/);
    await early.click();
    await expect(dialog.getByRole('button', { name: /^Join the waitlist:/ })).toHaveCount(0);
    await expect(dialog.getByText('The waitlist is closed. The cancellation cutoff has passed.')).toBeVisible();
    await close.click();
    await later.click();
    await dialog.getByRole('button', { name: /^Join the waitlist: Later full class for Casey/ }).click();
    await expect(dialog.getByText(/on the waitlist at position 2/)).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^Leave the waitlist: Later full class/ })).toBeEnabled();
    await check('schedule-dialog');
    await close.click();
    await expect(later).toHaveAccessibleName(/: Waitlist — position 2$/);
    await check('schedule-payer');
    await fundamentals.focus();
    await page.keyboard.press('Enter');
    await dialog.getByRole('button', { name: /^Cancel booking: Fundamentals with a long class name/ }).focus();
    await page.keyboard.press('Enter');
    await expect(dialog.getByText(/place for Casey Parent-Longname is cancelled/)).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^Book Fundamentals/ })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(page.locator('dialog')).toHaveCount(0);
    await expect(fundamentals).toBeFocused();
    await expect(fundamentals).toHaveAccessibleName(/: Places left: 3$/);
    await page.goto(origin + '/portal/checkin');
    await expect(page.getByText(/no active check-in code/)).toBeVisible();
    await check('checkin-empty');
    await page.getByRole('button', { name: 'Create a code' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('img', { name: /QR check-in code/ })).toBeVisible();
    await page.getByRole('button', { name: 'Replace this code' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await check('checkin-confirm');
    await page.getByRole('button', { name: 'Replace code' }).click();
    await expect(page.getByRole('dialog')).toBeHidden();
    await check('checkin-code');
    await page.goto(origin + '/portal/progress');
    await page.getByLabel('Progress for').selectOption(child);
    await expect(page.getByText('Next: Second rank')).toBeVisible();
    await expect(page.getByText('Current: First rank, One stripe')).toBeVisible();
    await page.getByRole('button', { name: 'Show more' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Show more' })).toBeHidden();
    await expect(page.getByText('Imported visit · Fundamentals program', { exact: true })).toHaveCount(2);
    await expect(page.getByText('Imported visit', { exact: true })).toHaveCount(1);
    // The year of visits: one Tab stop, arrow keys between the days, a tap, and the same days in words.
    const year = page.getByRole('grid', { name: 'Visits by day' }), days = year.getByRole('gridcell'), chosen = page.getByTestId('heatmap-chosen');
    await expect(page.getByText('51 weeks', { exact: true })).toBeVisible();
    await expect(year.locator('[tabindex="0"]')).toHaveCount(1);
    await days.last().focus();
    await expect(chosen).toHaveText('Monday, November 16, 2026: 1 visit');
    await page.keyboard.press('ArrowUp');
    await expect(chosen).toHaveText('Sunday, November 15, 2026: No visits');
    await page.keyboard.press('Home');
    await expect(days.first()).toBeFocused();
    await days.nth(100).click();
    await expect(chosen).toHaveText(await days.nth(100).getAttribute('aria-label') ?? '');
    await page.getByText('Show as a table').click();
    await expect(page.getByRole('row', { name: /^Monday, November 16, 2026/ }).last()).toBeVisible();
    await page.getByText('Show as a table').click();
    await check('progress');
    await page.emulateMedia({ colorScheme: 'dark' });
    await check('progress-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    for (const [name, look] of [['branded', { accentColor: '#9a3412', headingFont: 'oswald', cornerRadius: 'small', primaryColor: '#9a3412' }],
      ['branded-dark', { primaryColor: '#facc15', backgroundColor: '#111827', surfaceColor: '#1f2937' }]] as const) {
      branding = look;
      await page.goto(origin + '/portal/progress');
      await page.getByLabel('Progress for').selectOption(child);
      await expect(year).toBeVisible();
      await expect(page.locator('link[data-brand]')).toHaveCount(1);
      await check('progress-' + name);
    }
    branding = null;
    role = 'member';
    await page.goto(origin + '/portal/schedule');
    await expect(page.getByRole('heading', { name: 'Class schedule' })).toBeVisible();
    await expect(page.getByLabel('Booking for')).toHaveCount(0);
    if (width === 360) { await page.getByRole('button', { name: 'Menu' }).click(); await expect(page.getByRole('link', { name: 'Check-in code' })).toBeVisible(); }
    await check('schedule-member');
  }
  if (errors.length) throw new Error('Page errors: ' + errors.join('; '));
  console.log('Portal schedule, check-in and progress browser checks passed; screenshots in ' + output);
} finally {
  await browser.close(); server.close();
  await rm(profile, { recursive: true, force: true });
}
