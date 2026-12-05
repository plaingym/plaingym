// SPDX-License-Identifier: AGPL-3.0-only
import { currentLanguage } from '../../core/context-locale.js';

export function escape(value: string) { return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!); }
/** A short message's HTML, marked with the language it is written in (the current locale's). `body` is already escaped. */
export function fragment(body: string): string {
  return `<html lang="${escape(currentLanguage())}"><body>${body}</body></html>`;
}
