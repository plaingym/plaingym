// SPDX-License-Identifier: AGPL-3.0-only
// The Disconnect Stripe dialogs in the built app, at 360 px and 1280 px, in English and Brazilian Portuguese.
// Build the web app first (`pnpm --filter @plaingym/web build`), then run `node apps/web/src/features/settings/integrations/payments-disconnect.browser-check.mjs`.
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const { chromium, expect } = await import(pathToFileURL(resolve('e2e/node_modules/@playwright/test/index.mjs')).href);
const { default: AxeBuilder } = await import(pathToFileURL(resolve('e2e/node_modules/@axe-core/playwright/dist/index.mjs')).href);
const output = resolve('coverage/settings/payments-disconnect'), dist = resolve('apps/web/dist'); await mkdir(output, { recursive: true });
const gym = { id: '00000000-0000-7000-8000-000000000001', name: 'A long gym name that must fit on a phone', timezone: 'UTC', currency: 'USD', enabledModules: [] };
const session = { userId: '00000000-0000-7000-8000-000000000002', displayName: 'Owner', roles: ['owner'], member: false };
const signIn = { password: false, magicLink: true };
const settings = { id: gym.id, name: gym.name, slug: 'gym', timezone: 'UTC', currency: 'USD', address: {}, branding: {}, websiteEnabled: false,
  existingSiteUrl: null, bookingWindowDays: 14, cancellationCutoffMinutes: 60, billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false,
  smsDailyCap: 1000, bankDebitsEnabled: false, retryDays: [3, 7], dropInChargeTypeId: null, revision: 3, createdAt: '2026-11-01T12:00:00Z', updatedAt: '2026-11-01T12:00:00Z' };
const integrations = { backups: null, sandbox: false, integrationsEditable: false, paymentsEditable: true, revision: 3,
  email: { source: 'install', unreadable: false, googleConfigured: false, host: null, port: null, security: null, from: null, signIn, signInAfterSave: signIn, signInAfterRemove: null, removeBlocked: false },
  sms: { configured: false, provider: 'twilio', unreadable: false, accountSid: null, authKind: null, from: null, messagingServiceSid: null },
  payments: { configured: true, mode: 'live', webhookRegistered: true, accountLocked: true, testData: null, importedCustomersOnly: false } };
const pagesOpen = { stripe: ['pages_open'] }, unfinished = { restrictedKey: ['payments_in_progress'], payments: ['12'], refunds: ['3'], events: ['4'], pages: ['5'] };
let language = 'en', billingEnabled = false, refusal = pagesOpen;
const server = createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (path.startsWith('/api/')) {
    const body = path === '/api/demo' ? { data: { mode: 'disabled' } } : path === '/api/auth/bootstrap' ? { data: { gym, session, login: signIn, language } }
      : path === '/api/settings' ? { data: { ...settings, billingEnabled } } : path === '/api/settings/integrations' ? { data: integrations } : undefined;
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'DELETE') { res.statusCode = 409; res.end(JSON.stringify({ error: { code: 'conflict', message: 'Refused', details: refusal }, requestId: 'r' })); return; }
    if (body === undefined) res.statusCode = 404;
    res.end(JSON.stringify(body ?? { error: { code: 'not_found', message: 'Not found' } })); return;
  }
  if (path.startsWith('/assets/')) { res.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(await readFile(resolve(dist, 'assets', path.slice('/assets/'.length)))); return; }
  if (/\.(js|webmanifest|png|svg|ico)$/.test(path)) { res.statusCode = 404; res.end(); return; }
  res.setHeader('Content-Type', 'text/html'); res.end(await readFile(resolve(dist, 'index.html')));
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = 'http://127.0.0.1:' + server.address().port;
const words = { en: { disconnect: 'Disconnect Stripe', title: 'Disconnect Stripe?', open: 'Payment pages may still be open', unfinished: 'Payments may still be in progress' },
  'pt-BR': { disconnect: 'Desconectar a Stripe', title: 'Desconectar a Stripe?', open: 'Páginas de pagamento podem continuar abertas', unfinished: 'Pode haver pagamentos em andamento' } };
const browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL ?? 'msedge', headless: true }), errors = [];
const timer = setTimeout(() => { console.error('Disconnect Stripe browser check timed out'); process.exit(1); }, 180_000);
try {
  for (const lang of ['en', 'pt-BR']) for (const width of [360, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 740 }, reducedMotion: 'reduce' }), page = await context.newPage(), text = words[lang];
    page.setDefaultTimeout(15_000); page.on('pageerror', (error) => errors.push(error.message));
    language = lang;
    const button = page.getByRole('button', { name: text.disconnect, exact: true });
    const check = async (title, name) => {
      const dialog = page.getByRole('dialog', { name: title });
      await expect(dialog).toBeVisible();
      expect(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), name).toBe(true);
      expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1 && element.getBoundingClientRect().height <= globalThis.innerHeight), name).toBe(true);
      expect(await dialog.evaluate((element) => [...element.querySelectorAll('button')].filter((control) => control.getBoundingClientRect().height < 44).length), name).toBe(0);
      expect((await new AxeBuilder({ page }).include('[role="dialog"], dialog').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations, name).toEqual([]);
      await page.screenshot({ path: resolve(output, `${name}-${lang}-${width}.png`) });
      const last = dialog.getByRole('button').last();
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport();
      return dialog;
    };
    billingEnabled = true;
    await page.goto(origin + '/admin/settings');
    await expect(page.getByRole('switch').first()).toBeVisible();
    await button.click();
    await expect((await check(text.title, 'billing-on')).getByRole('button', { name: text.disconnect, exact: true })).toHaveCount(0);
    billingEnabled = false;
    for (const [answer, title, name] of [[pagesOpen, text.open, 'pages-open'], [unfinished, text.unfinished, 'unfinished']]) {
      refusal = answer;
      await page.goto(origin + '/admin/settings');
      await button.scrollIntoViewIfNeeded();
      await page.screenshot({ path: resolve(output, `section-${lang}-${width}.png`) });
      await button.click();
      await (await check(text.title, 'disconnect')).getByRole('button', { name: text.disconnect, exact: true }).click();
      await check(title, name);
    }
    await context.close();
  }
  // Other sections read endpoints this check doesn't serve; their 404s are expected.
  if (errors.length) throw new Error(errors.join('\n'));
  console.log('Disconnect Stripe browser checks passed; screenshots in ' + output);
} finally { clearTimeout(timer); await browser.close(); server.close(); }
