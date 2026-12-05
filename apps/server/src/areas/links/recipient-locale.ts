// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, isNull } from 'drizzle-orm';
import { households, members, type Transaction } from '@plaingym/db';
import { personLocale, type Locale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';

/**
 * The language and formats of what is sent to a household. With `memberId`, that member's. Otherwise that of the person
 * the household's email address belongs to: the first of its members with that address who chose a language. Either way
 * the gym's language when they chose none.
 */
export async function recipientLocale(tx: Transaction, gymId: string, householdId: string, memberId?: string | null): Promise<Locale> {
  const people = await tx.select({ id: members.id, email: members.email, language: members.language }).from(members)
    .where(and(eq(members.gymId, gymId), eq(members.householdId, householdId), isNull(members.anonymizedAt)))
    .orderBy(asc(members.createdAt), asc(members.id));
  let own: string | null | undefined;
  if (memberId) own = people.find(person => person.id === memberId)?.language;
  else {
    const [home] = await tx.select({ email: households.email }).from(households)
      .where(and(eq(households.gymId, gymId), eq(households.id, householdId)));
    const address = home?.email?.trim().toLowerCase();
    if (address) own = people.find(person => person.language && person.email?.trim().toLowerCase() === address)?.language;
  }
  return personLocale(own, await readGymLocale(tx, gymId));
}
