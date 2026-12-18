// SPDX-License-Identifier: AGPL-3.0-only
// Who may check a credential: nobody below `credentials.restricted` checks one they hold, sent in, or that belongs to
// someone in a household they have a portal login for. Shared by approving, recording, editing and a proof file's change.
import { and, eq, inArray } from 'drizzle-orm';
import { householdUsers, members, staffProfiles, type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { linkedIdentity, type CredentialRecordRow, type HolderIdentity } from './holders.query.js';
import { seesRestricted, type CredentialActor } from './view.js';

/**
 * The rows the record's holder reads as theirs (`holderRecordFilter`): a member with the profiles linked to it, or a
 * profile with the member it is linked to and every profile linked to that member.
 */
export async function holderOf(tx: Transaction, record: Pick<CredentialRecordRow, 'memberId' | 'staffProfileId'>): Promise<HolderIdentity> {
  if (record.memberId) return linkedIdentity(tx, { memberId: record.memberId });
  const [profile] = await tx.select({ memberId: staffProfiles.memberId }).from(staffProfiles).where(eq(staffProfiles.id, record.staffProfileId!));
  return linkedIdentity(tx, { memberId: profile?.memberId ?? null, staffProfileId: record.staffProfileId });
}

/**
 * Checking a credential the user holds, sent in, or that belongs to a member of a household they have a portal login for
 * takes `credentials.restricted` (owners and admins): otherwise a front desk user who also coaches could meet their own
 * requirement, or a parent could check their child's. Theirs are the records on their staff profile and on the other
 * profiles linked to the member it is linked to, and every record of a member in a household where they hold a login
 * (a payer login that names no member included).
 */
export async function refuseOwnCredential(tx: Transaction, actor: CredentialActor,
  record: Pick<CredentialRecordRow, 'memberId' | 'staffProfileId' | 'submittedBy'>) {
  if (seesRestricted(actor)) return;
  const refusal = () => new AppError('forbidden', 'An owner or admin checks a credential you hold, sent in, or that belongs to your household',
    { reason: ['own_credential'] });
  if (record.submittedBy === actor.userId) throw refusal();
  const holder = await holderOf(tx, record);
  const [profile] = holder.staffProfileIds.length ? await tx.select({ id: staffProfiles.id }).from(staffProfiles)
    .where(and(eq(staffProfiles.gymId, actor.gymId), eq(staffProfiles.userId, actor.userId), inArray(staffProfiles.id, [...holder.staffProfileIds]))).limit(1) : [];
  if (profile) throw refusal();
  if (!holder.memberId) return;
  const [login] = await tx.select({ id: householdUsers.id }).from(householdUsers)
    .innerJoin(members, and(eq(members.gymId, householdUsers.gymId), eq(members.householdId, householdUsers.householdId)))
    .where(and(eq(householdUsers.gymId, actor.gymId), eq(householdUsers.userId, actor.userId), eq(members.id, holder.memberId))).limit(1);
  if (login) throw refusal();
}
