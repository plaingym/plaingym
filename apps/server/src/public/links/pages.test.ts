// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { linkPage } from './page.js';
import { checkoutReceipts } from './receipt.js';
import { setLogSink } from '../../core/log.js';
import { cachedLinkAsset } from './assets.js';
import messages from '../../../../../locales/en/public/links.json' with { type: 'json' };
import shellMessages from '../../../../../locales/en/shell/shell.json' with { type: 'json' };
const t = createTranslator({ 'public/links': messages, 'shell/shell': shellMessages });
const now = new Date('2026-10-25T12:00:00Z');
describe('signed-link presentation and return receipts', () => {
  it('keeps payment primary and completion secondary', () => {
    const page = linkPage({ now, timezone: 'UTC', t, data: { purpose: 'pay_invoice', invoice: { lines: [], invoice: {
      id: 'invoice', number: 1, kind: 'one_off', status: 'open', dueOn: '2026-10-25', amountCents: 2500, currency: 'USD', paidAt: null,
    } } } });
    const checkoutClasses = page.match(/class="([^"]*)" data-checkout/)?.[1]?.split(' ');
    expect(checkoutClasses).toEqual(expect.arrayContaining(['bg-primary', 'focus-visible:outline-2', 'hover:not-disabled:bg-primary/90']));
    expect(page).toMatch(/class="[^"]*border-border bg-background[^"]*" data-complete/);
  });
  it('offers no second payment while the gym checks the first', () => {
    const page = (paymentWaiting: boolean) => linkPage({ now, timezone: 'UTC', t, paymentWaiting, data: { purpose: 'pay_invoice', invoice: { lines: [], invoice: {
      id: 'invoice', number: 1, kind: 'one_off', status: 'open', dueOn: '2026-10-25', amountCents: 2500, currency: 'USD', paidAt: null,
    } } } });
    const said = '<p role="status">Your payment arrived and the gym is checking it. You don&#39;t need to pay again.</p>';
    expect(page(true)).toContain(said); expect(page(true)).not.toContain('data-checkout');
    expect(page(false)).not.toContain(said); expect(page(false)).toContain('data-checkout');
    // The script says it too, when the payment is found only after the page was opened.
    expect(page(false)).toContain('data-message="checkoutReview"');
  });
  it.each(['paid', 'processing'] as const)('makes completion primary when a %s invoice offers no payment', status => {
    const page = linkPage({ now, timezone: 'UTC', t, data: { purpose: 'pay_invoice', invoice: { lines: [], invoice: {
      id: 'invoice', number: 1, kind: 'one_off', status, dueOn: '2026-10-25', amountCents: 2500, currency: 'USD', paidAt: null,
    } } } });
    expect(page).not.toContain('data-checkout');
    expect(page.includes('Your bank payment is processing.')).toBe(status === 'processing');
    expect(page).toMatch(/class="[^"]*bg-primary[^"]*" data-complete/);
  });
  it.each([['Example Bank', 'Example Bank account ending 6789'], [null, 'Bank account ending 6789']] as const)('labels a bank account with bank name %s', (bankName, label) => {
    const page = linkPage({ now, timezone: 'UTC', t, data: { purpose: 'update_card', paymentMethods: [{ id: 'method',
      type: 'acss_debit', bankName, last4: '6789', brand: null, expiryMonth: null, expiryYear: null, isDefault: true }] } });
    expect(page).toContain(label);
  });
  it('offers to keep a saved default card on onboarding, primary once every waiver is signed', () => {
    const template = { id: 'one', name: 'Terms', kind: 'waiver' as const, version: 1, body: 'Terms', retiredAt: null, createdAt: now.toISOString() };
    const member = { id: 'member', firstName: 'Alex', lastName: 'Example', dateOfBirth: '2000-01-01', revision: 1 };
    const paymentMethods = [{ id: 'method', type: 'card' as const, bankName: null, last4: '4242', brand: 'visa', expiryMonth: 12, expiryYear: 2030, isDefault: true }];
    const page = (signed: boolean, keepCard: { type: string; bankName: null; last4: string } | null) => linkPage({ now, timezone: 'UTC', t, keepCard,
      data: { purpose: 'onboarding', paymentMethods, members: [member], templates: [template],
        signatures: signed ? [{ id: 'signature', memberId: 'member', templateId: 'one', signedAt: now.toISOString() } as never] : [] } });
    const unsigned = page(false, { type: 'card', bankName: null, last4: '4242' });
    expect(unsigned).toContain('Keep this card'); expect(unsigned).toContain('Use a different card');
    expect(unsigned).toContain('Keep the saved payment method for future gym payments');
    expect(unsigned).not.toContain('Add or update card securely');
    expect(unsigned).toMatch(/data-keep-card[^>]*>[\s\S]*Card ending in 4242/);
    expect(unsigned).toMatch(/class="[^"]*bg-background[^"]*" data-keep-card/);
    expect(unsigned).toMatch(/class="[^"]*bg-background[^"]*" data-checkout/);
    const signed = page(true, { type: 'card', bankName: null, last4: '4242' });
    expect(signed).toMatch(/class="[^"]*bg-primary[^"]*" data-keep-card/);
    const controls = [...signed.split('</main>')[0]!.matchAll(/<(?:a|button)\b[^>]*\bclass="([^"]*)"/g)];
    expect(controls.filter(([, classes]) => classes?.split(' ').includes('bg-primary'))).toHaveLength(1);
    // Without a usable default, the page is as before.
    for (const without of [page(true, null), linkPage({ now, timezone: 'UTC', t, data: { purpose: 'onboarding', paymentMethods, members: [member],
      templates: [template], signatures: [] } })]) {
      expect(without).not.toContain('data-keep-card'); expect(without).not.toContain('Use a different card');
      expect(without).toContain('Add or update card securely');
      expect(without).toContain('Enter your card on Stripe');
    }
    // Only an onboarding page offers it.
    expect(linkPage({ now, timezone: 'UTC', t, keepCard: { type: 'card', bankName: null, last4: '4242' },
      data: { purpose: 'update_card', paymentMethods } })).not.toContain('data-keep-card');
  });
  it('gives onboarding one primary action when login, card and several signatures are offered', () => {
    const page = linkPage({ now, timezone: 'UTC', t, portalClaim: { password: true }, data: { purpose: 'onboarding', paymentMethods: [], signatures: [],
      members: [{ id: 'member', firstName: 'Alex', lastName: 'Example', dateOfBirth: '2000-01-01', revision: 1 }],
      templates: ['one', 'two'].map(id => ({ id, name: 'Terms', kind: 'waiver', version: 1, body: 'Terms', retiredAt: null, createdAt: now.toISOString() })) } });
    const controls = [...page.split('</main>')[0]!.matchAll(/<(?:a|button)\b[^>]*\bclass="([^"]*)"/g)];
    expect(controls.filter(([, classes]) => classes?.split(' ').includes('bg-primary'))).toHaveLength(1);
    expect(page).toMatch(/class="[^"]*bg-background[^"]*" data-clear-signature/);
    // Optional portal access is never the primary: with no saved card, adding one is.
    expect(page).toMatch(/class="[^"]*bg-background[^"]*">Create portal access</);
    expect(page).toMatch(/class="[^"]*bg-primary[^"]*" data-checkout/);
  });
  it('keeps the gym name on the confirmation the page script swaps in', () => {
    const page = linkPage({ now, timezone: 'UTC', t, gymName: 'North <Gym>', data: { purpose: 'update_card', paymentMethods: [] } });
    const template = page.slice(page.indexOf('<template id="completed-message">'));
    expect(template).toMatch(/^<template id="completed-message"><header[^>]*>.*North &lt;Gym&gt;.*<\/header><section/);
  });
  it.each(['alreadyDone', 'unavailable', 'replaced', 'cleared'] as const)('keeps gym branding on the %s page', state => {
    const page = linkPage({ now, timezone: 'UTC', t, state, gymName: 'North <Gym>', logoKey: 'gym/website/logo/one.png' });
    expect(page).toContain('North &lt;Gym&gt;'); expect(page).toMatch(/src="\/public\/pages\/logo\/[a-f0-9]+"/);
    expect(page).toContain('<html lang="en" class="theme-system">');
    expect(page).toContain('name="color-scheme" content="light dark"');
    expect(page).toContain('href="/public/pages/theme.css"');
    expect(page).toContain('bg-white object-contain');
    expect(page).not.toContain('gym/website/logo/one.png'); expect(page).toContain('object-contain');
  });
  it('brands active signed-link pages without a logo when none is configured', () => {
    const page = linkPage({ now, timezone: 'UTC', t, gymName: 'North Gym', data: { purpose: 'update_card', paymentMethods: [] } });
    expect(page).toContain('North Gym'); expect(page).not.toContain('<img');
  });
  it('frames only unsigned PDF templates after a signature', () => {
    const member = { id: 'member', firstName: 'Alex', lastName: 'Example', dateOfBirth: '2000-01-01', revision: 1 };
    const template = { name: 'Terms', kind: 'waiver' as const, version: 1, body: '', retiredAt: null, createdAt: now.toISOString(),
      document: { key: 'document.pdf', hash: 'a'.repeat(64), pages: 1, bytes: 100 } };
    const page = linkPage({ now, timezone: 'UTC', t, documentBase: '/l/token/documents/', data: { purpose: 'sign_waiver', member,
      templates: [{ ...template, id: 'signed' }, { ...template, id: 'unsigned' }], signatures: [{ id: 'signature', memberId: member.id,
        templateId: 'signed', snapshot: '{}', snapshotHash: '', signatureImageKey: '', signatureImageHash: '', signedAt: now.toISOString() }] } });
    expect(page.match(/<iframe/g)).toHaveLength(1);
    expect(page).toContain('src="/l/token/documents/unsigned"');
    expect(page).not.toContain('/l/token/documents/signed');
  });
  it.each(['USD', 'KWD'])('shows only the settlement note for a zero %s invoice', currency => {
    const page = linkPage({ now, timezone: 'UTC', t, data: { purpose: 'pay_invoice', invoice: { lines: [], invoice: {
      id: 'invoice', number: 1, kind: 'one_off', status: 'open', dueOn: '2026-10-25', amountCents: 0, currency, paidAt: null,
    } } } });
    expect(page).toContain('No payment is needed');
    expect(page).not.toContain('manual payment');
    expect(page).not.toContain('data-checkout');
  });
  it.each([[32, 'USD'], [1255, 'KWD']] as const)('shows manual payment instead of Checkout for %s %s', (amountCents, currency) => {
    const page = (contact?: { phone: string }) => linkPage({ now, timezone: 'UTC', t, ...(contact ? { contact } : {}), data: { purpose: 'pay_invoice', invoice: { lines: [], invoice: {
      id: 'invoice', number: 1, kind: 'one_off', status: 'open', dueOn: '2026-10-25', amountCents, currency, paidAt: null,
    } } } });
    expect(page({ phone: '+1 604 555 0100' })).toContain('Contact the gym to arrange a manual payment');
    expect(page()).toContain('Ask at the gym to arrange a manual payment');
    expect(page()).not.toContain('data-checkout');
  });
  it('escapes member names and template content and renders guardian consent', () => {
    const page = linkPage({ now, timezone: 'UTC', t, tablet: true, data: { purpose: 'sign_waiver',
      member: { id: 'member', firstName: '<script>alert(1)</script>', lastName: 'Child', dateOfBirth: '2020-01-01', revision: 1 },
      templates: [{ id: 'template', name: 'Terms', kind: 'waiver', version: 1, body: '<img src=x onerror=alert(1)>', retiredAt: null, createdAt: now.toISOString() }], signatures: [] } });
    expect(page).toContain('&lt;script&gt;'); expect(page).not.toContain('<img src=x');
    expect(page).toContain('parent or guardian must sign'); expect(page).not.toContain('value="self"');
    expect(page).toContain('viewport'); expect(page).toContain('/source'); expect(page).toContain('>Version '); expect(page).toContain('min-h-11');
    expect(page).toContain('Finish and clear screen'); expect(page).not.toContain('public/links:');
    expect(page).toContain('data-message="signerRequired">' + messages.signerRequired.replaceAll("'", '&#39;') + '</span>');
  });
  it('passes the page translator to the footer version label', () => {
    const probe = createTranslator({ 'public/links': messages, 'shell/shell': { ...shellMessages, version: 'Probe {version}' } });
    expect(linkPage({ now, timezone: 'UTC', t: probe, state: 'alreadyDone' })).toContain('>Probe ');
  });
  it('used credentials show a friendly message without any resource details or scripts', () => {
    const page = linkPage({ now, timezone: 'UTC', t, state: 'alreadyDone' });
    expect(page).toContain('Already done'); expect(page).not.toContain('data-waiver'); expect(page).not.toContain('/l/client.js');
  });
  it('authenticates the link, gym, session and expiry in the return receipt', () => {
    const receipts = checkoutReceipts(new Uint8Array(32).fill(19));
    const input = { token: 'a'.repeat(43), gymId: '00000000-0000-7000-8000-000000000001', linkId: '00000000-0000-7000-8000-000000000002', sessionId: 'cs_1', expires: now.getTime() + 1000, tablet: true };
    const sealed = receipts.seal(input);
    expect(receipts.open(sealed, now, input)).toEqual(input);
    expect(receipts.open(sealed, new Date(input.expires), input)).toBeNull();
    const [payload, signature] = sealed.split('.');
    const forged = Buffer.from(JSON.stringify({ ...input, sessionId: 'cs_other' })).toString('base64url');
    expect(receipts.open(forged + '.' + signature, now, input)).toBeNull();
    expect(receipts.open(payload + '.invalid', now, input)).toBeNull();
    expect(receipts.open(sealed + '.extra', now, input)).toBeNull();
    expect(checkoutReceipts(new Uint8Array(32).fill(18)).open(sealed, now, input)).toBeNull();
    expect(receipts.open(sealed, now, { ...input, gymId: input.linkId })).toBeNull();
    expect(receipts.open(sealed, now, { ...input, linkId: input.gymId })).toBeNull();
    const parts = sealed.split('.');
    const ciphertext = Buffer.from(parts[2]!, 'base64url'); ciphertext[0] = ciphertext[0]! ^ 1;
    parts[2] = ciphertext.toString('base64url');
    expect(receipts.open(parts.join('.'), now, input)).toBeNull();
    expect(sealed).not.toContain(input.token);
    for (const part of sealed.split('.')) expect(Buffer.from(part, 'base64url').toString()).not.toContain(input.token);
    expect(receipts.seal(input)).not.toBe(sealed);
  });
  it('formats the document language, money and calendar date using the display locale', () => {
    const page = linkPage({ now, timezone: 'America/Vancouver', locale: 'fr-CA', t, data: { purpose: 'pay_invoice',
      invoice: { invoice: { id: 'invoice', number: 1, kind: 'one_off', status: 'open', dueOn: '2026-10-25', amountCents: 12345, currency: 'CAD', paidAt: null }, lines: [] } } });
    expect(page).toContain('lang="fr-CA"');
    expect(page).toContain(new Intl.NumberFormat('fr-CA', { style: 'currency', currency: 'CAD' }).format(123.45));
    // The medium date, as the admin and the portal write it.
    expect(page).toContain('25 oct. 2026'); expect(page).not.toContain('2026-10-25');
  });
  it('shows a zero-decimal gym\'s invoice in whole yen and a three-decimal one with three places', () => {
    const invoice = (currency: string, amountCents: number) => linkPage({ now, timezone: 'Asia/Tokyo', t, data: { purpose: 'pay_invoice',
      invoice: { invoice: { id: 'invoice', number: 1, kind: 'one_off', status: 'open', dueOn: '2026-10-25', amountCents, currency, paidAt: null },
        lines: [{ id: 'line', kind: 'charge', description: 'Mat fee', quantity: 1, amountCents, currency, taxRateMillionths: null, taxInclusive: null }] } } });
    const yen = invoice('JPY', 2500);
    expect(yen).toContain('¥2,500'); expect(yen).not.toContain('¥25.00'); expect(yen).not.toContain('¥25<');
    const dinar = invoice('KWD', 2500).replace(/\u00a0/g, ' ');
    expect(dinar).toContain('KWD 2.500'); expect(dinar).not.toContain('KWD 25.00');
  });
  it('reads assets once, and logs a missing asset once with an explicit unavailable error', async () => {
    const read = vi.fn(async () => 'built asset'), log = vi.fn(), previous = setLogSink(log);
    try {
      const asset = cachedLinkAsset('links.css', read);
      expect(await Promise.all([asset(), asset()])).toEqual(['built asset', 'built asset']);
      expect(read).toHaveBeenCalledTimes(1); expect(log).not.toHaveBeenCalled();
      // The read error quotes a path, a database URL and a secret; none may reach the log line.
      const missing = vi.fn(async (): Promise<string> => { throw new Error('ENOENT: open /srv/SECRETPATH/links.js postgres://app:DBPASSWORD@db.invalid/gym token=rk_test_SECRETKEY'); });
      const broken = cachedLinkAsset('/srv/SECRETPATH/links.js', missing);
      for (let i = 0; i < 2; i++) await expect(broken()).rejects.toMatchObject({ code: 'unavailable' });
      expect(missing).toHaveBeenCalledTimes(1); expect(log).toHaveBeenCalledTimes(1);
      const line = log.mock.calls[0]![0];
      expect(JSON.parse(line)).toMatchObject({ level: 'error', event: 'public.asset_unavailable', asset: 'links.js', error: { name: 'Error' } });
      expect(line).not.toMatch(/SECRETPATH|postgres:|DBPASSWORD|rk_test_SECRETKEY/);
    } finally { setLogSink(previous); }
  });
});
describe("the gym's published contact details on signed links", () => {
  const full = createTranslator(locales.en ?? {});
  const contact = { phone: '+1 (604) 555-0100', email: 'public@example.test' };
  const card = { purpose: 'update_card' as const, paymentMethods: [] };
  const render = (input: Partial<Parameters<typeof linkPage>[0]>) => linkPage({ now, timezone: 'UTC', t: full, gymName: 'North Gym', ...input });
  it.each([['an active link', { data: card }], ['an unavailable link', { state: 'unavailable' as const }],
    ['a replaced link', { state: 'replaced' as const }], ['a done link', { state: 'alreadyDone' as const }]])('shows the phone and email on %s', (_, input) => {
    const page = render({ ...input, contact });
    expect(page).toContain('Contact the gym'); expect(page).toContain('href="tel:+16045550100"'); expect(page).toContain('href="mailto:public@example.test"');
    expect(page).toContain('break-all'); expect(page).toContain('min-h-11');
    expect(render({ ...input, contact: { email: contact.email } })).not.toContain('href="tel:');
  });
  it('words the links that send people to the gym for the details shown, or to ask at the gym without them', () => {
    const cases = [[{ state: 'unavailable' as const }, 'or ask the gym for a new link.', 'or ask at the gym for a new link.'],
      [{ state: 'replaced' as const }, 'contact the gym for help.', 'ask at the gym for help.'],
      [{ data: card }, 'Card setup isn&#39;t available yet. Please contact the gym.', 'Card setup isn&#39;t available yet. Ask at the gym for help.']] as const;
    for (const [input, withContact, without] of cases) {
      const shown = render({ ...input, contact });
      expect(shown).toContain(withContact); expect(shown).not.toContain(without);
      for (const none of [undefined, {}, { phone: null, email: null }]) {
        const page = render({ ...input, ...(none ? { contact: none } : {}) });
        expect(page).toContain(without); expect(page).not.toContain(withContact);
        expect(page).not.toContain('Contact the gym'); expect(page).not.toContain('href="tel:'); expect(page).not.toContain('href="mailto:');
      }
    }
  });
  it('leaves the details off a shared tablet and a cleared tablet page', () => {
    for (const input of [{ data: card, tablet: true }, { state: 'alreadyDone' as const, tablet: true }, { state: 'cleared' as const }])
      expect(render({ ...input, contact })).not.toContain('href="mailto:');
    // With no card in sight, the tablet's messages send people to the desk rather than to details it doesn't show.
    const tablet = render({ data: card, tablet: true, contact });
    expect(tablet).toContain('Card setup isn&#39;t available yet. Ask at the gym for help.'); expect(tablet).not.toContain('Please contact the gym.');
  });
  it.each(['failed', 'limited'] as const)('words the script\'s %s message for the details shown, or to ask at the gym without them', key => {
    const carried = (input: Partial<Parameters<typeof linkPage>[0]>) => new RegExp(`data-message="${key}">([^<]*)<`).exec(render(input))?.[1]?.replaceAll('&#39;', "'");
    expect(carried({ data: card, contact })).toBe(full('public/links:' + key));
    for (const input of [{ data: card }, { data: card, contact: { phone: null, email: null } }, { data: card, tablet: true, contact }]) {
      expect(carried(input)).toBe(full(`public/links:${key}InPerson`));
      expect(carried(input)).toMatch(/ask at the gym/i);
    }
  });
  it('changes nothing a link can do: the same actions with and without the details', () => {
    const actions = (page: string) => page.match(/data-(checkout|complete|waiver|keep-card|portal-claim)\b/g);
    expect(actions(render({ data: card, contact }))).toEqual(actions(render({ data: card })));
  });
});
