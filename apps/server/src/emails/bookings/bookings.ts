// SPDX-License-Identifier: AGPL-3.0-only
// Both emails are written in the current locale: their sender runs them under the recipient's (`withLocale`).
import type { EmailTemplate } from '../../core/registry.js';
import { createElement } from 'react';
import { createContextTranslator, currentFormattingLocale, currentLanguage } from '../../core/language.js';
import { EmailHeading, EmailText, renderEmail } from '../_shared/index.js';
import { noticeDate, noticeTime } from './when.js';

export const templates: readonly EmailTemplate[] = [];
const t = createContextTranslator();

/** A staff cancellation of one booking. The member line appears when `showMembers` is set; the staff cancellation notice always sets it. */
export function renderBookingCancellation(input: {
  name: string; startsAt: Date; timezone: string; gymName: string; memberNames: string[]; showMembers: boolean; note: string;
}) {
  const values = { name: input.name, date: noticeDate(input.startsAt, input.timezone, { dateStyle: 'medium' }),
    time: noticeTime(input.startsAt, input.timezone) };
  return renderEmail({ gymName: input.gymName.trim() || t('bookings/bookings:gym'), language: currentLanguage(), t,
    subjectKey: 'bookings/bookings:cancelNoticeSubject', subjectValues: { name: input.name.replace(/[\r\n\0]/g, ' ') },
    footerKey: 'bookings/bookings:cancelNoticeFooter',
    children: createElement('div', { style: { overflowWrap: 'anywhere' } },
      createElement(EmailHeading, { t, messageKey: 'bookings/bookings:cancelNoticeSubject', values: { name: input.name } }),
      createElement(EmailText, { t, messageKey: 'bookings/bookings:cancelNoticeBody', values }),
      input.showMembers && input.memberNames.length
        ? createElement(EmailText, { t, messageKey: 'bookings/bookings:cancelNoticeMembers', values: { names: input.memberNames.join(', ') } }) : null,
      input.note.trim() ? createElement('p', { style: { whiteSpace: 'pre-wrap', fontSize: '16px', lineHeight: '24px' } }, input.note) : null),
  });
}

export function renderBookingPromotion(input: { name: string; startsAt: Date; timezone: string; gymName: string; memberNames?: string[] }) {
  const values = { name: input.name, date: new Intl.DateTimeFormat(currentFormattingLocale(), { dateStyle: 'full', timeStyle: 'short', timeZone: input.timezone }).format(input.startsAt) };
  return renderEmail({ gymName: input.gymName.trim() || t('bookings/bookings:gym'), language: currentLanguage(), t,
    subjectKey: 'bookings/bookings:promotionSubject', subjectValues: values, footerKey: 'bookings/bookings:emailFooter',
    children: createElement('div', null,
      createElement(EmailHeading, { t, messageKey: 'bookings/bookings:promotionSubject', values }),
      createElement(EmailText, { t, messageKey: 'bookings/bookings:promotionBody', values }),
      input.memberNames?.length ? createElement(EmailText, { t, messageKey: 'bookings/bookings:promotionMembers', values: { names: input.memberNames.join(', ') } }) : null),
  });
}
