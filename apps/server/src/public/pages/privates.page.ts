// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import type { Translator } from '@plaingym/shared';
import type { PrivateCancelOutcome, PublicBranding, PublicPrivateOptions, WaiverTemplate } from '@plaingym/shared/contracts';
import { readableZone } from '@plaingym/shared/time';
import { currentFormattingLocale } from '../../core/context-locale.js';
import type { LanguageChoice } from '../language.page.js';
import { button, contactKey, disclosure, feedbackClass, fieldErrorClass, fieldMessages, inputClass, panel, phoneField, publicLayout, secondaryButton, waiverForm } from './page.js';
import type { PublicPrivateView } from './privates.js';

/**
 * Classes the page script gives the open times it draws. They are written here, in a page file the public stylesheet
 * scans, so they compile.
 */
export const timeClasses = {
  group: 'min-w-0 space-y-2 border-t border-border pt-3',
  heading: 'font-semibold',
  choice: 'flex min-h-11 items-center gap-3 rounded-lg border border-border px-3 py-2 has-[:checked]:border-primary',
  radio: 'h-6 w-6 shrink-0',
  label: 'min-w-0 break-words',
} as const;

interface PageInput { gym: PublicBranding; t: Translator; languages?: readonly LanguageChoice[] | undefined }
const layout = (input: PageInput, title: string, content: ReturnType<typeof h>, options: { refresh?: boolean } = {}) =>
  publicLayout({ gym: input.gym, title, t: input.t, content, languages: input.languages,
    ...(options.refresh ? { noscriptRefreshSeconds: 5 } : {}), privates: true });
const say = (t: Translator) => (key: string, values?: Record<string, string | number>) => t('public/privates:' + key, values);
const linkClass = 'inline-flex min-h-11 items-center underline';
const pageScript = () => h('script', { src: '/privates/client.js', defer: true });

/** The lesson, the instructor and the local date and time of one booking. */
function lesson(view: PublicPrivateView, input: PageInput) {
  const text = say(input.t), b = view.booking;
  const when = new Intl.DateTimeFormat(currentFormattingLocale(), { dateStyle: 'full', timeStyle: 'short', timeZone: view.timezone }).format(new Date(b.startsAt));
  return h('dl', { class: 'grid gap-1 break-words' },
    h('dt', { class: 'font-semibold' }, text('lessonType')), h('dd', null, b.lessonTypeName),
    h('dt', { class: 'font-semibold' }, text('instructor')), h('dd', null, b.instructorDisplayName),
    h('dt', { class: 'font-semibold' }, text('when')), h('dd', null, when));
}

export interface PrivatesPageInput extends PageInput { options: PublicPrivateOptions; templates: WaiverTemplate[] }
/**
 * `/privates`: the lesson types and prices, then a lesson, a day, one open time with one of its free instructors,
 * the contact and student details, the waivers when the gym asks for them, and the payment. The page script loads the
 * open times and books; without it the page says so.
 */
export function privatesPage(input: PrivatesPageInput) {
  const text = say(input.t), { options } = input, title = text('title');
  if (options.state === 'members_only')
    return layout(input, title, h('section', { class: panel, role: 'status' }, h('p', null, text('membersOnly')),
      h('a', { href: '/portal', class: button }, text('signIn'))));
  if (options.state === 'unavailable')
    return layout(input, title, h('section', { class: panel, role: 'status' }, h('p', null, text(contactKey('unavailable', input.gym)))));
  const field = (name: string, label: string, type = 'text', autocomplete = 'off', max = 200) =>
    h('label', { for: name, class: 'block space-y-1' }, label,
      h('input', { id: name, name, type, required: true, autocomplete, maxlength: max, 'data-label': label, class: inputClass }));
  const pages = (key: string) => input.t('public/pages:' + key);
  const pays = options.pay;
  const payment = pays.length > 1
    ? h('fieldset', { class: 'space-y-2' }, h('legend', { class: 'font-semibold' }, text('pay')),
      ...pays.map((pay, i) => h('label', { class: timeClasses.choice },
        h('input', { type: 'radio', name: 'pay', value: pay, checked: i === 0, class: timeClasses.radio }),
        h('span', null, text(pay === 'online' ? 'payOnline' : 'payGym')))))
    : h('div', { class: 'space-y-1' }, h('input', { type: 'hidden', name: 'pay', value: pays[0] ?? 'gym' }),
      h('p', { class: 'font-semibold' }, text(pays[0] === 'online' ? 'payOnlineOnly' : 'payGym')));
  // Each open time shows its instructor's price, so the full list waits behind a disclosure: the form starts on the first screen.
  const prices = disclosure(text('lessons'),
    ...options.lessonTypes.map(type => h('div', { class: 'min-w-0 space-y-1' },
      // An h2: the disclosure's summary isn't a heading, so these sit directly under the page's h1.
      h('h2', { class: 'break-words font-semibold' }, text('typeTitle', { name: type.name, count: type.durationMinutes })),
      type.description ? h('p', { class: 'whitespace-pre-wrap break-words' }, type.description) : null,
      h('ul', { class: 'space-y-1' }, ...type.instructors.map(instructor =>
        h('li', { class: 'break-words' }, text('instructorPrice', { instructor: instructor.displayName, price: instructor.price })))))));
  // Booking needs the page script; without it the form has no Book button and the page says so. The button is also
  // disabled until the script runs, so pressing Enter in a field never submits the form natively.
  const form = h('form', { method: 'post', action: '/privates', class: panel, 'data-privates-form': true, 'data-timezone': readableZone(options.timezone),
    'data-locale': currentFormattingLocale(), 'data-error-class': fieldErrorClass },
    h('noscript', null, h('p', { class: 'font-semibold' }, text(contactKey('noscript', input.gym)))),
    h('label', { for: 'lessonType', class: 'block space-y-1' }, text('lessonType'),
      h('select', { id: 'lessonType', name: 'lessonTypeId', required: true, 'data-label': text('lessonType'), class: inputClass },
        ...options.lessonTypes.map(type => h('option', { value: type.id }, text('typeTitle', { name: type.name, count: type.durationMinutes }))))),
    h('label', { for: 'date', class: 'block space-y-1' }, text('date'),
      h('input', { id: 'date', name: 'date', type: 'date', required: true, min: options.from, max: options.to, value: options.from, 'data-label': text('date'), class: inputClass })),
    h('fieldset', { class: 'min-w-0 space-y-2', 'aria-describedby': 'times-help', 'data-label': text('times') },
      h('legend', { class: 'font-semibold' }, text('times')),
      h('p', { id: 'times-help' }, text('timesHelp')),
      h('div', { id: 'times', class: 'space-y-3', 'aria-live': 'polite' }, h('p', null, text('chooseDate')))),
    h('h2', { class: 'text-xl font-semibold' }, text('contact')),
    field('contactName', text('contactName'), 'text', 'name'), field('email', text('email'), 'email', 'email', 254),
    phoneField(input.t, { label: pages('phone'), country: input.gym.address?.country }),
    h('h2', { class: 'text-xl font-semibold' }, text('student')),
    h('p', null, text('studentHelp')),
    field('firstName', text('firstName'), 'text', 'given-name'), field('lastName', text('lastName'), 'text', 'family-name'),
    field('dateOfBirth', text('dateOfBirth'), 'date', 'bday'),
    h('div', { hidden: true, 'aria-hidden': 'true' }, h('label', null, pages('honeypot'), h('input', { name: 'website', tabindex: -1, autocomplete: 'off' }))),
    ...(input.templates.length ? [h('h2', { class: 'text-xl font-semibold' }, text('waivers')), h('p', null, text('waiversHelp'))] : []),
    ...input.templates.map((template, i) => waiverForm(template, i, input.t, undefined, input.gym)),
    payment,
    h('p', { id: 'feedback', role: 'status', 'aria-live': 'polite', class: feedbackClass }),
    h('button', { type: 'submit', class: button, hidden: true, disabled: true, 'data-privates-submit': true }, text('submit')),
    ...['busy', 'failed', 'timeTaken', 'timeUnavailable', 'membersOnly', 'waiversRequired', 'paymentMode', 'checkoutUnavailable', 'limited',
      'intakeLimited', 'retry', 'conflict', 'signatureRequired', 'signerRefused', 'guardianRequired', 'chooseDate', 'chooseTime', 'loadingTimes',
      'noTimes', 'timesFailed']
      .map(key => h('span', { hidden: true, 'data-message': key },
        ['conflict', 'signatureRequired', 'signerRefused', 'guardianRequired'].includes(key) ? pages(key)
          : text(key === 'intakeLimited' ? contactKey(key, input.gym) : key))),
    ...fieldMessages(input.t));
  return layout(input, title, h('div', { class: 'space-y-6' }, h('p', null, text('intro')), prices, form, pageScript()));
}

/** What the return, released and cancel pages show. */
export type PrivatesStatusState = 'confirming' | 'confirmed' | 'held' | 'processing' | 'released' | 'cancelled' | 'missing'
  | 'cancelOffer' | 'cancelContact' | 'cancelDone' | 'cancelHeld' | 'linkMissing';
export interface PrivatesStatusInput extends PageInput {
  state: PrivatesStatusState;
  view?: PublicPrivateView | undefined;
  outcome?: PrivateCancelOutcome | undefined;
  /** The cancel form's own path (`/privates/cancel/<token>`). */
  action?: string | undefined;
}
/** The return page while waiting for the payment, the lesson once booked, the released page and the signed cancel link's page. */
export function privatesStatusPage(input: PrivatesStatusInput) {
  const text = say(input.t), { state, view } = input;
  const again = h('a', { href: '/privates', class: linkClass }, text('bookAnother'));
  const holdEnds = view?.booking.holdExpiresAt
    ? new Intl.DateTimeFormat(currentFormattingLocale(), { timeStyle: 'short', timeZone: view.timezone }).format(new Date(view.booking.holdExpiresAt)) : '';
  const paid = view && (view.booking.payment === 'checkout' || view.invoicePaid);
  // A message that sends the visitor to the gym.
  const ask = (key: string) => text(contactKey(key, input.gym));
  const parts: Record<PrivatesStatusState, [string, ...(ReturnType<typeof h> | string | null)[]]> = {
    confirming: ['confirmingTitle', text('confirmingBody'),
      h('p', { hidden: true, 'data-privates-stalled': true }, text('confirmingStalled')),
      h('a', { href: '/privates/return', class: linkClass }, text('checkAgain'))],
    confirmed: ['confirmedTitle', view ? lesson(view, input) : null, h('p', { class: 'font-semibold' }, text(paid ? 'paid' : 'payGym')),
      ask('cancelHelp')],
    held: ['heldTitle', view ? lesson(view, input) : null, text('heldBody', { time: holdEnds }),
      h('form', { method: 'post', action: '/privates/release' }, h('button', { type: 'submit', class: secondaryButton }, text('release'))), again],
    processing: ['processingTitle', text('processingBody'), h('a', { href: '/privates/return', class: linkClass }, text('checkAgain'))],
    released: ['releasedTitle', text('releasedBody'), again],
    cancelled: ['cancelledTitle', view ? lesson(view, input) : null, again],
    missing: ['missingTitle', text('missingBody'), again],
    cancelOffer: ['cancelTitle', view ? lesson(view, input) : null, text('cancelOfferBody'),
      h('form', { method: 'post', action: input.action ?? '' }, h('button', { type: 'submit', class: button }, text('cancelSubmit')))],
    cancelContact: ['changeTitle', view ? lesson(view, input) : null, ask('cancelContact')],
    cancelDone: ['cancelDoneTitle', view ? lesson(view, input) : null, text('outcome_' + (input.outcome ?? 'kept'))],
    cancelHeld: ['changeTitle', ask('cancelHeld')],
    linkMissing: ['linkMissingTitle', ask('linkMissingBody')],
  };
  const [title, ...content] = parts[state], waiting = state === 'confirming';
  return layout(input, text(title), h('section', { class: panel, role: 'status', ...(waiting ? { 'aria-live': 'polite', 'data-privates-confirming': true } : {}) },
    ...content.map(part => typeof part === 'string' ? h('p', { class: 'break-words' }, part) : part),
    waiting ? pageScript() : null), { refresh: waiting });
}
