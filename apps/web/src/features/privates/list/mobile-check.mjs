// SPDX-License-Identifier: AGPL-3.0-only
/* global document, window */
// Builds the private lesson list screens (staff and portal) with fixed answers and checks them at 360 px and 1280 px:
// no sideways scrolling, 44 px touch targets, no axe violations. Run with `node` from the repository root.
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const webRequire = createRequire(new URL('../../../../package.json', import.meta.url));
const e2eRequire = createRequire(new URL('../../../../../../e2e/package.json', import.meta.url));
const { build, preview } = webRequire('vite');
const { chromium, expect } = e2eRequire('@playwright/test');
const { default: AxeBuilder } = e2eRequire('@axe-core/playwright');
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const output = new URL('../../../../../../coverage/privates-list/', import.meta.url);
const outDir = fileURLToPath(new URL('fixture/', output));
const host = process.env.E2E_LOOPBACK ?? '127.0.0.1';
const url = `http://${host}:5202/src/features/privates/list/browser-fixture.html`;
const timeout = setTimeout(() => { console.error('Private lessons browser check exceeded five minutes'); process.exit(1); }, 300000);
const id = n => `0194a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const long = 'Averylongsurname'.repeat(6);
const hour = 3_600_000, now = Date.now();
const at = offset => new Date(now + offset).toISOString();
const booking = (n, startsIn, extra = {}) => ({ id: id(n), memberId: id(100 + n), memberFirstName: n === 1 ? long : 'Robin', memberLastName: 'Lee',
  instructorId: id(200), instructorDisplayName: 'Ana Coach', lessonTypeId: id(300), lessonTypeName: n === 2 ? 'Private ' + long : 'One-to-one',
  startsAt: at(startsIn), endsAt: at(startsIn + hour), status: 'confirmed', payment: 'credit', amountCents: 8000, currency: 'USD', invoiceId: null,
  holdExpiresAt: null, cutoffAt: at(startsIn - 24 * hour), cancelReturned: null, revision: 1, creditExpired: false, creditExpiresAt: null, creditWithheld: false, ...extra });
const staffExtra = { lateCancelKeeps: true, invoiceStatus: null, cancelledAt: null, cancelledByKind: null };
const rows = [booking(1, -0.5 * hour), booking(2, 48 * hour), booking(3, 10 * hour, { payment: 'invoice', invoiceId: id(400) }),
  booking(4, 30 * hour, { status: 'cancelled', cancelReturned: true, payment: 'invoice', invoiceId: id(401) })];
const staffRows = rows.map(row => ({ ...row, ...staffExtra, ...(row.payment === 'invoice' ? { invoiceStatus: row.status === 'cancelled' ? 'refunded' : 'paid' } : {}),
  ...(row.status === 'cancelled' ? { cancelledAt: at(-hour), cancelledByKind: 'gym' } : {}) }));
let server, browser;
try {
  await mkdir(output, { recursive: true });
  await build({ root, build: { outDir, emptyOutDir: true, rollupOptions: { input: fileURLToPath(new URL('./browser-fixture.html', import.meta.url)) } } });
  server = await preview({ root, build: { outDir }, preview: { host, port: 5202, strictPort: true } });
  browser = await chromium.launch({ headless: true });
  for (const width of [360, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } }), page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: {
        gym: { id: id(999), name: 'Gym', timezone: 'America/New_York', currency: 'USD', enabledModules: ['privates'] },
        session: { userId: id(998), displayName: 'Staff', roles: ['front_desk'], member: false }, login: { password: true, magicLink: false },
      } } });
      if (path === '/api/privates/bookings') return route.fulfill({ json: { data: staffRows, pagination: { limit: 100, offset: 0, total: staffRows.length } } });
      if (path === '/api/portal/privates/bookings') return route.fulfill({ json: { householdId: id(997), data: rows, pagination: { limit: 100, offset: 0, total: rows.length } } });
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
    await page.getByText('Student: ' + long + ' Lee').waitFor();
    await check('staff-list');
    await page.getByRole('button', { name: 'Cancel the lesson for Robin Lee' }).first().click();
    await page.getByRole('dialog').getByText('The credit will be returned.').waitFor();
    await check('staff-cancel');
    await page.getByRole('dialog').getByRole('radio', { name: /The gym cancelled/ }).check();
    await check('staff-cancel-gym');
    await page.getByRole('dialog').getByRole('button', { name: 'Keep the lesson' }).click();
    await page.goto(url + '?view=portal');
    await page.getByRole('heading', { name: 'Upcoming' }).waitFor();
    await check('portal-list');
    await page.getByRole('button', { name: 'Cancel the lesson for Robin' }).first().click();
    await page.getByRole('dialog').getByText('Your credit will come back.').waitFor();
    await check('portal-cancel');
    await context.close();
  }
  console.log('Private lesson screens pass at 360 px and 1280 px.');
} finally {
  clearTimeout(timeout);
  await browser?.close();
  await server?.close?.();
}
