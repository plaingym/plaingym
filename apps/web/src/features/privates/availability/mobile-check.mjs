// SPDX-License-Identifier: AGPL-3.0-only
/* global document, window */
// Builds the availability screen alone and checks it at 360 px and 1280 px: no sideways scrolling, 44 px targets,
// no axe violations. Screenshots go to coverage/privates-availability/. Run with `node <this file>` from apps/web.
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const webRequire = createRequire(new URL('../../../../package.json', import.meta.url));
const e2eRequire = createRequire(new URL('../../../../../../e2e/package.json', import.meta.url));
const { build, preview } = webRequire('vite');
const { chromium, expect } = e2eRequire('@playwright/test');
const { default: AxeBuilder } = e2eRequire('@axe-core/playwright');
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const output = new URL('../../../../../../coverage/privates-availability/', import.meta.url);
const outDir = fileURLToPath(new URL('fixture/', output));
const host = process.env.E2E_LOOPBACK ?? '127.0.0.1';
const url = `http://${host}:5214/src/features/privates/availability/browser-fixture.html`;
const timeout = setTimeout(() => { console.error('Availability browser check exceeded five minutes'); process.exit(1); }, 300000);
const id = n => `0194a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const long = 'Averylonginstructorname'.repeat(5);
const instructors = [{ id: id(1), displayName: long, active: true }, { id: id(2), displayName: 'Yolanda', active: false }];
const windows = [
  { id: id(10), instructorId: id(1), weekday: 1, startTime: '06:00', endTime: '09:00', revision: 1 },
  { id: id(11), instructorId: id(1), weekday: 1, startTime: '12:00', endTime: '13:30', revision: 1 },
  { id: id(12), instructorId: id(1), weekday: 1, startTime: '18:00', endTime: '24:00', revision: 1 },
  { id: id(13), instructorId: id(1), weekday: 3, startTime: '10:00', endTime: '17:00', revision: 1 },
  { id: id(14), instructorId: id(1), weekday: 6, startTime: '08:15', endTime: '11:45', revision: 1 },
];
const timeOff = [
  { id: id(20), instructorId: id(1), startsAt: '2099-03-14T05:00:00.000Z', endsAt: '2099-03-15T04:00:00.000Z', revision: 1 },
  { id: id(21), instructorId: id(1), startsAt: '2099-04-02T17:00:00.000Z', endsAt: '2099-04-02T19:30:00.000Z', revision: 1 },
];
let server, browser;
try {
  await mkdir(output, { recursive: true });
  await build({ root, build: { outDir, emptyOutDir: true, rollupOptions: { input: fileURLToPath(new URL('./browser-fixture.html', import.meta.url)) } } });
  server = await preview({ root, build: { outDir }, preview: { host, port: 5214, strictPort: true } });
  browser = await chromium.launch({ headless: true });
  for (const width of [360, 1280]) {
    for (const role of ['admin', 'front_desk']) {
      const context = await browser.newContext({ viewport: { width, height: 900 } }), page = await context.newPage();
      page.setDefaultTimeout(10000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/api/**', async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: {
          gym: { id: id(999), name: 'Gym', timezone: 'America/New_York', currency: 'USD', enabledModules: ['privates'] },
          session: { userId: id(998), displayName: 'Staff', roles: [role], member: false }, login: { password: true, magicLink: false },
        } } });
        if (path === '/api/privates/instructors') return route.fulfill({ json: {
          data: instructors.map((row, index) => ({ ...row, staffProfileId: id(100 + index), revision: 1 })),
          pagination: { limit: 100, offset: 0, total: instructors.length } } });
        const read = /^\/api\/privates\/instructors\/([^/]+)\/availability$/.exec(path);
        if (read) return route.fulfill({ json: { data: { instructor: instructors.find(row => row.id === read[1]),
          windows: windows.map(row => ({ ...row, instructorId: read[1] })), timeOff: timeOff.map(row => ({ ...row, instructorId: read[1] })) } } });
        return route.fulfill({ status: 404 });
      });
      const check = async name => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        const small = await page.locator('button:visible, select:visible, a:visible, input:visible:not([type=checkbox]), label:has(input[type=checkbox]):visible')
          .evaluateAll(elements => elements.filter(el => { const rect = el.getBoundingClientRect(); return rect.width < 44 || rect.height < 44; })
            .map(el => el.outerHTML.slice(0, 200)));
        expect(small).toEqual([]);
        const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
        expect(axe.violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) }))).toEqual([]);
        expect(errors).toEqual([]);
        await page.screenshot({ path: fileURLToPath(new URL(`${width}-${role}-${name}.png`, output)), fullPage: true });
      };
      await page.goto(url);
      await page.getByRole('heading', { name: 'Weekly availability' }).waitFor();
      await page.getByText('No time off coming up.').or(page.getByRole('heading', { name: 'Time off' })).first().waitFor();
      await check('week');
      if (role === 'admin') {
        await page.getByRole('button', { name: 'Add window' }).click();
        await page.getByRole('dialog').getByLabel('Day').waitFor();
        await check('window-dialog');
        await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
        await page.getByRole('button', { name: 'Add time off' }).click();
        await page.getByRole('dialog').getByLabel('Whole day').uncheck();
        await page.getByRole('dialog').getByLabel('Start').waitFor();
        await check('time-off-dialog');
        await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
      }
      await context.close();
    }
  }
  console.log('Availability screens pass at 360 px and 1280 px.');
} finally {
  clearTimeout(timeout);
  await browser?.close();
  await server?.close?.();
}
