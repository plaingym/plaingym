// SPDX-License-Identifier: AGPL-3.0-only
// The language of whoever reads a message to members: an announcement or a class notice, at an email address or a phone.
import { inArray } from 'drizzle-orm';
import { members, type Transaction } from '@plaingym/db';
import { personLocale, type GymLocale, type Locale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import { addressLanguage, householdRecipients, readLanguageReaders, type HouseholdRecipient } from './household-recipient.js';

type ReaderRow = Awaited<ReturnType<typeof readLanguageReaders>>[number];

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
 * Each message's reader's own language, in the order given; null follows the gym's. When one of its members chose a
 * language (their own, else the one their lead chose on a public form), the choice among them (`addressLanguage`: a
 * payer among them decides, else only a language they all have); else its households' email reader
 * (`householdRecipients`). The query count doesn't grow with the number of messages. Called inside the gym's scope.
 * A caller that has already read the members (`readLanguageReaders`, covering every member ID given) or the
 * households (`householdRecipients`) passes them in `known`, so they aren't read twice.
 */
export async function readReaderLanguages(tx: Transaction, gymId: string, readers: readonly Readers[], known: {
  readonly people?: readonly ReaderRow[]; readonly homes?: ReadonlyMap<string, HouseholdRecipient | null>;
} = {}): Promise<(string | null)[]> {
  const ids = [...new Set(readers.flatMap(reader => reader.memberIds ?? []))];
  const rows = known.people ?? (ids.length ? await readLanguageReaders(tx, gymId, inArray(members.id, ids)) : []);
  const people = new Map(rows.filter(person => !person.anonymizedAt).map(person => [person.id, person]));
  const own = readers.map(reader => {
    const reached = [...new Set(reader.memberIds ?? [])].flatMap(id => people.get(id) ?? []);
    return reached.some(person => person.language) ? { language: addressLanguage(reached) } : undefined;
  });
  const homes = [...new Set(readers.flatMap((reader, index) => own[index] ? [] : reader.householdIds ?? []))];
  const recipients = new Map(known.homes);
  for (const [id, recipient] of await householdRecipients(tx, gymId, homes.filter(id => !recipients.has(id)))) recipients.set(id, recipient);
  return readers.map((reader, index) => own[index] ? own[index].language
    : [...(reader.householdIds ?? [])].sort().map(id => recipients.get(id)?.language).find(Boolean) ?? null);
}

/**
 * The locale each message is written in, in the order given: its reader's language (`readReaderLanguages`), else the
 * gym's. Render under `withLocale`. A caller that writes many messages in one run may pass the gym's language and
 * country, read once.
 */
export async function readReaderLocales(tx: Transaction, gymId: string, readers: readonly Readers[],
  known?: GymLocale): Promise<Locale[]> {
  const languages = await readReaderLanguages(tx, gymId, readers);
  const gym = known ?? await readGymLocale(tx, gymId);
  return languages.map(language => personLocale(language, gym));
}

/** One message's locale, by the rules of `readReaderLocales`. */
export async function readReaderLocale(tx: Transaction, gymId: string, readers: Readers, known?: GymLocale): Promise<Locale> {
  return (await readReaderLocales(tx, gymId, [readers], known))[0]!;
}
