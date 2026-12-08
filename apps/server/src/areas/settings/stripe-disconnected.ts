// SPDX-License-Identifier: AGPL-3.0-only
import type { forGym } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { JobDeferred } from '../../infra/jobs/index.js';
import { lastSavedStripeMode } from '../billing/stripe-writes.js';
import { stripeConfigStored } from './go-live.restore.js';

/**
 * Runs a job's cleanup at Stripe (an erased customer's redaction, a removed card's detach). With Stripe disconnected, the
 * cleanup is still owed to the account: the job waits for a key instead of using up its attempts, so connecting the
 * account again finishes it. A gym that never saved a key fails as before.
 */
export async function untilStripeConnected<T>(scope: typeof forGym, gymId: string, work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof AppError && error.code === 'unavailable' && await scope(gymId, async tx =>
      !await stripeConfigStored(tx, gymId) && await lastSavedStripeMode(tx, gymId) !== null))
      throw new JobDeferred('Stripe is disconnected', { cause: error });
    throw error;
  }
}
