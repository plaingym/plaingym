// SPDX-License-Identifier: AGPL-3.0-only
import type { EmailMessage } from '../../infra/email/index.js';
import { createContextTranslator, currentLanguage } from '../../core/language.js';
import type { EmailTemplate } from '../../core/registry.js';
export const templates: readonly EmailTemplate[] = [];
const t = createContextTranslator();
/** The SMTP test message, in the current language: its sender runs it in the locale of the person who asked for it. */
export function setupTestMessage(to: string): EmailMessage {
  const text = t('setup/setup:testBody');
  return { to, subject: t('setup/setup:testSubject'), text, html: `<!doctype html><html lang="${currentLanguage()}"><body><p>${text}</p></body></html>` };
}
