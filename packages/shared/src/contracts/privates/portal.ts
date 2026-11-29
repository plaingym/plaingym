// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from '../definition.js';
import { idSchema, instantSchema } from '../common.js';
import { portalAnswerSchema } from '../portal.js';
import { privateBookingSchema } from './common.js';
import { privateBookingOptionTypeSchema, privateBookingPaySchema, privateOpenTimesQuerySchema, privateOpenTimesResponseSchema } from './booking.js';

/**
 * The ways other than a credit that the portal may offer: what the gym's payment rule allows while billing is live, and
 * only `gym` while it isn't. A credit is offered for a lesson type whenever the member has one of that type.
 */
export const portalPrivatePayChoices = ['gym', 'online'] as const;
export const portalPrivatePayChoiceSchema = z.enum(portalPrivatePayChoices);
export type PortalPrivatePayChoice = z.infer<typeof portalPrivatePayChoiceSchema>;

/** Without `memberId` the login's own member; another member of the household needs `bookings.household`. */
export const portalPrivateBookingOptionsQuerySchema = z.strictObject({ memberId: idSchema.optional() });
export const portalPrivateBookingOptionsSchema = z.strictObject({
  memberId: idSchema, lessonTypes: z.array(privateBookingOptionTypeSchema), pay: z.array(portalPrivatePayChoiceSchema),
});
export type PortalPrivateBookingOptions = z.infer<typeof portalPrivateBookingOptionsSchema>;
export const portalPrivateBookingOptionsResponseSchema = portalAnswerSchema(z.strictObject({ data: portalPrivateBookingOptionsSchema }));

/** The open starts a member may book: inside the gym's notice and booking window. Never says who holds a time. */
export const portalPrivateOpenTimesQuerySchema = privateOpenTimesQuerySchema;
export const portalPrivateOpenTimesResponseSchema = portalAnswerSchema(privateOpenTimesResponseSchema);

/** One booking by a portal login. `requestId` makes it safe to retry: the same ID returns the first booking. */
export const portalPrivateBookingRequestSchema = z.strictObject({
  requestId: idSchema,
  memberId: idSchema.optional(),
  lessonTypeId: idSchema,
  instructorId: idSchema,
  startsAt: instantSchema,
  pay: privateBookingPaySchema,
});
export type PortalPrivateBookingRequest = z.infer<typeof portalPrivateBookingRequestSchema>;
/** `checkoutUrl` is there only while the time is held for an online payment: the portal sends the booker to it. */
export const portalPrivateBookingResponseSchema = portalAnswerSchema(z.strictObject({
  data: z.strictObject({ booking: privateBookingSchema, checkoutUrl: z.url({ protocol: /^https?$/ }).optional() }),
}));

const self = { kind: 'member', capability: 'bookings.self' } as const;
/**
 * Booking a private lesson in the portal, for the login's own member or, with `bookings.household`, another member of the
 * household. The routes exist only while the gym has private lessons on. A booking answers 201, or 200 with the first
 * booking when its `requestId` was already used for the same request; refusals are 409 with `details.reason`
 * (`time_taken`, `insufficient_credits`, `payment_mode` and the rest).
 */
export const portalPrivatesBookingContracts = {
  options: { method: 'get', path: '/api/portal/privates/options', permission: self,
    description: 'Another member of the household needs bookings.household.',
    query: portalPrivateBookingOptionsQuerySchema, response: portalPrivateBookingOptionsResponseSchema, successStatus: 200 },
  openTimes: { method: 'get', path: '/api/portal/privates/open-times', permission: self,
    query: portalPrivateOpenTimesQuerySchema, response: portalPrivateOpenTimesResponseSchema, successStatus: 200 },
  book: { method: 'post', path: '/api/portal/privates/bookings', permission: self,
    description: 'Another member of the household needs bookings.household. Answers 201 for a new booking and 200 with the first booking when the request ID was already used for the same request.',
    body: portalPrivateBookingRequestSchema, response: portalPrivateBookingResponseSchema, successStatus: 201 },
} as const satisfies Record<string, EndpointContract>;
