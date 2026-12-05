// SPDX-License-Identifier: AGPL-3.0-only
// The gym's language and country, and the locale of its staff, read for what is rendered outside a request: a job's
// result, a send, or a notice from a command. A request already carries its own (`language.ts`).
import { eq } from 'drizzle-orm';
import { gyms, staffProfiles, type Transaction } from '@plaingym/db';
import { englishLanguage } from '@plaingym/shared';
import { personLocale, type GymLocale } from './language.js';
import type { Locale } from './context-locale.js';

/** The gym's language and country, read inside the gym's own scope; English with no country when it has no row. */
export async function readGymLocale(tx: Pick<Transaction, 'select'>, gymId: string): Promise<GymLocale> {
  const [gym] = await tx.select({ language: gyms.language, region: gyms.region }).from(gyms).where(eq(gyms.id, gymId));
  return gym ?? { language: englishLanguage, region: null };
}

/**
 * A staff user's locale, read inside the gym's scope: their own language, else the gym's, with formats from the gym's
 * country. Without a user (a system actor) it is the gym's.
 */
export async function readStaffLocale(tx: Pick<Transaction, 'select'>, gymId: string, userId: string | null): Promise<Locale> {
  const gym = await readGymLocale(tx, gymId);
  if (!userId) return personLocale(null, gym);
  const [profile] = await tx.select({ language: staffProfiles.language }).from(staffProfiles)
    .where(eq(staffProfiles.userId, userId)).limit(1);
  return personLocale(profile?.language, gym);
}
