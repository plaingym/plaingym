// SPDX-License-Identifier: AGPL-3.0-only
// The portal's Private lesson packs page in the built app, at 360 px and 1280 px, for a payer and for an adult member.
// Build the web app first (`pnpm --filter @plaingym/web build`) and install the end-to-end packages (`pnpm --dir e2e install`),
// then run `node apps/web/src/features/portal/privates/packs/packs.browser-check.mjs`.
import { createServer } from 'node:http';
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const { chromium, expect } = await import(pathToFileURL(resolve('e2e/node_modules/@playwright/test/index.mjs')).href);
const { default: AxeBuilder } = await import(pathToFileURL(resolve('e2e/node_modules/@axe-core/playwright/dist/index.mjs')).href);
const output = resolve('coverage/portal/private-packs'), dist = resolve('apps/web/dist'); await mkdir(output, { recursive: true });
const id = (n) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const gym = { id: id(1), name: 'A long gym name that must fit on a phone', timezone: 'UTC', currency: 'USD', enabledModules: ['privates'] };
const userId = id(2), household = id(3), payer = id(4), child = id(5), type = id(6);
const session = { userId, displayName: 'A person with a very long display name that must truncate', roles: [], member: true };
const packs = [
  { id: id(7), lessonTypeId: type, lessonTypeName: 'One-to-one technique session', name: 'Ten private lessons with any instructor who teaches this type', lessons: 10, amountCents: 65000, totalCents: 70200, currency: 'USD', expiryDays: 180 },
  { id: id(8), lessonTypeId: type, lessonTypeName: 'One-to-one technique session', name: 'Single', lessons: 1, amountCents: 7500, totalCents: 7500, currency: 'USD', expiryDays: null },
];
const credits = [{ lessonTypeId: type, lessonTypeName: 'One-to-one technique session', balance: 7, soonestExpiry: '2027-06-01T00:00:00.000Z' }];
let role = 'payer', refuse = false;
const api = (path, search) => {
  if (path === '/api/demo') return { data: { mode: 'disabled' } };
  if (path === '/api/auth/bootstrap') return { data: { gym, session, login: { password: true, magicLink: false } } };
  if (path === '/api/portal/households') return { data: { current: household, households: [{ householdId: household, name: 'Rivera household', role }] } };
  if (path === '/api/portal/context') return { data: { role, memberId: payer }, householdId: household };
  if (path === '/api/portal/schedule/members') return { data: role === 'payer' ? [{ id: payer, name: 'Pat Rivera' }, { id: child, name: 'Kim Rivera with a long family name' }]
    : [{ id: payer, name: 'Pat Rivera' }], householdId: household };
  if (path === '/api/portal/privates/packs') return { data: { memberId: search.get('memberId'), packs, credits: search.get('memberId') === payer ? credits : [] }, householdId: household };
  return undefined;
};
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost'), path = url.pathname;
  if (path.startsWith('/api/')) {
    res.setHeader('Content-Type', 'application/json');
    if (path.endsWith('/buy') && refuse) {
      res.statusCode = 409; res.end(JSON.stringify({ error: { code: 'conflict', message: 'Billing is off', details: { reason: ['billing_not_live'] } }, requestId: 'check' })); return;
    }
    const body = api(path, url.searchParams);
    if (body === undefined) res.statusCode = 404;
    res.end(JSON.stringify(body ?? { error: { code: 'not_found', message: 'Not found' } })); return;
  }
  if (path.startsWith('/assets/')) { res.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(await readFile(resolve(dist, 'assets', path.slice('/assets/'.length)))); return; }
  if (/\.(js|webmanifest|png|svg|ico)$/.test(path)) { res.statusCode = 404; res.end(); return; }
  res.setHeader('Content-Type', 'text/html'); res.end(await readFile(resolve(dist, 'index.html')));
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Missing server address');
const profile = await mkdtemp(resolve(output, 'profile-'));
if (!profile.startsWith(output + sep)) throw new Error('Unexpected profile directory');
const origin = `http://127.0.0.1:${address.port}`, browser = await chromium.launchPersistentContext(profile, { channel: process.env.E2E_BROWSER_CHANNEL, headless: true });
const errors = [];
try {
  const page = await browser.newPage(); page.on('pageerror', (error) => errors.push(error.message));
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const main = page.getByRole('main');
    const check = async (name) => {
      expect(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), name).toBe(true);
      expect(await main.evaluate((element) => [...element.querySelectorAll('button,input,select,a')].filter((control) => !control.classList.contains('sr-only')
        && control.getClientRects().length && control.getBoundingClientRect().height < 44).map((control) => control.outerHTML.slice(0, 120))), name).toEqual([]);
      expect((await new AxeBuilder({ page }).include('main').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations, name).toEqual([]);
      await page.screenshot({ path: resolve(output, `${name}-${width}.png`), fullPage: true });
    };
    role = 'payer'; refuse = false;
    await page.goto(origin + '/portal/privates/packs');
    await expect(main.getByRole('heading', { name: 'Private lesson packs', exact: true })).toBeVisible();
    await expect(main.getByText('7 lessons left')).toBeVisible();
    await expect(main.getByRole('button', { name: /^Buy Ten private lessons/ })).toBeVisible();
    await check('payer');
    refuse = true;
    await main.getByRole('button', { name: /^Buy Single/ }).click();
    await expect(main.getByRole('alert')).toHaveText('Ask the gym to sell you a pack.');
    await check('billing-off');
    role = 'member';
    await page.goto(origin + '/portal/privates/packs');
    await expect(main.getByText('The household\'s payer buys packs.')).toBeVisible();
    await expect(main.getByRole('button', { name: /^Buy/ })).toHaveCount(0);
    await check('member');
  }
  if (errors.length) throw new Error(errors.join('\n'));
  console.log('Portal private lesson pack browser checks passed; screenshots in ' + output);
} finally {
  await browser.close(); server.close(); await rm(profile, { recursive: true, force: true });
}
