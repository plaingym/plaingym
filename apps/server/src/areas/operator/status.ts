// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { auditActor, auditEvents, gyms, revisionGuard, assertRevised, writeAudit, type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import type { OperatorServices } from './operator.js';

/**
 * Suspend pauses an `active` gym, keeping its data, sessions and queued jobs; resume makes a `suspended` gym `active`
 * again, unless a deletion of it started since it was last suspended.
 */
export type GymStatusAction = 'suspend' | 'resume';
export interface GymStatusResult { readonly gymId: string; readonly status: 'active' | 'suspended' }

const transitions = {
  suspend: { from: 'active', to: 'suspended', audit: 'gym.suspended' },
  resume: { from: 'suspended', to: 'active', audit: 'gym.resumed' },
} as const;

/**
 * Whether a deletion of a `suspended` gym started at or after its last suspend, or the gym has such a start and no suspend.
 * Earlier releases marked a gym `suspended` while deleting it, so one whose deletion failed partway may have lost
 * uploads and must not become `active` again.
 */
async function deletionStarted(tx: Transaction, gymId: string): Promise<boolean> {
  const [last] = await tx.select({ action: auditEvents.action }).from(auditEvents)
    .where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.targetId, gymId),
      inArray(auditEvents.action, ['gym.deletion_started', 'gym.suspended'])))
    // At the same instant the deletion's start sorts first: refusing keeps the gym as it is.
    .orderBy(desc(auditEvents.occurredAt), asc(auditEvents.action)).limit(1);
  return last?.action === 'gym.deletion_started';
}

/**
 * Changes a gym's status for the operator. The gym row is locked, so a concurrent deletion either sees the new revision
 * (and conflicts) or has already marked the gym `deleting` (and this answers 409). The same status again changes
 * nothing and writes no audit row. Only the gym's status, revision and `updated_at` change, with one audit row.
 */
export function createGymStatusService(services: Pick<OperatorServices, 'scope' | 'clock'>) {
  return async (gymId: string, action: GymStatusAction): Promise<GymStatusResult> => {
    const transition = transitions[action];
    return services.scope(gymId, async (tx) => {
      const [gym] = await tx.select({ status: gyms.status, revision: gyms.revision }).from(gyms).where(eq(gyms.id, gymId)).for('update');
      if (!gym) throw new AppError('not_found', 'Gym not found.');
      if (gym.status === transition.to) return { gymId, status: transition.to };
      if (gym.status !== transition.from)
        throw new AppError('conflict', `A ${gym.status} gym can't be ${action === 'suspend' ? 'suspended' : 'resumed'}.`,
          { status: [gym.status] });
      if (action === 'resume' && await deletionStarted(tx, gymId))
        throw new AppError('conflict', "A gym whose deletion started can't be resumed. Delete it to finish.",
          { reason: ['deletion_started'] });
      const now = services.clock.now(), guard = revisionGuard(gyms.revision, gym.revision);
      assertRevised(await tx.update(gyms).set({ status: transition.to, revision: guard.next, updatedAt: now })
        .where(and(eq(gyms.id, gymId), guard.matches)).returning({ revision: gyms.revision }));
      await writeAudit(tx, { gymId, ...auditActor({ kind: 'operator' }), action: transition.audit, targetType: 'gym', targetId: gymId,
        occurredAt: now });
      return { gymId, status: transition.to };
    });
  };
}
