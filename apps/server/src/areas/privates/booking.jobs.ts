// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { forGym } from '@plaingym/db';
import { idSchema } from '@plaingym/shared/contracts';
import type { JobRegistration } from '../../core/registry.js';
import { configuredPrivateBookings, dueHolds, holdReleaseJob, holdSweepJob, type PrivateBookingService } from './booking.js';
import { confirmedNoticeJob, lateRefundNoticeJob } from './booking.notices.js';

/** Read from a stored job: a newer release may add keys, which this one ignores after a rollback. */
const releasePayload = z.object({ bookingId: idSchema });

/**
 * A booking's notices and its hold's release. They run whether or not the gym has private lessons on, so a hold made
 * before private lessons were turned off is still released and a payment for it is still confirmed and told.
 */
export function createPrivateBookingJobs(read: () => PrivateBookingService | undefined = configuredPrivateBookings,
  scope: typeof forGym = forGym): readonly JobRegistration[] {
  const service = () => read() ?? (() => { throw new Error('Private lesson booking jobs are not configured'); })();
  return [
    { id: confirmedNoticeJob, lane: 'notices', async handler(payload, context) { await service().notices.sendConfirmation(context.gymId, payload); } },
    { id: lateRefundNoticeJob, lane: 'notices', async handler(payload, context) { await service().notices.sendLateRefund(context.gymId, payload); } },
    { id: holdReleaseJob, async handler(payload, context) { await service().releaseDue(context.gymId, releasePayload.parse(payload).bookingId); } },
    { id: holdSweepJob, cron: '*/5 * * * *', async handler(_payload, context) {
      // Only the configured service creates holds, so an install without it has none to release.
      if (!read() && !(await dueHolds(scope, context.gymId, context.clock.now(), 1)).length) return;
      await service().sweepHolds(context.gymId);
    } },
  ];
}
export const jobs: readonly JobRegistration[] = createPrivateBookingJobs();
