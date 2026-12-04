// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { gyms, RevisionConflictError } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import type { OperatorServices } from './operator.js';

/**
 * Deletes a gym and its uploads for the install's operator, through the staff Settings delete's service and in its
 * order: mark the gym `deleting` (audited with the `operator` actor), wait for its jobs, remove every upload under its
 * prefix, delete its rows. `slug` repeats the gym's slug as confirmation; a mismatch is a conflict and changes nothing.
 * An active or suspended gym can be deleted. A deletion that failed after the mark leaves the gym `deleting`, and the
 * same call takes it on again from the drain. Deletions of one gym may overlap: the call succeeds if the gym is gone
 * when it finishes or fails, and one that finds another's mark takes the gym on from the drain beside it.
 */
export function createOperatorGymDelete(services: Pick<OperatorServices, 'system' | 'gymDelete'>) {
  return async (gymId: string, slug: string): Promise<void> => {
    const read = async () => (await services.system((tx) => tx.select({ slug: gyms.slug, status: gyms.status, revision: gyms.revision })
      .from(gyms).where(eq(gyms.id, gymId))))[0];
    let gym = await read();
    if (!gym) throw new AppError('not_found', 'Gym not found');
    for (;;) {
      if (gym.slug !== slug) throw new AppError('conflict', "The slug doesn't match the gym's slug", { reason: ['slug_mismatch'] });
      try {
        // The revision read here makes the service refuse a gym changed since (a conflict), so the slug checked is the one deleted.
        await services.gymDelete.remove(gymId, gym.revision, undefined, { actor: 'operator', retry: true });
        return;
      } catch (error) {
        // If the gym can't be read again, the deletion's own error is the one to answer.
        const now = await read().catch(() => { throw error; });
        // Another deletion removed the gym while this one ran. Its rows go only after its uploads, so nothing is left.
        if (!now) return;
        // Another deletion marked the gym after the read above: go round again with the gym as it is now. Any other change
        // stays a conflict.
        if (!(error instanceof RevisionConflictError) || now.status !== 'deleting' || now.revision === gym.revision) throw error;
        gym = now;
      }
    }
  };
}
