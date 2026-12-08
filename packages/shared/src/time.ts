// SPDX-License-Identifier: AGPL-3.0-only
// The only module that imports the Temporal polyfill; switch to the built-in
// Temporal here once the pinned Node.js release ships it.
import { Temporal } from 'temporal-polyfill';

/**
 * Time handling: instants are stored in UTC (`timestamptz`), the gym keeps its IANA
 * timezone, and local wall times and calendar dates are converted only here.
 * Dates are `YYYY-MM-DD`; times are `HH:MM` or `HH:MM:SS`.
 */

/** Whether `value` is a real `YYYY-MM-DD` calendar date. */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  try { Temporal.PlainDate.from(value, { overflow: 'reject' }); return true; }
  catch { return false; }
}
/**
 * The old three-letter names that Temporal and some browsers' `Intl` (Firefox, Safari) refuse, each with the zone the
 * server's `Intl` reads it as.
 */
const shortZones = new Map(Object.entries({
  ACT: 'Australia/Darwin', AET: 'Australia/Sydney', AGT: 'America/Argentina/Buenos_Aires', ART: 'Africa/Cairo',
  AST: 'America/Anchorage', BET: 'America/Sao_Paulo', BST: 'Asia/Dhaka', CAT: 'Africa/Maputo', CNT: 'America/St_Johns',
  CST: 'America/Chicago', CTT: 'Asia/Shanghai', EAT: 'Africa/Nairobi', ECT: 'Europe/Paris', IET: 'America/Indiana/Indianapolis',
  IST: 'Asia/Kolkata', JST: 'Asia/Tokyo', MIT: 'Pacific/Apia', NET: 'Asia/Yerevan', NST: 'Pacific/Auckland', PLT: 'Asia/Karachi',
  PNT: 'America/Phoenix', PRT: 'America/Puerto_Rico', PST: 'America/Los_Angeles', SST: 'Pacific/Guadalcanal', VST: 'Asia/Ho_Chi_Minh',
}));
/**
 * A stored zone name as every reader can take it: an old three-letter name (such as `IST`) is the zone it stands for,
 * and any other name is returned as given. A zone name goes through this before it reaches Temporal or a browser's
 * `Intl`.
 */
export function readableZone(timezone: string): string {
  return shortZones.get(timezone.toUpperCase()) ?? timezone;
}
/**
 * `timezone` as Temporal names it: the identifier in its canonical case, with links kept as given, so
 * `asia/kolkata` is `Asia/Kolkata` and `Europe/Kyiv` stays itself (`Intl` would name them `Asia/Calcutta`
 * and `Europe/Kiev`). An old three-letter name Temporal refuses is the zone it stands for (`IST` is
 * `Asia/Kolkata`). Throws for any other zone Temporal doesn't know.
 */
export function timeZoneId(timezone: string): string {
  return Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(readableZone(timezone)).timeZoneId;
}
/** The calendar date an instant falls on in `timezone`. */
export function localDate(instant: Date, timezone: string): string {
  return Temporal.Instant.fromEpochMilliseconds(instant.getTime()).toZonedDateTimeISO(readableZone(timezone)).toPlainDate().toString();
}
/** One formatter per zone name, since building one costs far more than reading with it. */
const wallClocks = new Map<string, Intl.DateTimeFormat>();
function wallClock(timezone: string): Intl.DateTimeFormat {
  let format = wallClocks.get(timezone);
  if (!format) wallClocks.set(timezone, format = new Intl.DateTimeFormat('en-CA', { timeZone: readableZone(timezone), hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  return format;
}
/**
 * What the calendar and the clock in `timezone` show at `instant`: the date as `YYYY-MM-DD` and the time as `HH:MM:SS`,
 * with any fraction of a second dropped. Midnight is `00:00:00`, and a time repeated when clocks go back reads the same
 * both times. Read with `Intl`, so it answers for every zone name a stored gym may carry, including the old three-letter
 * ones (such as `IST`). Throws for a zone `Intl` doesn't know.
 */
export function localTime(instant: Date, timezone: string): { date: string; time: string } {
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const { type, value } of wallClock(timezone).formatToParts(instant)) parts[type] = value;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}` };
}
export function addDays(date: string, days: number): string {
  return Temporal.PlainDate.from(date, { overflow: 'reject' }).add({ days }).toString();
}
/** The age from which someone counts as an adult. */
export const adultAge = 18;
/**
 * The latest birth date of someone who has reached `years` years of age on `date`. An age is reached on the birthday;
 * someone born on 29 February reaches it on 1 March in a year without that day, so a 29 February whose year `years`
 * earlier has none answers the 28th.
 */
export function latestBirthDateForAge(years: number, date: string): string {
  return Temporal.PlainDate.from(date, { overflow: 'reject' }).subtract({ years }).toString();
}
/** Whether someone born on `birthDate` has reached `years` years of age on `date`. Throws for a birth date that isn't a calendar date. */
export function hasReachedAge(birthDate: string, years: number, date: string): boolean {
  return Temporal.PlainDate.compare(Temporal.PlainDate.from(birthDate, { overflow: 'reject' }), latestBirthDateForAge(years, date)) <= 0;
}
/**
 * The whole years of age someone born on `birthDate` has reached on `date`, by the rule of `hasReachedAge`; 0 before the
 * first birthday. Throws for a birth date that isn't a calendar date.
 */
export function completedYears(birthDate: string, date: string): number {
  const years = Temporal.PlainDate.from(date, { overflow: 'reject' }).year - Temporal.PlainDate.from(birthDate, { overflow: 'reject' }).year;
  if (years <= 0) return 0;
  return hasReachedAge(birthDate, years, date) ? years : years - 1;
}
/** First day of the containing month, or of the next/previous month. */
export function monthStart(date: string): string {
  return Temporal.PlainDate.from(date, { overflow: 'reject' }).with({ day: 1 }).toString();
}
export function nextMonth(date: string, direction: 1 | -1 = 1): string {
  return Temporal.PlainDate.from(monthStart(date)).add({ months: direction }).toString();
}
/** Monday of the containing gym-local week. */
export function startOfWeek(date: string): string {
  return addDays(date, -((weekday(date) + 6) % 7));
}
/** Midnight shifted through a timezone gap, consistently with local calendar buckets. */
export function localMidnight(date: string, timezone: string): Date {
  return zonedInstant(date, '00:00', timezone, { gap: 'shift' })!;
}
/** PostgreSQL accepts expanded positive years without ISO's leading plus and padding. */
export function sqlInstant(instant: Date): string {
  return instant.toISOString().replace(/^\+0*/, '');
}
/** Day of the week, 0 (Sunday) to 6 (Saturday), as `Date#getUTCDay` numbers them. */
export function weekday(date: string): number {
  return Temporal.PlainDate.from(date, { overflow: 'reject' }).dayOfWeek % 7;
}
/**
 * The instant a local wall time names in `timezone`. A time repeated when clocks go back is
 * the earlier instant. A time skipped when clocks go forward is `null` with `gap: 'skip'`, or
 * moved forward by the length of the gap with `gap: 'shift'` (02:30 becomes 03:30).
 */
export function zonedInstant(date: string, time: string, timezone: string, options: { gap: 'skip' | 'shift' }): Date | null {
  const wall = Temporal.PlainDate.from(date, { overflow: 'reject' }).toPlainDateTime(Temporal.PlainTime.from(time, { overflow: 'reject' }));
  const zoned = wall.toZonedDateTime(readableZone(timezone), { disambiguation: 'compatible' });
  if (options.gap === 'skip' && Temporal.PlainDateTime.compare(zoned.toPlainDateTime(), wall) !== 0) return null;
  return new Date(zoned.epochMilliseconds);
}
