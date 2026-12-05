// SPDX-License-Identifier: AGPL-3.0-only
// The language of whoever reads a message to members: an announcement or a class notice, at an email address or a phone.
import { and, asc, eq, inArray } from 'drizzle-orm';
import { leads, members, type Transaction } from '@plaingym/db';
import { personLocale, type GymLocale, type Locale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import { householdRecipients } from './household-recipient.js';

export interface Readers {
  /** The members the address or phone belongs to: their own, not their household's. */
  readonly memberIds?: readonly string[];
  /** The households whose billing address or phone it is. */
  readonly householdIds?: readonly string[];
}

/**
 * Who reads an email about these members at one address: those it reaches at their own address, and the households
 * whose billing address stands in for the others.
 */
export function emailReaders(rows: readonly { id: string; householdId: string; email: string | null }[]): Readers {
  return { memberIds: rows.filter(row => row.email).map(row => row.id),
    householdIds: rows.filter(row => !row.email).map(row => row.householdId) };
}

/**
 * The locale each message is written in, in the order given. The first of its members who chose a language (their own,
 * else the one their lead chose on a public form), oldest first; else its households' email reader
 * (`householdRecipients`); else the gym's. The query count doesn't grow with the number of messages. Called inside the
 * gym's scope; render under `withLocale`. A caller that writes many messages in one run may pass the gym's language
 * and country, read once.
 */
export async function readReaderLocales(tx: Transaction, gymId: string, readers: readonly Readers[],
  known?: GymLocale): Promise<Locale[]> {
  const ids = [...new Set(readers.flatMap(reader => reader.memberIds ?? []))];
  const people = ids.length ? await tx.select({ id: members.id, language: members.language, leadLanguage: leads.language }).from(members)
    .leftJoin(leads, and(eq(leads.gymId, members.gymId), eq(leads.memberId, members.id)))
    .where(and(eq(members.gymId, gymId), inArray(members.id, ids)))
    // A stable order, so a message that is retried reads the same.
    .orderBy(asc(members.createdAt), asc(members.id)) : [];
  const chosen = new Map<string, { language: string; order: number }>();
  people.forEach((person, order) => {
    const language = person.language ?? person.leadLanguage;
    if (language && !chosen.has(person.id)) chosen.set(person.id, { language, order });
  });
  const own = readers.map(reader => (reader.memberIds ?? []).flatMap(id => chosen.get(id) ?? [])
    .sort((a, b) => a.order - b.order)[0]?.language);
  const homes = [...new Set(readers.flatMap((reader, index) => own[index] ? [] : reader.householdIds ?? []))];
  const recipients = await householdRecipients(tx, gymId, homes);
  const gym = known ?? await readGymLocale(tx, gymId);
  return readers.map((reader, index) => personLocale(own[index]
    ?? [...(reader.householdIds ?? [])].sort().map(id => recipients.get(id)?.language).find(Boolean), gym));
}

/** One message's locale, by the rules of `readReaderLocales`. */
export async function readReaderLocale(tx: Transaction, gymId: string, readers: Readers, known?: GymLocale): Promise<Locale> {
  return (await readReaderLocales(tx, gymId, [readers], known))[0]!;
}
