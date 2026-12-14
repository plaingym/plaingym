// SPDX-License-Identifier: AGPL-3.0-only
/* global document, innerWidth */
/* eslint-disable no-restricted-syntax -- Standalone browser QA resolves the isolated e2e dependency installation; the server never imports this file. */
// Run from apps/server with the server's tsx runner (`pnpm --filter @plaingym/server exec tsx src/public/pages/privates.mobile-check.mjs`);
// uses pinned Chromium and the e2e dependencies (`pnpm --dir e2e install --frozen-lockfile`). The End-to-end workflow runs it.
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { createApp } from '../../core/app.ts';
import { createPublicRoutes } from './pages.routes.ts';
import { themeCss } from './theme.ts';
import { createPublicPrivatesRoutes } from './privates.routes.ts';
import { privatesContinuations, privatesVisitors } from './privates.ts';
import { authorize } from '../../areas/staff/auth.permissions.ts';
import { buildLinkStyles } from '../links/styles.build.mjs';

const require = createRequire(new URL('../../../../../e2e/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');
const { default: AxeBuilder } = require('@axe-core/playwright');
const output = new URL('../../../../../coverage/public-privates/', import.meta.url);
await mkdir(output, { recursive: true });
await buildLinkStyles(new URL('styles.css', output).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const css = await readFile(new URL('styles.css', output), 'utf8');
const gymId = '01900000-0000-7000-8000-000000000001', bookingId = '01900000-0000-7000-8000-000000000009';
const templates = [{ id: '01900000-0000-7000-8000-000000000002', name: 'Participation waiver', kind: 'waiver', version: 1,
  body: 'Read these terms before training.\n' + 'LongWord'.repeat(40), retiredAt: null, createdAt: '2026-10-29T12:00:00Z' }];
const gym = { name: 'North Community Academy', revision: 1, logoKey: null, primaryColor: '#ffff00' };
const instructors = [['01900000-0000-7000-8000-000000000004', 'Ana Coach', 8000, '$80.00'],
  ['01900000-0000-7000-8000-000000000005', 'Samantha Longername-Instructor', 12550, '$125.50']]
  .map(([instructorId, displayName, amountCents, price]) => ({ instructorId, displayName, amountCents, currency: 'USD', price }));
const lessonTypes = [{ id: '01900000-0000-7000-8000-000000000006', name: 'One-to-one fundamentals', description: 'Technique, drilling and questions.\nBring water.',
  durationMinutes: 60, instructors }];
const booking = { id: bookingId, memberId: bookingId, memberFirstName: 'New', memberLastName: 'Visitor', instructorId: instructors[0].instructorId,
  instructorDisplayName: 'Ana Coach', lessonTypeId: lessonTypes[0].id, lessonTypeName: 'One-to-one fundamentals', startsAt: '2026-12-02T18:00:00.000Z',
  endsAt: '2026-12-02T19:00:00.000Z', status: 'confirmed', payment: 'invoice', amountCents: 8000, currency: 'USD', invoiceId: bookingId,
  holdExpiresAt: null, cutoffAt: '2026-12-01T18:00:00.000Z', cancelReturned: null, revision: 1 };
const calls = [];
let state = 'open', status = 'confirmed';
const pages = {
  async config() { return { data: { gym, dropInFee: null } }; },
  async brandCss() { return themeCss(gym.primaryColor); },
  async required() { return templates; },
  async admit(_gym, body) { calls.push({ kind: 'admit', body }); return { data: body.signatures.map(s => ({ templateId: s.templateId, templateVersion: s.templateVersion,
    signatureImageKey: gymId + '/waivers/01900000-0000-7000-8000-000000000003/signatures/test.png', signatureImageHash: 'a'.repeat(64) })) }; },
};
const view = () => ({ booking: { ...booking, status, ...(status === 'held' ? { holdExpiresAt: '2026-12-01T18:35:00.000Z', payment: 'checkout' } : {}) },
  timezone: 'America/Vancouver', invoicePaid: false });
const service = {
  async branding() { return gym; },
  async options() { return { state, timezone: 'America/Vancouver', from: '2026-12-01', to: '2026-12-30', lessonTypes: state === 'open' ? lessonTypes : [],
    pay: state === 'open' ? ['online', 'gym'] : [], waiversRequired: true }; },
  async templates() { return templates; },
  async openTimes() { return ['18:00', '18:30', '19:00'].map(time => ({ startsAt: `2026-12-02T${time}:00.000Z`, instructors })); },
  async book(_gym, body) { calls.push({ kind: 'book', body }); return { bookingId, replayed: false, data: { status: 'confirmed', payment: 'invoice', checkoutUrl: null,
    lessonTypeName: booking.lessonTypeName, instructorDisplayName: 'Ana Coach', startsAt: booking.startsAt, endsAt: booking.endsAt, amountCents: 8000, currency: 'USD', holdExpiresAt: null } }; },
  async view() { return view(); },
  async release() { status = 'released'; return 'released'; },
  async cancelView(_gym, token) { return token === 'good-token' ? { ...view(), decision: { refused: null, returns: true } } : null; },
  async cancel(_gym, token) { if (token !== 'good-token') return null; status = 'cancelled'; return { booking, outcome: 'voided' }; },
};
const app = createApp({ skipSetup: true, authorize, contributions: { routes: [...createPublicRoutes({ service: pages, stylesheet: async () => css }),
  ...createPublicPrivatesRoutes({ service, continuations: privatesContinuations(new Uint8Array(32).fill(5)),
    visitors: privatesVisitors(new Uint8Array(32).fill(5)) })] },
  resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId, timezone: 'America/Vancouver', enabledModules: new Set(['privates']) } }); await next(); },
  session: async (_c, next) => { await next(); } });
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ headless: true });
const base = 'http://127.0.0.1:' + server.address().port;
const errors = [];
const check = async (page, name) => {
  expect(await page.evaluate(() => [...document.querySelectorAll('body *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1).map(e => e.outerHTML.slice(0, 160)))).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // A radio or checkbox sits inside its label, which is the 44 px target.
  expect(await page.locator('input:not([type=checkbox]):not([type=radio]):visible, select:visible, button:visible, a:visible, label:has(input[type=radio]):visible')
    .evaluateAll(elements => elements.filter(e => { const r = e.getBoundingClientRect(); return r.width < 44 || r.height < 44; }).map(e => e.outerHTML))).toEqual([]);
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) }))).toEqual([]);
  await page.screenshot({ path: new URL(name + '.png', output).pathname.replace(/^\/([A-Za-z]:)/, '$1'), fullPage: true });
};
try {
  for (const width of [360, 1280]) {
    for (const scheme of ['light', 'dark']) {
      state = 'open'; status = 'confirmed';
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme }), page = await context.newPage();
      page.setDefaultTimeout(10_000); page.on('pageerror', e => errors.push(e.message));
      const shot = name => `${width}-${scheme}-${name}`;
      await page.goto(base + '/privates');
      await page.locator('input[name=slot]').first().waitFor();
      await check(page, shot('privates'));
      for (const [name, value] of Object.entries({ contactName: 'Alex Contact', email: 'new@example.invalid', firstName: 'New', lastName: 'Visitor', dateOfBirth: '2014-01-02' }))
        await page.locator('[name=' + name + ']').fill(value);
      await page.locator('label', { hasText: 'Samantha Longername-Instructor' }).first().click();
      await page.locator('[name=waiver-0-name]').fill('Alex Contact'); await page.locator('[name=waiver-0-kind]').selectOption('guardian');
      await page.locator('[name=waiver-0-relationship]').fill('Parent'); await page.locator('[name=waiver-0-consent]').check();
      await page.locator('button[type=submit]').click(); await expect(page.locator('#feedback')).toContainText('Check these fields');
      await expect(page.locator('#waiver-0-image-error')).toContainText('Draw your signature'); await check(page, shot('errors'));
      const canvas = page.locator('canvas'); await canvas.scrollIntoViewIfNeeded(); const bounds = await canvas.boundingBox();
      await page.mouse.move(bounds.x + 25, bounds.y + 35); await page.mouse.down(); await page.mouse.move(bounds.x + bounds.width - 25, bounds.y + 90, { steps: 12 }); await page.mouse.up();
      await page.locator('label', { hasText: 'Pay at the gym' }).click();
      await page.locator('button[type=submit]').click(); await page.waitForURL('**/privates/return');
      await expect(page.locator('main')).toContainText('Your private lesson is booked');
      await check(page, shot('confirmed'));
      status = 'held';
      await page.goto(base + '/privates/released'); await expect(page.locator('main')).toContainText('Release this time now');
      await check(page, shot('held'));
      await page.locator('button', { hasText: 'Release this time now' }).click(); await expect(page.locator('main')).toContainText('This time was released');
      await check(page, shot('released'));
      status = 'confirmed';
      await page.goto(base + '/privates/cancel/good-token'); await check(page, shot('cancel'));
      await page.locator('button', { hasText: 'Cancel this lesson' }).click(); await expect(page.locator('main')).toContainText('Your lesson is cancelled');
      await check(page, shot('cancelled'));
      await page.goto(base + '/privates/cancel/bad-token'); await expect(page.locator('main')).toContainText('Link not found');
      for (const other of ['members_only', 'unavailable']) {
        state = other; await page.goto(base + '/privates'); await check(page, shot(other));
      }
      await context.close();
    }
  }
  expect(errors).toEqual([]);
  const booked = calls.filter(c => c.kind === 'book');
  expect(booked).toHaveLength(4);
  expect(booked.every(c => c.body.pay === 'gym' && c.body.instructorId === instructors[1].instructorId && c.body.waivers.length === 1
    && c.body.member.firstName === 'New' && c.body.website === '')).toBe(true);
  expect(calls.filter(c => c.kind === 'admit').every(c => c.body.signatures[0].pngBase64.startsWith('iVBOR'))).toBe(true);
  console.log('360/1280 px, light and dark: /privates, open times, drawn signature, confirmed, held, released, cancel link, members only and unavailable; touch targets and axe passed.');
} finally { await browser.close(); await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
