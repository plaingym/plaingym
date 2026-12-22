// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, or } from 'drizzle-orm';
import { announcementOptOuts, members, type Transaction } from '@plaingym/db';
import type { Member } from '@plaingym/shared/contracts';
import { lockWithoutWaiting } from './erasure-locks.js';

type Holder = { id: string; householdId: string; emailAddress: string | null; anonymizedAt: Date | null };
const readHolder = async (tx: Transaction, id: string): Promise<Holder | undefined> =>
  (await tx.select({ id: members.id, householdId: members.householdId, emailAddress: members.emailAddress, anonymizedAt: members.anonymizedAt })
    .from(members).where(eq(members.id, id)))[0];
/** The member themselves, and whoever shares their address: any one opt-out there holds announcements to it back. */
const atAddress = (member: Holder) => or(eq(members.id, member.id), member.emailAddress ? eq(members.emailAddress, member.emailAddress) : undefined);

/** Whether an announcement opt-out in the member's household, or in another one, holds their address back. An erased member has none. */
export async function readAnnouncementOptOut(tx: Transaction, id: string): Promise<NonNullable<Member['announcementOptOut']>> {
  const member = await readHolder(tx, id);
  if (!member || member.anonymizedAt) return { household: false, elsewhere: false };
  const homes = await tx.selectDistinct({ id: members.householdId }).from(announcementOptOuts)
    .innerJoin(members, eq(members.id, announcementOptOuts.memberId)).where(atAddress(member));
  return { household: homes.some(home => home.id === member.householdId), elsewhere: homes.some(home => home.id !== member.householdId) };
}

/**
 * Deletes the announcement opt-outs of the member and of their household's members at the same address, and returns whose
 * they were. The caller holds the household and the member, so the others are locked without waiting (`restartWhileBusy`).
 */
export async function deleteAnnouncementOptOuts(tx: Transaction, id: string): Promise<string[]> {
  const member = await readHolder(tx, id);
  if (!member) return [];
  const optedOut = tx.select({ id: announcementOptOuts.memberId }).from(announcementOptOuts);
  const held = await lockWithoutWaiting(tx, members, and(eq(members.householdId, member.householdId), atAddress(member), inArray(members.id, optedOut)), 'update');
  if (!held.length) return [];
  const deleted = await tx.delete(announcementOptOuts).where(inArray(announcementOptOuts.memberId, held)).returning({ id: announcementOptOuts.memberId });
  return deleted.map(row => row.id).sort();
}
