// SPDX-License-Identifier: AGPL-3.0-only
import type { EmailTemplate } from '../../core/registry.js';
import { createElement } from 'react';
import messages from '../../../../../locales/en/health/auto-update.json' with { type: 'json' };
import { createContextTranslator, currentLanguage } from '../../core/language.js';
import { renderEmail } from '../_shared/layout.js';

const t = createContextTranslator({ 'health/auto-update': messages });

/** Rendered in the current locale: the sender runs it in each owner's. */
export function renderAutoUpdateNotice(input: { gymName: string; message: string; time: string; timezone: string }) {
  return renderEmail({ gymName: input.gymName, t, language: currentLanguage(), subjectKey: 'health/auto-update:email.subject',
    footerKey: 'health/auto-update:email.footer', footerValues: { gymName: input.gymName },
    children: [createElement('p', { key: 'result' }, input.message),
      createElement('p', { key: 'time' }, t('health/auto-update:email.time', { time: input.time, timezone: input.timezone }))] });
}

export const templates: readonly EmailTemplate[] = [];
