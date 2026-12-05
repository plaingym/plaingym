// SPDX-License-Identifier: AGPL-3.0-only
// The locale a billing notice renders in: a household's notices follow the person they reach, staff notices each staff
// reader's own language, else the gym's. Each is read inside the caller's `forGym` transaction and passed to
// `withLocale` around the rendering.
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { staffProfiles, staffRoles, type Transaction } from '@plaingym/db';
import type { StaffRole } from '@plaingym/shared';
import { personLocale, type Locale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import { householdLanguage } from '../members/household-recipient.js';

/** A staff recipient of a billing notice: their address, and their own saved language (absent or null: the gym's). */
export interface StaffRecipient { email: string; language?: string | null }

/**
 * The languages a staff alert to these roles goes out in, read when it is queued so that every attempt groups its
 * recipients alike: the gym's, and the saved language of each staff user (by user ID) that resolves to another one.
 * Nothing when all of them read the gym's.
 */
export async function staffLanguagesIn(tx: Transaction, gymId: string, roles: readonly StaffRole[]):
  Promise<{ gym: string; staff: Record<string, string> } | undefined> {
  const gymLocale = await readGymLocale(tx, gymId), gym = personLocale(null, gymLocale).language;
  const rows = await tx.select({ userId: staffProfiles.userId, language: staffProfiles.language }).from(staffProfiles)
    .innerJoin(staffRoles, and(eq(staffRoles.gymId, staffProfiles.gymId), eq(staffRoles.userId, staffProfiles.userId)))
    .where(and(isNotNull(staffProfiles.language), inArray(staffRoles.role, [...roles])));
  const staff = Object.fromEntries(rows.filter(row => personLocale(row.language, gymLocale).language !== gym)
    .map(row => [row.userId, row.language!]));
  return Object.keys(staff).length ? { gym, staff } : undefined;
}

/**
 * A household notice's locale, with the gym's country for formats. Its language is that of the person it reaches, else
 * the gym's: for a text, the first of `memberIds` (the members whose own phone it is) with one; else, and for an email,
 * the one chosen among the members at the household's billing address (`householdLanguage`).
 */
export async function householdLocaleIn(tx: Transaction, gymId: string, householdId: string,
  memberIds: readonly string[] = []): Promise<Locale> {
  return personLocale(await householdLanguage(tx, gymId, householdId, memberIds), await readGymLocale(tx, gymId));
}
