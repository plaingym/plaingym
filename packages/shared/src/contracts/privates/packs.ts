// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from '../definition.js';
import { amountCentsSchema, currencySchema, dateSchema, idSchema, instantSchema, listResponseSchema, paginationMetaSchema,
  paginationSchema, revisionSchema } from '../common.js';
import { refinePriceStep } from '../billing/catalog.js';
import { invoiceResponseSchema } from '../billing/invoices.js';
import { privateCreditKindSchema } from './common.js';

const nameSchema = z.string().trim().min(1).max(100);
const taxRateIdsSchema = z.array(idSchema).max(20).refine(ids => new Set(ids).size === ids.length, 'Tax rates must be distinct.');
const lessonsSchema = z.int32().min(1).max(50);
const expiryDaysSchema = z.int32().min(1).max(3650).nullable();
const packPrice = refinePriceStep(['amountCents']);

/**
 * A private lesson pack: a number of lessons of one lesson type for one price, apart from class packs. A credit pays for
 * one lesson of that type with any instructor who teaches it. The currency is the gym's; `expiryDays` null never expires.
 */
const packFields = {
  lessonTypeId: idSchema, name: nameSchema, lessons: lessonsSchema, amountCents: amountCentsSchema.nonnegative(),
  currency: currencySchema, expiryDays: expiryDaysSchema, taxRateIds: taxRateIdsSchema, active: z.boolean(),
};
export const createPrivatePackRequestSchema = z.strictObject({
  ...packFields, expiryDays: expiryDaysSchema.default(null), taxRateIds: taxRateIdsSchema.default([]), active: z.boolean().default(true),
}).superRefine(packPrice);
/** Archive and restore with `active` and the current revision. A sale keeps the lesson type, lessons and expiry it was sold with. */
export const updatePrivatePackRequestSchema = z.strictObject({
  lessonTypeId: idSchema.optional(), name: nameSchema.optional(), lessons: lessonsSchema.optional(),
  amountCents: amountCentsSchema.nonnegative().optional(), currency: currencySchema.optional(), expiryDays: expiryDaysSchema.optional(),
  taxRateIds: taxRateIdsSchema.optional(), active: z.boolean().optional(), revision: revisionSchema,
}).refine(value => Object.keys(value).some(key => key !== 'revision'), 'Supply a change.').superRefine(packPrice);
/** `lessonTypeName` names the pack's lesson type, so lists read without the lesson type catalog. */
export const privatePackSchema = z.strictObject({
  id: idSchema, lessonTypeId: idSchema, lessonTypeName: z.string(), name: z.string(), lessons: z.int32(),
  amountCents: amountCentsSchema.nonnegative(), currency: currencySchema, expiryDays: z.int32().nullable(),
  taxRateIds: z.array(idSchema), active: z.boolean(), revision: revisionSchema,
});
export const privatePackListQuerySchema = paginationSchema.extend({
  active: z.enum(['true', 'false']).transform(value => value === 'true').optional(),
  lessonTypeId: idSchema.optional(),
});
export const privatePackResponseSchema = z.strictObject({ data: privatePackSchema });
export const privatePackListResponseSchema = listResponseSchema(privatePackSchema);

/** The member's household when the sale is made pays the invoice; a caller can't name another household or invoice. */
export const sellPrivatePackRequestSchema = z.strictObject({ memberId: idSchema, dueOn: dateSchema });

export const privateCreditsQuerySchema = paginationSchema;
/**
 * Grant and reverse entries carry their sale, except a grant of one fresh credit for a lesson the gym cancelled after
 * its credit's pack expired, which carries that booking and no sale; use, return, expire and remove entries name their
 * lot, and so its sale's invoice. Only a remove entry has a `reason`, empty once its member was erased.
 */
export const privateCreditEntrySchema = z.strictObject({
  id: idSchema, memberId: idSchema, lessonTypeId: idSchema, kind: privateCreditKindSchema, credits: z.int(),
  lotId: idSchema.nullable(), saleId: idSchema.nullable(), bookingId: idSchema.nullable(), expiresAt: instantSchema.nullable(),
  reason: z.string().nullable(), createdBy: idSchema.nullable(), createdAt: instantSchema, invoiceId: idSchema.nullable(),
  invoiceNumber: z.int().positive().nullable(),
});
/**
 * Takes `credits` unused credits off one of the member's lots for good. `requestId` becomes the entry's ID: sending the
 * same request again answers the same entry.
 */
export const removePrivateCreditsRequestSchema = z.strictObject({
  requestId: idSchema, lotId: idSchema, credits: z.int32().min(1), reason: z.string().trim().min(1).max(500),
});
export const removePrivateCreditsResponseSchema = z.strictObject({ data: privateCreditEntrySchema });
/** A lot with credits left that can still be used, in the order they are spent. */
export const privateCreditLotSchema = z.strictObject({
  id: idSchema, lessonTypeId: idSchema, remaining: z.int().positive(), expiresAt: instantSchema.nullable(), createdAt: instantSchema,
  saleId: idSchema.nullable(), invoiceId: idSchema.nullable(), invoiceNumber: z.int().positive().nullable(),
});
/** The usable credits of each lesson type the member has ever held credits of. */
export const privateCreditBalanceSchema = z.strictObject({ lessonTypeId: idSchema, lessonTypeName: z.string(), balance: z.int().nonnegative() });
export const privateCreditsResponseSchema = z.strictObject({
  data: z.strictObject({ memberId: idSchema, balances: z.array(privateCreditBalanceSchema), lots: z.array(privateCreditLotSchema),
    entries: z.array(privateCreditEntrySchema) }),
  pagination: paginationMetaSchema,
});

export const privatePackParamsSchema = z.strictObject({ packId: idSchema });
export const privateCreditsParamsSchema = z.strictObject({ memberId: idSchema });

export type PrivatePack = z.infer<typeof privatePackSchema>;
export type CreatePrivatePackRequest = z.input<typeof createPrivatePackRequestSchema>;
export type UpdatePrivatePackRequest = z.input<typeof updatePrivatePackRequestSchema>;
export type SellPrivatePackRequest = z.infer<typeof sellPrivatePackRequestSchema>;
export type RemovePrivateCreditsRequest = z.infer<typeof removePrivateCreditsRequestSchema>;
export type PrivateCreditEntryView = z.infer<typeof privateCreditEntrySchema>;
export type PrivateCreditLotView = z.infer<typeof privateCreditLotSchema>;
export type PrivateCredits = z.infer<typeof privateCreditsResponseSchema>;

const read = { kind: 'staff', capability: 'billing.read' } as const;
const manage = { kind: 'staff', capability: 'privates.manage' } as const;
const collect = { kind: 'staff', capability: 'payments.record' } as const;

/**
 * The private lesson pack catalog, its staff sale as a one-off invoice, and a member's private lesson credits. These stay
 * on while the gym has private lessons off, so staff can still see and settle what was sold. Stale revisions answer 409.
 */
export const privatesPacksContracts = {
  listPrivatePacks: { method: 'get', path: '/api/privates/packs', permission: read,
    query: privatePackListQuerySchema, response: privatePackListResponseSchema, successStatus: 200 },
  getPrivatePack: { method: 'get', path: '/api/privates/packs/{packId}', permission: read,
    params: privatePackParamsSchema, response: privatePackResponseSchema, successStatus: 200 },
  createPrivatePack: { method: 'post', path: '/api/privates/packs', permission: manage,
    description: 'The lesson type must be active (409 `lesson_type_inactive`) and the currency the gym\'s.',
    body: createPrivatePackRequestSchema, response: privatePackResponseSchema, successStatus: 201 },
  updatePrivatePack: { method: 'patch', path: '/api/privates/packs/{packId}', permission: manage,
    params: privatePackParamsSchema, body: updatePrivatePackRequestSchema, response: privatePackResponseSchema, successStatus: 200 },
  sellPrivatePack: { method: 'post', path: '/api/privates/packs/{packId}/sell', permission: collect,
    description: 'Issues a one-off invoice to the member\'s household; the member gets the credits once it is paid. '
      + 'An archived pack answers 409 `pack_inactive`.',
    params: privatePackParamsSchema, body: sellPrivatePackRequestSchema, response: invoiceResponseSchema, successStatus: 201 },
  getPrivateCredits: { method: 'get', path: '/api/privates/members/{memberId}/credits', permission: read,
    params: privateCreditsParamsSchema, query: privateCreditsQuerySchema, response: privateCreditsResponseSchema, successStatus: 200 },
  removePrivateCredits: { method: 'post', path: '/api/privates/members/{memberId}/credits/remove', permission: collect,
    description: 'Removes unused credits from one of the member\'s lots for good, with a reason. It refunds no money and tells '
      + 'the member nothing. 409 `insufficient_credits` when the lot has fewer left, `credits_expired` once it has expired, '
      + 'and `request_id_reused` when the request ID was used with other values.',
    params: privateCreditsParamsSchema, body: removePrivateCreditsRequestSchema, response: removePrivateCreditsResponseSchema, successStatus: 200 },
} as const satisfies Record<string, EndpointContract>;
