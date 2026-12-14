// SPDX-License-Identifier: AGPL-3.0-only
/* global document, innerWidth, getComputedStyle */
/* eslint-disable no-restricted-syntax -- Standalone browser QA resolves the isolated e2e dependency installation; the server never imports this file. */
// Run with the server's tsx runner (`pnpm --filter @plaingym/server exec tsx src/public/pages/mobile-check.mjs`);
// uses pinned Chromium and the e2e dependencies (`pnpm --dir e2e install --frozen-lockfile`). The End-to-end workflow runs it.
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { createApp } from '../../core/app.ts';
import { withLocale } from '../../core/context-locale.ts';
import { TestClock } from '../../core/clock.ts';
import { createPublicRoutes } from './pages.routes.ts';
import { themeCss } from './theme.ts';
import { authorize } from '../../areas/staff/auth.permissions.ts';
import { buildLinkStyles } from '../links/styles.build.mjs';
import { demoSignaturePng } from '../../demo/seed/waivers-image.ts';

const require = createRequire(new URL('../../../../../e2e/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');
const { default: AxeBuilder } = require('@axe-core/playwright');
const output = new URL('../../../../../coverage/public-pages/', import.meta.url);
await mkdir(output, { recursive: true });
await buildLinkStyles(new URL('styles.css', output).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const css = await readFile(new URL('styles.css', output), 'utf8');
const gymId = '01900000-0000-7000-8000-000000000001';
const templates = [{ id: '01900000-0000-7000-8000-000000000002', name: 'Participation waiver', kind: 'waiver', version: 1,
  body: 'Read these terms before training.\n' + 'LongWord'.repeat(40), retiredAt: null, createdAt: '2026-10-29T12:00:00Z' }];
const calls = [];
const service = {
  async config() { return { data: { gym: { name: 'North Community Academy', revision: 1, logoKey: null, primaryColor: '#ffff00' }, dropInFee: { amountCents: 2500, currency: 'CAD', plusTax: true } } }; },
  async brandCss() { return themeCss('#ffff00'); },
  async required() { return templates; },
  async trial(_gym, body) { calls.push({ kind: 'trial', body }); return { data: { status: 'received' } }; },
  async admit(_gym, body) { calls.push({ kind: 'admit', body }); return { data: body.signatures.map(s => ({ templateId: s.templateId, templateVersion: s.templateVersion,
    signatureImageKey: gymId + '/waivers/01900000-0000-7000-8000-000000000003/signatures/test.png', signatureImageHash: 'a'.repeat(64) })) }; },
  async dropIn(_gym, body) { calls.push({ kind: 'drop-in', body }); return { data: { status: 'received' } }; },
};
const clock = new TestClock(new Date().toISOString());
const app = createApp({ skipSetup: true, clock, authorize, contributions: { routes: createPublicRoutes({ service, stylesheet: async () => css }) },
  resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
  session: async (c, next) => {
    const language = c.req.header('accept-language')?.startsWith('pt') ? 'pt-BR' : 'en';
    await withLocale({ language, formattingLocale: language }, next);
  } });
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ headless: true });
const base = 'http://127.0.0.1:' + server.address().port;
const errors = [];
const check = async (page, name) => {
  expect(await page.evaluate(() => [...document.querySelectorAll('body *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1).map(e => e.outerHTML.slice(0, 160)))).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.locator('input:not([type=checkbox]):visible, select:visible, button:visible, a:visible').evaluateAll(elements => elements.filter(e => {
    const r = e.getBoundingClientRect(); return r.width < 44 || r.height < 44;
  }).map(e => e.outerHTML))).toEqual([]);
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) }))).toEqual([]);
  await page.screenshot({ path: new URL(name + '.png', output).pathname.replace(/^\/([A-Za-z]:)/, '$1'), fullPage: true });
};
async function fill(page) {
  for (const [name, value] of Object.entries({ firstName: 'New', lastName: 'Visitor', dateOfBirth: '1990-01-02', contactName: 'Alex Contact', email: 'new@example.invalid' })) await page.locator('[name=' + name + ']').fill(value);
}
try {
  for (const width of [360, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } }), page = await context.newPage();
    page.setDefaultTimeout(10_000); page.on('pageerror', e => errors.push(e.message));
    await page.goto(base + '/trial'); await check(page, width + '-trial');
    expect(await page.locator('button[type=submit]').evaluate(e => getComputedStyle(e).backgroundColor)).toBe('rgb(154, 154, 0)');
    await fill(page); await page.locator('button[type=submit]').click(); await page.waitForURL('**/trial/received'); await check(page, width + '-trial-received');
    await page.goto(base + '/trial'); await page.locator('button[type=submit]').click(); await expect(page.locator('#feedback')).toContainText('Check these fields');
    await expect(page.locator('[name=firstName]')).toBeFocused(); await check(page, width + '-trial-errors');
    await page.goto(base + '/drop-in'); await fill(page); await page.locator('[name=email]').fill('not-an-address');
    await page.locator('[name=waiver-0-name]').fill('New Visitor'); await page.locator('[name=waiver-0-consent]').check();
    await page.locator('button[type=submit]').click(); await expect(page.locator('#feedback')).toContainText('Check these fields');
    await expect(page.locator('[name=email]')).toBeFocused(); await expect(page.locator('#email-error')).toContainText('email address');
    await expect(page.locator('#waiver-0-image-error')).toContainText('Draw your signature'); await check(page, width + '-drop-in-errors');
    await page.locator('[name=email]').fill('new@example.invalid');
    const canvas = page.locator('canvas'); await canvas.scrollIntoViewIfNeeded(); const bounds = await canvas.boundingBox();
    await page.mouse.move(bounds.x + 25, bounds.y + 35); await page.mouse.down(); await page.mouse.move(bounds.x + bounds.width - 25, bounds.y + 90, { steps: 12 }); await page.mouse.up();
    await check(page, width + '-drop-in');
    await page.locator('button[type=submit]').click(); await page.waitForURL('**/drop-in/received'); await check(page, width + '-drop-in-received');
    await page.goto(base + '/drop-in'); await fill(page); await page.locator('[name=waiver-0-name]').fill('Parent Contact');
    await page.locator('[name=waiver-0-kind]').selectOption('guardian'); await page.locator('[name=waiver-0-relationship]').fill('Parent');
    await page.locator('[name=waiver-0-consent]').check(); await page.locator('input[type=file]').setInputFiles({ name: 'signature.png', mimeType: 'image/png', buffer: demoSignaturePng() });
    await page.locator('button[type=submit]').click(); await page.waitForURL('**/drop-in/received');
    await context.close();
  }
  // Without the script, a refused post comes back as the same form, filled in, with a message under each refused field.
  for (const [width, locale] of [[360, 'en-US'], [360, 'pt-BR'], [1280, 'en-US']]) {
    clock.advance(15 * 60_000); // A fresh submission budget.
    const context = await browser.newContext({ viewport: { width, height: 900 }, locale }), page = await context.newPage();
    // The page script never arrives, so the browser posts the form itself; axe still has JavaScript to run with.
    await context.route('**/public/pages/client.js', route => route.abort());
    page.setDefaultTimeout(10_000); page.on('pageerror', e => errors.push(e.message));
    const name = '<b>' + 'LongName'.repeat(20);
    for (const kind of ['trial', 'drop-in']) {
      await page.goto(base + '/' + kind); await fill(page); await page.locator('[name=firstName]').fill(name);
      // Both pass the browser's own checks; the server refuses them.
      await page.locator('[name=dateOfBirth]').fill('1899-12-31'); await page.locator('[name=email]').fill('name@host');
      if (kind === 'drop-in') {
        await page.locator('[name=waiver-0-name]').fill('New Visitor'); await page.locator('[name=waiver-0-consent]').check();
        await page.locator('input[type=file]').setInputFiles({ name: 'signature.png', mimeType: 'image/png', buffer: demoSignaturePng() });
      }
      await page.locator('button[type=submit]').click();
      await expect(page.locator('#dateOfBirth-error')).toBeVisible(); await expect(page.locator('#email-error')).toBeVisible();
      await expect(page.locator('[data-refused-summary]')).toBeVisible();
      await expect(page.locator('[name=firstName]')).toHaveValue(name);
      await expect(page.locator('[name=email]')).toHaveValue('name@host');
      await check(page, `${width}-${locale}-${kind}-refused`);
    }
    await context.close();
  }
  expect(errors).toEqual([]);
  expect(calls.filter(c => c.kind === 'trial')).toHaveLength(2);
  expect(calls.filter(c => c.kind === 'drop-in')).toHaveLength(4);
  expect(calls.filter(c => c.kind === 'admit').every(c => c.body.signatures[0].pngBase64.startsWith('iVBOR'))).toBe(true);
  console.log('360/1280 px: trial, drop-in, drawn/file signatures, confirmation, CSS theme, touch targets and axe passed.');
} finally { await browser.close(); await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
