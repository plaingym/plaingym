// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { forGym, privateBookings } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { clock as defaultClock } from '../../core/clock.js';
import { logError } from '../../core/log.js';
import { cancelPrivateBooking, type PrivateCancellation } from './cancel.js';
import { blockingBookingStatuses } from './open-times.js';

export interface ErasedMemberCancelOptions {
  /** The staff user who erased the member: each cancellation is theirs in the audit log. */
  readonly userId: string;
  /** The cancellation; the runtime's `cancelPrivateBooking` by default. */
  readonly cancellation?: Pick<PrivateCancellation, 'cancel'> | undefined;
  readonly scope?: typeof forGym | undefined;
  readonly clock?: Clock | undefined;
}

/**
 * After a member's erasure commits: cancels each of their private lessons that starts later and still holds its
 * instructor's time (held or confirmed) as the gym's cancellation, so the credit comes back, the unpaid invoice is voided
 * or the payment refunded, and the time is free again. The erased student gets no email. A booking that fails is logged
 * with identifiers only and the others go on; nothing here fails the committed erasure.
 */
export async function cancelForErasedMember(gymId: string, memberId: string, options: ErasedMemberCancelOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const cancel = options.cancellation?.cancel ?? cancelPrivateBooking;
  const cancelled: string[] = [], failed: string[] = [];
  let bookingIds: string[];
  try {
    const now = clock.now();
    bookingIds = (await scope(gymId, tx => tx.select({ id: privateBookings.id }).from(privateBookings)
      .where(and(eq(privateBookings.memberId, memberId), inArray(privateBookings.status, [...blockingBookingStatuses]), gt(privateBookings.startsAt, now)))
      .orderBy(asc(privateBookings.startsAt), asc(privateBookings.id)))).map(row => row.id);
  } catch (error) {
    logError('members.erasure.private_lessons_failed', { gymId, memberId }, error);
    return { cancelled, failed };
  }
  for (const bookingId of bookingIds) {
    try {
      await cancel({ gymId }, { bookingId, by: 'gym', actor: { kind: 'staff', userId: options.userId }, erasure: true });
      cancelled.push(bookingId);
    } catch (error) {
      failed.push(bookingId);
      logError('members.erasure.private_cancel_failed', { gymId, memberId, bookingId }, error);
    }
  }
  return { cancelled, failed };
}
