// SPDX-License-Identifier: AGPL-3.0-only
import { createElement } from 'react';
import { createTranslator } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import type { PrivateCancelEffect, PrivateCancelledByKind } from '@plaingym/shared/contracts';
import type { EmailTemplate } from '../../core/registry.js';
import { EmailHeading, EmailText, renderEmail } from '../_shared/index.js';

export const templates: readonly EmailTemplate[] = [];

/** What the cancellation did, as the booker's email says it. */
const resultKeys: Record<PrivateCancelEffect, string> = {
  returned: 'privates/list:emailReturned', refunded: 'privates/list:emailRefunded', voided: 'privates/list:emailVoided',
  expired: 'privates/list:emailExpired', kept_credit: 'privates/list:emailKeptCredit', kept_owed: 'privates/list:emailKeptOwed', kept_paid: 'privates/list:emailKeptPaid',
};
const oneLine = (value: string) => value.replace(/[\s\p{Cc}]+/gu, ' ').trim();
const when = (startsAt: Date, timezone: string) =>
  new Intl.DateTimeFormat('en', { dateStyle: 'full', timeStyle: 'short', timeZone: timezone }).format(startsAt);

/** The booker's email: which lesson is cancelled, who cancelled it, and what happens to the credit or payment. */
export function renderPrivateCancellation(input: {
  gymName: string; lessonType: string; instructor: string; startsAt: Date; timezone: string;
  by: PrivateCancelledByKind; result: PrivateCancelEffect;
}) {
  const t = createTranslator(locales.en ?? {});
  const gymName = oneLine(input.gymName) || t('privates/list:emailGym');
  const values = { lessonType: oneLine(input.lessonType), instructor: oneLine(input.instructor), when: when(input.startsAt, input.timezone), gym: gymName };
  return renderEmail({ gymName, language: 'en', t, subjectKey: 'privates/list:emailSubject', subjectValues: values,
    footerKey: 'privates/list:emailFooter', footerValues: { gym: gymName },
    children: createElement('div', { style: { overflowWrap: 'anywhere' } },
      createElement(EmailHeading, { t, messageKey: 'privates/list:emailSubject', values }),
      createElement(EmailText, { t, messageKey: input.by === 'gym' ? 'privates/list:emailBodyGym' : 'privates/list:emailBody', values }),
      createElement(EmailText, { t, messageKey: resultKeys[input.result], values })),
  });
}

/** The instructor's staff notice: the student's first name and the time only. */
export function renderPrivateCancellationStaffNotice(input: { gymName: string; firstName: string; startsAt: Date; timezone: string }) {
  const t = createTranslator(locales.en ?? {});
  const gymName = oneLine(input.gymName) || t('privates/list:emailGym');
  const values = { name: oneLine(input.firstName), when: when(input.startsAt, input.timezone) };
  return renderEmail({ gymName, language: 'en', t, subjectKey: 'privates/list:staffSubject', subjectValues: values,
    footerKey: 'privates/list:staffFooter',
    children: createElement('div', { style: { overflowWrap: 'anywhere' } },
      createElement(EmailHeading, { t, messageKey: 'privates/list:staffSubject', values }),
      createElement(EmailText, { t, messageKey: 'privates/list:staffBody', values })),
  });
}
