// SPDX-License-Identifier: AGPL-3.0-only
import { createElement } from 'react';
import messages from '../../../../../locales/en/announcements/restored.json' with { type: 'json' };
import { currentLanguage } from '../../core/context-locale.js';
import { createContextTranslator } from '../../core/language.js';
import { EmailButton, EmailHeading, EmailText, renderEmail } from '../_shared/index.js';
import { classWhen } from './when.js';

const t = createContextTranslator({ 'announcements/restored': messages });
/** A cancelled class is back on, and the places its cancellation cancelled are restored. */
export function renderRestoreNotice(input: {
  gymName: string; name: string; startsAt: Date; timezone: string; memberNames: string[];
  /** False when the notice covers only the person at that address. */
  showMembers: boolean; scheduleUrl: string;
}) {
  const values = { name: input.name, ...classWhen(input.startsAt, input.timezone) };
  return renderEmail({ gymName: input.gymName, t, language: currentLanguage(), footerKey: 'announcements/restored:footer',
    subjectKey: 'announcements/restored:subject', subjectValues: { name: input.name.replace(/[\r\n\0]/g, ' ') },
    children: createElement('div', { style: { overflowWrap: 'anywhere' } },
      createElement(EmailHeading, { t, messageKey: 'announcements/restored:subject', values: { name: input.name } }),
      createElement(EmailText, { t, messageKey: 'announcements/restored:when', values }),
      createElement(EmailText, { t, messageKey: 'announcements/restored:places' }),
      input.showMembers
        ? createElement(EmailText, { t, messageKey: 'announcements/restored:members', values: { names: input.memberNames.join(', ') } })
        : null,
      createElement(EmailButton, { t, messageKey: 'announcements/restored:schedule', href: input.scheduleUrl })),
  });
}
