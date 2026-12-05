// SPDX-License-Identifier: AGPL-3.0-only
// How a class notice writes a class's date and time, in the current locale (`withLocale`) and the gym's time zone.
import { localDate } from '@plaingym/shared/time';
import { currentFormattingLocale } from '../../core/context-locale.js';

/** The class's calendar date: `YYYY-MM-DD` for English with no country, else as the formatting locale writes `style`. */
export function noticeDate(startsAt: Date, timezone: string, style: Intl.DateTimeFormatOptions): string {
  const locale = currentFormattingLocale();
  return locale === 'en' ? localDate(startsAt, timezone) : new Intl.DateTimeFormat(locale, { ...style, timeZone: timezone }).format(startsAt);
}
export function noticeTime(startsAt: Date, timezone: string): string {
  return new Intl.DateTimeFormat(currentFormattingLocale(), { timeZone: timezone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(startsAt);
}
