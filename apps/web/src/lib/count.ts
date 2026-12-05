// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount as formatCountIn } from '@plaingym/shared';
import { displayLocale } from './i18n.js';
/** A count in the page's display locale (`en` for an English gym with no country), like money and dates. */
export function formatCount(value: number, locale = displayLocale()): string {
  return formatCountIn(value, locale);
}
