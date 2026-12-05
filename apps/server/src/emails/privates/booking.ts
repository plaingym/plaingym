// SPDX-License-Identifier: AGPL-3.0-only
// A private lesson's emails and its invoice line, rendered in the current locale: a caller addressing a person runs them
// with that person's `withLocale(personLocale(...))`.
import { createElement } from 'react';
import type { EmailTemplate } from '../../core/registry.js';
import { createContextTranslator, currentFormattingLocale, currentLanguage } from '../../core/language.js';
import { EmailButton, EmailHeading, EmailText, renderEmail } from '../_shared/index.js';
import messages from '../../../../../locales/en/privates/booking-email.json' with { type: 'json' };

export const templates: readonly EmailTemplate[] = [];

const t = createContextTranslator({ 'privates/booking-email': messages });
const key = (name: string) => 'privates/booking-email:' + name;
/** One stored value per line, so a name can't add lines to a message or its subject. */
const line = (value: string) => value.replace(/[\s\p{Cc}]+/gu, ' ').trim();
/** The lesson's local date and time, in words, in the gym's timezone. */
export function privateLessonTime(startsAt: Date, timezone: string) {
  return new Intl.DateTimeFormat(currentFormattingLocale(), { dateStyle: 'full', timeStyle: 'short', timeZone: timezone }).format(startsAt);
}
/** The invoice line of a private lesson: "<type> with <instructor>, <local date and time>". */
export function privateLessonDescription(input: { type: string; instructor: string; startsAt: Date; timezone: string }) {
  const when = new Intl.DateTimeFormat(currentFormattingLocale(), { dateStyle: 'medium', timeStyle: 'short', timeZone: input.timezone }).format(input.startsAt);
  return t(key('invoiceDescription'), { type: line(input.type), instructor: line(input.instructor), when });
}
const gymName = (name: string) => line(name) || t(key('gym'));

/** `paid` covers Checkout and a settled invoice; `credit` a private lesson credit; `gym` an invoice still open. */
export type PrivateLessonPaymentNote = 'paid' | 'credit' | 'gym';
const paymentKeys = { paid: 'paid', credit: 'paidWithCredit', gym: 'payAtGym' } as const;

/** The booker's confirmation: the lesson, how it is paid, and for a visitor the link to cancel it. */
export function renderPrivateBookingConfirmation(input: {
  gymName: string; type: string; instructor: string; startsAt: Date; timezone: string; payment: PrivateLessonPaymentNote; cancelUrl?: string | undefined;
}) {
  const gym = gymName(input.gymName);
  const values = { type: line(input.type), instructor: line(input.instructor), when: privateLessonTime(input.startsAt, input.timezone) };
  return renderEmail({ gymName: gym, language: currentLanguage(), t, subjectKey: key('confirmedSubject'),
    footerKey: key('confirmedFooter'), footerValues: { gym },
    children: createElement('div', { style: { overflowWrap: 'anywhere' } },
      createElement(EmailHeading, { t, messageKey: key('confirmedSubject') }),
      createElement(EmailText, { t, messageKey: key('confirmedBody'), values }),
      createElement(EmailText, { t, messageKey: key(paymentKeys[input.payment]) }),
      input.cancelUrl ? createElement(EmailText, { t, messageKey: key('cancelHint') }) : null,
      input.cancelUrl ? createElement(EmailButton, { t, messageKey: key('cancelButton'), href: input.cancelUrl }) : null),
  });
}

/** The instructor's notice: the student's first name and the time, nothing else about the student. */
export function renderPrivateInstructorNotice(input: { gymName: string; firstName: string; startsAt: Date; timezone: string }) {
  const gym = gymName(input.gymName);
  const values = { name: line(input.firstName), when: privateLessonTime(input.startsAt, input.timezone) };
  return renderEmail({ gymName: gym, language: currentLanguage(), t, subjectKey: key('instructorSubject'),
    footerKey: key('instructorFooter'), footerValues: { gym },
    children: createElement('div', { style: { overflowWrap: 'anywhere' } },
      createElement(EmailHeading, { t, messageKey: key('instructorSubject') }),
      createElement(EmailText, { t, messageKey: key('instructorBody'), values })),
  });
}

/** The booker's notice that a payment for a released hold was refunded in full. */
export function renderPrivateLateRefund(input: { gymName: string; type: string; instructor: string; startsAt: Date; timezone: string }) {
  const gym = gymName(input.gymName);
  const values = { type: line(input.type), instructor: line(input.instructor), when: privateLessonTime(input.startsAt, input.timezone) };
  return renderEmail({ gymName: gym, language: currentLanguage(), t, subjectKey: key('lateRefundSubject'),
    footerKey: key('lateRefundFooter'), footerValues: { gym },
    children: createElement('div', { style: { overflowWrap: 'anywhere' } },
      createElement(EmailHeading, { t, messageKey: key('lateRefundSubject') }),
      createElement(EmailText, { t, messageKey: key('lateRefundBody') }),
      createElement(EmailText, { t, messageKey: key('lateRefundDetail'), values })),
  });
}
