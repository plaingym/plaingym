// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
import { households, leads, members, type Transaction } from '@plaingym/db';

export interface HouseholdRecipient {
  /** The household's trimmed billing address. */
  readonly email: string;
  /** A member at that address (or the named member) opted out of email or is undeliverable. */
  readonly suppressed: boolean;
  /**
   * The reader's own language: the named member's, else that of a member whose own address is the household's. A
   * member without one counts with the language their lead chose on a public form. Null follows the gym's; give it to
   * `personLocale` and render the message under `withLocale`.
   */
  readonly language: string | null;
}

/** Called inside forGym. Null when the household has no address. `memberId` names a member who must also be
 * reachable, such as a waiver's signer. Callers decide what a missing or suppressed recipient means. */
export async function householdRecipient(tx: Transaction, gymId: string, householdId: string,
  memberId?: string): Promise<HouseholdRecipient | null> {
  return (await householdRecipients(tx, gymId, [householdId], memberId)).get(householdId) ?? null;
}

/** The same recipient rules for many households, with two queries regardless of the number of households. */
export async function householdRecipients(tx: Transaction, gymId: string, householdIds: readonly string[],
  memberId?: string): Promise<Map<string, HouseholdRecipient | null>> {
  const recipients = new Map<string, HouseholdRecipient | null>();
  const ids = [...new Set(householdIds)];
  if (!ids.length) return recipients;
  const homes = await tx.select({ id: households.id, email: households.email }).from(households)
    .where(and(eq(households.gymId, gymId), inArray(households.id, ids)));
  const rows = await tx.select({ id: members.id, householdId: members.householdId, email: members.email, optOut: members.emailOptOut, deliverable: members.emailDeliverable,
    language: members.language, leadLanguage: leads.language }).from(members)
    .leftJoin(leads, and(eq(leads.gymId, members.gymId), eq(leads.memberId, members.id)))
    .where(and(eq(members.gymId, gymId), inArray(members.householdId, ids)))
    // A stable order, so the first member at the address with a language is the same one on every send.
    .orderBy(asc(members.createdAt), asc(members.id));
  const family = rows.map(row => ({ ...row, language: row.language ?? row.leadLanguage }));
  // Address suppression is household-local, even when several households share an address.
  for (const home of homes) {
    const email = home.email?.trim();
    recipients.set(home.id, email ? { email, suppressed: false, language: null } : null);
  }
  // The named member's language wins over one found at the address, whatever order the rows come in.
  const named = new Set<string>();
  for (const member of family) {
    const recipient = recipients.get(member.householdId);
    if (!recipient) continue;
    const atAddress = member.email?.trim().toLowerCase() === recipient.email.toLowerCase();
    let next = recipient;
    if ((member.optOut || !member.deliverable) && (atAddress || member.id === memberId)) next = { ...next, suppressed: true };
    if (member.id === memberId) { named.add(member.householdId); next = { ...next, language: member.language }; }
    else if (atAddress && member.language && next.language === null && !named.has(member.householdId)) next = { ...next, language: member.language };
    if (next !== recipient) recipients.set(member.householdId, next);
  }
  return recipients;
}
