// SPDX-License-Identifier: AGPL-3.0-only
// The credential expiry reminder and the weekly staff digest. Each renders in the current locale (the caller's
// `withLocale`), formats included.
import { createElement } from 'react';
import type { Translator } from '@plaingym/shared';
import { zonedInstant } from '@plaingym/shared/time';
import { createContextTranslator, currentFormattingLocale, currentLanguage } from '../../core/language.js';
import { EmailButton, EmailHeading, EmailText, renderEmail } from '../_shared/index.js';
import { subjectSafe } from './submissions.js';

const translate: Translator = createContextTranslator();
const ns = 'credentials/reminders';

/** A calendar date in the gym's zone, written out in the reader's format. */
function longDate(date: string, timezone: string) {
  return new Intl.DateTimeFormat(currentFormattingLocale(), { dateStyle: 'long', timeZone: timezone })
    .format(zonedInstant(date, '12:00', timezone, { gap: 'shift' })!);
}

export interface CredentialReminderContent {
  readonly gymName?: string | undefined;
  readonly timezone: string;
  /** The holder's name as the gym knows it. */
  readonly holder: string;
  readonly type: string;
  readonly expiresOn: string;
  /** Whether this is the reminder on the expiry date itself. */
  readonly onDay: boolean;
  /** Where the holder sends the renewal, when the type takes submissions. */
  readonly submitUrl?: string | undefined;
  /** Without a link: the reader has no page to send it from, so the gym's staff add it on the member's profile. */
  readonly onProfile?: boolean | undefined;
}

export function renderCredentialReminder(input: CredentialReminderContent) {
  const t = translate, values = { holder: input.holder, type: input.type, date: longDate(input.expiresOn, input.timezone) };
  const subjectKey = `${ns}:${input.onDay ? 'reminderSubjectToday' : 'reminderSubject'}`;
  return renderEmail({ gymName: input.gymName?.trim() || t(`${ns}:gymNameFallback`), language: currentLanguage(), t,
    subjectKey, subjectValues: { type: subjectSafe(input.type), date: values.date }, footerKey: `${ns}:reminderFooter`,
    children: createElement('div', null,
      createElement(EmailHeading, { t, messageKey: subjectKey, values }),
      createElement(EmailText, { t, messageKey: `${ns}:${input.onDay ? 'reminderBodyToday' : 'reminderBody'}`, values }),
      createElement(EmailText, { t,
        messageKey: `${ns}:${input.submitUrl ? 'reminderRenewOnline' : input.onProfile ? 'reminderRenewProfile' : 'reminderRenewDesk'}`, values }),
      input.submitUrl ? createElement(EmailButton, { t, messageKey: `${ns}:reminderButton`, href: input.submitUrl }) : null),
  });
}

/** One line of the digest: a holder and a type, with the date that matters for the section. */
export interface DigestLine {
  readonly holder: string;
  readonly type: string;
  /** The expiry date; the first class's date on a coach line; the submission date on a pending one. */
  readonly date: string;
  /** A coach line's first class. */
  readonly className?: string;
  /** A coach line's number of classes in the window. */
  readonly classes?: number;
}
export const digestSections = ['expiring', 'lapsed', 'pending', 'coaches'] as const;
export type DigestSection = typeof digestSections[number];
export interface CredentialDigestContent {
  readonly gymName?: string | undefined;
  readonly timezone: string;
  /** The Monday the digest is for. */
  readonly week: string;
  readonly sections: Readonly<Record<DigestSection, { readonly lines: readonly DigestLine[]; readonly more: number }>>;
  readonly url: string;
}

export function renderCredentialDigest(input: CredentialDigestContent) {
  const t = translate, week = longDate(input.week, input.timezone);
  const parts = digestSections.flatMap(section => {
    const { lines, more } = input.sections[section];
    if (!lines.length) return [];
    return [
      createElement('h2', { key: `${section}-heading`, style: { fontSize: '18px', lineHeight: '26px', color: '#111827', marginTop: '24px' } },
        t(`${ns}:digest.${section}`, { count: lines.length + more })),
      ...lines.map((line, index) => createElement(EmailText, { key: `${section}-${index}`, t,
        messageKey: `${ns}:digest.${section}Line`, values: { holder: line.holder, type: line.type, date: longDate(line.date, input.timezone),
          className: line.className ?? '', count: line.classes ?? 1 } })),
      more ? createElement(EmailText, { key: `${section}-more`, t, messageKey: `${ns}:digest.more`, values: { count: more } }) : null,
    ];
  });
  return renderEmail({ gymName: input.gymName?.trim() || t(`${ns}:gymNameFallback`), language: currentLanguage(), t,
    subjectKey: `${ns}:digest.subject`, subjectValues: { week }, footerKey: `${ns}:digest.footer`,
    children: createElement('div', null,
      createElement(EmailHeading, { t, messageKey: `${ns}:digest.subject`, values: { week } }),
      createElement(EmailText, { t, messageKey: `${ns}:digest.intro` }),
      ...parts,
      createElement(EmailButton, { t, messageKey: `${ns}:digest.button`, href: input.url })),
  });
}
