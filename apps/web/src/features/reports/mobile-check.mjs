// SPDX-License-Identifier: AGPL-3.0-only
// Run from the repository root after `pnpm --dir e2e install --frozen-lockfile` and
// `pnpm --dir e2e exec playwright install chromium`: the `e2e/` package isn't in the workspace, so `pnpm install`
// doesn't install Playwright or axe.
/* global document, window */
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { attendanceFixture, busyHoursFixture, coachingFixture, coachingOwnFixture, credentialsFixture, membersFixture, revenueFixture, fixtureId, otherTagId } from './fixtures.ts';
const webRequire = createRequire(new URL('../../../package.json', import.meta.url));
const e2eRequire = createRequire(new URL('../../../../../e2e/package.json', import.meta.url));
const { build, preview } = webRequire('vite');
let playwright;
try {
  playwright = e2eRequire('@playwright/test');
} catch (error) {
  if (error?.code !== 'MODULE_NOT_FOUND') throw error;
  console.error('Install the e2e dependencies first: pnpm --dir e2e install --frozen-lockfile, then pnpm --dir e2e exec playwright install chromium');
  process.exit(1);
}
const { chromium, expect } = playwright;
const { default: AxeBuilder } = e2eRequire('@axe-core/playwright');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const output = new URL('../../../../../coverage/reports/', import.meta.url);
const outDir = fileURLToPath(new URL('fixture/', output));
const host = process.env.E2E_LOOPBACK ?? '127.0.0.1';
const url = `http://${host}:5199/src/features/reports/browser-fixture.html`;
const timeout = setTimeout(() => { console.error('Report browser check exceeded five minutes'); process.exit(1); }, 300000);
let server, browser;
try {
  await mkdir(output, { recursive: true });
  await build({ root, build: { outDir, emptyOutDir: true, rollupOptions: { input: fileURLToPath(new URL('./browser-fixture.html', import.meta.url)) } } });
  server = await preview({ root, build: { outDir }, preview: { host, port: 5199, strictPort: true } });
  browser = await chromium.launch({ headless: true });
  for (const width of [360, 768, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } }), page = await context.newPage();
    page.setDefaultTimeout(10000);
    await page.clock.setFixedTime(new Date('2026-11-10T12:00:00Z'));
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let role = 'owner', mode = 'normal';
    const requested = [];
    const fixtures = { attendance: attendanceFixture, coaching: coachingFixture, members: membersFixture, revenue: revenueFixture,
      credentials: credentialsFixture, hours: busyHoursFixture };
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: {
        gym: { id: fixtureId, name: 'Gym', timezone: 'America/Los_Angeles', currency: 'USD', enabledModules: [] },
        session: { userId: fixtureId, displayName: 'Staff', roles: [role], member: false }, login: { password: true, magicLink: false },
      } } });
      const report = path.split('/').at(-1);
      if (!(report in fixtures)) return route.fulfill({ status: 404 });
      requested.push(report);
      if (mode === 'error') return route.fulfill({ status: 500, json: { error: { message: 'private database detail' } } });
      const data = structuredClone(report === 'coaching' && role === 'coach' ? coachingOwnFixture : fixtures[report]);
      if (report === 'coaching' && role !== 'coach') data.coaches[1].name = '=Coach ' + 'x'.repeat(160);
      if (report === 'attendance') {
        data.buckets[0].programs[0].programName = '=Program ' + 'x'.repeat(160);
        data.buckets[0].tags[0].tagName = '+Tag ' + 'x'.repeat(160);
      }
      if (report === 'revenue') data.currencies[0].buckets[0].groups[0].name = '@Plan ' + 'x'.repeat(160);
      if (report === 'credentials') data.rows[0].holder.name = '=Member ' + 'x'.repeat(160);
      // Three imported dates with no time, so the line under the busy hours total is checked at every width.
      if (report === 'hours') Object.assign(data, { checkIns: data.checkIns + 3, withoutTime: 3 });
      if (mode === 'empty') {
        if (report === 'revenue') data.currencies = []; else if (report === 'credentials') data.rows = [];
        else if (report === 'hours') Object.assign(data, { checkIns: 0, withoutTime: 0, hours: [] }); else data.buckets = [];
      }
      return route.fulfill({ json: { data } });
    });
    const check = async name => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const small = await page.locator('button:visible, input:visible, select:visible').evaluateAll(elements => elements
        .filter(el => { const rect = el.getBoundingClientRect(); return rect.width < 44 || rect.height < 44; }).map(el => el.outerHTML));
      expect(small).toEqual([]);
      // Every table that is wider than its box says so, and its last column scrolls into view beside the pinned first column.
      // The hint follows a resize observer, so give it a moment after the table appears.
      await expect.poll(() => page.locator('[role=region]:has(table)').evaluateAll(regions => regions.every(region =>
        (region.scrollWidth > region.clientWidth + 1) === Boolean(region.getAttribute('aria-describedby'))))).toBe(true);
      const tables = await page.locator('[role=region]:has(table)').evaluateAll(regions => regions.map(region => {
        const wide = region.scrollWidth > region.clientWidth + 1;
        const hint = region.getAttribute('aria-describedby');
        const hinted = Boolean(hint && document.getElementById(hint)?.checkVisibility());
        region.scrollLeft = region.scrollWidth;
        const box = region.getBoundingClientRect();
        const cells = [...region.querySelectorAll('thead th')].map(cell => cell.getBoundingClientRect());
        const last = cells.at(-1), first = cells[0];
        const reachable = Boolean(last && last.right <= box.right + 1 && first && first.left >= box.left - 1 && first.right <= last.left + 1);
        region.scrollLeft = 0;
        return { name: region.getAttribute('aria-label'), wide, hinted, reachable };
      }));
      for (const table of tables) expect(table).toEqual({ ...table, hinted: table.wide, reachable: true });
      if (width === 1280) expect(tables.filter(table => table.wide)).toEqual([]);
      const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      expect(axe.violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) }))).toEqual([]);
      expect(errors).toEqual([]);
      await page.screenshot({ path: fileURLToPath(new URL(`${width}-${name}.png`, output)), fullPage: true });
    };
    await page.goto(url); await page.getByRole('table').waitFor();
    // When the gym is busy, under the attendance report: its cells' words, its table open and its CSV file.
    const busy = page.getByRole('grid', { name: 'Check-ins by day and hour' });
    await busy.getByRole('gridcell', { name: /^Monday, 6:00\sPM: 4 check-ins/ }).click();
    await expect(page.getByTestId('heatmap-chosen')).toContainText('Monday, 6:00 PM');
    await expect(page.getByText('3 of them are imported check-ins with no time', { exact: false })).toBeVisible();
    await check('attendance');
    await page.getByText('Show as a table').click();
    await expect(page.getByRole('table', { name: 'Hours with check-ins, by day of the week' })).toContainText('Saturday, 10:00 AM');
    await check('busy-table');
    const busyDownloadEvent = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download CSV: When the gym is busy', exact: true }).click();
    const busyDownload = await busyDownloadEvent;
    expect(busyDownload.suggestedFilename()).toBe('attendance-hours-2025-12-2026-11.csv');
    expect(await readFile(await busyDownload.path(), 'utf8')).toContain('"Monday","18:00","4","0.67"');
    await page.getByText('Show as a table').click();
    await page.getByLabel('Program', { exact: true }).selectOption(fixtureId); await check('attendance-filter');
    await page.getByLabel('Attendance period').selectOption('week');
    await expect(page.getByLabel('Program', { exact: true })).toHaveValue('all'); await check('attendance-week');
    await page.getByLabel('Break down by').selectOption('tag');
    await expect(page.getByRole('table')).toContainText('No tag'); await check('attendance-tags');
    const tagDownloadEvent = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download CSV: Attendance data', exact: true }).click();
    const tagDownload = await tagDownloadEvent;
    expect(tagDownload.suggestedFilename()).toBe('attendance-2025-12-2026-11-week-tags.csv');
    expect(await readFile(await tagDownload.path(), 'utf8')).toContain('"\'+Tag ');
    await page.getByLabel('Class tag', { exact: true }).selectOption(otherTagId);
    await expect(page.getByRole('table')).not.toContainText('No tag'); await check('attendance-tag-filter');
    for (const name of ['Coaching', 'Members', 'Revenue']) {
      await page.getByRole('tab', { name, exact: true }).click();
      await page.getByRole('table').first().waitFor(); await check(name.toLowerCase());
    }
    const downloadEvent = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download CSV: Revenue data (USD)', exact: true }).click();
    const download = await downloadEvent;
    expect(download.suggestedFilename()).toBe('revenue-2025-12-2026-11-USD.csv');
    const bytes = await readFile(await download.path());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.toString('utf8')).toContain('"\'@Plan ');
    expect(bytes.toString('utf8')).toContain('"-10.00"');
    await page.getByRole('tab', { name: 'Credentials', exact: true }).click();
    await page.getByRole('table', { name: 'Credentials' }).waitFor(); await check('credentials');
    await page.getByLabel('State').selectOption('expiring');
    await page.getByLabel('Expiring within (days)').fill('45');
    await page.getByRole('button', { name: 'Apply filters' }).click();
    await page.getByRole('table', { name: 'Credentials' }).waitFor(); await check('credentials-filter');
    const credentialDownloadEvent = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download CSV: Credentials', exact: true }).click();
    const credentialDownload = await credentialDownloadEvent;
    expect(credentialDownload.suggestedFilename()).toBe('credentials-2026-11-15-expiring.csv');
    const credentialFile = await readFile(await credentialDownload.path(), 'utf8');
    expect(credentialFile).toContain('"\'=Member ');
    expect(credentialFile).not.toContain('Background check');
    for (const state of ['error', 'empty']) {
      mode = state; await page.reload();
      for (const name of ['Attendance', 'Coaching', 'Members', 'Revenue', 'Credentials']) {
        await page.getByRole('tab', { name, exact: true }).click();
        // The attendance tab has two answers to fail: the report's and the busy hours'.
        if (state === 'error') { await page.getByRole('alert').first().waitFor(); await expect(page.getByText('private database detail')).toHaveCount(0); }
        else await page.getByText(name === 'Credentials' ? 'Nobody matches these filters' : 'No activity in this range').waitFor();
        await check(`${name.toLowerCase()}-${state}`);
      }
    }
    role = 'coach'; mode = 'normal'; requested.length = 0; await page.reload();
    await page.getByRole('table').waitFor(); expect(await page.getByRole('tab').count()).toBe(3);
    await busy.waitFor();
    expect([...requested].sort()).toEqual(['attendance', 'hours']); await check('coach');
    await page.getByRole('tab', { name: 'Coaching', exact: true }).click();
    await page.getByRole('heading', { name: 'Classes you taught' }).waitFor(); await page.getByRole('table').first().waitFor();
    await check('coach-coaching');
    role = 'front_desk'; requested.length = 0; await page.reload();
    // Front desk reads credentials without reports.read: the page opens on its one Credentials tab.
    await page.getByRole('table', { name: 'Credentials' }).waitFor(); expect(await page.getByRole('tab').count()).toBe(1);
    expect(requested).toEqual(['credentials']); await check('front-desk');
    await context.close();
  }
  console.log('Reports passed at 360px, 768px and 1280px: all five views, credential filters and a CSV without restricted rows, program and class tag filtering, week selection, actual CSV downloads, empty and error states, coach access, front desk with the Credentials report alone, overflow, scroll hints with the last column reachable (no table scrolling at 1280px), 44px targets and axe.');
} finally {
  clearTimeout(timeout);
  await browser?.close();
  if (server) await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
}
