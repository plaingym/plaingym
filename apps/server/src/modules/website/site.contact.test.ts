// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { renderSitePage } from './site.page.js';

const fallback = 'No phone number or email yet';
const render = (phone: string | null, address: Record<string, string> = {}) => renderSitePage({ page: 'contact', t: createTranslator(locales.en ?? {}), origin: 'https://gym.example.test', nonce: 'test', site: {
  gym: { name: 'Academy', revision: 1, timezone: 'UTC', address, logoVersion: null, primaryColor: null, updatedAt: '2026-11-13T00:00:00Z' },
  content: { tagline: null, about: null, phone, email: null, accentColor: null, photos: [] },
  programs: [], classes: [], sessions: [], plans: [], coaches: [],
} });

it.each([null, '+1 (604) 555-0100'])('shows visitor-facing contact text with phone %s', phone => {
  const html = render(phone);
  expect(html).not.toContain('Gym owners:'); expect(html).not.toContain('Settings');
  if (phone) {
    expect(html).toContain('href="tel:+16045550100"');
    expect(html).not.toContain(fallback);
  } else {
    expect(html).toContain(fallback);
    expect(html).not.toContain('href="tel:');
  }
  expect(html).not.toContain('href="mailto:');
});
it('leaves the public website on its light palette until a theme is opted in', () => {
  expect(render(null)).toMatch(/<html lang="en">/);
  expect(render(null)).not.toMatch(/<html[^>]*class=/);
});
it('keeps the contact card from rendering empty when only an address is published', () => {
  const html = render(null, { line1: '1 Main St', city: 'North' });
  expect(html).toContain('1 Main St'); expect(html).not.toContain('No address yet');
  expect(html).toContain(fallback);
  expect(html).not.toContain('Gym owners:'); expect(html).not.toContain('Settings');
});
it('passes the page translator to the footer version label and keeps English by default', () => {
  const site = {
    gym: { name: 'Academy', revision: 1, timezone: 'UTC', address: {}, logoVersion: null, primaryColor: null, updatedAt: '2026-11-13T00:00:00Z' },
    content: { tagline: null, about: null, phone: null, email: null, accentColor: null, photos: [] },
    programs: [], classes: [], sessions: [], plans: [], coaches: [],
  };
  expect(renderSitePage({ page: 'contact', t: createTranslator(locales.en ?? {}), origin: 'https://gym.example.test', nonce: 'test', site }))
    .toContain('>Version ');
  const probe = createTranslator({ ...locales.en, 'shell/shell': { ...locales.en?.['shell/shell'], version: 'Probe {version}' } });
  expect(renderSitePage({ page: 'contact', t: probe, origin: 'https://gym.example.test', nonce: 'test', site }))
    .toContain('>Probe ');
});
it('sets the empty location and contact lines in the weight of the other empty states, and names the country', () => {
  const empty = render(null);
  expect(empty).toContain('<p class="pg-empty font-semibold">No address yet');
  expect(empty).toContain('<p class="pg-empty font-semibold">' + fallback);
  const named = render(null, { line1: '1 Main St', country: 'US' });
  expect(named).toContain('>United States</p>');
  // The map search keeps the stored code.
  expect(named).toContain('search?query=1%20Main%20St%2C%20US"');
});
