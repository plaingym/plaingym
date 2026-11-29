// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from 'drizzle-orm';
import { householdUsers, type Transaction } from '@plaingym/db';
import { notFound } from '../../core/interfaces/common.js';
import type { PortalIdentity } from '../../core/interfaces/member-household.js';

/** Who acts in a portal write: the gym it runs in and the signed-in login (null for any actor that isn't a login). */
export interface PortalActing { readonly gymId: string; readonly userId: string | null }
/** The member a portal write is for, read with the member's row locked. */
export interface PortalStudent {
  readonly id: string;
  readonly householdId: string;
  readonly status: string;
  readonly anonymizedAt: Date | null;
}

/**
 * The check a portal login's private lesson write (a booking or a cancellation) makes again once the member is locked:
 * the identity is the acting gym's and the acting login's, the member is still in the identity's household and not
 * erased, and the login still has a grant there that reaches the member (a payer reaches every member of the household,
 * a member login only its own member). A `cancelled` member isn't bookable, but the household can still cancel the
 * lessons it booked for them before. Anything else is 404, so a login learns nothing about a member it no longer
 * reaches, and the caller writes nothing.
 */
export async function requirePortalStudent(tx: Transaction, acting: PortalActing, identity: PortalIdentity, member: PortalStudent,
  write: 'book' | 'cancel') {
  if (identity.gymId !== acting.gymId || acting.userId === null || identity.userId !== acting.userId) notFound();
  if (member.householdId !== identity.householdId || member.anonymizedAt || (write === 'book' && member.status === 'cancelled')) notFound();
  const [login] = await tx.select({ scope: householdUsers.scope, memberId: householdUsers.memberId }).from(householdUsers)
    .where(and(eq(householdUsers.userId, identity.userId), eq(householdUsers.householdId, identity.householdId))).for('share');
  if (!login || (login.scope !== 'payer' && (login.scope !== 'member' || login.memberId !== member.id))) notFound();
}
