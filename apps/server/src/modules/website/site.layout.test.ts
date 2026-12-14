// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { renderSitePage, type SitePage } from './site.page.js';
import type { Site } from './service.js';

const t = createTranslator(locales.en ?? {});
const empty: Site = {
  gym: { name: 'Academy', revision: 1, timezone: 'UTC', address: {}, logoVersion: null, primaryColor: null, updatedAt: '2026-11-13T00:00:00Z' },
  content: { tagline: null, about: null, phone: null, email: null, accentColor: null, photos: [] },
  programs: [], classes: [], sessions: [], plans: [], coaches: [],
} as unknown as Site;
const render = (page: SitePage, site: Site = empty) => renderSitePage({ page, t, origin: 'https://gym.example.test', nonce: 'test', site });
/** The classes of every link and button in the page's header and main content (the footer's links are left out). */
const controls = (html: string) => [...html.split('<footer')[0]!.matchAll(/<(?:a|button)\b[^>]*\bclass="([^"]*)"/g)].map(([, classes]) => classes!.split(' '));

it.each(['home', 'programs', 'schedule', 'plans', 'coaches', 'contact'] as const)('gives the %s page one primary action: signing in is navigation', page => {
  const html = render(page);
  expect(controls(html).filter(classes => classes.includes('bg-primary'))).toHaveLength(1);
  expect(html).toMatch(/class="[^"]*shrink-0 whitespace-nowrap[^"]*">Member sign in</);
});

it('makes joining the primary on the memberships page once it lists a plan', () => {
  const plan = { id: 'plan', name: 'Monthly', amountCents: 10_000, currency: 'USD', interval: 'monthly', plusTax: false, signupFeeCents: 0, trialDays: 0, commitmentMonths: null };
  const html = render('plans', { ...empty, plans: [plan] } as unknown as Site);
  expect(html).toMatch(/<a href="\/join" class="[^"]*bg-primary[^"]*">Join online</);
  expect(html).toMatch(/<a href="\/trial" class="[^"]*bg-background[^"]*">Try a class</);
  expect(html).toContain('Choose how you would like to train.');
  // Without plans, trying a class stays the primary and no lead describes a list that isn't there.
  const none = render('plans');
  expect(none).toMatch(/<a href="\/trial" class="[^"]*bg-primary[^"]*">Try a class</);
  expect(none).toContain('No memberships listed yet'); expect(none).not.toContain('Choose how you would like to train.');
});

it('shows a new gym empty states as titles, without leads over missing lists', () => {
  // The rendered page escapes the lead's apostrophe, so these match the text after it.
  expect(render('schedule')).toContain('No classes scheduled yet'); expect(render('schedule')).not.toContain('time zone, UTC.');
  // A one-off session this week shows times, so the time zone line comes back with it.
  const session = { id: 'one-off', date: '2026-11-14', change: 'one_off', name: 'Seminar', localStartTime: '10:00', durationMinutes: 120, tags: [], coach: null, programIds: [] };
  expect(render('schedule', { ...empty, sessions: [session] } as unknown as Site)).toContain('time zone, UTC.');
  expect(render('programs')).toContain('No programs listed yet'); expect(render('programs')).not.toContain('The programs we teach');
  expect(render('coaches')).toContain('No coaches listed yet');
  const contact = render('contact');
  expect(contact).toContain('No address yet'); expect(contact).toContain('No phone number or email yet');
});

it('leaves out a tag that repeats the class name, and the program of the card a class is listed under', () => {
  const programs = [{ id: 'bjj', name: 'Jiu-jitsu' }, { id: 'kids', name: 'Kids program' }];
  const item = { id: 'class', name: 'Fundamentals', weekday: 1, localStartTime: '18:00', durationMinutes: 60, tags: ['Fundamentals', 'Gi'], coach: null, programIds: ['bjj', 'kids'] };
  const site = { ...empty, programs, classes: [item] } as unknown as Site;
  const html = render('programs', site);
  expect(html).not.toMatch(/<span class="pg-class-tag ml-2 inline-block rounded bg-muted px-2 py-0.5 text-sm">Fundamentals</);
  expect(html).toMatch(/<span class="pg-class-tag ml-2 inline-block rounded bg-muted px-2 py-0.5 text-sm">Gi</);
  // Under the first card only the other program is named, and the other way round.
  const [, first, second] = html.split('<h2 class="pg-card-title break-words text-xl font-semibold">');
  expect(first).toContain('Kids program</p>'); expect(first).not.toContain('Jiu-jitsu</p>');
  expect(second).toContain('Jiu-jitsu</p>'); expect(second).not.toContain('Kids program</p>');
  // The schedule names every program the class belongs to.
  expect(render('schedule', site)).toContain('Jiu-jitsu · Kids program');
  // A program named like the class isn't repeated under it.
  const named = { ...empty, programs, classes: [{ ...item, name: 'Kids program' }] } as unknown as Site;
  expect(render('schedule', named)).toContain('Jiu-jitsu</p>'); expect(render('schedule', named)).not.toContain('Jiu-jitsu · Kids program');
});

it('keeps the desktop navigation on one row: it does not shrink, and its links never wrap', () => {
  const html = render('home');
  expect(html).toContain('class="pg-header-actions hidden shrink-0 items-center gap-2 lg:flex"');
  expect(html).toMatch(/<a href="\/contact" class="[^"]*whitespace-nowrap[^"]*">Contact</);
});
