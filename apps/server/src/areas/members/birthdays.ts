// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, isNotNull, isNull, lt, or } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Isolated fragments: a birth date's month and day, compared with bound values, and a window count.
import { sql } from 'drizzle-orm';
import { members, type Transaction } from '@plaingym/db';
import { addDays } from '@plaingym/shared/time';

/** The most members a birthday list names; its count still counts them all. */
export const birthdayListLimit = 100;

/**
 * The month and day pairs whose birthdays fall on `date`: its own, and 29 February on 28 February of a year without that
 * day.
 */
export function birthdayDays(date: string): readonly (readonly [month: number, day: number])[] {
  const [, month, day] = date.split('-').map(Number) as [number, number, number];
  const days: [number, number][] = [[month, day]];
  if (month === 2 && day === 28 && addDays(date, 1).endsWith('-03-01')) days.push([2, 29]);
  return days;
}

/** Whether `date` (a gym-local calendar date) is the birthday of someone born on `dateOfBirth`. */
export function isBirthdayOn(dateOfBirth: string | null, date: string): boolean {
  // The day of birth itself isn't a birthday.
  if (!dateOfBirth || dateOfBirth >= date) return false;
  const [, month, day] = dateOfBirth.split('-').map(Number) as [number, number, number];
  return birthdayDays(date).some(([m, d]) => m === month && d === day);
}

/**
 * Active members whose birthday is `date` (a gym-local calendar date), by name, at most `birthdayListLimit`, each with
 * the age the birthday marks, and how many there are in all.
 */
export async function readBirthdays(tx: Transaction, date: string) {
  const year = Number(date.slice(0, 4));
  const matches = birthdayDays(date).map(([month, day]) =>
    sql`(extract(month from ${members.dateOfBirth}) = ${month} and extract(day from ${members.dateOfBirth}) = ${day})`);
  const rows = await tx.select({ memberId: members.id, firstName: members.firstName, lastName: members.lastName,
    dateOfBirth: members.dateOfBirth, total: sql<number>`count(*) over()`.mapWith(Number) })
    .from(members)
    // The day of birth itself isn't a birthday.
    .where(and(eq(members.status, 'active'), isNull(members.anonymizedAt), isNotNull(members.dateOfBirth), lt(members.dateOfBirth, date), or(...matches)))
    .orderBy(asc(members.lastName), asc(members.firstName), asc(members.id)).limit(birthdayListLimit);
  return { count: rows[0]?.total ?? 0, members: rows.map(row => ({ memberId: row.memberId, firstName: row.firstName,
    lastName: row.lastName, age: year - Number(row.dateOfBirth!.slice(0, 4)) })) };
}
