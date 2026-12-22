// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { memberStatusSchema, classSessionStatusSchema, membershipStatusSchema, billingIntervalSchema,
  attendanceSourceSchema, invoiceKindSchema, invoiceStatusSchema } from './states.js';
import type { EndpointContract } from './definition.js';
import { languageSchema, storedLanguageSchema } from './language.js';
import { householdParamsSchema, householdUserParamsSchema, householdUserSchema, memberSmsSchema, householdSmsSchema, changeSmsConsentRequestSchema, changeHouseholdSmsConsentRequestSchema, uploadMemberPhotoRequestSchema } from './members.js';
import {
  amountCentsSchema, birthDateSchema, currencySchema, dateSchema, idSchema, instantSchema,
  listResponseSchema, paginationSchema, revisionSchema, taxRateMillionthsSchema,
} from './common.js';
import {
  waiverPdfResponseSchema, waiverSignatureListResponseSchema, waiverSignatureParamsSchema,
  waiverSignatureResponseSchema, waiverSignRequestSchema, waiverTemplateSchema,
  waiverUploadRequestSchema, waiverUploadResponseSchema,
} from './waivers.js';
import { attendanceActivitySchema } from './attendance.js';
import { memberBookingSchema } from './bookings.js';
import { paymentMethodTypeSchema } from './billing/payments.js';
import { rankSchema } from './ranks.js';

/** Portal writes name the household the page expects; the session remains the source of authority. */
export const portalHouseholdHeader = 'X-Portal-Household';
export const portalHouseholdHeadersSchema = z.object({ 'x-portal-household': idSchema });
/** Every portal answer names the household it was read for. */
export function portalAnswerSchema<S extends z.core.$ZodLooseShape, C extends z.core.$ZodObjectConfig>(schema: z.ZodObject<S, C>) {
  return schema.extend({ householdId: idSchema });
}
export const portalMemberParamsSchema = z.strictObject({ memberId: idSchema });
export const portalInvoiceParamsSchema = z.strictObject({ invoiceId: idSchema });
// Context is resolved from the authenticated user, never accepted as request input.
/**
 * Whether the gym keeps credentials for members (a type that members hold, not archived and not restricted), so the
 * portal lists its Credentials page. Absent reads as no.
 */
const memberCredentialsSchema = z.boolean().optional();
export const portalContextSchema = z.discriminatedUnion('role', [
  z.strictObject({ role: z.literal('payer'), memberId: idSchema.nullable(), memberCredentials: memberCredentialsSchema }),
  z.strictObject({ role: z.literal('member'), memberId: idSchema, memberCredentials: memberCredentialsSchema }),
]);
export const portalContextResponseSchema = z.strictObject({ data: portalContextSchema });
export const portalEmergencyContactSchema = z.strictObject({
  // Staff may leave the relationship empty, as in the staff emergency contact schema.
  name: z.string().trim().min(1), relationship: z.string().nullable(), phone: z.string().trim().min(1),
  email: z.email().optional(),
});
export const portalMemberSchema = z.strictObject({
  sms: memberSmsSchema,
  id: idSchema, firstName: z.string().min(1), lastName: z.string().min(1),
  email: z.email().nullable(), phone: z.string().nullable(), dateOfBirth: dateSchema.nullable(),
  photoKey: z.string().nullable(),
  status: memberStatusSchema,
  emergencyContacts: z.array(portalEmergencyContactSchema),
  /** Kept off the gym's check-in leaderboard; changed through its own route under `leaderboard.self`. */
  leaderboardHidden: z.boolean().optional(),
  /** Whether the member's photo may show on the gym's leaderboard; changed through its own route under `leaderboard.self`. */
  leaderboardPhoto: z.boolean().optional(),
  /** The member's own language; null follows the gym's. Reads that don't select it leave it out. */
  language: storedLanguageSchema.nullable().optional(),
  /** The language the member's lead chose on a public form, which their notices use while `language` is null; null without one. Read-only. */
  leadLanguage: storedLanguageSchema.nullable().optional(),
  /**
   * Whether this login decides for this member: an adult for themselves, the payer for the household's children.
   * The photo routes (`photo.self`) and the leaderboard switches (`leaderboard.self`) accept a change only when it is true.
   */
  manageable: z.boolean().optional(),
  revision: revisionSchema,
});
export const portalMemberResponseSchema = z.strictObject({ data: portalMemberSchema });
/** Removes the member's photo; the revision is the member's, as for an upload. */
export const portalRemoveMemberPhotoRequestSchema = z.strictObject({ revision: revisionSchema });
export const portalMemberListResponseSchema = listResponseSchema(portalMemberSchema);
// Payers edit household contacts and children's profiles; membership state and
// check-in credentials are absent. A stale revision returns the shared conflict error.
export const portalMemberUpdateRequestSchema = portalMemberSchema.pick({
  firstName: true, lastName: true, email: true, phone: true, dateOfBirth: true,
  photoKey: true, emergencyContacts: true,
}).extend({ dateOfBirth: birthDateSchema.nullable() }).partial().extend({ revision: revisionSchema });
/**
 * A member's own language: a shipped pack, or null to follow the gym's. An adult sets their own and the payer each child's,
 * under `language.self`.
 */
export const changeMemberLanguageRequestSchema = z.strictObject({ language: languageSchema.nullable(), revision: revisionSchema });
export const portalHouseholdSchema = z.strictObject({
  sms: householdSmsSchema,
  id: idSchema, name: z.string().min(1), email: z.email().nullable(), phone: z.string().nullable(),
  address: z.record(z.string(), z.string()), billingDay: z.int32().min(1).max(31), revision: revisionSchema,
});
export const portalHouseholdUpdateRequestSchema = portalHouseholdSchema.pick({
  name: true, email: true, phone: true, address: true,
}).partial().extend({ revision: revisionSchema });
export const portalHouseholdResponseSchema = z.strictObject({ data: portalHouseholdSchema });

export const portalScheduleQuerySchema = paginationSchema.extend({
  from: instantSchema, to: instantSchema,
}).refine((v) => Date.parse(v.to) > Date.parse(v.from), { path: ['to'], message: 'End must follow start' });
// Staff class notes and other members' rosters are never included.
export const portalSessionSchema = z.strictObject({
  id: idSchema, name: z.string().min(1), startsAt: instantSchema, endsAt: instantSchema,
  coachId: idSchema.nullable(), capacity: z.int32().positive().nullable(),
  status: classSessionStatusSchema, revision: revisionSchema,
}).refine((v) => Date.parse(v.endsAt) > Date.parse(v.startsAt), { path: ['endsAt'], message: 'End must follow start' });
export const portalScheduleResponseSchema = listResponseSchema(portalSessionSchema);
export const portalMembershipSchema = z.strictObject({
  id: idSchema, memberId: idSchema, planId: idSchema,
  status: membershipStatusSchema,
  interval: billingIntervalSchema, startsOn: dateSchema, nextDueOn: dateSchema,
  trialEndsOn: dateSchema.nullable(), commitmentEndsOn: dateSchema.nullable(), revision: revisionSchema,
});
export const portalMembershipListResponseSchema = listResponseSchema(portalMembershipSchema);
export const portalClassCreditSchema = z.strictObject({
  memberId: idSchema, firstName: z.string().min(1), lastName: z.string().min(1),
  balance: z.int().positive(), soonestExpiry: instantSchema.nullable(),
});
export const portalClassCreditsResponseSchema = z.strictObject({ data: z.array(portalClassCreditSchema) });
export const portalAttendanceSchema = z.strictObject({
  id: idSchema, memberId: idSchema, sessionId: idSchema.nullable(), programId: idSchema.nullable(),
  sessionName: z.string().min(1).nullable().optional(),
  /** The name of the visit's own program (`programId`), active or not; null without one. */
  programName: z.string().min(1).nullable().optional(),
  occurredAt: instantSchema, source: attendanceSourceSchema,
});
export const portalAttendanceQuerySchema = paginationSchema.extend({
  programId: idSchema.optional(), tagId: idSchema.optional(), since: instantSchema.optional(),
});
export const portalAttendanceResponseSchema = listResponseSchema(portalAttendanceSchema);
export const portalRankHistorySchema = z.strictObject({
  id: idSchema, memberId: idSchema, programId: idSchema, rankId: idSchema, rankSystemId: idSchema,
  subRank: z.int32().nonnegative(), promotedAt: instantSchema,
  /** The certificate or registration number staff recorded; null when none. Promotion notes never reach the portal. */
  certificateNumber: z.string().min(1).max(100).nullable(),
});
export const portalProgressResponseSchema = z.strictObject({ data: z.strictObject({
  history: z.array(portalRankHistorySchema),
  criteria: z.array(z.strictObject({
    programId: idSchema, rankId: idSchema, criterionId: z.string().min(1), labelKey: z.string().min(1),
    current: z.number().nonnegative(), required: z.number().nonnegative(), eligible: z.boolean(),
  })),
}) });
export const portalCheckinCodeResponseSchema = z.strictObject({ data: z.strictObject({
  memberId: idSchema, code: z.string().min(1), version: z.int32().positive(), revision: revisionSchema,
}) });
export const portalRegenerateCheckinRequestSchema = z.strictObject({ revision: revisionSchema });

// Schedule, check-in and progress projections. Booking times come from the booking engine's
// rules; placesLeft is a count only. Bookings are the active places of members this login may see.
export const portalScheduleSessionSchema = portalSessionSchema.safeExtend({
  bookingOpensAt: instantSchema, cancelBefore: instantSchema,
  placesLeft: z.int32().nonnegative().nullable(),
  bookings: z.array(memberBookingSchema).refine((rows) => rows.every((row) => row.status !== 'cancelled'), 'Only active bookings are listed'),
});
export const portalScheduleSessionsResponseSchema = listResponseSchema(portalScheduleSessionSchema);
/** The members this login may book for: the payer's household, or an adult member alone. */
export const portalScheduleMemberSchema = z.strictObject({ id: idSchema, name: z.string().min(1) });
export const portalScheduleMembersResponseSchema = z.strictObject({ data: z.array(portalScheduleMemberSchema) });
/** No active code (never issued, or revoked) reads as null; regeneration always returns a code. */
export const portalCheckinCodeStateResponseSchema = z.strictObject({
  data: portalCheckinCodeResponseSchema.shape.data.extend({ code: z.string().min(1).nullable() }),
});
/** Gym configuration referenced by one member's history and next targets. current is the member's latest rank
 * in the program, chosen by the same ordering as next (null without a rank); next is null at the top rank. */
const portalRankStepSchema = z.strictObject({ rankId: idSchema, subRank: z.int32().nonnegative() });
export const portalProgressProgramSchema = z.strictObject({
  id: idSchema, name: z.string().min(1), current: portalRankStepSchema.nullable(), next: portalRankStepSchema.nullable(),
});
export const portalProgressRankSchema = rankSchema.pick({ id: true, name: true, color: true, subRanks: true });
/**
 * hasRankedPrograms says whether the gym has any active program whose rank system has ranks, whatever the member has done.
 * activity is the member's last twelve months of visits by day, whatever their program.
 */
export const portalMemberProgressResponseSchema = z.strictObject({
  data: portalProgressResponseSchema.shape.data.extend({ programs: z.array(portalProgressProgramSchema), ranks: z.array(portalProgressRankSchema),
    hasRankedPrograms: z.boolean(), activity: attendanceActivitySchema }),
});
export const portalScheduleContracts = {
  members: { method: 'get', path: '/api/portal/schedule/members', permission: { kind: 'member', capability: 'bookings.self' }, response: portalAnswerSchema(portalScheduleMembersResponseSchema) },
} as const satisfies Record<string, EndpointContract>;
export type PortalScheduleSession = z.infer<typeof portalScheduleSessionSchema>;
export type PortalScheduleMember = z.infer<typeof portalScheduleMemberSchema>;
export type PortalMemberProgress = z.infer<typeof portalMemberProgressResponseSchema>['data'];

export const portalInvoiceSchema = z.strictObject({
  id: idSchema, number: z.int32().positive(), kind: invoiceKindSchema,
  status: invoiceStatusSchema.exclude(['draft']),
  dueOn: dateSchema, amountCents: amountCentsSchema.nonnegative(), currency: currencySchema,
  paidAt: instantSchema.nullable(),
  /** What the bank returned to the payer after a lost dispute; absent when nothing. It isn't owed on this invoice. */
  reversedCents: amountCentsSchema.positive().optional(),
});
export const portalInvoiceLineSchema = z.discriminatedUnion('kind', [
  z.strictObject({ id: idSchema, kind: z.enum(['membership', 'signup_fee', 'charge', 'discount']), description: z.string(), amountCents: amountCentsSchema, currency: currencySchema, quantity: z.int32().positive(), taxRateMillionths: z.null(), taxInclusive: z.null() }),
  z.strictObject({ id: idSchema, kind: z.literal('tax'), description: z.string(), amountCents: amountCentsSchema, currency: currencySchema, quantity: z.int32().positive(), taxRateMillionths: taxRateMillionthsSchema, taxInclusive: z.boolean() }),
]);
export const portalInvoiceListQuerySchema = paginationSchema.extend({ status: portalInvoiceSchema.shape.status.optional() });
export const portalInvoiceListResponseSchema = listResponseSchema(portalInvoiceSchema);
export const portalInvoiceDetailSchema = z.strictObject({
  invoice: portalInvoiceSchema, lines: z.array(portalInvoiceLineSchema),
}).refine((v) => v.lines.every((line) => line.currency === v.invoice.currency), {
  path: ['lines'], message: 'Invoice lines must use the invoice currency',
});
export const portalInvoiceResponseSchema = z.strictObject({ data: portalInvoiceDetailSchema });
export const portalReceiptResponseSchema = z.strictObject({
  data: z.strictObject({ url: z.url({ protocol: /^https?$/ }), expiresAt: instantSchema }),
});
export const portalPaymentMethodSchema = z.strictObject({
  id: idSchema, type: paymentMethodTypeSchema, bankName: z.string().nullable(),
  brand: z.string().nullable(), last4: z.string().regex(/^[0-9]{4}$/).nullable(),
  expiryMonth: z.int32().min(1).max(12).nullable(), expiryYear: z.int32().min(2000).nullable(), isDefault: z.boolean(),
});
export const portalPaymentMethodsResponseSchema = z.strictObject({ data: z.array(portalPaymentMethodSchema)
  .refine((v) => v.filter((card) => card.isDefault).length <= 1, 'Only one card may be the default') });
export const portalCheckoutResponseSchema = z.strictObject({ data: z.strictObject({
  url: z.url({ protocol: /^https?$/ }), expiresAt: instantSchema,
}) });
export const portalWaiverListQuerySchema = paginationSchema.extend({ memberId: idSchema.optional() });
export const portalPendingWaiversResponseSchema = listResponseSchema(z.strictObject({
  memberId: idSchema, template: waiverTemplateSchema,
}));

// Signed links have narrower projections than logged-in users. No contacts,
// medical notes, hashes of credentials, or unrelated household resources escape.
export const portalLinkMemberSchema = portalMemberSchema.pick({ id: true, firstName: true, lastName: true, dateOfBirth: true, revision: true });
export const portalSignedLinkDataSchema = z.discriminatedUnion('purpose', [
  z.strictObject({ purpose: z.literal('pay_invoice'), invoice: portalInvoiceDetailSchema }),
  z.strictObject({ purpose: z.literal('update_card'), paymentMethods: portalPaymentMethodsResponseSchema.shape.data }),
  z.strictObject({ purpose: z.literal('sign_waiver'), member: portalLinkMemberSchema, templates: z.array(waiverTemplateSchema), signatures: z.array(waiverSignatureResponseSchema.shape.data) }),
  z.strictObject({ purpose: z.literal('onboarding'), members: z.array(portalLinkMemberSchema), templates: z.array(waiverTemplateSchema), signatures: z.array(waiverSignatureResponseSchema.shape.data), paymentMethods: portalPaymentMethodsResponseSchema.shape.data }),
  z.strictObject({ purpose: z.literal('unsubscribe'), member: z.strictObject({ firstName: z.string(), lastName: z.string() }), optedOut: z.boolean() }),
]);
export const portalSignedLinkResponseSchema = z.strictObject({ data: portalSignedLinkDataSchema });


// Selectors identify resources only. forHousehold resolves the grant on every
// operation; self waiver endpoints restrict to the linked member, while
// household endpoints require the payer grant. An ID outside the grant returns not_found, including another household's ID.
// Every answer names the household it was read for (portalAnswerSchema). Booking endpoints and projections are owned by bookings.ts.
export const portalContracts = {
  /**
   * An adult sets their own photo, the payer each child's, under the staff upload's file rules. The photo itself is read
   * from `GET /api/portal/members/{memberId}/photo` (`profile.read`), a binary response outside these JSON contracts.
   */
  uploadMemberPhoto: { method: 'post', path: '/api/portal/members/{memberId}/photo', permission: { kind: 'member', capability: 'photo.self' }, params: portalMemberParamsSchema, body: uploadMemberPhotoRequestSchema, response: portalAnswerSchema(portalMemberResponseSchema) },
  removeMemberPhoto: { method: 'delete', path: '/api/portal/members/{memberId}/photo', permission: { kind: 'member', capability: 'photo.self' }, params: portalMemberParamsSchema, body: portalRemoveMemberPhotoRequestSchema, response: portalAnswerSchema(portalMemberResponseSchema) },
  changeMemberSmsConsent: { method: 'put', path: '/api/portal/members/{memberId}/sms-consent', permission: { kind: 'member', capability: 'sms_consent.manage' }, params: portalMemberParamsSchema, body: changeSmsConsentRequestSchema, response: portalAnswerSchema(portalMemberResponseSchema) },
  /** Sets a member's own language (null follows the gym's); 403 while the gym has the language switcher off. */
  changeMemberLanguage: { method: 'put', path: '/api/portal/members/{memberId}/language', permission: { kind: 'member', capability: 'language.self' }, params: portalMemberParamsSchema, body: changeMemberLanguageRequestSchema, response: portalAnswerSchema(portalMemberResponseSchema) },
  changeHouseholdSmsConsent: { method: 'put', path: '/api/portal/household/sms-consent', permission: { kind: 'member', capability: 'household.manage' }, body: changeHouseholdSmsConsentRequestSchema, response: portalAnswerSchema(portalHouseholdResponseSchema) },
  context: { method: 'get', path: '/api/portal/context', permission: { kind: 'member', capability: 'profile.read' }, response: portalAnswerSchema(portalContextResponseSchema) },
  profile: { method: 'get', path: '/api/portal/members/{memberId}', permission: { kind: 'member', capability: 'profile.read' }, params: portalMemberParamsSchema, response: portalAnswerSchema(portalMemberResponseSchema) },
  members: { method: 'get', path: '/api/portal/members', permission: { kind: 'member', capability: 'household.read' }, query: paginationSchema, response: portalAnswerSchema(portalMemberListResponseSchema) },
  updateMember: { method: 'patch', path: '/api/portal/members/{memberId}', permission: { kind: 'member', capability: 'household.manage' }, params: portalMemberParamsSchema, body: portalMemberUpdateRequestSchema, response: portalAnswerSchema(portalMemberResponseSchema) },
  household: { method: 'get', path: '/api/portal/household', permission: { kind: 'member', capability: 'household.read' }, response: portalAnswerSchema(portalHouseholdResponseSchema) },
  updateHousehold: { method: 'patch', path: '/api/portal/household', permission: { kind: 'member', capability: 'household.manage' }, body: portalHouseholdUpdateRequestSchema, response: portalAnswerSchema(portalHouseholdResponseSchema) },
  schedule: { method: 'get', path: '/api/portal/schedule', permission: { kind: 'member', capability: 'bookings.self' }, query: portalScheduleQuerySchema, response: portalAnswerSchema(portalScheduleSessionsResponseSchema) },
  memberships: { method: 'get', path: '/api/portal/members/{memberId}/memberships', permission: { kind: 'member', capability: 'profile.read' }, params: portalMemberParamsSchema, query: paginationSchema, response: portalAnswerSchema(portalMembershipListResponseSchema) },
  attendance: { method: 'get', path: '/api/portal/members/{memberId}/attendance', permission: { kind: 'member', capability: 'attendance.read' }, params: portalMemberParamsSchema, query: portalAttendanceQuerySchema, response: portalAnswerSchema(portalAttendanceResponseSchema) },
  progress: { method: 'get', path: '/api/portal/members/{memberId}/progress', permission: { kind: 'member', capability: 'progress.read' }, params: portalMemberParamsSchema, response: portalAnswerSchema(portalMemberProgressResponseSchema) },
  checkinCode: { method: 'get', path: '/api/portal/members/{memberId}/checkin-code', permission: { kind: 'member', capability: 'checkin.manage' }, params: portalMemberParamsSchema, response: portalAnswerSchema(portalCheckinCodeStateResponseSchema) },
  regenerateCheckin: { method: 'post', path: '/api/portal/members/{memberId}/checkin-code', permission: { kind: 'member', capability: 'checkin.manage' }, params: portalMemberParamsSchema, body: portalRegenerateCheckinRequestSchema, response: portalAnswerSchema(portalCheckinCodeResponseSchema) },
  classCredits: { method: 'get', path: '/api/portal/credits', permission: { kind: 'member', capability: 'profile.read' }, response: portalAnswerSchema(portalClassCreditsResponseSchema) },
  invoices: { method: 'get', path: '/api/portal/invoices', permission: { kind: 'member', capability: 'billing.manage' }, query: portalInvoiceListQuerySchema, response: portalAnswerSchema(portalInvoiceListResponseSchema) },
  invoice: { method: 'get', path: '/api/portal/invoices/{invoiceId}', permission: { kind: 'member', capability: 'billing.manage' }, params: portalInvoiceParamsSchema, response: portalAnswerSchema(portalInvoiceResponseSchema) },
  receipt: { method: 'get', path: '/api/portal/invoices/{invoiceId}/receipt', permission: { kind: 'member', capability: 'billing.manage' }, params: portalInvoiceParamsSchema, response: portalAnswerSchema(portalReceiptResponseSchema) },
  payInvoice: { method: 'post', path: '/api/portal/invoices/{invoiceId}/checkout', permission: { kind: 'member', capability: 'billing.manage' }, params: portalInvoiceParamsSchema, response: portalAnswerSchema(portalCheckoutResponseSchema) },
  paymentMethods: { method: 'get', path: '/api/portal/payment-methods', permission: { kind: 'member', capability: 'billing.manage' }, response: portalAnswerSchema(portalPaymentMethodsResponseSchema) },
  updateCard: { method: 'post', path: '/api/portal/payment-methods/checkout', permission: { kind: 'member', capability: 'billing.manage' }, response: portalAnswerSchema(portalCheckoutResponseSchema) },
  pendingWaivers: { method: 'get', path: '/api/portal/waivers/pending', permission: { kind: 'member', capability: 'waivers.self' }, query: portalWaiverListQuerySchema, response: portalAnswerSchema(portalPendingWaiversResponseSchema) },
  signedWaivers: { method: 'get', path: '/api/portal/waivers', permission: { kind: 'member', capability: 'waivers.self' }, query: portalWaiverListQuerySchema, response: portalAnswerSchema(waiverSignatureListResponseSchema) },
  signWaiver: { method: 'post', path: '/api/portal/waivers', permission: { kind: 'member', capability: 'waivers.self' }, body: waiverSignRequestSchema, response: portalAnswerSchema(waiverSignatureResponseSchema) },
  pendingHouseholdWaivers: { method: 'get', path: '/api/portal/household/waivers/pending', permission: { kind: 'member', capability: 'waivers.household' }, query: portalWaiverListQuerySchema, response: portalAnswerSchema(portalPendingWaiversResponseSchema) },
  signedHouseholdWaivers: { method: 'get', path: '/api/portal/household/waivers', permission: { kind: 'member', capability: 'waivers.household' }, query: portalWaiverListQuerySchema, response: portalAnswerSchema(waiverSignatureListResponseSchema) },
  signHouseholdWaiver: { method: 'post', path: '/api/portal/household/waivers', permission: { kind: 'member', capability: 'waivers.household' }, body: waiverSignRequestSchema, response: portalAnswerSchema(waiverSignatureResponseSchema) },
  householdWaiverPdf: { method: 'get', path: '/api/portal/household/waivers/{signatureId}/pdf', permission: { kind: 'member', capability: 'waivers.household' }, params: waiverSignatureParamsSchema, response: portalAnswerSchema(waiverPdfResponseSchema) },
  waiverPdf: { method: 'get', path: '/api/portal/waivers/{signatureId}/pdf', permission: { kind: 'member', capability: 'waivers.self' }, params: waiverSignatureParamsSchema, response: portalAnswerSchema(waiverPdfResponseSchema) },
  // Signing needs an uploaded signature image first, as for staff; the member must be in the route's scope.
  uploadSignature: { method: 'post', path: '/api/portal/waivers/signature-images', permission: { kind: 'member', capability: 'waivers.self' }, body: waiverUploadRequestSchema, response: portalAnswerSchema(waiverUploadResponseSchema) },
  uploadHouseholdSignature: { method: 'post', path: '/api/portal/household/waivers/signature-images', permission: { kind: 'member', capability: 'waivers.household' }, body: waiverUploadRequestSchema, response: portalAnswerSchema(waiverUploadResponseSchema) },
} as const satisfies Record<string, EndpointContract>;

// A verified link principal supplies linkId and the resource; no body may choose
// a different household, invoice, or member. Middleware consumes the raw token.
export const portalSignedLinkContracts = {
  unsubscribe: { method: 'get', path: '/api/links/unsubscribe', permission: { kind: 'signed_link', purpose: 'unsubscribe' }, response: z.strictObject({ data: portalSignedLinkDataSchema.options[4] }) },
  announcementPreference: { method: 'post', path: '/api/links/unsubscribe', permission: { kind: 'signed_link', purpose: 'unsubscribe' }, body: z.strictObject({ optedOut: z.boolean() }), response: z.strictObject({ data: portalSignedLinkDataSchema.options[4] }) },
  oneClickUnsubscribe: { method: 'post', path: '/l/{token}', permission: { kind: 'public' }, params: z.strictObject({ token: z.string().max(128) }), response: z.strictObject({ data: z.strictObject({ optedOut: z.literal(true) }) }) },
  invoice: { method: 'get', path: '/api/links/pay-invoice', permission: { kind: 'signed_link', purpose: 'pay_invoice' }, response: z.strictObject({ data: portalSignedLinkDataSchema.options[0] }) },
  payInvoice: { method: 'post', path: '/api/links/pay-invoice/checkout', permission: { kind: 'signed_link', purpose: 'pay_invoice' }, response: portalCheckoutResponseSchema },
  card: { method: 'get', path: '/api/links/update-card', permission: { kind: 'signed_link', purpose: 'update_card' }, response: z.strictObject({ data: portalSignedLinkDataSchema.options[1] }) },
  updateCard: { method: 'post', path: '/api/links/update-card/checkout', permission: { kind: 'signed_link', purpose: 'update_card' }, response: portalCheckoutResponseSchema },
  waiver: { method: 'get', path: '/api/links/sign-waiver', permission: { kind: 'signed_link', purpose: 'sign_waiver' }, response: z.strictObject({ data: portalSignedLinkDataSchema.options[2] }) },
  signWaiver: { method: 'post', path: '/api/links/sign-waiver', permission: { kind: 'signed_link', purpose: 'sign_waiver' }, body: waiverSignRequestSchema.omit({ memberId: true }), response: waiverSignatureResponseSchema },
  onboarding: { method: 'get', path: '/api/links/onboarding', permission: { kind: 'signed_link', purpose: 'onboarding' }, response: z.strictObject({ data: portalSignedLinkDataSchema.options[3] }) },
  onboardWaiver: { method: 'post', path: '/api/links/onboarding/waivers', permission: { kind: 'signed_link', purpose: 'onboarding' }, body: waiverSignRequestSchema, response: waiverSignatureResponseSchema },
  onboardCard: { method: 'post', path: '/api/links/onboarding/checkout', permission: { kind: 'signed_link', purpose: 'onboarding' }, response: portalCheckoutResponseSchema },
} as const satisfies Record<string, EndpointContract>;

/** Additive signed-link actions. A browser receipt binds Checkout completion to its link. */
export const signedLinkCardUnavailableSchema = z.strictObject({ cardSetupUnavailable: z.literal(true) });
export const signedLinkActionContracts = {
  uploadWaiver: { method: 'post', path: '/api/links/sign-waiver/signature-images', permission: { kind: 'signed_link', purpose: 'sign_waiver' }, body: waiverUploadRequestSchema.omit({ memberId: true }), response: waiverUploadResponseSchema },
  uploadOnboarding: { method: 'post', path: '/api/links/onboarding/signature-images', permission: { kind: 'signed_link', purpose: 'onboarding' }, body: waiverUploadRequestSchema, response: waiverUploadResponseSchema },
  completeInvoice: { method: 'post', path: '/api/links/pay-invoice/complete', permission: { kind: 'signed_link', purpose: 'pay_invoice' }, response: z.strictObject({ data: z.strictObject({ completed: z.boolean() }) }) },
  completeCard: { method: 'post', path: '/api/links/update-card/complete', permission: { kind: 'signed_link', purpose: 'update_card' }, response: z.strictObject({ data: z.strictObject({ completed: z.boolean() }) }) },
  /** `keepCard` completes with the household's saved default payment method once every waiver is signed. */
  completeOnboarding: { method: 'post', path: '/api/links/onboarding/complete', permission: { kind: 'signed_link', purpose: 'onboarding' }, body: z.strictObject({ keepCard: z.literal(true).optional() }), response: z.strictObject({ data: z.strictObject({ completed: z.boolean() }) }) },
} as const satisfies Record<string, EndpointContract>;

export type PortalContext = z.infer<typeof portalContextSchema>;
export type PortalEmergencyContact = z.infer<typeof portalEmergencyContactSchema>;
export type PortalMember = z.infer<typeof portalMemberSchema>;
export type PortalMemberUpdateRequest = z.infer<typeof portalMemberUpdateRequestSchema>;
export type ChangeMemberLanguageRequest = z.infer<typeof changeMemberLanguageRequestSchema>;
export type PortalHousehold = z.infer<typeof portalHouseholdSchema>;
export type PortalHouseholdUpdateRequest = z.infer<typeof portalHouseholdUpdateRequestSchema>;
export type PortalScheduleQuery = z.infer<typeof portalScheduleQuerySchema>;
export type PortalSession = z.infer<typeof portalSessionSchema>;
export type PortalMembership = z.infer<typeof portalMembershipSchema>;
export type PortalAttendance = z.infer<typeof portalAttendanceSchema>;
export type PortalRankHistory = z.infer<typeof portalRankHistorySchema>;
export type PortalProgressResponse = z.infer<typeof portalProgressResponseSchema>;
export type PortalCheckinCodeResponse = z.infer<typeof portalCheckinCodeResponseSchema>;
export type PortalInvoice = z.infer<typeof portalInvoiceSchema>;
export type PortalInvoiceDetail = z.infer<typeof portalInvoiceDetailSchema>;
export type PortalPaymentMethod = z.infer<typeof portalPaymentMethodSchema>;
export type PortalCheckoutResponse = z.infer<typeof portalCheckoutResponseSchema>;
export type PortalSignedLinkData = z.infer<typeof portalSignedLinkDataSchema>;

export type PortalReceiptResponse = z.infer<typeof portalReceiptResponseSchema>;

const portalPrintFields = { email: z.email().max(254), delivery: z.literal('print') };
const portalEmailFields = { email: z.email().max(254), delivery: z.literal('email'), sendGeneration: idSchema };
/**
 * `sendGeneration` identifies one emailed invitation: the client keeps it while retrying and picks a new one for a
 * deliberate resend, and a replay sends no second email and leaves the emailed link working. A printed invitation
 * returns its URL once and sends nothing, so it has no generation.
 */
export const portalInvitationRequestSchema = z.discriminatedUnion('delivery', [
  z.discriminatedUnion('scope', [
    z.strictObject({ ...portalEmailFields, scope: z.literal('payer'), memberId: idSchema.nullable().optional() }),
    z.strictObject({ ...portalEmailFields, scope: z.literal('member'), memberId: idSchema }),
  ]),
  z.discriminatedUnion('scope', [
    z.strictObject({ ...portalPrintFields, scope: z.literal('payer'), memberId: idSchema.nullable().optional() }),
    z.strictObject({ ...portalPrintFields, scope: z.literal('member'), memberId: idSchema }),
  ]),
]);
// The household login is created only when the invitee accepts, so an invitation has no login yet.
export const portalPendingInvitationSchema = z.strictObject({ userId: idSchema, scope: z.enum(['payer', 'member']), memberId: idSchema.nullable(), expiresAt: instantSchema });
export const portalInvitationResponseSchema = z.strictObject({ data: z.discriminatedUnion('delivery', [
  z.strictObject({ delivery: z.literal('email'), invitation: portalPendingInvitationSchema, outcome: z.literal('unknown').optional() }),
  z.strictObject({ delivery: z.literal('print'), invitation: portalPendingInvitationSchema, invitationUrl: z.url({ protocol: /^https?$/ }) }),
]) });
/** An invitation staff issued that nobody has accepted yet; the login exists only after acceptance. */
export const portalOutstandingInvitationSchema = z.strictObject({
  id: idSchema, scope: z.enum(['payer', 'member']), memberId: idSchema.nullable(), memberName: z.string().nullable(),
  email: z.string().max(254), expiresAt: instantSchema,
});
export const portalInvitationParamsSchema = z.strictObject({ householdId: idSchema, invitationId: idSchema });
export const portalClaimRequestSchema = z.strictObject({ token: z.string().regex(/^[a-f0-9]{64}$/), password: z.string().min(12).max(128).optional() });
export const portalOnboardingClaimRequestSchema = z.strictObject({ email: z.email().max(254), password: z.string().min(12).max(128).optional() });
/** In passwordless mode a claim or invitation emails a login link; its callback carries this signed, opaque code. */
export const portalClaimCodeSchema = z.string().regex(/^[A-Za-z0-9_-]{16,512}[.][A-Za-z0-9_-]{43}$/);
export const portalClaimCompletionRequestSchema = z.strictObject({ claim: portalClaimCodeSchema });
/** A claim either needs the emailed login link (passwordless) or is already complete (password proof). */
export const portalClaimResponseSchema = z.strictObject({ data: z.strictObject({ status: z.enum(['email_sent', 'claimed']) }) });
// The signed-in user's own household links. The choice is stored with the session and rechecked
// against these links on every request; no portal request supplies a household scope.
export const portalHouseholdChoiceSchema = z.strictObject({ householdId: idSchema, name: z.string().min(1), role: z.enum(['payer', 'member']) });
export const portalHouseholdChoicesResponseSchema = z.strictObject({ data: z.strictObject({
  current: idSchema.nullable(), households: z.array(portalHouseholdChoiceSchema),
}) });
export const portalHouseholdSelectionRequestSchema = z.strictObject({ householdId: idSchema });
/** `hidesStaffNotes` marks a coach's or front desk user's login that keeps staff notes from them: revoking it opens those notes to them. */
const portalLoginDetails = { email: z.email().optional(), hidesStaffNotes: z.literal(true).optional() };
export const portalAccessContracts = {
  logins: { method: 'get', path: '/api/households/{householdId}/portal-logins', permission: { kind: 'staff', capability: 'portal_access.manage' }, params: householdParamsSchema, query: paginationSchema, response: listResponseSchema(z.discriminatedUnion('scope', [householdUserSchema.options[0].extend(portalLoginDetails), householdUserSchema.options[1].extend(portalLoginDetails)]))
    // Present while a password-mode join's address awaits staff confirmation: check the person, then issue a printed payer invitation.
    .extend({
      awaitingConfirmation: z.strictObject({ email: z.string().max(254).nullable() }).optional(),
      inviteRefused: z.strictObject({ reason: z.literal('staff_identity') }).optional(),
    }) },
  resetPassword: { method: 'post', path: '/api/households/{householdId}/users/{householdUserId}/password', permission: { kind: 'staff', capability: 'portal_access.manage' }, params: householdUserParamsSchema, body: z.strictObject({ newPassword: z.string().min(12).max(128) }), response: z.strictObject({ data: z.null() }) },
  invite: { method: 'post', path: '/api/households/{householdId}/portal-invitations', permission: { kind: 'staff', capability: 'portal_access.manage' }, params: householdParamsSchema, body: portalInvitationRequestSchema, response: portalInvitationResponseSchema },
  invitations: { method: 'get', path: '/api/households/{householdId}/portal-invitations', permission: { kind: 'staff', capability: 'portal_access.manage' }, params: householdParamsSchema, response: z.strictObject({ data: z.array(portalOutstandingInvitationSchema).max(100) }) },
  revokeInvitation: { method: 'delete', path: '/api/households/{householdId}/portal-invitations/{invitationId}', permission: { kind: 'staff', capability: 'portal_access.manage' }, params: portalInvitationParamsSchema, response: z.strictObject({ data: z.null() }) },
  claim: { method: 'post', path: '/api/portal/invitations/accept', permission: { kind: 'public' }, body: portalClaimRequestSchema, response: portalClaimResponseSchema },
  claimOnboarding: { method: 'post', path: '/api/links/onboarding/portal', permission: { kind: 'signed_link', purpose: 'onboarding' }, body: portalOnboardingClaimRequestSchema, response: portalClaimResponseSchema },
  // Public routes that require a gym-bound session; anonymous callers get 401.
  completeClaim: { method: 'post', path: '/api/portal/claims/complete', permission: { kind: 'public' }, body: portalClaimCompletionRequestSchema, response: z.strictObject({ data: z.null() }) },
  households: { method: 'get', path: '/api/portal/households', permission: { kind: 'public' }, response: portalHouseholdChoicesResponseSchema },
  selectHousehold: { method: 'post', path: '/api/portal/households/current', permission: { kind: 'public' }, body: portalHouseholdSelectionRequestSchema, response: z.strictObject({ data: z.null() }) },
} as const satisfies Record<string, EndpointContract>;
export type PortalInvitationRequest = z.infer<typeof portalInvitationRequestSchema>;
export type PortalHouseholdChoice = z.infer<typeof portalHouseholdChoiceSchema>;
export type PortalOutstandingInvitation = z.infer<typeof portalOutstandingInvitationSchema>;
