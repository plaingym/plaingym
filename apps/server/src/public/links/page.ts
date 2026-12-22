// SPDX-License-Identifier: AGPL-3.0-only
import { jsx } from 'hono/jsx';
import type { Translator } from '@plaingym/shared';
import type { PortalSignedLinkData, PublicBranding, WaiverTemplate } from '@plaingym/shared/contracts';
import { zonedInstant } from '@plaingym/shared/time';
import { cardChargeIssue } from '@plaingym/shared/money';
import { needsGuardian } from '../../areas/waivers/snapshot.js';
import { formatMoney } from '../../core/money.js';
import { buildLabel, buildLabelItem } from '../../areas/health/build-label.js';
import { button, contactBlock, contactKey, gymLogo, secondaryButton, waiverDocumentView } from '../pages/page.js';
import type { PublicContact } from '../pages/contact.js';
import { signerRefusals } from '../pages/browser.js';
import { currentFormattingLocale, currentLanguage, withLocale } from '../../core/context-locale.js';

const input = 'block min-h-11 w-full rounded-md border border-border bg-background px-3 py-2 text-base';
const panel = 'space-y-4 rounded-xl border border-border bg-card p-4 sm:p-6';
const h = jsx;
export interface PageInput {
  gymName?: string;
  logoKey?: string | null;
  /** The light or dark look the gym's brand colors set; unset follows the device. */
  scheme?: PublicBranding['scheme'];
  /** The phone number and email address the gym published for visitors, shown under the page's content. */
  contact?: PublicContact;
  documentBase?: string;
  portalClaim?: { password: boolean } | undefined;
  data?: PortalSignedLinkData;
  /** `paid`: a payer back from the Checkout session that paid this link. */
  state?: 'alreadyDone' | 'unavailable' | 'replaced' | 'cleared' | 'paid';
  processing?: boolean;
  /** An onboarding link's saved default method it may keep instead of card setup, masked. */
  keepCard?: { type: string; bankName: string | null; last4: string } | null;
  /** The payer already paid this unpaid invoice online, and the gym is checking the payment: no second one is offered. */
  paymentWaiting?: boolean;
  tablet?: boolean;
  now: Date;
  timezone: string;
  /** What dates and money are formatted in; the request's by default. */
  locale?: string;
  /** The language of the link's reader, when it isn't the request's. */
  language?: string;
  t: Translator;
}
/** Server-rendered Hono JSX; dynamic terms and names are escaped as text. */
export function linkPage(input: PageInput) {
  const { language } = input;
  return language ? withLocale({ language, formattingLocale: input.locale ?? language }, () => linkDocument(input)) : linkDocument(input);
}
function linkDocument({ data, state, portalClaim, keepCard, paymentWaiting = false, processing = false, tablet = false, now, timezone, language, locale: formats, t, documentBase, gymName, logoKey, scheme, contact: published = {} }: PageInput) {
  const locale = formats ?? currentFormattingLocale(), lang = language ?? formats ?? currentLanguage();
  // A shared tablet waits for the next person at the gym, so it shows no contact card and its messages say to ask at the gym.
  const contact: PublicContact = tablet || state === 'cleared' ? {} : published;
  const text = (key: string, values?: Record<string, string | number>) => t('public/links:' + key, values);
  const unsigned = data && (data.purpose === 'onboarding' || data.purpose === 'sign_waiver')
    && (data.purpose === 'onboarding' ? data.members : [data.member]).some(member => data.templates.some(template =>
      !data.signatures.some(signature => signature.memberId === member.id && signature.templateId === template.id)));
  // The pay button shows only for an open, card-payable invoice; otherwise checking completion is what is left to do.
  const payable = data?.purpose === 'pay_invoice' && !paymentWaiting && ['open', 'past_due'].includes(data.invoice.invoice.status) && data.invoice.invoice.amountCents !== 0
    && !cardChargeIssue(data.invoice.invoice.amountCents, data.invoice.invoice.currency);
  const kept = data?.purpose === 'onboarding' ? keepCard ?? null : null;
  // Portal access is optional, so it is never the primary: the card or the next signature is.
  const primaryAction = data?.purpose === 'onboarding'
    ? kept ? unsigned ? 'waiver' : 'keep'
      : !data.paymentMethods.some(method => method.last4) ? 'card' : unsigned ? 'waiver' : 'complete'
    : data?.purpose === 'update_card' ? 'card' : data?.purpose === 'sign_waiver' ? 'waiver' : payable ? 'invoice' : 'complete';
  const methodText = (method: { type: string; bankName: string | null; last4: string }) =>
    method.type === 'us_bank_account' || method.type === 'acss_debit'
      ? text(method.bankName ? 'savedBank' : 'unnamedBank', { bank: method.bankName ?? '', last4: method.last4 })
      : text('savedCard', { last4: method.last4 });
  const announcementText = (key: string, values?: Record<string, string | number>) => t('links/unsubscribe:' + key, values);
  const title = !state && data?.purpose === 'unsubscribe' ? announcementText('title')
    : state === 'paid' ? text('completedTitle') : text(state ?? data?.purpose ?? 'unavailable');
  const money = (value: number, currency: string) => formatMoney(value, currency, locale);
  /** Whose page it is: the gym's logo, when set, and name. */
  const gymHeader = () => gymName ? h('header', { class: 'space-y-2' },
    logoKey ? gymLogo(logoKey, gymName) : null,
    h('p', { class: 'break-words font-semibold' }, gymName)) : null;
  // The medium style, as the admin and the portal write a calendar date.
  const date = (value: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: timezone })
    .format(zonedInstant(value, '12:00', timezone, { gap: 'shift' })!);
  const settling = processing || (data?.purpose === 'pay_invoice' && data.invoice.invoice.status === 'processing');
  // A return from the Checkout that paid shows the same confirmation the page's script shows in place.
  const notice = state === 'paid' ? h('section', { class: panel },
    h('h1', { class: 'text-2xl font-bold' }, title), h('p', null, text('completed_pay_invoice')),
    h('a', { class: button, href: '/portal' }, text('portalSignIn')))
    : state ? h('section', { class: panel }, h('h1', { class: 'text-2xl font-bold' }, title), h('p', null, text(settling ? 'bankProcessing' : state === 'unavailable' || state === 'replaced' ? contactKey(state + 'Body', contact) : state + 'Body'))) : null;
  const card = data && (data.purpose === 'update_card' || data.purpose === 'onboarding')
    ? h('section', { class: panel, 'data-card-panel': true }, h('h2', { class: 'text-xl font-semibold' }, text('card')),
      h('p', null, text(kept ? 'keepCardHelp' : 'cardHelp')),
      data.paymentMethods.length === 0 ? h('p', { 'data-card-status': true }, text('noCard')) : null,
      ...data.paymentMethods.map(method => h('p', { 'data-card-status': true }, !method.last4 ? text('noCard')
        : methodText({ type: method.type, bankName: method.bankName ?? null, last4: method.last4 }))),
      kept ? h('div', { class: 'flex flex-col gap-3 sm:flex-row sm:flex-wrap', 'data-card-actions': true },
        h('button', { type: 'button', class: (primaryAction === 'keep' ? button : secondaryButton) + ' flex-col', 'data-keep-card': true },
          h('span', null, text('keepCard')), h('span', { class: 'text-sm font-normal' }, methodText(kept))),
        h('button', { type: 'button', class: secondaryButton, 'data-checkout': true }, text('differentCard')))
        : h('button', { type: 'button', class: primaryAction === 'card' ? button : secondaryButton, 'data-checkout': true }, text('setupCard'))) : null;
  const invoice = data?.purpose === 'pay_invoice' ? h('section', { class: panel },
    h('h2', { class: 'text-xl font-semibold' }, text('invoice', { number: data.invoice.invoice.number })),
    h('p', null, text('due', { date: date(data.invoice.invoice.dueOn) })),
    h('dl', { class: 'space-y-3' }, ...data.invoice.lines.map(l => h('div', { class: 'flex flex-wrap justify-between gap-2' },
      h('dt', { class: 'min-w-0 break-words' }, l.description), h('dd', null, money(l.amountCents, l.currency))))),
    h('p', { class: 'text-xl font-semibold' }, text('total') + ': ' + money(data.invoice.invoice.amountCents, data.invoice.invoice.currency)),
    paymentWaiting ? h('p', { role: 'status' }, text('checkoutReview'))
      : ['open', 'past_due'].includes(data.invoice.invoice.status)
      ? data.invoice.invoice.amountCents === 0
        ? h('p', { role: 'status' }, text('zeroInvoice'))
        : cardChargeIssue(data.invoice.invoice.amountCents, data.invoice.invoice.currency)
        ? h('p', { role: 'status' }, text(contactKey('manualPayment', contact)))
        : h('button', { type: 'button', class: button, 'data-checkout': true }, text('pay'))
      : h('p', null, text(settling ? 'bankProcessing' : ['paid', 'partially_refunded', 'refunded'].includes(data.invoice.invoice.status) ? 'alreadyDoneBody' : 'paymentPending'))) : null;
  const previewed = new Set<string>();
  let primarySignature = false;
  function form(member: { id: string; firstName: string; lastName: string; dateOfBirth: string | null }, template: WaiverTemplate) {
    if (!data || !('signatures' in data)) return null;
    const id = member.id + '-' + template.id;
    const signed = data.signatures.some(s => s.memberId === member.id && s.templateId === template.id);
    const guardian = needsGuardian(member.dateOfBirth, now, timezone);
    const preview = !signed && !previewed.has(template.id);
    const signClass = primaryAction === 'waiver' && !primarySignature ? button : secondaryButton;
    if (!signed) primarySignature = true;
    if (!signed) previewed.add(template.id);
    return h('section', { class: panel }, h('h3', { class: 'text-lg font-semibold' }, template.name),
      h('p', null, text('member', { name: member.firstName + ' ' + member.lastName })),
      h('p', { class: 'text-sm text-muted-foreground' }, text('version', { version: template.version })),
      // A shared tablet's frame carries the mark, so a refused document also says to ask at the gym.
      signed ? null : waiverDocumentView(template, t, documentBase ? documentBase + template.id + (tablet ? '?tablet=1' : '') : undefined, preview, contact),
      signed ? h('p', { class: 'font-semibold' }, text('signed')) : h('form', { 'data-waiver': true, 'data-member': member.id, 'data-template': template.id, 'data-version': template.version, class: 'space-y-4' },
        guardian ? h('p', null, text('guardian')) : null,
        h('label', { for: id + '-kind', class: 'block space-y-1' }, text('signerKind'),
          h('select', { id: id + '-kind', name: 'kind', class: input }, !guardian ? h('option', { value: 'self' }, text('self')) : null,
            h('option', { value: 'guardian' }, text('guardianOption')))),
        h('label', { for: id + '-name', class: 'block space-y-1' }, text('signerName'), h('input', { id: id + '-name', name: 'name', required: true, maxlength: 200, autocomplete: 'off', class: input })),
        h('label', { for: id + '-relationship', class: 'block space-y-1', 'data-relationship': true, hidden: !guardian }, text('relationship'),
          h('input', { id: id + '-relationship', name: 'relationship', required: guardian, maxlength: 100, autocomplete: 'off', class: input })),
        h('p', { id: id + '-signature', class: 'font-semibold' }, text('signature')),
        h('p', { id: id + '-help', class: 'text-sm text-muted-foreground' }, text('signatureHelp')),
        h('canvas', { width: 900, height: 300, class: 'block h-40 w-full touch-none rounded-lg border border-border bg-white', 'aria-labelledby': id + '-signature', 'aria-describedby': id + '-help' }),
        h('button', { type: 'button', class: secondaryButton, 'data-clear-signature': true }, text('clearSignature')),
        h('label', { for: id + '-file', class: 'block space-y-1' }, text('signatureFile'), h('input', { id: id + '-file', name: 'image', type: 'file', accept: 'image/png', class: input })),
        h('label', { class: 'flex min-h-11 items-center gap-3' }, h('input', { name: 'consent', type: 'checkbox', required: true, class: 'h-6 w-6 shrink-0' }), h('span', null, text('consent'))),
        h('button', { type: 'submit', class: signClass }, text('sign'))));
  }
  const waiverData = data && (data.purpose === 'sign_waiver' || data.purpose === 'onboarding') ? data : null;
  const waivers = waiverData ? h('section', { class: 'space-y-4' }, h('h2', { class: 'text-xl font-semibold' }, text('waivers')),
    waiverData.templates.length === 0 ? h('p', null, text('noWaivers')) : null,
    ...(waiverData.purpose === 'sign_waiver' ? [waiverData.member] : waiverData.members).flatMap(m => waiverData.templates.map(template => form(m, template)))) : null;
  const unsubscribe = data?.purpose === 'unsubscribe' ? h('section', { class: panel },
    h('p', { class: 'break-words', 'data-announcement-status': true }, announcementText(data.optedOut ? 'unsubscribed' : 'subscribed', { name: data.member.firstName + ' ' + data.member.lastName })),
    h('p', null, announcementText('help')),
    h('button', { type: 'button', class: button, 'data-announcement-opt-out': String(!data.optedOut) }, announcementText(data.optedOut ? 'resubscribe' : 'unsubscribe'))) : null;
  return '<!doctype html>' + h('html', { lang, class: scheme ?? 'theme-system' },
    h('head', null, h('meta', { charset: 'utf-8' }), h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
      h('meta', { name: 'color-scheme', content: scheme ?? 'light dark' }),
      h('meta', { name: 'robots', content: 'noindex, nofollow' }), h('title', null, gymName ? title + ' · ' + gymName : title), h('link', { rel: 'stylesheet', href: '/l/styles.css' }),
      h('link', { rel: 'stylesheet', href: '/public/pages/theme.css' }),
      data || (tablet && state === 'alreadyDone') ? h('script', { src: '/l/client.js', defer: true }) : null),
    h('body', { class: 'm-0 bg-background text-foreground', 'data-state': state ?? '', 'data-purpose': data?.purpose ?? '', 'data-tablet': String(tablet) },
      h('main', { class: 'mx-auto w-full max-w-2xl space-y-6 px-4 py-6 sm:px-6 sm:py-10' },
        gymHeader(),
        tablet ? h('aside', { class: panel }, h('p', { class: 'font-semibold' }, text('tablet')), h('p', null, text('tabletHelp')),
          h('a', { class: secondaryButton, href: '/l/cleared', 'data-exit': true }, text('clear'))) : null,
        notice ?? h('header', { class: 'space-y-2' }, h('h1', { class: 'text-2xl font-bold sm:text-3xl' }, title),
          data?.purpose === 'unsubscribe' ? null : h('p', null, text('welcome'))),
        h('p', { id: 'feedback', role: 'status', 'aria-live': 'polite', class: 'break-words' }),
        data?.purpose === 'onboarding' && portalClaim ? h('section', { class: panel },
          h('h2', { class: 'text-xl font-semibold' }, text('portalTitle')),
          h('p', null, text('portalHelp')),
          h('form', { 'data-portal-claim': true, class: 'space-y-4' },
            h('label', { for: 'portal-email', class: 'block space-y-1' }, text('portalEmail'), h('input', { id: 'portal-email', name: 'email', type: 'email', required: true, maxlength: 254, autocomplete: 'username', class: input })),
            portalClaim.password ? h('label', { for: 'portal-password', class: 'block space-y-1' }, text('portalPassword'), h('input', { id: 'portal-password', name: 'password', type: 'password', required: true, minlength: 12, maxlength: 128, autocomplete: 'new-password', class: input })) : null,
            h('button', { type: 'submit', class: secondaryButton }, text('portalClaim')))) : null,
        invoice, card, waivers, unsubscribe,
        // Every page but a shared tablet's shows how to reach the gym.
        contactBlock(contact, t),
        data && data.purpose !== 'sign_waiver' && data.purpose !== 'unsubscribe' ? h('button', { type: 'button', class: primaryAction === 'complete' ? button : secondaryButton, 'data-complete': true }, text('checkCompletion')) : null,
        data ? h('noscript', null, text('javascript')) : null,
        h('footer', { class: 'flex flex-wrap gap-x-4' }, h('a', { href: '/source', rel: 'noreferrer', class: 'inline-flex min-h-11 items-center underline' }, text('source')), buildLabelItem(undefined, buildLabel(undefined, undefined, t), { visibleName: true }))),
      // The script swaps the page's content for this, so it keeps whose page it is.
      data?.purpose !== 'unsubscribe' ? h('template', { id: 'completed-message' }, gymHeader(), h('section', { class: panel, tabindex: -1 },
        h('h1', { class: 'text-2xl font-bold' }, text('completedTitle')),
        h('p', null, text(settling ? 'bankProcessing' : 'completed_' + (data?.purpose ?? 'onboarding'))),
        h('a', { class: button, href: '/portal' }, text('portalSignIn')))) : null,
      ...['failed', 'conflict', ...(data?.purpose === 'pay_invoice' ? ['checkoutReview'] : []), 'retry', 'limited', 'customerMissing', 'busy', 'confirming', 'signatureRequired', 'signerRequired', 'signerRefused', 'guardianRequired', 'incomplete', ...(kept ? ['keepUnsigned', 'keepGone'] : []), 'done', 'doneBody', 'portalReady', 'portalEmailSent'].map(key => h('span', { hidden: true, 'data-message': key },
        text(['failed', 'limited', 'customerMissing'].includes(key) ? contactKey(key, contact) : key))),
      // How the server words each refused signer, so the script can tell those refusals from any other.
      ...(waiverData ? Object.entries(signerRefusals).flatMap(([key, texts]) => texts.map(said => h('span', { hidden: true, 'data-refusal': key }, said))) : []))).toString();
}
