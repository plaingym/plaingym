// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, gt, inArray, isNotNull } from 'drizzle-orm';
import { forGym, members, privateBookings, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { idSchema } from '@plaingym/shared/contracts';
import { z } from 'zod';
import { clock as defaultClock } from '../../core/clock.js';
import { logError, logInfo } from '../../core/log.js';
import type { JobRegistration } from '../../core/registry.js';
import type { Jobs, JobTransaction } from '../../infra/jobs/index.js';
import { cancelPrivateBooking, type PrivateCancellation } from './cancel.js';
import { blockingBookingStatuses } from './open-times.js';

/** One erased member's booking, cancelled as the gym's by the staff user who erased them, or by the system. */
export const privateErasureCancelJob = 'privates.erasure.cancel';
export const privateErasureCancelKey = (bookingId: string) => `privates.erasure.cancel:${bookingId}`;
/**
 * Job payloads carry identifiers only: the booking, and the staff user who erased the member (absent when the system
 * did). Read from stored jobs: a newer release may add keys, which this one ignores. A payload without `userId` comes
 * only from an erasure by the system, and a release before it could read none: such a job fails there and retries.
 */
export const privateErasureCancelPayload = z.object({ bookingId: idSchema, userId: idSchema.optional() });

export interface ErasedMemberCancelOptions {
  /** The staff user who erased the member: each cancellation is theirs in the audit log. Absent, the system's. */
  readonly userId?: string | undefined;
  /** The cancellation; the runtime's `cancelPrivateBooking` by default. */
  readonly cancellation?: Pick<PrivateCancellation, 'cancel'> | undefined;
  readonly scope?: typeof forGym | undefined;
  readonly clock?: Clock | undefined;
}

/** The member's private lessons that start later and still hold their instructor's time (held or confirmed). */
const upcoming = (tx: Transaction, memberId: string, now: Date) => tx.select({ id: privateBookings.id }).from(privateBookings)
  .where(and(eq(privateBookings.memberId, memberId), inArray(privateBookings.status, [...blockingBookingStatuses]), gt(privateBookings.startsAt, now)))
  .orderBy(asc(privateBookings.startsAt), asc(privateBookings.id));

/**
 * In the erasure's own transaction: queues one durable cancellation per upcoming private lesson of the member, so a
 * cancellation the request's head start doesn't finish (a lock timeout, a database or payment error) is retried. Each
 * job waits a minute, so the head start after commit usually goes first and leaves the job nothing to do.
 */
export async function queueErasedMemberCancellations(transaction: JobTransaction, memberId: string,
  queue: { jobs: Pick<Jobs, 'enqueue'>; timezone: string; userId?: string | undefined; now: Date }) {
  for (const { id } of await upcoming(transaction.tx, memberId, queue.now))
    await queue.jobs.enqueue(privateErasureCancelJob, { bookingId: id, ...(queue.userId ? { userId: queue.userId } : {}) }, { gymId: transaction.gymId,
      timezone: queue.timezone, idempotencyKey: privateErasureCancelKey(id), maxAttempts: 25, runAt: new Date(queue.now.getTime() + 60_000) }, transaction);
}

/** The erasure cancellation, as `cancelForErasedMember` and the job make it: by the erasing staff user, or the system. */
const cancelAsGym = (cancel: PrivateCancellation['cancel'], gymId: string, bookingId: string, userId: string | undefined) =>
  cancel({ gymId }, { bookingId, by: 'gym', actor: userId ? { kind: 'staff', userId } : { kind: 'system' }, erasure: true });

/**
 * After a member's erasure commits: cancels each of their private lessons that starts later and still holds its
 * instructor's time (held or confirmed) as the gym's cancellation, so the credit comes back, the unpaid invoice is voided
 * or the payment refunded, and the time is free again. The erased student gets no email. A head start on the jobs the
 * erasure queued: a booking that fails is logged with identifiers only, the others go on, and its job tries again;
 * nothing here fails the committed erasure.
 */
export async function cancelForErasedMember(gymId: string, memberId: string, options: ErasedMemberCancelOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const cancel = options.cancellation?.cancel ?? cancelPrivateBooking;
  const cancelled: string[] = [], failed: string[] = [];
  let bookingIds: string[];
  try {
    const now = clock.now();
    bookingIds = (await scope(gymId, tx => upcoming(tx, memberId, now))).map(row => row.id);
  } catch (error) {
    logError('members.erasure.private_lessons_failed', { gymId, memberId }, error);
    return { cancelled, failed };
  }
  for (const bookingId of bookingIds) {
    try {
      await cancelAsGym(cancel, gymId, bookingId, options.userId);
      cancelled.push(bookingId);
    } catch (error) {
      failed.push(bookingId);
      logError('members.erasure.private_cancel_failed', { gymId, memberId, bookingId }, error);
    }
  }
  return { cancelled, failed };
}

/**
 * The queued erasure cancellation of one booking. A booking that no longer holds its time (the head start or staff
 * cancelled it, or it was released) or whose member isn't erased is left as it is; one the cancellation refuses (the
 * lesson has ended since) is done. Anything else throws, so the job tries again.
 */
export function createErasureCancelJobs(options: { cancellation?: () => Pick<PrivateCancellation, 'cancel'>; scope?: typeof forGym } = {}): readonly JobRegistration[] {
  return [{ id: privateErasureCancelJob, async handler(payload, context) {
    const { bookingId, userId } = privateErasureCancelPayload.parse(payload), gymId = context.gymId, scope = options.scope ?? forGym;
    const [row] = await scope(gymId, tx => tx.select({ id: privateBookings.id }).from(privateBookings)
      .innerJoin(members, and(eq(members.gymId, privateBookings.gymId), eq(members.id, privateBookings.memberId)))
      .where(and(eq(privateBookings.id, bookingId), inArray(privateBookings.status, [...blockingBookingStatuses]), isNotNull(members.anonymizedAt))));
    if (!row) return;
    try { await cancelAsGym(options.cancellation?.().cancel ?? cancelPrivateBooking, gymId, bookingId, userId); }
    catch (error) {
      if (!(error instanceof AppError && error.code === 'conflict' && (error.details as { reason?: unknown } | undefined)?.reason)) throw error;
      logInfo('members.erasure.private_cancel_refused', { gymId, bookingId });
    }
  } }];
}
export const jobs: readonly JobRegistration[] = createErasureCancelJobs();
