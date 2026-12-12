// SPDX-License-Identifier: AGPL-3.0-only
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createTranslator } from '@plaingym/shared';
import type { PortalSignedLinkData } from '@plaingym/shared/contracts';
import { linkPage } from '../page.js';
import { themeCss } from '../../pages/page.js';
import { buildLinkAssets } from '../styles.build.mjs';
import messages from '../../../../../../locales/en/public/links.json' with { type: 'json' };
import { validateSignatureImage } from '../../../areas/waivers/snapshot.js';
import { renderSignedLink } from '../../../emails/links/service.js';
import linkMessages from '../../../../../../locales/en/links/service.json' with { type: 'json' };
import unsubscribeMessages from '../../../../../../locales/en/links/unsubscribe.json' with { type: 'json' };
import shellMessages from '../../../../../../locales/en/shell/shell.json' with { type: 'json' };
import pageMessages from '../../../../../../locales/en/public/pages.json' with { type: 'json' };

const output = resolve('coverage/signed-links/browser');
// Optional browser tooling is installed separately in e2e; normal type checks need no browser install.
const { chromium, expect } = await import(new URL('../../../../../../e2e/node_modules/@playwright/test/index.mjs', import.meta.url).href);
const require = createRequire(new URL('../../../../../../e2e/package.json', import.meta.url));
const { default: AxeBuilder } = require('@axe-core/playwright');
await mkdir(output, { recursive: true });
await buildLinkAssets(output);
const css = await readFile(resolve(output, 'links.css'), 'utf8');
const browserSource = await readFile(resolve(output, 'links.js'), 'utf8');
const t = createTranslator({ 'public/links': messages, 'public/pages': pageMessages, 'links/unsubscribe': unsubscribeMessages, 'shell/shell': shellMessages }), now = new Date('2026-10-25T12:00:00Z');
const member = { id: 'member', firstName: 'Alex', lastName: 'Example', dateOfBirth: '2015-04-01', revision: 1 };
const templates = [{ id: 'template', name: 'Participation waiver', body: 'Please read these terms before signing.\n' + 'Training involves physical activity. '.repeat(100), version: 1, kind: 'waiver' as const, retiredAt: null, createdAt: now.toISOString() },
  { id: 'agreement', name: 'Training agreement', body: 'Please review the training agreement.', version: 1, kind: 'agreement' as const, retiredAt: null, createdAt: now.toISOString() }];
const fixtures: Record<string, PortalSignedLinkData> = {
  unsubscribe: { purpose: 'unsubscribe', member: { firstName: 'Alex', lastName: 'Example' }, optedOut: false },
  unsubscribed: { purpose: 'unsubscribe', member: { firstName: 'Alex', lastName: 'Example' }, optedOut: true },
  pay_invoice: { purpose: 'pay_invoice', invoice: { invoice: { id: 'invoice', number: 1, kind: 'one_off', status: 'open', dueOn: '2026-10-25', amountCents: 10000, currency: 'USD', paidAt: null },
    lines: [{ id: 'line', kind: 'charge', description: 'Training fees with a long description that wraps on a phone', amountCents: 10000, currency: 'USD', quantity: 1, taxInclusive: null, taxRateMillionths: null }] } },
  update_card: { purpose: 'update_card', paymentMethods: [] },
  sign_waiver: { purpose: 'sign_waiver', member, templates, signatures: [] },
  onboarding: { purpose: 'onboarding', members: [member], templates, signatures: [], paymentMethods: [] },
};
const errors: string[] = [];
for (const [name, amountCents, currency] of [['manual_minimum', 32, 'USD'], ['manual_step', 1255, 'KWD'], ['zero_minimum', 0, 'USD'], ['zero_no_minimum', 0, 'KWD']] as const) {
  const source = fixtures.pay_invoice!;
  if (source.purpose !== 'pay_invoice') throw new Error('Missing invoice fixture');
  fixtures[name] = { ...source, invoice: { lines: source.invoice.lines.map(line => ({ ...line, amountCents, currency })),
    invoice: { ...source.invoice.invoice, amountCents, currency } } };
}
let returnMode: 'none' | 'late' | 'never' = 'none', returnAttempts = 0;
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname === '/manual-email') {
    const content = await renderSignedLink({ gymName: 'Test Gym', url: '', purpose: 'pay_invoice', manualPayment: true },
      createTranslator({ 'links/service': linkMessages }));
    res.setHeader('content-type', 'text/html'); res.end(content.html); return;
  }
  if (url.pathname === '/l/styles.css') { res.setHeader('content-type', 'text/css'); res.end(css); return; }
  if (url.pathname === '/public/pages/theme.css') { res.setHeader('content-type', 'text/css'); res.end(themeCss('#08152e')); return; }
  if (url.pathname === '/l/client.js') { res.setHeader('content-type', 'text/javascript'); res.end(browserSource); return; }
  if (req.method === 'POST') {
    // Browser-only fixtures model persisted signatures and confirmed card setup;
    // production authorization, snapshots and completion are exercised in links.test.ts.
    const chunks = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const input = JSON.parse(Buffer.concat(chunks).toString()) as { templateId?: string; pngBase64?: string; optedOut?: boolean };
    if (url.pathname === '/api/links/unsubscribe') {
      const name = req.headers.authorization?.slice(7) ?? '', fixture = Object.hasOwn(fixtures, name) ? fixtures[name] : undefined;
      if (fixture?.purpose !== 'unsubscribe') throw new Error('Missing unsubscribe fixture');
      fixture.optedOut = input.optedOut!;
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: fixture })); return;
    }
    const purpose = url.pathname.includes('sign-waiver') ? 'sign_waiver' : 'onboarding';
    const data = fixtures[purpose]!;
    if (!('signatures' in data)) throw new Error('Missing signing fixture');
    res.setHeader('content-type', 'application/json');
    if (url.pathname.endsWith('/signature-images')) {
      validateSignatureImage(Buffer.from(input.pngBase64!, 'base64'));
      res.end(JSON.stringify({ data: { signatureImageKey: 'fixture.png', signatureImageHash: 'fixture' } })); return;
    }
    if (url.pathname.endsWith('/complete')) {
      if (returnMode !== 'none') {
        returnAttempts++;
        res.end(JSON.stringify({ data: { completed: returnMode === 'late' && returnAttempts > 1 } })); return;
      }
      res.end(JSON.stringify({ data: { completed: data.signatures.length === templates.length } })); return;
    }
    data.signatures.push({ id: input.templateId!, memberId: member.id, templateId: input.templateId!, signedAt: now.toISOString(),
      snapshot: '', snapshotHash: '', signatureImageKey: '', signatureImageHash: '' });
    res.end(JSON.stringify({ data: {} })); return;
  }
  res.setHeader('content-type', 'text/html');
  if (url.pathname === '/l/cleared') { res.end(linkPage({ state: 'cleared', now, timezone: 'UTC', t })); return; }
  if (url.pathname === '/l/replaced') { res.end(linkPage({ state: 'replaced', now, timezone: 'UTC', t })); return; }
  if (url.pathname === '/l/sign_waiver' && fixtures.sign_waiver?.purpose === 'sign_waiver' && fixtures.sign_waiver.signatures.length === templates.length) {
    res.end(linkPage({ state: 'alreadyDone', now, timezone: 'UTC', t, tablet: url.searchParams.has('tablet') })); return;
  }
  res.end(linkPage({ data: fixtures[url.pathname.split('/')[2] ?? ''] ?? fixtures.onboarding!, gymName: 'Example Academy', now, timezone: 'UTC', t, tablet: url.searchParams.has('tablet'), portalClaim: { password: true },
    // A long address checks that the gym's contact card wraps at 360 px.
    contact: { phone: '+1 (604) 555-0100', email: 'front-desk-and-memberships@example-academy.test' } }));
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const address = server.address(); if (!address || typeof address === 'string') throw new Error('No fixture port');
const origin = 'http://127.0.0.1:' + address.port;
const browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL, headless: true });
try {
  // Axe opens its own page in the page's context, which `browser.newPage()` doesn't allow.
  const page = await (await browser.newContext()).newPage();
  page.on('pageerror', (error: Error) => errors.push(error.message));
  for (const width of [360, 1280]) for (const name of [...Object.keys(fixtures), 'replaced']) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(origin + '/l/' + name);
    await page.waitForLoadState('networkidle');
    if (name === 'replaced') {
      await expect(page.getByRole('heading', { name: 'This link was replaced' })).toBeVisible();
      await expect(page.getByText('Use the link in the newest email', { exact: false })).toBeVisible();
      if (await page.locator('[data-checkout], [data-waiver]').count()) throw new Error('Replaced link exposes actions');
    }
    if (name.startsWith('manual_')) {
      if (!(await page.locator('main').textContent())?.includes('Contact the gym to arrange a manual payment'))
        throw new Error('Missing manual payment guidance');
      if (await page.locator('[data-checkout]').count()) throw new Error('Unexpected card payment action');
    }
    if (name.startsWith('zero_')) {
      await expect(page.getByText(messages.zeroInvoice, { exact: true })).toBeVisible();
      await expect(page.locator('[data-checkout]')).toHaveCount(0);
      await expect(page.getByText('Contact the gym to arrange a manual payment', { exact: false })).toHaveCount(0);
    }
    // The gym's published phone and email under every link but the replaced one, which this fixture renders without them.
    await expect(page.getByRole('link', { name: 'front-desk-and-memberships@example-academy.test' })).toHaveCount(name === 'replaced' ? 0 : 1);
    // The script's hidden messages have the same words.
    if (name === 'replaced') await expect(page.getByText('ask at the gym for help', { exact: false }).filter({ visible: true })).toBeVisible();
    if (errors.length) throw new Error(errors.join('\n'));
    const metrics = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth > innerWidth,
      shortControls: [...document.querySelectorAll<HTMLElement>('button, input:not([type="checkbox"]), select, a')]
        .filter(el => el.getClientRects().length && el.getBoundingClientRect().height < 44).map(el => el.textContent ?? el.tagName),
    }));
    if (metrics.overflow || metrics.shortControls.length) throw new Error(name + ' ' + width + ': ' + JSON.stringify(metrics));
    // Without this, axe can read a button's colors partway through the change of color scheme.
    await page.addStyleTag({ content: '*, ::before, ::after { transition: none !important; }' });
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await expect(page.locator('body')).toHaveCSS('background-color', colorScheme === 'dark' ? 'rgb(12, 21, 20)' : 'rgb(255, 255, 255)');
      const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      expect(result.violations, `${name} ${width} ${colorScheme}`).toEqual([]);
      await page.screenshot({ path: resolve(output, `${name}-${width}-${colorScheme}.png`), fullPage: true });
    }
    await page.emulateMedia({ colorScheme: null });
  }
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(origin + '/l/unsubscribe');
    await expect(page.getByText('Example Academy', { exact: true })).toBeVisible();
    await expect(page.locator('[data-checkout], [data-waiver], [data-complete]')).toHaveCount(0);
    await page.getByRole('button', { name: 'Unsubscribe', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Subscribe again', exact: true })).toBeVisible();
    await expect(page.locator('[data-announcement-status]')).toContainText('is unsubscribed');
    await page.getByRole('button', { name: 'Subscribe again', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Unsubscribe', exact: true })).toBeVisible();
    await expect(page.locator('[data-announcement-status]')).toContainText('is subscribed');
    await page.screenshot({ path: resolve(output, `unsubscribe-restored-${width}.png`), fullPage: true });
  }
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(origin + '/manual-email');
    await expect(page.getByText('Contact the gym to arrange a manual payment.', { exact: false })).toBeVisible();
    expect(await page.locator('a[href*="/l/"]').count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: resolve(output, `manual-email-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 360, height: 900 });
  await page.goto(origin + '/l/sign_waiver?tablet=1');
  // A name no page message contains: the cleared page is searched for it below.
  await page.getByLabel('Full name of signer').first().fill('Retained Signer');
  await page.getByLabel('Relationship to member').first().fill('Parent');
  const canvas = page.locator('canvas').first(); await canvas.scrollIntoViewIfNeeded();
  const bounds = await canvas.boundingBox(); if (!bounds) throw new Error('Missing signature canvas');
  await page.mouse.move(bounds.x + 20, bounds.y + 40); await page.mouse.down();
  await page.mouse.move(bounds.x + 180, bounds.y + 100, { steps: 12 }); await page.mouse.up();
  const image = await canvas.evaluate((c: HTMLCanvasElement) => c.toDataURL());
  if (!image.startsWith('data:image/png;base64,')) throw new Error('Signature capture failed');
  validateSignatureImage(Buffer.from(image.split(',')[1]!, 'base64'));
  const ink = await canvas.evaluate((c: HTMLCanvasElement) => c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data.some((v, i) => i % 4 === 3 && v > 0));
  if (!ink) throw new Error('Signature drawing produced no ink');
  await page.getByRole('link', { name: 'Finish and clear screen' }).click();
  await page.waitForURL('**/l/cleared');
  if ((await page.content()).includes('Retained Signer')) throw new Error('Tablet retained signer details');
  for (const width of [360, 1280]) for (const purpose of ['sign_waiver', 'onboarding']) {
    const data = fixtures[purpose]!; if (!('signatures' in data)) throw new Error('Missing signing fixture');
    data.signatures = [];
    await page.setViewportSize({ width, height: 900 });
    await page.goto(origin + '/l/' + purpose + '?tablet=1');
    for (let index = 0; index < 2; index++) {
      const form = page.locator('form[data-waiver]').first();
      await form.getByLabel('Full name of signer').fill('A parent');
      await form.getByLabel('Relationship to member').fill('Parent');
      const pad = form.locator('canvas'); await pad.scrollIntoViewIfNeeded();
      const box = await pad.boundingBox(); if (!box) throw new Error('Missing signature canvas');
      await page.mouse.move(box.x + 20, box.y + 40); await page.mouse.down();
      await page.mouse.move(box.x + 180, box.y + 100, { steps: 12 }); await page.mouse.up();
      await form.locator('[name="consent"]').check();
      await Promise.all([page.waitForEvent('load'), form.locator('[type="submit"]').click()]);
      if (index === 0) {
        await page.waitForLoadState('networkidle');
        if (!page.url().includes('/l/' + purpose) || await page.locator('form[data-waiver]').count() !== 1)
          throw new Error('First signature consumed the link or hid the second document');
        await page.screenshot({ path: resolve(output, `${purpose}-second-document-${width}.png`), fullPage: true });
      }
    }
    await page.waitForURL('**/l/cleared');
    if (data.signatures.length !== 2) throw new Error('Missing persisted fixture signatures');
  }
  await page.clock.install();
  for (const mode of ['late', 'never'] as const) {
    returnMode = mode; returnAttempts = 0;
    await page.goto(origin + '/l/update_card?tablet=1&returned=1');
    await expect.poll(() => returnAttempts).toBe(1);
    await expect(page.locator('#feedback')).toHaveText(messages.confirming);
    if (mode === 'late') {
      await page.clock.runFor(1000); await page.waitForURL('**/l/cleared');
      expect(returnAttempts).toBe(2);
    } else {
      for (let attempt = 1; attempt <= 5; attempt++) {
        await page.clock.runFor(attempt * 1000);
        await expect.poll(() => returnAttempts).toBe(attempt + 1);
        if (attempt < 5) await expect(page.locator('#feedback')).toHaveText(messages.confirming);
      }
      await expect(page.locator('#feedback')).toHaveText(messages.incomplete);
      await expect(page.locator('[data-complete]')).toBeEnabled();
    }
  }
  returnMode = 'none';
  // Completion in this tab gets a confirmation; reopening the consumed link retains its used-link message.
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    for (const purpose of ['onboarding', 'sign_waiver']) {
      const data = fixtures[purpose]!; if (!('signatures' in data)) throw new Error('Missing fixture');
      data.signatures = [];
      await page.goto(origin + '/l/' + purpose + '?returned=1');
      await expect(page).not.toHaveURL(/returned=1/);
      for (let index = 0; index < 2; index++) {
        const form = page.locator('form[data-waiver]').first();
        await form.getByLabel('Full name of signer').fill('A parent');
        await form.getByLabel('Relationship to member').fill('Parent');
        const pad = form.locator('canvas'); await pad.scrollIntoViewIfNeeded();
        const box = await pad.boundingBox(); if (!box) throw new Error('Missing signature canvas');
        await page.mouse.move(box.x + 20, box.y + 40); await page.mouse.down();
        await page.mouse.move(box.x + 180, box.y + 100, { steps: 12 }); await page.mouse.up();
        await form.locator('[name="consent"]').check();
        if (index === 0) await Promise.all([page.waitForEvent('load'), form.locator('[type="submit"]').click()]);
        else { await form.locator('[type="submit"]').click(); await expect(page.getByRole('heading', { name: messages.completedTitle })).toBeVisible(); }
      }
      await page.screenshot({ path: resolve(output, `${purpose}-confirmation-${width}.png`), fullPage: true });
      if (purpose === 'sign_waiver') { await page.reload(); await expect(page.getByRole('heading', { name: messages.alreadyDone })).toBeVisible(); }
    }
  }
  await page.goto(origin + '/l/onboarding?tablet=1');
  await page.clock.fastForward(121_000);
  await page.waitForURL('**/l/cleared');
  if (errors.length) throw new Error(errors.join('\n'));
  console.log('Passed: signed-link screens at 360 px and desktop, including announcement opt-out and resubscribe, replaced links, manual payment, 44 px controls, signature drawing, two-template waiver/onboarding flows, automatic Checkout return retries and exhaustion, tablet clear and inactivity reset.');
} finally {
  await browser.close();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
