// SPDX-License-Identifier: AGPL-3.0-only
/* global document, window */
// Checks the portal's Book a private lesson screen at 360 px and 1280 px: no page-wide horizontal scroll, 44 px touch
// targets, no axe violations, and a screenshot of each step under coverage/portal-privates-book/.
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const webRequire = createRequire(new URL('../../../../../package.json', import.meta.url));
const e2eRequire = createRequire(new URL('../../../../../../../e2e/package.json', import.meta.url));
const { build, preview } = webRequire('vite');
const { chromium, expect } = e2eRequire('@playwright/test');
const { default: AxeBuilder } = e2eRequire('@axe-core/playwright');
const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const output = new URL('../../../../../../../coverage/portal-privates-book/', import.meta.url);
const outDir = fileURLToPath(new URL('fixture/', output));
const host = process.env.E2E_LOOPBACK ?? '127.0.0.1';
const url = `http://${host}:5204/src/features/portal/privates/book/browser-fixture.html`;
const timeout = setTimeout(() => { console.error('Portal private lesson booking browser check exceeded five minutes'); process.exit(1); }, 300000);
const id = n => `0194a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const long = 'Averylongsurname'.repeat(6), householdId = id(997);
const starts = ['14:00', '14:30', '15:00', '15:30', '16:00', '16:30'].map(time => `2030-03-05T${time}:00.000Z`);
const instructors = [{ instructorId: id(20), displayName: 'Ana Coach', amountCents: 8000 }, { instructorId: id(21), displayName: 'Instructor ' + long, amountCents: 12500 }];
const options = memberId => ({ householdId, data: { memberId, pay: ['online', 'gym'], lessonTypes: [{ id: id(10), name: 'One-to-one ' + long,
  description: 'An hour with one instructor, on whatever you want to work on.', durationMinutes: 60, currency: 'USD', credits: 2, instructors }] } });
const times = { householdId, data: starts.map(startsAt => ({ startsAt, instructors: instructors.map(row => ({ ...row, currency: 'USD' })) })) };
let server, browser;
try {
  await mkdir(output, { recursive: true });
  await build({ root, build: { outDir, emptyOutDir: true, rollupOptions: { input: fileURLToPath(new URL('./browser-fixture.html', import.meta.url)) } } });
  server = await preview({ root, build: { outDir }, preview: { host, port: 5204, strictPort: true } });
  browser = await chromium.launch({ headless: true });
  for (const width of [360, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } }), page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/**', async route => {
      const request = new URL(route.request().url()), path = request.pathname;
      if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: {
        gym: { id: id(999), name: 'Gym', timezone: 'America/New_York', currency: 'USD', enabledModules: ['privates'] },
        session: { userId: id(998), displayName: 'Pat Lee', roles: [], member: true }, login: { password: true, magicLink: false },
      } } });
      if (path === '/api/portal/context') return route.fulfill({ json: { householdId, data: { role: 'payer', memberId: id(1) } } });
      if (path === '/api/portal/schedule/members') return route.fulfill({ json: { householdId, data: [{ id: id(1), name: 'Pat Lee' }, { id: id(2), name: 'Casey ' + long }] } });
      if (path === '/api/portal/privates/options') return route.fulfill({ json: options(request.searchParams.get('memberId')) });
      if (path === '/api/portal/privates/open-times') return route.fulfill({ json: times });
      if (path === '/api/portal/privates/bookings') return route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'Taken',
        details: { reason: ['time_taken'] } } } });
      return route.fulfill({ status: 404 });
    });
    const check = async name => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const small = await page.locator('button:visible, select:visible, a:visible, input:visible:not([type=radio]), label:has(input[type=radio]):visible').evaluateAll(elements => elements
        .filter(el => { const rect = el.getBoundingClientRect(); return rect.width < 44 || rect.height < 44; }).map(el => el.outerHTML.slice(0, 200)));
      expect(small).toEqual([]);
      const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      expect(axe.violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) }))).toEqual([]);
      expect(errors).toEqual([]);
      await page.screenshot({ path: fileURLToPath(new URL(`${width}-${name}.png`, output)), fullPage: true });
    };
    await page.goto(url);
    await page.getByRole('heading', { name: 'Book a private lesson' }).waitFor();
    await page.getByLabel('Lesson type').waitFor();
    await check('empty');
    await page.getByLabel('Who is the lesson for?').selectOption({ label: 'Casey ' + long });
    await page.getByLabel('Lesson type').selectOption({ label: `One-to-one ${long} (60 minutes)` });
    await page.getByRole('radio', { name: /^10:00\sAM with Ana Coach, \$80\.00$/u }).check();
    await check('chosen');
    await page.getByRole('button', { name: 'Book' }).click();
    await page.getByText('That time was just taken. Pick another.').waitFor();
    await check('taken');
    await context.close();
  }
  console.log('The portal\'s Book a private lesson passes at 360 px and 1280 px.');
} finally {
  clearTimeout(timeout);
  await browser?.close();
  await server?.close?.();
}
