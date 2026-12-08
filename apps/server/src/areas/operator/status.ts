// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from 'drizzle-orm';
import { auditActor, gyms, readGymMarker, revisionGuard, assertRevised, setGymMarkerLatest, writeAudit, type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { ensureCaughtUp } from '../health/audit-catchup.steps.js';
import { gymMarkersCatchup } from '../health/markers.catchup.js';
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
 * Whether a deletion of a `suspended` gym started at or after its last suspend, or the gym has such a start and no suspend,
 * from the gym's markers of its latest deletion start and latest suspend. Earlier releases marked a gym `suspended` while
 * deleting it, so one whose deletion failed partway may have lost uploads and must not become `active` again.
 */
async function deletionStarted(tx: Transaction, gymId: string): Promise<boolean> {
  const started = await readGymMarker(tx, 'gym.deletion_started', gymId);
  const suspended = started && await readGymMarker(tx, 'gym.suspended', gymId);
  // At the same instant the deletion's start counts as after the suspend: refusing keeps the gym as it is.
  return started !== undefined && (suspended === undefined || started >= suspended);
}

/**
 * Changes a gym's status for the operator. The gym row is locked, so a concurrent deletion either sees the new revision
 * (and conflicts) or has already marked the gym `deleting` (and this answers 409). The same status again changes
 * nothing and writes no audit row. Only the gym's status, revision and `updated_at` change, with one audit row, and a
 * suspend also moves the gym's `gym.suspended` marker to its time. A resume first catches a suspended gym up with the audit
 * rows an earlier release wrote: its jobs don't run, so nothing else has. If the markers step fails, a deletion's start may
 * be missing, so the resume answers 503 and the gym stays suspended; another step's failure doesn't stop it.
 */
export function createGymStatusService(services: Pick<OperatorServices, 'scope' | 'clock'> & {
  /** Returns the keys of the catch-up steps that failed. */
  caughtUp?: (gymId: string) => Promise<readonly string[]>;
}) {
  const caughtUp = services.caughtUp ?? (gymId => ensureCaughtUp(gymId, services.scope));
  return async (gymId: string, action: GymStatusAction): Promise<GymStatusResult> => {
    const transition = transitions[action];
    if (action === 'resume') {
      const [gym] = await services.scope(gymId, tx => tx.select({ status: gyms.status }).from(gyms).where(eq(gyms.id, gymId)));
      if (gym?.status === 'suspended' && (await caughtUp(gymId)).includes(gymMarkersCatchup.key))
        throw new AppError('unavailable', "Couldn't check whether a deletion of this gym started, so it stays suspended. Try again.");
    }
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
      // A resume compares the gym's latest suspend with its latest deletion start.
      if (action === 'suspend') await setGymMarkerLatest(tx, { gymId, key: 'gym.suspended', subjectId: gymId, at: now });
      return { gymId, status: transition.to };
    });
  };
}
