// SPDX-License-Identifier: AGPL-3.0-only
import { addDays, completedYears, isCalendarDate } from '@plaingym/shared/time';

/**
 * The whole years of age someone born on `dateOfBirth` has reached on `today` (a gym-local calendar date), by the rule
 * the rank criteria use; null without a usable birth date or for one after `today`.
 */
export function memberAge(dateOfBirth: string | null | undefined, today: string): number | null {
  if (!dateOfBirth || !isCalendarDate(dateOfBirth) || dateOfBirth > today) return null;
  return completedYears(dateOfBirth, today);
}

/**
 * Whether `today` is the birthday of someone born on `dateOfBirth`; a 29 February birthday falls on 28 February in a
 * year without that day. Returns the age the birthday marks (`today`'s year less the birth year), or null when it isn't
 * a birthday; the day of birth itself isn't one.
 */
export function birthdayAge(dateOfBirth: string | null | undefined, today: string): number | null {
  if (!dateOfBirth || !isCalendarDate(dateOfBirth) || dateOfBirth >= today) return null;
  const born = dateOfBirth.slice(5), day = today.slice(5);
  const leapDayInCommonYear = born === '02-29' && day === '02-28' && addDays(today, 1).endsWith('-03-01');
  return born === day || leapDayInCommonYear ? Number(today.slice(0, 4)) - Number(dateOfBirth.slice(0, 4)) : null;
}
