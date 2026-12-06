// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from '../definition.js';
import { amountCentsSchema, currencySchema, idSchema, instantSchema, listResponseSchema, paginationSchema, revisionSchema } from '../common.js';
import { portalAnswerSchema } from '../portal.js';
import { invoiceStatusSchema } from '../states.js';
import {
  privateBookingSchema, privateBookingStatusSchema, privateCancelledByKindSchema, privatePaymentSchema, type PrivateCancelledByKind,
} from './common.js';

/** The reason codes a cancellation refuses with, each a 409 with `details.reason: [code]`. */
export const privateCancelRefusals = ['held', 'not_cancellable', 'past_cutoff', 'ended'] as const;
export type PrivateCancelRefusal = (typeof privateCancelRefusals)[number];
/** The terms a booking kept when it was made, as instants. */
export interface PrivateCancelTermsInput {
  readonly status: string; readonly startsAt: Date; readonly endsAt: Date; readonly cutoffAt: Date; readonly lateCancelKeeps: boolean;
}
/**
 * Whether `by` may cancel the booking at `now`, and whether its credit or payment then comes back, from the booking's own
 * terms (never the gym's current settings). Only a confirmed booking cancels; a held one is released at its hold's end.
 * The booker cancels only before the cutoff; staff and "the gym cancelled" until the lesson ends. It comes back when the
 * gym cancelled, before the cutoff, or before the start when the booking's late cancellation doesn't keep the payment.
 * The server decides with this; screens use it to show the outcome before asking.
 */
export function privateCancelDecision(booking: PrivateCancelTermsInput, by: PrivateCancelledByKind, now: Date):
  { refused: PrivateCancelRefusal } | { refused: null; returns: boolean } {
  if (booking.status === 'held') return { refused: 'held' };
  if (booking.status !== 'confirmed') return { refused: 'not_cancellable' };
  const at = now.getTime(), cutoffAt = booking.cutoffAt.getTime();
  if (by === 'booker' && at >= cutoffAt) return { refused: 'past_cutoff' };
  if (at >= booking.endsAt.getTime()) return { refused: 'ended' };
  return { refused: null, returns: by === 'gym' || at < cutoffAt || (!booking.lateCancelKeeps && at < booking.startsAt.getTime()) };
}
/** What returning an invoice's payment means by its state: an unpaid invoice is voided, a paid one refunded in full. */
export const returnedInvoiceOutcome = (status: string): 'voided' | 'refunded' =>
  ['processing', 'paid', 'partially_refunded', 'refunded'].includes(status) ? 'refunded' : 'voided';

/** The longest date range one staff list reads. */
export const privateBookingListMaxDays = 92;
/** Staff list: bookings starting in [from, to), earliest first, optionally of one instructor or one status. */
export const privateBookingListQuerySchema = paginationSchema.extend({
  from: instantSchema, to: instantSchema, instructorId: idSchema.optional(), status: privateBookingStatusSchema.optional(),
}).refine(query => Date.parse(query.to) > Date.parse(query.from), { message: 'The range must end after it starts.', path: ['to'] })
  // Two hours over: the screens send whole local days, and a range across a daylight saving change runs longer.
  .refine(query => Date.parse(query.to) - Date.parse(query.from) <= privateBookingListMaxDays * 86_400_000 + 7_200_000,
    { message: `The range can be at most ${privateBookingListMaxDays} days.`, path: ['to'] });
export type PrivateBookingListQuery = z.input<typeof privateBookingListQuerySchema>;
/**
 * Staff see every booking's price and payment, whether a late cancellation keeps the payment, and the invoice's state,
 * so a cancel shows its outcome first. For a booking that spent a credit: `creditExpiresAt` is when the pack lot it came
 * from expires (null for a lot that never expires), so a cancel's preview compares it with the time of asking;
 * `creditWithheld` says the lot's sale stands refunded, so cancelling now keeps the credit (false once cancelled); and
 * `creditExpired` says the lot has expired: by now for a booking not cancelled, and for a cancelled one only when that
 * cancellation would have given the credit back (before its cutoff, or by the gym, with the pack not refunded) but the
 * lot had expired by then and nothing came back (the gym's cancellation grants a fresh credit instead, except to an
 * erased member, so it reads false). All three are null or false for a booking that spent no credit.
 */
export const staffPrivateBookingSchema = privateBookingSchema.extend({
  payment: privatePaymentSchema,
  amountCents: amountCentsSchema.nonnegative(),
  currency: currencySchema,
  lateCancelKeeps: z.boolean(),
  invoiceStatus: invoiceStatusSchema.nullable(),
  cancelledAt: instantSchema.nullable(),
  cancelledByKind: privateCancelledByKindSchema.nullable(),
  creditExpired: z.boolean(),
  creditExpiresAt: instantSchema.nullable(),
  creditWithheld: z.boolean(),
});
/**
 * A private lesson booking in the household's lists and cancel answer: the credit fields as staff read them, and
 * `cancelReturned`, only for the household that paid (null on a booking another household paid for, like its payment,
 * so its cancellation never hints how it was paid).
 */
export const householdPrivateBookingSchema = privateBookingSchema.extend({
  cancelReturned: z.boolean().nullable(),
  creditExpired: z.boolean().nullable(),
  creditExpiresAt: instantSchema.nullable(),
  creditWithheld: z.boolean().nullable(),
});
export type HouseholdPrivateBooking = z.infer<typeof householdPrivateBookingSchema>;
export type StaffPrivateBooking = z.infer<typeof staffPrivateBookingSchema>;
export const privateAttendanceRequestSchema = z.strictObject({ status: z.enum(['attended', 'no_show']), revision: revisionSchema });
export type PrivateAttendanceRequest = z.infer<typeof privateAttendanceRequestSchema>;
/**
 * `gym` is "the gym cancelled": the credit or payment always comes back in full, except a credit whose pack was refunded.
 * A credit whose pack has expired comes back as one fresh credit, with the pack's expiry length from the cancellation.
 */
export const privateCancelRequestSchema = z.strictObject({ by: z.enum(['staff', 'gym']), revision: revisionSchema });
export type PrivateCancelRequest = z.infer<typeof privateCancelRequestSchema>;
/**
 * What a cancellation did: the credit came back (`returned`; for the gym's cancellation of a credit whose pack had
 * expired, as one fresh credit), the payment is refunded in full (`refunded`), the unpaid invoice was cancelled
 * (`voided`), nothing came back (`kept`), or the credit's pack had expired, so a cancellation by the booker or by staff
 * for them didn't return it (`expired`). `cancelled` is the household view of a lesson another household paid for, and what a login that can't
 * read invoices (an adult member who isn't the payer) reads for a lesson an invoice paid: it says that the lesson is
 * cancelled, never how it was paid or whether the invoice was paid (for the paying household's login, the booking's
 * `cancelReturned` still says whether the payment came back; another household's reads null), so only the portal
 * answers it.
 */
export const privateCancelOutcomes = ['returned', 'refunded', 'voided', 'kept', 'expired', 'cancelled'] as const;
/** What the cancellation did, as staff and the household that paid are told it: every outcome but `cancelled`. */
export const privateCancelOutcomeSchema = z.enum(privateCancelOutcomes).exclude(['cancelled']);
export type PrivateCancelOutcome = z.infer<typeof privateCancelOutcomeSchema>;
/**
 * The portal's answer: the household that paid reads what the cancellation did, except that a login that can't read
 * invoices reads `cancelled` for a lesson an invoice paid; any other household reads `cancelled`.
 */
export const portalPrivateCancelOutcomeSchema = z.enum(privateCancelOutcomes);
export type PortalPrivateCancelOutcome = z.infer<typeof portalPrivateCancelOutcomeSchema>;
/**
 * The outcome a cancellation would have that gives back (or not), from the booking's payment and its invoice's state.
 * A credit whose pack lot has expired (`creditExpired`) can't come back.
 */
export function privateCancelOutcomeFor(returns: boolean, payment: string, invoiceStatus: string | null, creditExpired = false): PrivateCancelOutcome {
  if (!returns) return 'kept';
  if (payment === 'credit') return creditExpired ? 'expired' : 'returned';
  return invoiceStatus === 'void' ? 'voided' : returnedInvoiceOutcome(invoiceStatus ?? 'open');
}
/** An outcome as people are told it: `kept` reads differently for a credit, an invoice still owed, and a payment kept. */
export type PrivateCancelEffect = Exclude<PrivateCancelOutcome, 'kept'> | 'kept_credit' | 'kept_owed' | 'kept_paid';
export function privateCancelEffect(outcome: PrivateCancelOutcome, payment: string, invoiceStatus: string | null): PrivateCancelEffect {
  if (outcome !== 'kept') return outcome;
  if (payment === 'credit') return 'kept_credit';
  return invoiceStatus === 'open' || invoiceStatus === 'past_due' || invoiceStatus === 'draft' ? 'kept_owed' : 'kept_paid';
}
export const privateBookingParamsSchema = z.strictObject({ bookingId: idSchema });
export const staffPrivateBookingResponseSchema = z.strictObject({ data: staffPrivateBookingSchema });
export const staffPrivateBookingListResponseSchema = listResponseSchema(staffPrivateBookingSchema);
export const privateCancelResponseSchema = z.strictObject({
  data: z.strictObject({ booking: staffPrivateBookingSchema, outcome: privateCancelOutcomeSchema }),
});
export type PrivateCancelResult = z.infer<typeof privateCancelResponseSchema>['data'];
/** Portal list: the household's own members' privates, latest start first; one member when `memberId` is given. */
export const portalPrivateBookingListQuerySchema = paginationSchema.extend({ memberId: idSchema.optional() });
export type PortalPrivateBookingListQuery = z.input<typeof portalPrivateBookingListQuerySchema>;
export const portalPrivateBookingListResponseSchema = portalAnswerSchema(listResponseSchema(householdPrivateBookingSchema));
export const portalPrivateCancelResponseSchema = portalAnswerSchema(z.strictObject({
  data: z.strictObject({ booking: householdPrivateBookingSchema, outcome: portalPrivateCancelOutcomeSchema }),
}));

const teach = { kind: 'staff', capability: 'privates.teach' } as const;
const book = { kind: 'staff', capability: 'privates.book' } as const;
const self = { kind: 'member', capability: 'bookings.self' } as const;
/**
 * Private lesson lists, attendance and cancellation. The staff routes stay while the gym has private lessons off; a
 * staff member without `privates.book` reaches only the bookings they teach. The portal routes exist only while the
 * gym has private lessons on.
 */
export const privatesListContracts = {
  list: { method: 'get', path: '/api/privates/bookings', permission: teach,
    query: privateBookingListQuerySchema, response: staffPrivateBookingListResponseSchema, successStatus: 200 },
  get: { method: 'get', path: '/api/privates/bookings/{bookingId}', permission: teach,
    params: privateBookingParamsSchema, response: staffPrivateBookingResponseSchema, successStatus: 200 },
  attendance: { method: 'post', path: '/api/privates/bookings/{bookingId}/attendance', permission: teach,
    params: privateBookingParamsSchema, body: privateAttendanceRequestSchema, response: staffPrivateBookingResponseSchema, successStatus: 200 },
  cancel: { method: 'post', path: '/api/privates/bookings/{bookingId}/cancel', permission: book,
    params: privateBookingParamsSchema, body: privateCancelRequestSchema, response: privateCancelResponseSchema, successStatus: 200 },
} as const satisfies Record<string, EndpointContract>;
export const portalPrivatesListContracts = {
  list: { method: 'get', path: '/api/portal/privates/bookings', permission: self,
    description: 'Another member of the household needs bookings.household.',
    query: portalPrivateBookingListQuerySchema, response: portalPrivateBookingListResponseSchema, successStatus: 200 },
  cancel: { method: 'post', path: '/api/portal/privates/bookings/{bookingId}/cancel', permission: self,
    description: 'Another member of the household needs bookings.household. Only before the booking\'s cancellation cutoff.',
    params: privateBookingParamsSchema, response: portalPrivateCancelResponseSchema, successStatus: 200 },
} as const satisfies Record<string, EndpointContract>;
