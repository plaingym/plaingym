// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { gyms } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import type { OperatorServices } from './operator.js';

/**
 * Deletes a gym and its uploads for the install's operator, through the staff Settings delete's service and in its
 * order: mark the gym `deleting` (audited with the `operator` actor), wait for its jobs, remove every upload under its
 * prefix, delete its rows. `slug` repeats the gym's slug as confirmation; a mismatch is a conflict and changes nothing.
 * An active or suspended gym can be deleted. A deletion that failed after the mark leaves the gym `deleting`, and the
 * same call takes it on again from the drain.
 */
export function createOperatorGymDelete(services: Pick<OperatorServices, 'system' | 'gymDelete'>) {
  return async (gymId: string, slug: string): Promise<void> => {
    const [gym] = await services.system((tx) => tx.select({ slug: gyms.slug, revision: gyms.revision }).from(gyms)
      .where(eq(gyms.id, gymId)));
    if (!gym) throw new AppError('not_found', 'Gym not found');
    if (gym.slug !== slug) throw new AppError('conflict', "The slug doesn't match the gym's slug", { reason: ['slug_mismatch'] });
    // The revision read here makes the service refuse a gym changed since (a conflict), so the slug checked is the one deleted.
    await services.gymDelete.remove(gymId, gym.revision, undefined, { actor: 'operator', retry: true });
  };
}
