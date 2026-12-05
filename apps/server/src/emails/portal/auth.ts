// SPDX-License-Identifier: AGPL-3.0-only
import type { Translator } from '@plaingym/shared';
import type { EmailTemplate, RenderedEmail } from '../../core/registry.js';

function escape(value: string) { return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!); }
/** The sign-in link for a portal login, or for someone claiming one. `language` is the tag the translator writes in. */
export function renderPortalSignInLink(url: string, t: Translator, language: string): RenderedEmail {
  if (!['https:', 'http:'].includes(new URL(url).protocol)) throw new Error('Invalid login URL');
  const subject = t('portal/auth:signInSubject'), description = t('portal/auth:signInDescription'), button = t('portal/auth:signInButton');
  return { subject, html: `<div lang="${escape(language)}"><p>${escape(description)}</p><p><a href="${escape(url)}">${escape(button)}</a></p></div>`,
    text: `${description}\n\n${button}: ${url}` };
}

export const templates: readonly EmailTemplate[] = [];
