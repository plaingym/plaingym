// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { renderSitePage, type SitePage } from './site.page.js';

const render = (page: SitePage, privates?: boolean) => renderSitePage({ page, t: createTranslator(locales.en ?? {}), origin: 'https://gym.example.test', nonce: 'test',
  ...(privates === undefined ? {} : { privates }), site: {
    gym: { name: 'Academy', revision: 1, timezone: 'UTC', address: {}, logoVersion: null, primaryColor: null, updatedAt: '2026-11-13T00:00:00Z' },
    content: { tagline: null, about: null, phone: null, email: null, accentColor: null, photos: [] },
    programs: [], classes: [], sessions: [], plans: [], coaches: [],
  } });
const count = (html: string) => html.split('href="/privates"').length - 1;

it.each(['home', 'plans', 'contact'] as const)('links private lessons in the footer, and on the buttons where drop-in is, while they are on (%s)', (page) => {
  const html = render(page, true);
  expect(html).toContain('Book a private lesson');
  expect(count(html)).toBe(page === 'home' ? 1 : 2);
});
it.each([false, undefined])('has no private lesson link while they are off (%s)', (privates) => {
  for (const page of ['home', 'plans', 'contact'] as const) expect(count(render(page, privates))).toBe(0);
});
