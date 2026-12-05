// SPDX-License-Identifier: AGPL-3.0-only
import { render } from '@react-email/render';
import { createElement } from 'react';
import type { Translator } from '@plaingym/shared';
import type { EmailTemplate } from '../../core/registry.js';
import { currentLanguage } from '../../core/context-locale.js';
export async function renderDemoLogin(url: string, t: Translator) {
  const subject = t('demo/demo:loginSubject'), link = t('demo/demo:loginLink');
  return { subject, html: await render(createElement('a', { href: url, lang: currentLanguage() }, link)), text: `${link}\n${url}` };
}
export const templates: readonly EmailTemplate[] = [];
