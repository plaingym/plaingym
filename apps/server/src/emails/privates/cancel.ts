// SPDX-License-Identifier: AGPL-3.0-only
// A cancelled private lesson's two emails, rendered in the current locale: the sender runs each in its recipient's.
import { createElement } from 'react';
import type { PrivateCancelEffect, PrivateCancelledByKind } from '@plaingym/shared/contracts';
import type { EmailTemplate } from '../../core/registry.js';
import { createContextTranslator, currentFormattingLocale, currentLanguage } from '../../core/language.js';
import { EmailHeading, EmailText, renderEmail } from '../_shared/index.js';

export const templates: readonly EmailTemplate[] = [];
const t = createContextTranslator();

/**
 * What the cancellation did, as the booker's email says it. Beyond the effect: a credit kept before the cutoff (its pack
 * was refunded) is `kept_credit_used`, and a refund of a cash, check or other manual payment, which the gym hands back
 * itself, is `refunded_in_person` (all of it) or `refunded_partly_in_person` (beside a card or bank-debit refund), and a
 * refund of card or bank payments staff had already partly refunded is `refunded_rest` (only what's left), and a refund
 * with nothing left to hand back (staff had already refunded the whole payment) is `handed_back`, or `refund_under_way`
 * while one of those refunds is still pending. With Stripe disconnected, staff refund a card or bank payment (and any
 * manual one beside it) themselves: `refunded_by_gym`, or `refunded_rest_by_gym` when part was already refunded. A lesson paid only in Stripe test
 * mode is `nothing_taken`. `cancelled` says only that the lesson is cancelled, for a student who can't read the lesson's invoice: no sentence on the payment.
 */
export type PrivateCancelEmailResult = PrivateCancelEffect | 'kept_credit_used' | 'refunded_in_person' | 'refunded_partly_in_person'
  | 'refunded_rest' | 'refunded_by_gym' | 'refunded_rest_by_gym' | 'handed_back' | 'refund_under_way' | 'nothing_taken' | 'cancelled';
const resultKeys: Record<Exclude<PrivateCancelEmailResult, 'cancelled'>, string> = {
  returned: 'privates/list:emailReturned', refunded: 'privates/list:emailRefunded', voided: 'privates/list:emailVoided',
  expired: 'privates/list:emailExpired', kept_credit: 'privates/list:emailKeptCredit', kept_owed: 'privates/list:emailKeptOwed', kept_paid: 'privates/list:emailKeptPaid',
  kept_credit_used: 'privates/list:emailKeptCreditUsed', refunded_in_person: 'privates/list:emailRefundedInPerson',
  refunded_partly_in_person: 'privates/list:emailRefundedPartlyInPerson', refunded_rest: 'privates/list:emailRefundedRest',
  refunded_by_gym: 'privates/list:emailRefundedByGym', refunded_rest_by_gym: 'privates/list:emailRefundedRestByGym',
  handed_back: 'privates/list:emailHandedBack', refund_under_way: 'privates/list:emailRefundUnderWay',
  nothing_taken: 'privates/list:emailNothingTaken',
};
const oneLine = (value: string) => value.replace(/[\s\p{Cc}]+/gu, ' ').trim();
const when = (startsAt: Date, timezone: string) =>
  new Intl.DateTimeFormat(currentFormattingLocale(), { dateStyle: 'full', timeStyle: 'short', timeZone: timezone }).format(startsAt);

/** The booker's email: which lesson is cancelled, who cancelled it, and what happens to the credit or payment. */
export function renderPrivateCancellation(input: {
  gymName: string; lessonType: string; instructor: string; startsAt: Date; timezone: string;
  by: PrivateCancelledByKind; result: PrivateCancelEmailResult;
}) {
  const gymName = oneLine(input.gymName) || t('privates/list:emailGym');
  const values = { lessonType: oneLine(input.lessonType), instructor: oneLine(input.instructor), when: when(input.startsAt, input.timezone), gym: gymName };
  return renderEmail({ gymName, language: currentLanguage(), t, subjectKey: 'privates/list:emailSubject', subjectValues: values,
    footerKey: 'privates/list:emailFooter', footerValues: { gym: gymName },
    children: createElement('div', { style: { overflowWrap: 'anywhere' } },
      createElement(EmailHeading, { t, messageKey: 'privates/list:emailSubject', values }),
      createElement(EmailText, { t, messageKey: input.by === 'gym' ? 'privates/list:emailBodyGym' : 'privates/list:emailBody', values }),
      input.result === 'cancelled' ? null : createElement(EmailText, { t, messageKey: resultKeys[input.result], values })),
  });
}

/** The instructor's staff notice: the student's first name ("a student" for an erased one, `null`) and the time only. */
export function renderPrivateCancellationStaffNotice(input: { gymName: string; firstName: string | null; startsAt: Date; timezone: string }) {
  const gymName = oneLine(input.gymName) || t('privates/list:emailGym');
  const name = input.firstName === null ? '' : oneLine(input.firstName);
  const values = { name: name || t('privates/list:staffStudentFallback'), when: when(input.startsAt, input.timezone) };
  return renderEmail({ gymName, language: currentLanguage(), t, subjectKey: 'privates/list:staffSubject', subjectValues: values,
    footerKey: 'privates/list:staffFooter',
    children: createElement('div', { style: { overflowWrap: 'anywhere' } },
      createElement(EmailHeading, { t, messageKey: 'privates/list:staffSubject', values }),
      createElement(EmailText, { t, messageKey: 'privates/list:staffBody', values })),
  });
}
