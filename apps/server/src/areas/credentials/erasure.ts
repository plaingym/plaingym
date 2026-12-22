// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, inArray, or } from 'drizzle-orm';
import { credentialRecords, credentialTypes, staffProfiles, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, canStaff, type StaffRole } from '@plaingym/shared';
import { sharedCredentialSchema, type SharedCredential } from '@plaingym/shared/contracts';
import type { MutationContext } from '../../core/interfaces/common.js';
import { judging, recordState } from './state.js';
import { recordAudit, seesRestricted, type CredentialTypeRow } from './view.js';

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

/** Whether someone with these roles is shown, and picks, the records of a type both members and staff hold. */
const picks = (roles: readonly StaffRole[], type: Pick<CredentialTypeRow, 'holders' | 'restricted'>) =>
  type.holders === 'both' && canStaff(roles, 'credentials.read') && (!type.restricted || seesRestricted({ roles }));

/**
 * The member's records of a type both members and staff hold, which whoever edits a linked profile's member picks from:
 * by type, newest first, every status. Undefined for someone who may not see credentials; a restricted type's records
 * are left out for someone who may not see those.
 */
export async function sharedCredentials(tx: Transaction, reader: { roles: readonly StaffRole[]; today: string }, memberId: string): Promise<SharedCredential[] | undefined> {
  if (!canStaff(reader.roles, 'credentials.read')) return undefined;
  const rows = await tx.select({ record: credentialRecords, type: credentialTypes }).from(credentialRecords)
    .innerJoin(credentialTypes, and(eq(credentialTypes.gymId, credentialRecords.gymId), eq(credentialTypes.id, credentialRecords.typeId)))
    .where(and(eq(credentialRecords.memberId, memberId), eq(credentialTypes.holders, 'both')))
    .orderBy(asc(credentialTypes.name), asc(credentialTypes.id), desc(credentialRecords.createdAt), desc(credentialRecords.id));
  return rows.filter(({ type }) => picks(reader.roles, type)).map(({ record, type }) => sharedCredentialSchema.parse({
    id: record.id, typeName: type.name, issuedOn: record.issuedOn, expiresOn: record.expiresOn, expires: type.expires,
    status: record.status, state: recordState(record, reader.today, judging(type)) }));
}

/** Which records a move takes: all of them or none by default, and for those `roles` may pick, the choice when there is one. */
export interface CredentialMove {
  readonly byDefault: boolean;
  readonly choice?: { readonly move: readonly string[]; readonly keep: readonly string[] } | undefined;
  readonly roles: readonly StaffRole[];
}

/**
 * Moves the member's records of a type staff hold (`staff` or `both`) to the staff profile, proof file, reminder sends and
 * history included, one `credential.record.moved` audit row each, in the caller's transaction. A choice sorts the
 * records of `both` types into those that move and those that stay; it is refused as `credentials_changed`, moving
 * nothing, unless it names exactly the ones `sharedCredentials` lists now. The caller holds the member's lock, then the
 * profile's, the order `landing` in `records.ts` and member deletion take them; this locks the records. Returns the
 * IDs moved.
 */
export async function moveStaffCredentials(tx: Transaction, context: Pick<MutationContext, 'gymId' | 'actor'>, memberId: string,
  staffProfileId: string, now: Date, { byDefault, choice, roles }: CredentialMove = { byDefault: true, roles: [] }): Promise<string[]> {
  const types = await tx.select({ id: credentialTypes.id, holders: credentialTypes.holders, restricted: credentialTypes.restricted })
    .from(credentialTypes).where(inArray(credentialTypes.holders, ['staff', 'both']));
  const held = await tx.select().from(credentialRecords)
    .where(and(eq(credentialRecords.memberId, memberId), inArray(credentialRecords.typeId, types.map(type => type.id))))
    .orderBy(asc(credentialRecords.id)).for('update');
  let moving = byDefault ? held : [];
  if (choice) {
    const pickable = new Set(types.filter(type => picks(roles, type)).map(type => type.id));
    const offered = held.filter(row => pickable.has(row.typeId)), move = new Set(choice.move), named = new Set([...choice.move, ...choice.keep]);
    // As many names as records, none twice and every record named: nothing else was named either.
    if (choice.move.length + choice.keep.length !== offered.length || !offered.every(row => named.has(row.id)))
      throw new AppError('conflict', 'The member\'s credentials changed; check them again', { reason: ['credentials_changed'] });
    moving = held.filter(row => pickable.has(row.typeId) ? move.has(row.id) : byDefault);
  }
  const moved: string[] = [];
  for (const before of moving) {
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
