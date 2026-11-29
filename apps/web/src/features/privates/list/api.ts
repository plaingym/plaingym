// SPDX-License-Identifier: AGPL-3.0-only
import * as c from '@plaingym/shared/contracts';
import { memberRequest } from '../../members/api.js';

/** The most bookings one range shows: the server's page size times the pages followed. */
export const listCap = 1000;
export const privateLessonsClient = {
  /** Every booking starting in [from, to), following the server's pages up to `listCap`. */
  async list(from: string, to: string, signal?: AbortSignal) {
    const rows: c.StaffPrivateBooking[] = [];
    for (let offset = 0; offset < listCap; offset += 100) {
      const params = new URLSearchParams({ from, to, limit: '100', offset: String(offset) });
      const page = await memberRequest(c.staffPrivateBookingListResponseSchema, `${c.privatesListContracts.list.path}?${params}`, 'GET', undefined, signal);
      rows.push(...page.data);
      if (offset + page.data.length >= page.pagination.total || !page.data.length) return { rows, total: page.pagination.total };
    }
    return { rows, total: rows.length };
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

/** What cancelling now as `by` would do, as the dialog shows it before asking; null when the server would refuse. */
export function cancelPreview(booking: c.StaffPrivateBooking, by: c.PrivateCancelledByKind, now: Date): c.PrivateCancelEffect | null {
  const decision = c.privateCancelDecision({ status: booking.status, startsAt: new Date(booking.startsAt), endsAt: new Date(booking.endsAt),
    cutoffAt: new Date(booking.cutoffAt), lateCancelKeeps: booking.lateCancelKeeps }, by, now);
  if (decision.refused) return null;
  return c.privateCancelEffect(c.privateCancelOutcomeFor(decision.returns, booking.payment, booking.invoiceStatus), booking.payment, booking.invoiceStatus);
}
