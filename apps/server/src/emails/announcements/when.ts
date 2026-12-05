// SPDX-License-Identifier: AGPL-3.0-only
import { localDate } from '@plaingym/shared/time';
import { currentFormattingLocale } from '../../core/context-locale.js';

/**
 * A class's date and time on the gym's clock, as the reader of a notice writes them. English with no country keeps the
 * ISO date.
 */
export function classWhen(startsAt: Date, timezone: string): { date: string; time: string } {
  const locale = currentFormattingLocale();
  return {
    date: locale === 'en' ? localDate(startsAt, timezone)
      : new Intl.DateTimeFormat(locale, { timeZone: timezone, dateStyle: 'medium' }).format(startsAt),
    time: new Intl.DateTimeFormat(locale, { timeZone: timezone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(startsAt),
  };
}
