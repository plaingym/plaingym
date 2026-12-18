// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import { disclosure, waiverDocumentView } from './page.js';
import type { PublicContact } from './contact.js';
import type { Translator } from '@plaingym/shared';
import type { PublicBranding, PublicPlan, WaiverTemplate } from '@plaingym/shared/contracts';
import { formatMoney } from '../../core/money.js';
import { currentFormattingLocale } from '../../core/context-locale.js';
import type { LanguageChoice } from '../language.page.js';
import { button, secondaryButton, publicLayout, phoneField, checkboxClass, feedbackClass, fieldErrorClass, fieldMessages, inputClass, optionalLabel,
  contactKey } from './page.js';
import { maxJoinMembers } from '@plaingym/shared/contracts';
import type { JoinInvoice } from './join.service.js';

// The shared public stylesheet is built from the classes in every public page file, `page.ts` and `*.page.ts` (`links/styles.build.mjs`).
const panel = 'min-w-0 space-y-4 rounded-xl border border-border bg-card p-4 sm:p-6';
const link = 'inline-flex min-h-11 items-center underline';
type Values = Record<string, string | number>;
const joinText = (t: Translator) => (key: string, values?: Values) => t('public/join:' + key, values);
/** Each plan interval's price strings, plain and with "+ tax", spelled out so the locale key check sees every key. */
const priceKeys = {
  monthly: { plain: 'monthly', plusTax: 'monthlyPlusTax' },
  annual: { plain: 'annual', plusTax: 'annualPlusTax' },
} as const satisfies Record<PublicPlan['interval'], { plain: string; plusTax: string }>;
const signupFeeKeys = { plain: 'signupFee', plusTax: 'signupFeePlusTax' } as const;
/** `privates`: whether the gym has private lessons on, so the footer links `/privates`. `languages`: the switcher's choices. */
export interface JoinPageInput { gym: PublicBranding; t: Translator; privates?: boolean; languages?: readonly LanguageChoice[] | undefined }
function layout(input: JoinPageInput, title: string, content: ReturnType<typeof h>, script = false, refresh = false) {
  return publicLayout({ gym: input.gym, title, t: input.t, ...(refresh ? { noscriptRefreshSeconds: 5 } : {}),
    privates: input.privates, languages: input.languages,
    content: script ? h('div', { class: 'space-y-6' }, content, h('script', { src: '/join/client.js', defer: true })) : content });
}
const money = (cents: number, currency: string) => formatMoney(cents, currency, currentFormattingLocale());
function price(input: JoinPageInput, plan: PublicPlan) {
  const text = joinText(input.t);
  const which = plan.plusTax ? 'plusTax' : 'plain';
  return [h('p', { class: 'font-semibold' }, text(priceKeys[plan.interval][which], { amount: money(plan.amountCents, plan.currency) })),
    plan.trialDays ? h('p', null, text('trialDays', { count: plan.trialDays })) : null,
    plan.signupFeeCents ? h('p', null, text(signupFeeKeys[which], { amount: money(plan.signupFeeCents, plan.currency) })) : null,
    plan.commitmentMonths ? h('p', null, text('commitment', { count: plan.commitmentMonths })) : null];
}
/** Plans a visitor can join online, or where to turn when online joining is off. */
export function joinPlansPage(input: JoinPageInput & { plans: readonly PublicPlan[] }) {
  const text = joinText(input.t);
  const content = input.plans.length ? h('section', { class: 'space-y-4' }, h('p', null, text('plansHelp')),
    h('ul', { class: 'space-y-4' }, ...input.plans.map(plan => h('li', { class: panel }, h('h2', { class: 'text-xl font-semibold' }, plan.name),
      // One button per plan, none of them the page's single primary: choosing is the same weight for each.
      ...price(input, plan), h('a', { href: '/join?plan=' + plan.id, class: secondaryButton }, text('choose', { plan: plan.name }))))))
    : h('section', { class: panel, role: 'status' }, h('p', null, text(contactKey('noPlans', input.gym))), h('a', { href: '/portal', class: link }, text('portal')));
  return layout(input, text('title'), content);
}
/**
 * A typed field, required unless `required` is false (such a label says itself when it is needed).
 * `within` names the person or document the field belongs to, for the page script's summary of wrong fields.
 */
function field(name: string, label: string, type = 'text', required = true, autocomplete = 'off', max = 200, value = '', within = '') {
  return h('label', { for: name, class: 'block space-y-1' }, label,
    h('input', { id: name, name, type, required, autocomplete, maxlength: max, value, 'data-label': within + label, class: inputClass }));
}
function waiver(template: WaiverTemplate, member: number, index: number, t: Translator, values: Readonly<Record<string, string>>, contact: PublicContact = {}) {
  const text = joinText(t), prefix = `waiver-${member}-${index}`;
  const same = values[prefix + '-template'] === template.id && values[prefix + '-version'] === String(template.version);
  const within = text('member', { number: member + 1 }) + ': ' + template.name + ': ';
  return h('fieldset', { class: panel, 'data-waiver': true, 'data-template': template.id, 'data-version': template.version },
    h('legend', { class: 'text-lg font-semibold' }, template.name),
    h('input', { type: 'hidden', name: prefix + '-template', value: template.id }),
    h('input', { type: 'hidden', name: prefix + '-version', value: template.version }),
    h('p', null, text('version', { version: template.version })),
    waiverDocumentView(template, t, undefined, member === 0, contact),
    h('label', { for: prefix + '-kind', class: 'block space-y-1' }, text('signerKind'),
      h('select', { id: prefix + '-kind', name: prefix + '-kind', 'data-label': within + text('signerKind'), class: inputClass }, h('option', { value: 'self' }, text('self')), h('option', { value: 'guardian', selected: same && values[prefix + '-kind'] === 'guardian' }, text('guardian')))),
    field(prefix + '-name', text('signerName'), 'text', true, 'name', 200, same ? values[prefix + '-name'] : '', within),
    field(prefix + '-relationship', text('relationship'), 'text', false, 'off', 100, same ? values[prefix + '-relationship'] : '', within),
    h('p', { id: prefix + '-signature' }, text('signature')), h('p', { id: prefix + '-help' }, text('signatureHelp')),
    h('canvas', { width: 900, height: 300, class: 'block h-40 w-full touch-none rounded-lg border border-border bg-white', 'aria-labelledby': prefix + '-signature', 'aria-describedby': prefix + '-help' }),
    h('button', { type: 'button', class: secondaryButton, 'data-clear-signature': true }, text('clear')),
    h('label', { for: prefix + '-image', class: 'block space-y-1' }, text('signatureFile'), h('input', { id: prefix + '-image', name: prefix + '-image', type: 'file', accept: 'image/png', 'data-label': within + text('signature'), class: inputClass })),
    h('label', { class: 'flex min-h-11 items-center gap-3' }, h('input', { type: 'checkbox', name: prefix + '-consent', required: true, checked: same && values[prefix + '-consent'] === 'on', 'data-label': within + text('consent'), class: checkboxClass }), h('span', null, text('consent'))));
}
/** The household, each person joining and every current document they sign. Works as a native multipart form. */
export function joinFormPage(input: JoinPageInput & { plan: PublicPlan; count: number; templates: readonly WaiverTemplate[]; values?: Readonly<Record<string, string>>; errors?: readonly string[] }) {
  const text = joinText(input.t), plan = input.plan;
  const values = input.values ?? {};
  const counter = h('form', { method: 'get', action: '/join', class: panel },
    h('input', { type: 'hidden', name: 'plan', value: plan.id }),
    h('label', { for: 'members', class: 'block space-y-1' }, text('count'), h('select', { id: 'members', name: 'members', class: inputClass },
      ...Array.from({ length: maxJoinMembers }, (_, i) => h('option', { value: i + 1, selected: i + 1 === input.count }, text('people', { count: i + 1 }))))),
    h('button', { type: 'submit', class: secondaryButton }, text('update')));
  const people = Array.from({ length: input.count }, (_, i) => h('fieldset', { class: panel, 'data-member': i },
    h('legend', { class: 'text-lg font-semibold' }, text('member', { number: i + 1 })),
    ...(['firstName', 'lastName'] as const).map(key => field(`member-${i}-${key}`, text(key), 'text', true, 'off', 200, values[`member-${i}-${key}`], text('member', { number: i + 1 }) + ': ')),
    field(`member-${i}-dateOfBirth`, text('dateOfBirth'), 'date', true, 'off', 10, values[`member-${i}-dateOfBirth`], text('member', { number: i + 1 }) + ': '),
    ...input.templates.map((template, j) => waiver(template, i, j, input.t, values, input.gym))));
  const form = h('form', { method: 'post', action: '/join', enctype: 'multipart/form-data', 'data-join-form': true, 'data-error-class': fieldErrorClass, class: 'space-y-6' },
    h('input', { type: 'hidden', name: 'planId', value: plan.id }), h('input', { type: 'hidden', name: 'members', value: input.count }),
    h('fieldset', { class: panel }, h('legend', { class: 'text-lg font-semibold' }, text('contact')),
      field('contactName', text('contactName'), 'text', true, 'name', 200, values.contactName), field('email', text('email'), 'email', true, 'email', 254, values.email),
      phoneField(input.t, { label: text('phone'), country: input.gym.address?.country,
        ...(values.phoneCountry !== undefined ? { selected: values.phoneCountry } : {}), ...(values.phone !== undefined ? { value: values.phone } : {}) }),
      ...(['smsNoticesConsent', 'smsAnnouncementsConsent'] as const).map(kind => h('label', { class: 'flex min-h-11 items-start gap-3 py-2' },
        h('input', { type: 'checkbox', name: kind, checked: values[kind] === 'on', class: 'mt-1 h-6 w-6 shrink-0' }),
        h('span', null, optionalLabel(input.t, text(kind, { gym: input.gym.name }))))),
      h('p', { class: 'text-sm text-muted-foreground' }, text('smsPhoneRequired'))),
    h('div', { hidden: true, 'aria-hidden': 'true' }, h('label', null, text('honeypot'), h('input', { name: 'honeypot', tabindex: -1, autocomplete: 'off' }))),
    ...people,
    // Checked when the form is sent; the review step shows the discounted amount before payment.
    h('div', { class: panel }, h('label', { for: 'code', class: 'block space-y-1' }, optionalLabel(input.t, text('code')),
      h('input', { id: 'code', name: 'code', type: 'text', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', maxlength: 40,
        value: values.code ?? '', 'aria-describedby': 'code-help', 'data-label': text('code'), class: inputClass })), h('p', { id: 'code-help', class: 'text-sm text-muted-foreground' }, text('codeHelp'))),
    h('p', { id: 'feedback', role: 'status', 'aria-live': 'polite', class: feedbackClass }),
    h('button', { type: 'submit', class: button }, plan.signupFeeCents === 0 && (plan.trialDays > 0 || plan.amountCents === 0)
      ? text(plan.amountCents > 0 ? 'submitCard' : 'submitFree') : text('submit')),
    ...['failed', 'conflict', 'signatureRequired', 'busy', 'unavailable', 'tooLarge', 'retry', 'limited', 'intakeLimited', 'codeRefused', 'smsPhoneRequired'].map(key => h('span', { hidden: true, 'data-message': key },
      text(['failed', 'unavailable', 'limited', 'intakeLimited'].includes(key) ? contactKey(key, input.gym) : key))),
    h('span', { hidden: true, 'data-message': 'signerRefused' }, input.t('public/pages:signerRefused')),
    ...fieldMessages(input.t));
  // What is due stays in sight; how the form works waits behind a disclosure.
  const summary = h('section', { class: panel }, ...price(input, plan),
    h('p', { class: 'text-sm text-muted-foreground' }, text(plan.amountCents === 0 ? 'dueTodayFree' : plan.trialDays > 0 ? 'dueTodayTrial' : 'dueToday')),
    disclosure(text('formHelpSummary'), h('p', null, text('formHelp'))));
  const feedback = input.errors?.length ? h('section', { role: 'alert', tabindex: -1, autofocus: true, class: panel }, h('p', null, text('checkDetails')),
    h('ul', { class: 'list-disc space-y-2 pl-5' }, ...input.errors.map(message => h('li', null, message))), h('p', null, text('selectSignaturesAgain'))) : null;
  return layout(input, text('formTitle', { plan: plan.name }), h('div', { class: 'space-y-6' }, feedback, summary, counter, form), true);
}
export type JoinPageState = 'continue' | 'confirming' | 'welcomeEmail' | 'resent' | 'welcomePassword'
  | 'cancelled' | 'closed' | 'ended' | 'missing' | 'unavailable' | 'failed' | 'admittedFailed' | 'admittedUnavailable' | 'limited' | 'retry' | 'tooLarge' | 'manual' | 'card' | 'confirmingCard' | 'cancelledCard' | 'codeRefused';
/** The first invoice's lines and total, as the review step shows them. */
function invoiceSummary(input: JoinPageInput, invoice: JoinInvoice) {
  const text = joinText(input.t);
  return h('div', { class: 'space-y-2', 'data-join-invoice': true }, h('h2', { class: 'text-lg font-semibold' }, text('invoiceTitle')),
    h('ul', { class: 'space-y-1' }, ...invoice.lines.map(line => h('li', { class: 'flex flex-wrap justify-between gap-x-4' },
      h('span', { class: 'min-w-0 break-words' }, line.description), h('span', { class: 'ml-auto whitespace-nowrap' }, money(line.amountCents, invoice.currency))))),
    h('p', { class: 'font-semibold' }, text('invoiceTotal', { amount: money(invoice.amountCents, invoice.currency) })));
}
/** Every step after the form. None of these pages grants anything; actions post back to fixed join routes.
 * In a demo sandbox, `testCardHint` names the test card on the steps that lead to payment. */
export function joinStatusPage(input: JoinPageInput & { state: JoinPageState; processing?: boolean; testCardHint?: string | undefined; invoice?: JoinInvoice | null }) {
  const text = joinText(input.t), state = input.state;
  const action = (path: string, label: string) => h('form', { method: 'post', action: path }, h('button', { type: 'submit', class: button }, text(label)));
  const start = h('a', { href: '/join', class: link }, text('startOver'));
  const actions = (...items: ReturnType<typeof h>[]) => h('div', { class: 'flex flex-wrap items-center gap-3', 'data-join-actions': true }, ...items);
  // The script polls /join/return and replaces this page once it settles; without it the noscript refresh in the head and this link keep working.
  const progress = h('div', { class: 'flex items-center gap-3', 'data-join-progress': true },
    h('span', { 'aria-hidden': 'true', class: 'inline-block size-6 shrink-0 animate-spin rounded-full border-4 border-border border-t-foreground motion-reduce:animate-none' }),
    h('span', null, text(state === 'confirmingCard' ? 'confirmingCardProgress' : 'confirmingProgress')));
  const stalled = h('p', { hidden: true, 'data-join-stalled': true }, text(contactKey('confirmingStalled', input.gym)));
  // A message that sends the visitor to the gym.
  const ask = (key: string) => contactKey(key, input.gym);
  const [title, body, ...next] = {
    continue: ['continueTitle', 'continueBody', h('a', { href: '/join/checkout', class: button }, text('pay'))],
    card: ['submitCard', 'cardBody', h('a', { href: '/join/checkout', class: button }, text('saveCard'))],
    confirming: ['confirmingTitle', 'confirmingBody', progress, stalled, h('a', { href: '/join/return', class: link }, text('checkAgain'))],
    confirmingCard: ['confirmingCardTitle', 'confirmingCardBody', progress, stalled, h('a', { href: '/join/return', class: link }, text('checkAgain'))],
    manual: ['manualTitle', ask('manualBody'), h('a', { href: '/join/return', class: link }, text('checkAgain'))],
    welcomeEmail: ['welcomeTitle', ask('welcomeEmail'), action('/join/sign-in', 'resend')],
    resent: ['welcomeTitle', 'resent', action('/join/sign-in', 'resend')],
    // Password mode: no account and no password until staff confirm the person and issue a printed invitation.
    welcomePassword: ['welcomeTitle', 'welcomePassword', h('a', { href: '/portal', class: link }, text('portal'))],
    cancelled: ['cancelledTitle', 'cancelledBody', actions(h('a', { href: '/join/checkout', class: button }, text('pay')), start)],
    cancelledCard: ['cancelledCardTitle', 'cancelledCardBody', actions(h('a', { href: '/join/checkout', class: button }, text('saveCard')), start)],
    closed: ['closedTitle', ask('closedBody'), h('a', { href: '/portal', class: link }, text('portal'))],
    ended: ['endedTitle', ask('endedBody'), h('a', { href: '/portal', class: link }, text('portal'))],
    missing: ['missingTitle', ask('missingBody'), start],
    unavailable: ['title', ask('unavailable'), start],
    failed: ['title', ask('failed'), start],
    admittedFailed: ['title', ask('admittedFailed')],
    admittedUnavailable: ['title', ask('admittedUnavailable')],
    limited: ['title', ask('intakeLimited'), start],
    retry: ['title', 'retry', start],
    // The page has no form to clear the code in: the visitor starts again.
    codeRefused: ['title', 'codeRefusedPage', start],
    tooLarge: ['title', 'tooLarge', h('a', { href: '/join', class: link }, text('startOver'))],
  }[state] as [string, string, ...ReturnType<typeof h>[]];
  const waiting = state === 'confirming' || state === 'confirmingCard';
  const testCard = input.testCardHint && ['continue', 'cancelled', 'card', 'cancelledCard'].includes(state)
    ? h('p', { class: 'rounded-lg border border-border bg-muted p-3', 'data-demo-test-card': true }, input.testCardHint) : null;
  return layout(input, text(title), h('section', { class: panel, role: 'status', ...(waiting ? { 'aria-live': 'polite', 'data-join-confirming': true } : {}) },
    h('p', null, text(body)), input.processing ? h('p', null, text('bankProcessing')) : null,
    input.invoice ? invoiceSummary(input, input.invoice) : null, testCard, ...next), waiting, waiting);
}
