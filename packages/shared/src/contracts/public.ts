// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from './definition.js';
import {
  amountCentsSchema, birthDateSchema, currencySchema, idSchema,
  listResponseSchema, paginationSchema, revisionSchema,
} from './common.js';
import { waiverSignerSchema, waiverDigestSchema, waiverTemplateSchema, waiverTemplateVersionSchema } from './waivers.js';
import { gymAddressSchema } from './settings.js';
import { brandSchemes } from '../brand.js';

export const publicBrandingSchema = z.strictObject({
  name: z.string().min(1), revision: revisionSchema, logoKey: z.string().nullable(),
  primaryColor: z.string().regex(/^#[a-fA-F0-9]{6}$/).nullable(),
  address: gymAddressSchema.optional(), phone: z.string().trim().max(40).nullable().optional(),
  email: z.email().max(254).nullable().optional(),
  /** Set when the gym's background or surface color makes its pages light or dark for every visitor. */
  scheme: z.enum(brandSchemes).optional(),
});
export const publicPlanSchema = z.strictObject({
  id: idSchema, name: z.string().min(1), amountCents: amountCentsSchema.nonnegative(),
  currency: currencySchema, interval: z.enum(['monthly', 'annual']),
  // True when invoicing adds tax on top of the price and sign-up fee: the page says "+ tax" beside them.
  plusTax: z.boolean(),
  signupFeeCents: amountCentsSchema.nonnegative(), trialDays: z.int32().nonnegative(),
  commitmentMonths: z.int32().positive().nullable(), revision: revisionSchema,
});
export const publicPlanListResponseSchema = listResponseSchema(publicPlanSchema);
export const publicWaiverTemplatesResponseSchema = listResponseSchema(waiverTemplateSchema);
export const publicPageConfigResponseSchema = z.strictObject({ data: z.strictObject({
  gym: publicBrandingSchema,
  // No processor IDs or payment controls: the mat fee is paid at the front desk.
  dropInFee: z.strictObject({ amountCents: amountCentsSchema.nonnegative(), currency: currencySchema, plusTax: z.boolean() }).nullable(),
}) });
export const publicApplicantSchema = z.strictObject({
  firstName: z.string().trim().min(1), lastName: z.string().trim().min(1), dateOfBirth: birthDateSchema,
});
// The household address shape with a bound on each field; not trimmed, since a later
// submission is compared with the stored value.
const publicAddressSchema = z.strictObject({
  line1: z.string().max(200).optional(), line2: z.string().max(200).optional(), city: z.string().max(200).optional(),
  region: z.string().max(200).optional(), postalCode: z.string().max(20).optional(),
  countryCode: z.string().regex(/^[A-Z]{2}$/).optional(),
});
export const publicContactSchema = z.strictObject({
  name: z.string().trim().min(1), email: z.email().toLowerCase(),
  phone: z.string().trim().min(1).optional(), address: publicAddressSchema.optional(),
});
// Rate limiting runs before validation. A filled honeypot is invalid; no client
// timestamp, status, household ID, or existing-member flag is accepted.
export const publicTrialRequestSchema = z.strictObject({
  contact: publicContactSchema, member: publicApplicantSchema, honeypot: z.literal(''),
});
export const publicWaiverAcceptanceSchema = z.strictObject({
  templateId: idSchema, templateVersion: waiverTemplateVersionSchema, signer: waiverSignerSchema,
  signatureImageKey: z.string().min(1), signatureImageHash: waiverDigestSchema, consent: z.literal(true),
});
export const publicDropInRequestSchema = publicTrialRequestSchema.extend({
  waivers: z.array(publicWaiverAcceptanceSchema).min(1),
});
/**
 * An optional promo code. Any short text is accepted here: the service gives every refused code, malformed ones
 * included, the same neutral answer, so the response never tells codes apart.
 */
export const joinCodeSchema = z.string().trim().max(100);
export const publicJoinRequestSchema = z.strictObject({
  smsNoticesConsent: z.boolean().optional().default(false),
  smsAnnouncementsConsent: z.boolean().optional().default(false),
  planId: idSchema, contact: publicContactSchema, code: joinCodeSchema.optional(),
  members: z.array(z.strictObject({
    member: publicApplicantSchema, waivers: z.array(publicWaiverAcceptanceSchema).min(1),
  })).min(1),
  honeypot: z.literal(''),
});
// Identical status and shape for new, existing, and already-enrolled addresses.
// No existence-dependent redirect, account IDs, login state, or Checkout URL is
// returned by an anonymous submission. Join always creates a new household; the
// submitting browser continues to Checkout through an HttpOnly cookie holding only
// a signed reference to that pending join, and the portal login is created after
// payment only for an account that proves the submitted address.
export const publicSubmissionResponseSchema = z.strictObject({ data: z.strictObject({ status: z.literal('received') }) });

/** Upload admission precedes the existence-blind submission; services validate the decoded PNG. */
export const publicSignatureUploadSchema = z.strictObject({
  templateId: idSchema, templateVersion: waiverTemplateVersionSchema,
  pngBase64: z.string().min(1).max(350_000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export const maxJoinMembers = 6, maxJoinDocuments = 8;
// The optional signers, one per signature in the same order, let admission refuse a signer before anything is
// written. A body without them is admitted as before; the drop-in submission checks its signers either way.
export const publicAdmissionSchema = publicTrialRequestSchema.extend({
  signatures: z.array(publicSignatureUploadSchema).min(1).max(8),
  signers: z.array(waiverSignerSchema).min(1).max(8).optional(),
}).refine(value => !value.signers || value.signers.length === value.signatures.length,
  { path: ['signers'], message: 'One signer per signature' });
export const publicAdmittedSignatureSchema = z.strictObject({
  templateId: idSchema, templateVersion: z.number(), signatureImageKey: z.string(), signatureImageHash: z.string(),
});
export const publicAdmissionResponseSchema = z.strictObject({ data: z.array(publicAdmittedSignatureSchema) });
export const joinAdmissionSchema = z.strictObject({
  smsNoticesConsent: z.boolean().optional().default(false),
  smsAnnouncementsConsent: z.boolean().optional().default(false),
  planId: idSchema, contact: publicContactSchema, honeypot: z.literal(''), code: joinCodeSchema.optional(),
  members: z.array(z.strictObject({ member: publicApplicantSchema,
    signatures: z.array(publicSignatureUploadSchema.extend({ signer: waiverSignerSchema })).min(1).max(maxJoinDocuments) })).min(1).max(maxJoinMembers),
});
export const joinAdmissionResponseSchema = z.strictObject({ data: z.array(z.array(publicAdmittedSignatureSchema)) });

// These core pages work even when the website module is disabled.
export const publicContracts = {
  dropInAdmission: { method: 'post', path: '/drop-in/signatures', permission: { kind: 'public' }, body: publicAdmissionSchema, response: publicAdmissionResponseSchema },
  joinAdmission: { method: 'post', path: '/join/signatures', permission: { kind: 'public' }, body: joinAdmissionSchema, response: joinAdmissionResponseSchema },
  config: { method: 'get', path: '/api/public/config', permission: { kind: 'public' }, response: publicPageConfigResponseSchema },
  plans: { method: 'get', path: '/api/public/plans', permission: { kind: 'public' }, query: paginationSchema, response: publicPlanListResponseSchema },
  waivers: { method: 'get', path: '/api/public/waivers', permission: { kind: 'public' }, query: paginationSchema, response: publicWaiverTemplatesResponseSchema },
  trial: { method: 'post', path: '/api/public/trial', permission: { kind: 'public' }, body: publicTrialRequestSchema, response: publicSubmissionResponseSchema },
  dropIn: { method: 'post', path: '/api/public/drop-in', permission: { kind: 'public' }, body: publicDropInRequestSchema, response: publicSubmissionResponseSchema },
  join: { method: 'post', path: '/api/public/join', permission: { kind: 'public' }, body: publicJoinRequestSchema, response: publicSubmissionResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type PublicBranding = z.infer<typeof publicBrandingSchema>;
export type PublicPlan = z.infer<typeof publicPlanSchema>;
export type PublicApplicant = z.infer<typeof publicApplicantSchema>;
export type PublicContact = z.infer<typeof publicContactSchema>;
export type PublicTrialRequest = z.infer<typeof publicTrialRequestSchema>;
export type PublicDropInRequest = z.infer<typeof publicDropInRequestSchema>;
export type PublicJoinRequest = z.infer<typeof publicJoinRequestSchema>;
export type PublicSubmissionResponse = z.infer<typeof publicSubmissionResponseSchema>;
