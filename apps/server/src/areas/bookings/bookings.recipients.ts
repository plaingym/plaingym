// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
import { classBookings, members, type Transaction } from '@plaingym/db';
import { householdRecipients, readLanguageReaders } from '../members/household-recipient.js';
import { readReaderLanguages } from '../members/reader-language.js';

/**
 * Class notices prefer the member's own email, then their household's billing email. `language` is the reader's own
 * (`readReaderLanguages`): the member's at their own address (else the one their lead chose), else that of whoever
 * reads the household's; a member whose own address is the household's billing address follows its one adult there.
 * Null follows the gym's.
 */
export async function readMemberNoticeEmails(tx: Transaction, gymId: string, memberIds: readonly string[]) {
  if (!memberIds.length) return [];
  // One read gives both the notice's people and what their language needs; in ID order, as the notices expect.
  const rows = (await readLanguageReaders(tx, gymId, inArray(members.id, [...memberIds])))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const homes = await householdRecipients(tx, gymId, rows.filter(person => !person.emailAddress).map(person => person.householdId));
  const reached = rows.flatMap(person => {
    if (person.anonymizedAt || person.optOut || !person.deliverable) return [];
    const home = homes.get(person.householdId);
    const address = person.emailAddress || (home && !home.suppressed ? home.email.toLowerCase() : undefined);
    return address ? [{ id: person.id, householdId: person.householdId, email: person.emailAddress, firstName: person.firstName,
      lastName: person.lastName, anonymizedAt: person.anonymizedAt, emailOptOut: person.optOut,
      emailDeliverable: person.deliverable, address }] : [];
  });
  const languages = await readReaderLanguages(tx, gymId, reached.map(person => person.email
    ? { memberIds: [person.id], address: person.address } : { householdIds: [person.householdId] }), { people: rows, homes });
  return reached.map((person, index) => ({ ...person, language: languages[index] ?? null }));
}

/** Snapshot only. The caller holds the session lock shared by every booking mutation. */
export async function readCancellationRecipients(tx: Transaction, sessionId: string): Promise<string[]> {
  const rows = await tx.select({ memberId: classBookings.memberId }).from(classBookings)
    .where(and(eq(classBookings.sessionId, sessionId), inArray(classBookings.status, ['booked', 'waitlisted'])))
    .orderBy(asc(classBookings.memberId));
  return [...new Set(rows.map(row => row.memberId))];
}
