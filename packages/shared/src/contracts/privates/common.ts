// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { amountCentsSchema, currencySchema, idSchema, instantSchema, revisionSchema } from '../common.js';

/** The values the database checks on private lesson rows and the gym's private lesson settings. */
export const privateBookingStatuses = ['held', 'confirmed', 'released', 'cancelled', 'attended', 'no_show'] as const;
export const privateBookingStatusSchema = z.enum(privateBookingStatuses);
export type PrivateBookingStatus = z.infer<typeof privateBookingStatusSchema>;
export const privatePayments = ['credit', 'invoice', 'checkout'] as const;
export const privatePaymentSchema = z.enum(privatePayments);
export type PrivatePayment = z.infer<typeof privatePaymentSchema>;
export const privateBookedByKinds = ['staff', 'member', 'public'] as const;
export const privateBookedByKindSchema = z.enum(privateBookedByKinds);
export type PrivateBookedByKind = z.infer<typeof privateBookedByKindSchema>;
export const privatePaymentModes = ['online', 'online_or_gym', 'gym'] as const;
export const privatePaymentModeSchema = z.enum(privatePaymentModes);
export type PrivatePaymentMode = z.infer<typeof privatePaymentModeSchema>;
export const privateCancelledByKinds = ['booker', 'staff', 'gym'] as const;
export const privateCancelledByKindSchema = z.enum(privateCancelledByKinds);
export type PrivateCancelledByKind = z.infer<typeof privateCancelledByKindSchema>;
export const privateBookingAudiences = ['anyone', 'members'] as const;
export const privateBookingAudienceSchema = z.enum(privateBookingAudiences);
export type PrivateBookingAudience = z.infer<typeof privateBookingAudienceSchema>;
export const privateStartSteps = [15, 30, 60] as const;
export const privateStartStepSchema = z.union([z.literal(15), z.literal(30), z.literal(60)]);
export type PrivateStartStep = z.infer<typeof privateStartStepSchema>;
export const privateCreditKinds = ['grant', 'use', 'return', 'expire', 'reverse', 'reinstate', 'remove'] as const;
export const privateCreditKindSchema = z.enum(privateCreditKinds);
export type PrivateCreditKind = z.infer<typeof privateCreditKindSchema>;

/**
 * One private lesson booking as the member's household sees it. `cutoffAt` is the start less the cutoff it kept. The
 * price and how it was paid (`payment`, `amountCents`, `currency`) are null on a booking another household paid for (the
 * member moved since), as is `invoiceId`, which only a payer login of the household that paid sees.
 */
export const privateBookingSchema = z.strictObject({
  id: idSchema,
  memberId: idSchema,
  memberFirstName: z.string(),
  memberLastName: z.string(),
  instructorId: idSchema,
  instructorDisplayName: z.string(),
  lessonTypeId: idSchema,
  lessonTypeName: z.string(),
  startsAt: instantSchema,
  endsAt: instantSchema,
  status: privateBookingStatusSchema,
  payment: privatePaymentSchema.nullable(),
  amountCents: amountCentsSchema.nonnegative().nullable(),
  currency: currencySchema.nullable(),
  invoiceId: idSchema.nullable(),
  holdExpiresAt: instantSchema.nullable(),
  cutoffAt: instantSchema,
  cancelReturned: z.boolean().nullable(),
  revision: revisionSchema,
});
export type PrivateBooking = z.infer<typeof privateBookingSchema>;
