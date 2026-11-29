// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from '../definition.js';
import { amountCentsSchema, currencySchema, idSchema, instantSchema } from '../common.js';
import { portalAnswerSchema } from '../portal.js';

/**
 * A pack the portal offers: active, of an active lesson type, in the gym's currency, linking only active tax rates, and
 * priced so a card can pay it. `amountCents` is the price; `totalCents` is what its invoice charges with those taxes.
 * For the household's payer, a pack with an unpaid portal sale for that member shows that sale's invoice amount as
 * `totalCents` instead, which buying it again charges, so after a price or tax change it can differ from `amountCents` plus tax.
 */
export const portalPrivatePackSchema = z.strictObject({
  id: idSchema, lessonTypeId: idSchema, lessonTypeName: z.string(), name: z.string(), lessons: z.int32(),
  amountCents: amountCentsSchema.positive(), totalCents: amountCentsSchema.positive(), currency: currencySchema, expiryDays: z.int32().nullable(),
});
/** A member's usable private lesson credits of one lesson type; `soonestExpiry` is the earliest a lot of them expires. */
export const portalPrivateCreditSchema = z.strictObject({
  lessonTypeId: idSchema, lessonTypeName: z.string(), balance: z.int().positive(), soonestExpiry: instantSchema.nullable(),
});
/** Without `memberId`, the login's own member. */
export const portalPrivatePacksQuerySchema = z.strictObject({ memberId: idSchema.optional() });
export const portalPrivatePacksResponseSchema = z.strictObject({ data: z.strictObject({
  memberId: idSchema, packs: z.array(portalPrivatePackSchema), credits: z.array(portalPrivateCreditSchema),
}) });
/**
 * `requestId` names one purchase: sending it again finds the same sale and invoice and starts a new Checkout for it, also
 * for a purchase that continued an earlier unpaid sale.
 */
export const portalBuyPrivatePackRequestSchema = z.strictObject({ requestId: idSchema, memberId: idSchema });
export const portalBuyPrivatePackResponseSchema = z.strictObject({ data: z.strictObject({
  checkoutUrl: z.url({ protocol: /^https?$/ }), expiresAt: instantSchema, invoiceId: idSchema,
}) });
export const portalPrivatePackParamsSchema = z.strictObject({ packId: idSchema });

export type PortalPrivatePack = z.infer<typeof portalPrivatePackSchema>;
export type PortalPrivateCredit = z.infer<typeof portalPrivateCreditSchema>;
export type PortalPrivatePacks = z.infer<typeof portalPrivatePacksResponseSchema>['data'];
export type PortalBuyPrivatePackRequest = z.infer<typeof portalBuyPrivatePackRequestSchema>;

/**
 * The portal's private lesson packs, on only while the gym has private lessons on. Reading another member of the household
 * needs `bookings.household`; buying needs the payer, for a member of their own household. A buy issues the pack's one-off
 * invoice and starts Checkout for it; the member gets the credits once it is paid. Billing off answers 409 `billing_not_live`.
 */
export const privatesPortalPacksContracts = {
  listPortalPrivatePacks: { method: 'get', path: '/api/portal/privates/packs', permission: { kind: 'member', capability: 'bookings.self' },
    query: portalPrivatePacksQuerySchema, response: portalAnswerSchema(portalPrivatePacksResponseSchema), successStatus: 200 },
  buyPortalPrivatePack: { method: 'post', path: '/api/portal/privates/packs/{packId}/buy', permission: { kind: 'member', capability: 'billing.manage' },
    description: 'Issues the pack\'s invoice to the household once per `requestId` and starts Checkout for it. While an earlier '
      + 'portal sale of the same pack to the same member is still unpaid, starts Checkout for that sale\'s invoice instead, or answers 409 '
      + '`payment_processing` while a payment of it is processing or a charge of it is still pending, and 409 `invoice_held` while '
      + 'the gym holds it for review. Cancelling Checkout returns to the portal\'s packs page. 404 for a '
      + 'cancelled member. 409 `billing_not_live` while the gym has billing off, `pack_inactive` or `lesson_type_inactive` for an archived pack '
      + 'or lesson type, `tax_rate_inactive` for a pack linking a turned-off tax rate, `below_minimum` or `off_step` for a price, or a '
      + 'total with tax, a card can\'t pay, and `request_id_reused` for a request ID the household already used for another member '
      + 'or pack (one another household used answers 404).',
    params: portalPrivatePackParamsSchema, body: portalBuyPrivatePackRequestSchema,
    response: portalAnswerSchema(portalBuyPrivatePackResponseSchema), successStatus: 200 },
} as const satisfies Record<string, EndpointContract>;
