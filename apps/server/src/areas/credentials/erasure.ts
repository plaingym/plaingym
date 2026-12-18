// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, or } from 'drizzle-orm';
import { credentialRecords, credentialTypes, staffProfiles, writeAudit, type Transaction } from '@plaingym/db';
import type { MutationContext } from '../../core/interfaces/common.js';
import { recordAudit } from './view.js';

/**
 * A member's erasure or deletion removes every credential record on the member (their reminder sends go with them) in
 * the caller's transaction. An erasure also names the staff profiles that were linked to the member, which it holds
 * locked: records made on a profile before its link are still on it, and are the same person's. Returns how many went and
 * the proof files' keys, which the caller releases after commit with the member's other files.
 */
export async function eraseMemberCredentials(tx: Transaction, gymId: string, memberId: string,
  staffProfileIds: readonly string[] = []): Promise<{ count: number; files: string[] }> {
  const removed = await tx.delete(credentialRecords).where(and(eq(credentialRecords.gymId, gymId),
    or(eq(credentialRecords.memberId, memberId), staffProfileIds.length ? inArray(credentialRecords.staffProfileId, [...staffProfileIds]) : undefined)))
    .returning({ proofKey: credentialRecords.proofKey });
  return { count: removed.length, files: removed.map(row => row.proofKey).filter((key): key is string => key !== null) };
}

/**
 * Before a member added by mistake is deleted (never on erasure), the records of a type staff hold (`staff` or `both`)
 * move from the member to the linked staff profile, the oldest by ID when several are linked, so a coach keeps them:
 * proof file, reminder sends and history included, one `credential.record.moved` audit row each, in the caller's
 * transaction. Members' own types stay on the member for `eraseMemberCredentials`. Locks the profile and the records
 * moved; the member is already locked, as `landing` in `records.ts` expects. Returns the IDs moved.
 */
export async function keepStaffCredentials(tx: Transaction, context: MutationContext, memberId: string, now: Date): Promise<string[]> {
  const [profile] = await tx.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.memberId, memberId))
    .orderBy(asc(staffProfiles.id)).limit(1).for('update');
  if (!profile) return [];
  return moveStaffCredentials(tx, { gymId: context.gymId, actor: context.actor }, memberId, profile.id, now);
}

/**
 * Moves the member's records of a type staff hold (`staff` or `both`) to the staff profile, proof file, reminder sends and
 * history included, one `credential.record.moved` audit row each, in the caller's transaction. The caller holds the
 * member's lock, then the profile's, the order `landing` in `records.ts` and member deletion take them; this locks the
 * records moved. Returns their IDs.
 */
export async function moveStaffCredentials(tx: Transaction, context: Pick<MutationContext, 'gymId' | 'actor'>, memberId: string,
  staffProfileId: string, now: Date): Promise<string[]> {
  const staffTypes = tx.select({ id: credentialTypes.id }).from(credentialTypes).where(inArray(credentialTypes.holders, ['staff', 'both']));
  const held = await tx.select().from(credentialRecords)
    .where(and(eq(credentialRecords.memberId, memberId), inArray(credentialRecords.typeId, staffTypes)))
    .orderBy(asc(credentialRecords.id)).for('update');
  const moved: string[] = [];
  for (const before of held) {
    const [row] = await tx.update(credentialRecords).set({ memberId: null, staffProfileId, revision: before.revision + 1 })
      .where(eq(credentialRecords.id, before.id)).returning();
    await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
      ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
      action: 'credential.record.moved', targetType: 'credential_record', targetId: row!.id,
      before: recordAudit(before), after: recordAudit(row!), occurredAt: now, createdAt: now });
    moved.push(row!.id);
  }
  return moved;
}
