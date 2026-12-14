// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { renderSitePage, sitePages, type SitePage, type SitePageInput } from './site.page.js';
import type { Site } from './service.js';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
const contract = JSON.parse(read('./structure-contract.json')) as {
  version: number; hooks: { hook: string; pages: 'all' | SitePage[]; contains: string }[];
};

const gym = { name: 'Academy', revision: 1, timezone: 'UTC', address: { line1: '1 Main St', city: 'North', country: 'US' }, logoVersion: 'abc',
  primaryColor: null, updatedAt: '2026-11-13T00:00:00Z' };
const lesson = { weekday: 1, localStartTime: '18:00', durationMinutes: 60, tags: ['Gi'], coach: 'Sam', programIds: ['adults', 'kids'] };
const session = (change: string, date: string) => ({ ...lesson, id: change, name: change, date, change });
/** Every list has something in it, and every optional part of an item is filled. */
const full = {
  gym,
  content: { tagline: 'Train here', about: 'About us', phone: '+1 604 555 0100', email: 'hello@example.test', accentColor: null,
    photos: [{ id: 'hero', alt: 'The mats' }, { id: 'second', alt: 'The wall' }] },
  programs: [{ id: 'adults', name: 'Adults' }, { id: 'kids', name: 'Kids' }, { id: 'new', name: 'No classes yet' }],
  classes: [{ ...lesson, id: 'class', name: 'Fundamentals' }],
  sessions: [session('cancelled', '2026-11-09'), session('one_off', '2026-11-10'), session('moved', '2026-11-11')],
  plans: [{ id: 'plan', name: 'Monthly', amountCents: 10_000, currency: 'USD', interval: 'monthly', plusTax: true, signupFeeCents: 2_500,
    trialDays: 7, commitmentMonths: 6 }],
  coaches: [{ id: 'coach', displayName: 'Sam', bio: 'Teaches', rank: 'Head coach', photo: true }],
} as unknown as Site;
/** A new gym: the empty states. */
const bare = {
  gym: { ...gym, address: {}, logoVersion: null },
  content: { tagline: null, about: null, phone: null, email: null, accentColor: null, photos: [] },
  programs: [], classes: [], sessions: [], plans: [], coaches: [],
} as unknown as Site;
const languages = [{ tag: 'en', name: 'English', href: '/?lang=en', current: true }, { tag: 'pt-BR', name: 'Português', href: '/?lang=pt-BR', current: false }];

const render = (page: SitePage, site: Site, extra: Partial<SitePageInput> = {}) =>
  renderSitePage({ page, site, t: createTranslator(locales.en ?? {}), origin: 'https://gym.example.test', nonce: 'test', ...extra });
/** The `pg-` classes in a rendered page. */
const hooksIn = (html: string) => [...html.matchAll(/\sclass="([^"]*)"/g)].flatMap(([, value]) => value!.split(' ').filter((name) => name.startsWith('pg-')));
const listed = (page: SitePage) => contract.hooks.filter(({ pages }) => pages === 'all' || pages.includes(page)).map(({ hook }) => hook).sort();

it('lists each hook once, on pages the website has, under a version number', () => {
  expect(Number.isInteger(contract.version) && contract.version > 0).toBe(true);
  const names = contract.hooks.map(({ hook }) => hook);
  expect(new Set(names).size).toBe(names.length);
  for (const { hook, pages, contains } of contract.hooks) {
    expect(hook).toMatch(/^pg-[a-z]+(-[a-z]+)*$/);
    if (pages !== 'all') for (const page of pages) expect(sitePages).toContain(page);
    expect(contains).not.toBe('');
  }
});

// A hook that stops rendering, a `pg-` class the contract doesn't name and a wrong page all show up in the difference.
it.each(sitePages)('renders exactly the contract\'s hooks on the %s page', (page) => {
  const rendered = [...hooksIn(render(page, full, { privates: true, languages })), ...hooksIn(render(page, bare))];
  expect([...new Set(rendered)].sort()).toEqual(listed(page));
});

it('shows the same contract as a table in the module README', () => {
  const readme = read('./README.md');
  expect(readme).toContain('contract version ' + contract.version);
  expect(readme.split('\n').filter((line) => line.startsWith('| `pg-'))).toEqual(contract.hooks.map(({ hook, pages, contains }) =>
    `| \`${hook}\` | ${pages === 'all' ? 'all' : pages.join(', ')} | ${contains} |`));
});
