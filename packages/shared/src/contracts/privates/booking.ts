// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from '../definition.js';
import { amountCentsSchema, currencySchema, dateSchema, idSchema, instantSchema } from '../common.js';
import { privateBookingSchema } from './common.js';

/**
 * How the booker pays for one private lesson: with one of the member's private lesson credits of the type, at the gym
 * (an open invoice), or online (a short Checkout that holds the time while they pay). Staff book with a credit or at the
 * gym only; the gym's payment rule limits what the portal and the public page offer.
 */
export const privateBookingPays = ['credit', 'gym', 'online'] as const;
export const privateBookingPaySchema = z.enum(privateBookingPays);
export type PrivateBookingPay = z.infer<typeof privateBookingPaySchema>;

/** One booking. `requestId` makes the request safe to retry: the same ID returns the first booking. */
export const privateBookingRequestSchema = z.strictObject({
  requestId: idSchema,
  memberId: idSchema,
  lessonTypeId: idSchema,
  instructorId: idSchema,
  startsAt: instantSchema,
  pay: privateBookingPaySchema,
});
export type PrivateBookingRequest = z.infer<typeof privateBookingRequestSchema>;
export const privateBookingResponseSchema = z.strictObject({ data: privateBookingSchema });

export const privateBookingOptionsQuerySchema = z.strictObject({ memberId: idSchema });
export const privateBookingOptionInstructorSchema = z.strictObject({
  instructorId: idSchema, displayName: z.string(), amountCents: amountCentsSchema.nonnegative(),
});
/** An active lesson type with its active instructors and their prices, and the member's usable credits of the type. */
export const privateBookingOptionTypeSchema = z.strictObject({
  id: idSchema, name: z.string(), description: z.string().nullable(), durationMinutes: z.int32(), currency: currencySchema,
  instructors: z.array(privateBookingOptionInstructorSchema), credits: z.int32().nonnegative(),
});
export const privateBookingOptionsResponseSchema = z.strictObject({
  data: z.strictObject({ memberId: idSchema, lessonTypes: z.array(privateBookingOptionTypeSchema) }),
});

/** Local calendar dates in the gym's timezone, inclusive, at most 31 days apart. */
export const privateOpenTimesQuerySchema = z.strictObject({
  lessonTypeId: idSchema, from: dateSchema, to: dateSchema, instructorId: idSchema.optional(),
});
export const privateOpenTimeInstructorSchema = z.strictObject({
  instructorId: idSchema, displayName: z.string(), amountCents: amountCentsSchema.nonnegative(), currency: currencySchema,
});
/** A start with every instructor free then. A time that isn't open is only ever absent. */
export const privateOpenTimeSchema = z.strictObject({ startsAt: instantSchema, instructors: z.array(privateOpenTimeInstructorSchema) });
export const privateOpenTimesResponseSchema = z.strictObject({ data: z.array(privateOpenTimeSchema) });

export type PrivateBookingOptionType = z.infer<typeof privateBookingOptionTypeSchema>;
export type PrivateBookingOptions = z.infer<typeof privateBookingOptionsResponseSchema>['data'];
export type PrivateOpenTimesQuery = z.infer<typeof privateOpenTimesQuerySchema>;
export type PrivateOpenTime = z.infer<typeof privateOpenTimeSchema>;

const book = { kind: 'staff', capability: 'privates.book' } as const;

/**
 * Staff booking of a private lesson for any member. Declarations only; the routes exist only while the gym has private
 * lessons on. A booking answers 201, or 200 with the first booking when its `requestId` was already used for the same
 * request; refusals are 409 with `details.reason` (`time_taken`, `insufficient_credits`, `payment_mode` and the rest).
 */
export const privatesBookingContracts = {
  options: { method: 'get', path: '/api/privates/options', permission: book,
    query: privateBookingOptionsQuerySchema, response: privateBookingOptionsResponseSchema, successStatus: 200 },
  openTimes: { method: 'get', path: '/api/privates/open-times', permission: book,
    query: privateOpenTimesQuerySchema, response: privateOpenTimesResponseSchema, successStatus: 200 },
  book: { method: 'post', path: '/api/privates/bookings', permission: book,
    description: 'Answers 201 for a new booking and 200 with the first booking when the request ID was already used for the same request.',
    body: privateBookingRequestSchema, response: privateBookingResponseSchema, successStatus: 201 },
} as const satisfies Record<string, EndpointContract>;
