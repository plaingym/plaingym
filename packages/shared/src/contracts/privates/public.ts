// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from '../definition.js';
import { amountCentsSchema, currencySchema, dateSchema, idSchema, instantSchema } from '../common.js';
import { publicApplicantSchema, publicContactSchema, publicWaiverAcceptanceSchema } from '../public.js';
import { privateBookingStatusSchema, privatePaymentSchema } from './common.js';

/**
 * What the public page `/privates` offers: booking (`open`), a sign-in to the member portal while the gym lets only
 * members book (`members_only`), or nothing to book while no lesson type has an instructor with availability
 * (`unavailable`, "Contact the gym to book a private lesson").
 */
export const publicPrivatesStates = ['open', 'members_only', 'unavailable'] as const;
export const publicPrivatesStateSchema = z.enum(publicPrivatesStates);
export type PublicPrivatesState = z.infer<typeof publicPrivatesStateSchema>;
/** How a visitor pays: online through a short Checkout that holds the time, or at the gym (an open invoice). */
export const publicPrivatePays = ['online', 'gym'] as const;
export const publicPrivatePaySchema = z.enum(publicPrivatePays);
export type PublicPrivatePay = z.infer<typeof publicPrivatePaySchema>;

/** One instructor's price for a lesson type, with the amount as the page shows it. */
export const publicPrivateInstructorSchema = z.strictObject({
  instructorId: idSchema, displayName: z.string(), amountCents: amountCentsSchema.nonnegative(), currency: currencySchema, price: z.string(),
});
/** An active lesson type with the instructors who teach it and have availability. */
export const publicPrivateLessonTypeSchema = z.strictObject({
  id: idSchema, name: z.string(), description: z.string().nullable(), durationMinutes: z.int32(),
  instructors: z.array(publicPrivateInstructorSchema),
});
export const publicPrivateOptionsSchema = z.strictObject({
  state: publicPrivatesStateSchema,
  timezone: z.string(),
  /** The first and last local dates a visitor may book on, from the gym's minimum notice and booking window. */
  from: dateSchema, to: dateSchema,
  lessonTypes: z.array(publicPrivateLessonTypeSchema),
  /** The ways the visitor may pay now: `online` only while the gym takes payment online and billing is live. */
  pay: z.array(publicPrivatePaySchema),
  /** Whether the booker signs the gym's current waivers first (through the drop-in waiver review). */
  waiversRequired: z.boolean(),
});
export type PublicPrivateOptions = z.infer<typeof publicPrivateOptionsSchema>;
export const publicPrivateOptionsResponseSchema = z.strictObject({ data: publicPrivateOptionsSchema });

/** Local calendar dates in the gym's timezone, inclusive, at most 31 days apart. */
export const publicPrivateOpenTimesQuerySchema = z.strictObject({ lessonTypeId: idSchema, from: dateSchema, to: dateSchema });
export type PublicPrivateOpenTimesQuery = z.infer<typeof publicPrivateOpenTimesQuerySchema>;
/** A start with every instructor free then. A time that isn't open is only ever absent. */
export const publicPrivateOpenTimeSchema = z.strictObject({ startsAt: instantSchema, instructors: z.array(publicPrivateInstructorSchema) });
export type PublicPrivateOpenTime = z.infer<typeof publicPrivateOpenTimeSchema>;
export const publicPrivateOpenTimesResponseSchema = z.strictObject({ data: z.array(publicPrivateOpenTimeSchema) });

/**
 * One booking by a visitor. `member` is the student: the contact themselves, or for a child the child's name and date
 * of birth. `waivers` are the image capabilities `POST /drop-in/signatures` returned for this same applicant, when the
 * gym asks for waivers. `requestId` makes the request safe to retry: the same ID and details return the first booking.
 * `website` is a field people leave empty; a filled one is refused.
 */
export const publicPrivateBookingRequestSchema = z.strictObject({
  requestId: idSchema, lessonTypeId: idSchema, instructorId: idSchema, startsAt: instantSchema,
  contact: publicContactSchema.omit({ address: true }), member: publicApplicantSchema,
  waivers: z.array(publicWaiverAcceptanceSchema).min(1).max(8).optional(),
  pay: publicPrivatePaySchema, website: z.literal(''),
});
export type PublicPrivateBookingRequest = z.infer<typeof publicPrivateBookingRequestSchema>;
/** The visitor's own booking: no record IDs. `checkoutUrl` is where to pay while the time is held. */
export const publicPrivateBookingSchema = z.strictObject({
  status: privateBookingStatusSchema, payment: privatePaymentSchema, checkoutUrl: z.string().nullable(),
  lessonTypeName: z.string(), instructorDisplayName: z.string(), startsAt: instantSchema, endsAt: instantSchema,
  amountCents: amountCentsSchema.nonnegative(), currency: currencySchema, holdExpiresAt: instantSchema.nullable(),
});
export type PublicPrivateBooking = z.infer<typeof publicPrivateBookingSchema>;
export const publicPrivateBookingResponseSchema = z.strictObject({ data: publicPrivateBookingSchema });

const open = { kind: 'public' } as const;
/**
 * The public page's API. Declarations only; the routes exist only while the gym has private lessons on. Refusals are
 * 409 with `details.reason` (`members_only`, `waivers_required`, `time_taken`, `payment_mode` and the rest), whatever
 * the email address: a known one gets the same answer as a new one.
 */
export const publicPrivatesContracts = {
  options: { method: 'get', path: '/api/public/privates/options', permission: open, response: publicPrivateOptionsResponseSchema },
  openTimes: { method: 'get', path: '/api/public/privates/open-times', permission: open,
    query: publicPrivateOpenTimesQuerySchema, response: publicPrivateOpenTimesResponseSchema },
  book: { method: 'post', path: '/api/public/privates/bookings', permission: open,
    description: 'Answers 201 for a new booking and 200 with the first booking when the request ID was already used for the same request.',
    body: publicPrivateBookingRequestSchema, response: publicPrivateBookingResponseSchema, successStatus: 201 },
} as const satisfies Record<string, EndpointContract>;
