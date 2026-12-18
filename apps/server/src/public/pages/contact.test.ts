// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import type { PublicBranding, PublicPrivateOptions, WaiverTemplate } from '@plaingym/shared/contracts';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { RequestEnvironment } from '../../core/context.js';
import { documentRetryPage } from '../../areas/waivers/document-read.js';
import { suspendedNoticePage } from '../../areas/operator/suspended-notice.js';
import type { PublicContact } from './contact.js';
import { intakePage, publicLayout, waiverDocumentView } from './page.js';
import { joinFormPage, joinPlansPage, joinStatusPage } from './join.page.js';
import { privatesPage, privatesStatusPage } from './privates.page.js';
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
  expect(publicLayout({ gym, title: 'Contact', t, content: jsx('p', null, 'Welcome') })).toContain('>Version ');
  const probe = createTranslator({ ...locales.en, 'shell/shell': { ...locales.en?.['shell/shell'], version: 'Probe {version}' } });
  expect(publicLayout({ gym, title: 'Contact', t: probe, content: jsx('p', null, 'Welcome') })).toContain('>Probe ');
});
const openLessons = { state: 'open', timezone: 'UTC', from: '2026-12-01', to: '2026-12-31', pay: ['gym'], waiversRequired: false,
  lessonTypes: [] } as unknown as PublicPrivateOptions;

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
    'failed request': [(g: PublicBranding) => intakePage({ kind: 'trial', gym: g, t, dropInFee: null, state: 'failed' }),
      'Check your details and try again, or contact the gym.', 'Check your details and try again, or ask at the gym.'],
    'limited request': [(g: PublicBranding) => intakePage({ kind: 'trial', gym: g, t, dropInFee: null, state: 'limited' }),
      'Please try again later, or contact the gym to arrange your visit.', 'Please try again later, or ask at the gym to arrange your visit.'],
    'join manual payment': [(g: PublicBranding) => joinStatusPage({ gym: g, t, state: 'manual' }),
      'Contact the gym to arrange a manual payment', 'Ask at the gym to arrange a manual payment'],
    'join welcome': [(g: PublicBranding) => joinStatusPage({ gym: g, t, state: 'welcomeEmail' }),
      'If nothing arrives, contact the gym.', 'If nothing arrives, ask at the gym.'],
    'join closed': [(g: PublicBranding) => joinStatusPage({ gym: g, t, state: 'closed' }),
      'Please contact the gym to finish joining.', 'Please ask at the gym to finish joining.'],
    'join ended': [(g: PublicBranding) => joinStatusPage({ gym: g, t, state: 'ended' }),
      'Please contact the gym if you have questions.', 'Please ask at the gym if you have questions.'],
    'join missing': [(g: PublicBranding) => joinStatusPage({ gym: g, t, state: 'missing' }),
      'or contact the gym to set up your portal login.', 'or ask at the gym to set up your portal login.'],
    'join admitted and failed': [(g: PublicBranding) => joinStatusPage({ gym: g, t, state: 'admittedFailed' }),
      'could not finish your join. Please contact the gym for help.', 'could not finish your join. Please ask at the gym for help.'],
    'join admitted and unavailable': [(g: PublicBranding) => joinStatusPage({ gym: g, t, state: 'admittedUnavailable' }),
      'We received your details. Please contact the gym for help.', 'We received your details. Please ask at the gym for help.'],
    'join failed': [(g: PublicBranding) => joinStatusPage({ gym: g, t, state: 'failed' }),
      'Check them and try again, or contact the gym.', 'Check them and try again, or ask at the gym.'],
    'join limited': [(g: PublicBranding) => joinStatusPage({ gym: g, t, state: 'limited' }),
      'Please try again later, or contact the gym to finish joining.', 'Please try again later, or ask at the gym to finish joining.'],
    'join still confirming': [(g: PublicBranding) => joinStatusPage({ gym: g, t, state: 'confirming' }),
      'or contact the gym if it does not move on.', 'or ask at the gym if it does not move on.'],
    'private lesson booked': [(g: PublicBranding) => privatesStatusPage({ gym: g, t, state: 'confirmed' }),
      'use the link in your confirmation email or contact the gym.', 'use the link in your confirmation email or ask at the gym.'],
    'private lesson change': [(g: PublicBranding) => privatesStatusPage({ gym: g, t, state: 'cancelContact' }),
      'Contact the gym to change this lesson.', 'Ask at the gym to change this lesson.'],
    'private lesson held': [(g: PublicBranding) => privatesStatusPage({ gym: g, t, state: 'cancelHeld' }),
      'Contact the gym to change it.', 'Ask at the gym to change it.'],
    'private lesson link': [(g: PublicBranding) => privatesStatusPage({ gym: g, t, state: 'linkMissing' }),
      'Contact the gym to change your lesson.', 'Ask at the gym to change your lesson.'],
    'private lesson without scripts': [(g: PublicBranding) => privatesPage({ gym: g, t, templates: [], options: openLessons }),
      'or contact the gym to book.', 'or ask at the gym to book.'],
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
  const plan = { id: '01900000-0000-7000-8000-000000000001', name: 'Monthly', amountCents: 1000, currency: 'USD', interval: 'monthly',
    plusTax: false, signupFeeCents: 0, trialDays: 0, commitmentMonths: null, revision: 1 } as const;
  /** The message a form's script shows under its button, as the page carries it. */
  const carried = (html: unknown, key: string) => new RegExp(`data-message="${key}">([^<]*)<`).exec(String(html))?.[1]?.replaceAll('&#39;', "'");
  const forms = {
    'trial': [(g: PublicBranding) => intakePage({ kind: 'trial', gym: g, t, dropInFee: null }), 'public/pages', ['failed', 'limited', 'intakeLimited']],
    'join': [(g: PublicBranding) => joinFormPage({ gym: g, t, plan, count: 1, templates: [] }), 'public/join', ['unavailable', 'failed', 'limited', 'intakeLimited']],
    'private lesson': [(g: PublicBranding) => privatesPage({ gym: g, t, templates: [], options: openLessons }), 'public/privates', ['intakeLimited']],
  } as const;
  it.each(Object.entries(forms))('keeps the %s form script messages in step with the page', (_, [render, area, keys]) => {
    for (const key of keys) {
      expect(carried(render(published), key), key).toBe(t(`${area}:${key}`));
      expect(carried(render(gym), key), key).toBe(t(`${area}:${key}InPerson`));
      expect(carried(render(gym), key), key).toMatch(/ask at the gym/i);
    }
  });
  it('words the summary of a refused post that names no field for the details shown', () => {
    const summary = (g: PublicBranding) => /data-refused-summary="?[^>]*><p[^>]*>([^<]*)</.exec(String(intakePage({ kind: 'trial', gym: g, t, dropInFee: null,
      refused: { values: {}, problems: new Map() } })))?.[1];
    expect(summary(published)).toBe(t('public/pages:failed'));
    expect(summary(gym)).toBe(t('public/pages:failedInPerson'));
  });
});
describe('waiver document wording', () => {
  const template = { id: '01900000-0000-7000-8000-000000000002', name: 'Waiver', version: 1, body: '', document: { kind: 'pdf' } } as unknown as WaiverTemplate;
  const help = (contact?: PublicContact) => String(waiverDocumentView(template, t, undefined, false, contact));
  it('tells a visitor to contact the gym only when the gym published a contact', () => {
    expect(help({ phone: '+1 (604) 555-0100' })).toContain('contact the gym before signing');
    expect(help({ email: 'public@example.test' })).toContain('contact the gym before signing');
    for (const none of [undefined, {}, { phone: null, email: null }]) {
      expect(help(none)).toContain('ask at the gym before signing'); expect(help(none)).not.toContain('contact the gym');
    }
  });
  const retry = async (status: 429 | 404, contact?: PublicContact) => {
    const server = new OpenAPIHono<RequestEnvironment>();
    server.get('/probe', ctx => documentRetryPage(ctx, status, t, 'en', contact));
    return (await server.request('/probe')).text();
  };
  it.each([429, 404] as const)('words the %s document page through the gym contact', async status => {
    const withContact = await retry(status, { email: 'public@example.test' }), without = await retry(status);
    expect(withContact).toContain('contact the gym.'); expect(withContact).not.toContain('ask at the gym');
    expect(without).toContain('ask at the gym.'); expect(without).not.toContain('contact the gym');
  });
});
it('words the suspended notice without sending visitors to a contact the page does not show', () => {
  const html = suspendedNoticePage('North Gym', t);
  expect(html).toContain('Ask the gym directly'); expect(html).not.toContain('Contact the gym');
});
it('names the address country in full, and leaves what is no country code as stored', () => {
  const card = (country: string) => publicLayout({ gym: { ...gym, address: { line1: '1 Main Street', country } }, title: 'Contact', t, content: jsx('p', null, 'Welcome') });
  expect(card('US')).toContain('<p>United States</p>');
  expect(card('CA')).toContain('<p>Canada</p>');
  expect(card('Narnia')).toContain('<p>Narnia</p>');
});
it('shows the version in words beside the source link', () => {
  expect(publicLayout({ gym, title: 'Contact', t, content: jsx('p', null, 'Welcome') })).toMatch(/>Version [^<]+<\/(a|span)>/);
});
