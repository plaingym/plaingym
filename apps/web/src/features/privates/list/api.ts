// SPDX-License-Identifier: AGPL-3.0-only
import * as c from '@plaingym/shared/contracts';
import { memberRequest } from '../../members/api.js';

/** The most bookings one range shows: the server's page size times the pages followed. */
export const listCap = 1000;
export const privateLessonsClient = {
  /**
   * Every booking starting in [from, to), following the server's pages up to `listCap`; `more` when the tenth page was
   * full and the server has more than were read.
   */
  async list(from: string, to: string, signal?: AbortSignal) {
    const rows: c.StaffPrivateBooking[] = [];
    let total = 0;
    for (let offset = 0; offset < listCap; offset += 100) {
      const params = new URLSearchParams({ from, to, limit: '100', offset: String(offset) });
      const page = await memberRequest(c.staffPrivateBookingListResponseSchema, `${c.privatesListContracts.list.path}?${params}`, 'GET', undefined, signal);
      rows.push(...page.data);
      total = page.pagination.total;
      if (offset + page.data.length >= total || !page.data.length) return { rows, total, more: false };
    }
    return { rows, total, more: total > rows.length };
  },
  /** Every private lesson instructor, active or not, following the server's pages. */
  async instructors(signal?: AbortSignal) {
    const rows: c.PrivateInstructor[] = [];
    for (let offset = 0; ; offset += 100) {
      const params = new URLSearchParams({ limit: '100', offset: String(offset) });
      const page = await memberRequest(c.privateInstructorListResponseSchema, `${c.privatesCatalogContracts.listInstructors.path}?${params}`, 'GET', undefined, signal);
      rows.push(...page.data);
      if (offset + page.data.length >= page.pagination.total || !page.data.length) return rows;
    }
  },
  async mark(booking: c.StaffPrivateBooking, status: c.PrivateAttendanceRequest['status']) {
    return (await memberRequest(c.staffPrivateBookingResponseSchema, `/api/privates/bookings/${booking.id}/attendance`, 'POST',
      c.privateAttendanceRequestSchema.parse({ status, revision: booking.revision }))).data;
  },
  async cancel(booking: c.StaffPrivateBooking, by: c.PrivateCancelRequest['by']) {
    return (await memberRequest(c.privateCancelResponseSchema, `/api/privates/bookings/${booking.id}/cancel`, 'POST',
      c.privateCancelRequestSchema.parse({ by, revision: booking.revision }))).data;
  },
};
export type PrivateLessonsClient = typeof privateLessonsClient;

/** Whether the pack lot of the credit a booking spent has expired at `now`: unusable from its exact expiry instant. */
export const creditExpiredAt = (creditExpiresAt: string | null, now: Date) => creditExpiresAt !== null && Date.parse(creditExpiresAt) <= now.getTime();
/**
 * What cancelling now as `by` would do, as the dialog shows it before asking; null when the server would refuse. A
 * credit the cancellation would give back stays used while its pack stands refunded (`withheld`), as the server checks
 * first, and doesn't come back once its lot has expired at `now`, unless the gym cancels: that grants a fresh credit.
 */
export function cancelPreview(booking: c.StaffPrivateBooking, by: c.PrivateCancelledByKind, now: Date): c.PrivateCancelEffect | 'withheld' | null {
  const decision = c.privateCancelDecision({ status: booking.status, startsAt: new Date(booking.startsAt), endsAt: new Date(booking.endsAt),
    cutoffAt: new Date(booking.cutoffAt), lateCancelKeeps: booking.lateCancelKeeps }, by, now);
  if (decision.refused) return null;
  if (decision.returns && booking.payment === 'credit' && booking.creditWithheld) return 'withheld';
  return c.privateCancelEffect(c.privateCancelOutcomeFor(decision.returns, booking.payment, booking.invoiceStatus,
    by !== 'gym' && creditExpiredAt(booking.creditExpiresAt, now)), booking.payment, booking.invoiceStatus);
}
