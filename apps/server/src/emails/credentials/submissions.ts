// SPDX-License-Identifier: AGPL-3.0-only
// The notices a holder gets when staff review a credential they sent in: approved, or rejected with the reason.
import { createElement } from 'react';
import messages from '../../../../../locales/en/credentials/submissions.json' with { type: 'json' };
import { currentFormattingLocale, currentLanguage } from '../../core/context-locale.js';
import { createContextTranslator } from '../../core/language.js';
import { EmailHeading, EmailText, renderEmail } from '../_shared/index.js';

const t = createContextTranslator({ 'credentials/submissions': messages });
/** A gym's own text in a subject, which takes no line break: each one becomes a space. */
export const subjectSafe = (value: string) => value.replace(/[\r\n\0]/g, ' ');

/** A calendar date as the reader writes it; English with no country keeps the ISO date. */
export function credentialDate(value: string) {
  const locale = currentFormattingLocale();
  return locale === 'en' ? value
    : new Intl.DateTimeFormat(locale, { timeZone: 'UTC', dateStyle: 'medium' }).format(new Date(`${value}T12:00:00Z`));
}

export interface CredentialReviewNotice {
  gymName: string;
  /** The credential type's name, as the gym named it. */
  typeName: string;
  /** Whose credential it is: the reader, or a child of the household. */
  holderName: string;
}

export function renderCredentialApproved(input: CredentialReviewNotice & { expiresOn: string | null }) {
  const values = { type: input.typeName, name: input.holderName };
  return renderEmail({ gymName: input.gymName, t, language: currentLanguage(), footerKey: 'credentials/submissions:email.footer',
    subjectKey: 'credentials/submissions:email.approvedSubject', subjectValues: { type: subjectSafe(input.typeName) },
    children: createElement('div', { style: { overflowWrap: 'anywhere' } },
      createElement(EmailHeading, { t, messageKey: 'credentials/submissions:email.approvedSubject', values: { type: input.typeName } }),
      createElement(EmailText, { t, messageKey: 'credentials/submissions:email.approved', values }),
      input.expiresOn ? createElement(EmailText, { t, messageKey: 'credentials/submissions:email.expires',
        values: { date: credentialDate(input.expiresOn) } }) : null),
  });
}

export function renderCredentialRejected(input: CredentialReviewNotice & { reason: string }) {
  const values = { type: input.typeName, name: input.holderName };
  return renderEmail({ gymName: input.gymName, t, language: currentLanguage(), footerKey: 'credentials/submissions:email.footer',
    subjectKey: 'credentials/submissions:email.rejectedSubject', subjectValues: { type: subjectSafe(input.typeName) },
    children: createElement('div', { style: { overflowWrap: 'anywhere' } },
      createElement(EmailHeading, { t, messageKey: 'credentials/submissions:email.rejectedSubject', values: { type: input.typeName } }),
      createElement(EmailText, { t, messageKey: 'credentials/submissions:email.rejected', values }),
      createElement('p', { style: { whiteSpace: 'pre-wrap', fontSize: '16px', lineHeight: '24px' } }, input.reason),
      createElement(EmailText, { t, messageKey: 'credentials/submissions:email.again' })),
  });
}
