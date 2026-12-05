// SPDX-License-Identifier: AGPL-3.0-only
// The locale a billing notice renders in: a household's notices follow the person they reach, staff notices the gym.
// Each is read inside the caller's `forGym` transaction and passed to `withLocale` around the rendering.
import { and, asc, eq } from 'drizzle-orm';
import { households, members, type Transaction } from '@plaingym/db';
import { personLocale, type Locale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';

/** A staff notice is one message to every staff recipient, so it is in the gym's language and formats. */
export async function gymNoticeLocaleIn(tx: Transaction, gymId: string): Promise<Locale> {
  return personLocale(null, await readGymLocale(tx, gymId));
}

/**
 * A household notice's locale, with the gym's country for formats. Its language is the own language of the person it
 * reaches, else the gym's: for a text, the first of `memberIds` (the members whose own phone it is) with one set; else,
 * and for an email, a member at the household's billing address with one set.
 */
export async function householdLocaleIn(tx: Transaction, gymId: string, householdId: string,
  memberIds: readonly string[] = []): Promise<Locale> {
  const gym = await readGymLocale(tx, gymId);
  const family = await tx.select({ id: members.id, email: members.email, language: members.language }).from(members)
    .where(and(eq(members.gymId, gymId), eq(members.householdId, householdId))).orderBy(asc(members.id));
  let own = memberIds.map(id => family.find(member => member.id === id)?.language).find(Boolean);
  if (!own) {
    const [home] = await tx.select({ email: households.email }).from(households)
      .where(and(eq(households.gymId, gymId), eq(households.id, householdId)));
    const address = home?.email?.trim().toLowerCase();
    if (address) own = family.find(member => member.language && member.email?.trim().toLowerCase() === address)?.language;
  }
  return personLocale(own, gym);
}
