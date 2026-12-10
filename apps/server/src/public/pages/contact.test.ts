// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import type { PublicBranding, PublicPrivateOptions } from '@plaingym/shared/contracts';
import { intakePage, publicLayout } from './page.js';
import { joinFormPage, joinPlansPage, joinStatusPage } from './join.page.js';
import { privatesPage } from './privates.page.js';
import { jsx } from 'hono/jsx';

const t = createTranslator(locales.en ?? {});
const gym = { name: 'North <Gym>', revision: 1, logoKey: null, primaryColor: null };
it('leaves the contact card out when the gym published no contact details, without making up a contact link', () => {
  const html = publicLayout({ gym, title: 'Contact', t, content: jsx('p', null, 'Welcome') });
  expect(html).not.toContain('Contact the gym');
  expect(html).not.toContain('Gym owners:'); expect(html).not.toContain('Settings');
  expect(html).not.toContain('href="tel:'); expect(html).not.toContain('href="mailto:');
});
it.each(['/join', '/trial', '/drop-in'])('shows only the published phone on the shared %s shell', path => {
  const html = publicLayout({ gym: { ...gym, phone: '+1 (604) 555-0100' }, title: path, t, content: jsx('p', null, 'Welcome') });
  expect(html).toContain('href="tel:+16045550100"'); expect(html).toContain('Contact the gym');
  expect(html).not.toContain('Gym owners:'); expect(html).not.toContain('Settings');
  expect(html).not.toContain('href="mailto:');
});
it('escapes address text and wraps long public contacts', () => {
  const html = publicLayout({ gym: { ...gym, address: { line1: '<script>bad()</script>', city: 'North' }, phone: '+1 (604) 555-0100', email: 'public@example.test' }, title: 'Contact', t, content: jsx('p', null, 'Welcome') });
  expect(html).toContain('&lt;script&gt;bad()&lt;/script&gt;'); expect(html).not.toContain('<script>bad()');
  expect(html).toContain('href="tel:+16045550100"'); expect(html).toContain('href="mailto:public@example.test"');
  expect(html).toContain('break-all'); expect(html).toContain('min-h-11');
});
it('passes the page translator to the footer version label and keeps English by default', () => {
  expect(publicLayout({ gym, title: 'Contact', t, content: jsx('p', null, 'Welcome') })).toContain('<span class="sr-only">Version </span>');
  const probe = createTranslator({ ...locales.en, 'shell/shell': { ...locales.en?.['shell/shell'], versionPrefix: 'Probe' } });
  expect(publicLayout({ gym, title: 'Contact', t: probe, content: jsx('p', null, 'Welcome') })).toContain('<span class="sr-only">Probe </span>');
});

describe('pages that send visitors to the gym', () => {
  const published = { ...gym, phone: '+1 (604) 555-0100', email: 'public@example.test' };
  const emailOnly = { ...gym, email: 'public@example.test' };
  const addressOnly = { ...gym, address: { line1: '1 Main Street', city: 'North' } };
  /** Each page's wording with contact details, and without: the second never says to contact the gym. */
  const pages = {
    'drop-in fee': [(g: PublicBranding) => intakePage({ kind: 'drop-in', gym: g, t, dropInFee: null }),
      'Contact the gym to confirm the mat fee before visiting.', 'The mat fee is not listed online. Ask about it at the front desk when you arrive.'],
    'drop-in unavailable': [(g: PublicBranding) => intakePage({ kind: 'drop-in', gym: g, t, dropInFee: null, state: 'unavailable' }),
      'Please contact the gym to arrange your visit.', 'Online requests are not available right now. Ask at the gym to arrange your visit.'],
    'trial unavailable': [(g: PublicBranding) => intakePage({ kind: 'trial', gym: g, t, dropInFee: null, state: 'unavailable' }),
      'Please contact the gym to arrange your visit.', 'Online requests are not available right now. Ask at the gym to arrange your visit.'],
    'join without plans': [(g: PublicBranding) => joinPlansPage({ gym: g, t, plans: [] }),
      'Please contact the gym to become a member.', 'Online joining is not available right now. Ask at the gym to become a member.'],
    'join unavailable': [(g: PublicBranding) => joinStatusPage({ gym: g, t, state: 'unavailable' }),
      'Please contact the gym to become a member.', 'Online joining is not available right now. Ask at the gym to become a member.'],
    'privates unavailable': [(g: PublicBranding) => privatesPage({ gym: g, t, templates: [], options: { state: 'unavailable' } as PublicPrivateOptions }),
      'Contact the gym to book a private lesson.', 'Private lessons cannot be booked online right now. Ask at the gym to book one.'],
  } as const;
  it.each(Object.entries(pages))('%s: points at the published details, or says to ask at the gym without them', (_, [render, withContact, without]) => {
    for (const contact of [published, emailOnly]) {
      const html = render(contact);
      expect(html).toContain(withContact); expect(html).toContain('href="mailto:public@example.test"'); expect(html).not.toContain(without);
    }
    for (const none of [gym, addressOnly, { ...gym, phone: null, email: null }]) {
      const html = render(none);
      expect(html).toContain(without); expect(html).not.toContain(withContact);
      expect(html).not.toContain('href="tel:'); expect(html).not.toContain('href="mailto:');
    }
  });
  it('keeps the join form script message in step with the page', () => {
    const plan = { id: '01900000-0000-7000-8000-000000000001', name: 'Monthly', amountCents: 1000, currency: 'USD', interval: 'monthly',
      plusTax: false, signupFeeCents: 0, trialDays: 0, commitmentMonths: null, revision: 1 } as const;
    const message = (g: PublicBranding) => /data-message="unavailable">([^<]*)</.exec(joinFormPage({ gym: g, t, plan, count: 1, templates: [] }))?.[1];
    expect(message(published)).toBe('Online joining is not available right now. Please contact the gym to become a member.');
    expect(message(gym)).toBe('Online joining is not available right now. Ask at the gym to become a member.');
  });
});
