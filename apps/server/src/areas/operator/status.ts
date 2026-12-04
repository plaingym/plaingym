// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from 'drizzle-orm';
import { auditActor, gyms, revisionGuard, assertRevised, writeAudit } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import type { OperatorServices } from './operator.js';

/** Suspend pauses an `active` gym, keeping its data, sessions and queued jobs; resume makes a `suspended` gym `active` again. */
export type GymStatusAction = 'suspend' | 'resume';
export interface GymStatusResult { readonly gymId: string; readonly status: 'active' | 'suspended' }

const transitions = {
  suspend: { from: 'active', to: 'suspended', audit: 'gym.suspended' },
  resume: { from: 'suspended', to: 'active', audit: 'gym.resumed' },
} as const;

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
      const now = services.clock.now(), guard = revisionGuard(gyms.revision, gym.revision);
      assertRevised(await tx.update(gyms).set({ status: transition.to, revision: guard.next, updatedAt: now })
        .where(and(eq(gyms.id, gymId), guard.matches)).returning({ revision: gyms.revision }));
      await writeAudit(tx, { gymId, ...auditActor({ kind: 'operator' }), action: transition.audit, targetType: 'gym', targetId: gymId,
        occurredAt: now });
      return { gymId, status: transition.to };
    });
  };
}
