// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from '../definition.js';
import { minorUnitStep, onMinorUnitStep } from '../../money.js';
import { billingIntervalSchema } from '../states.js';
import {
  amountCentsSchema, currencySchema, dateSchema, idSchema, instantSchema, listResponseSchema,
  moneySchema, paginationSchema, revisionSchema, taxRateMillionthsSchema,
} from '../common.js';

export { billingIntervalSchema } from '../states.js';
const nameSchema = z.string().trim().min(1);
const taxRateIdsSchema = z.array(idSchema).refine(
  (ids) => new Set(ids).size === ids.length, 'Tax rates must be distinct.',
);
// Currency is compared with the gym settings accessor by the service. It is
// never inferred from the browser, a processor object, or a related plan.
const priceFields = {
  ...moneySchema.shape,
  amountCents: amountCentsSchema.nonnegative(),
};
/**
 * Refuses a price finer than its currency's charge step (`minorUnitStep`: 100 for ISK and UGX, 10 for the
 * three-decimal currencies), which Stripe would refuse to charge. An update that changes an amount without its
 * currency is checked by the service against the stored one.
 */
export function refinePriceStep(fields: readonly ('amountCents' | 'signupFeeCents')[]) {
  return (value: object, context: z.RefinementCtx) => {
    const prices = value as Partial<Record<'currency' | 'amountCents' | 'signupFeeCents', unknown>>;
    const currency = currencySchema.safeParse(prices.currency);
    if (!currency.success) return;
    for (const field of fields) {
      const amount = prices[field];
      if (typeof amount === 'number' && !onMinorUnitStep(amount, currency.data)) context.addIssue({ code: 'custom', path: [field],
        message: `Amounts in ${currency.data} must be a multiple of ${minorUnitStep(currency.data)} minor units.` });
    }
  };
}
const planPrices = refinePriceStep(['amountCents', 'signupFeeCents']), chargePrices = refinePriceStep(['amountCents']);

const taxRateFieldsSchema = z.strictObject({
  name: nameSchema,
  rateMillionths: taxRateMillionthsSchema,
  inclusive: z.boolean(),
  active: z.boolean(),
});
export const createTaxRateRequestSchema = taxRateFieldsSchema.extend({ active: z.boolean().default(true) });
// Archiving (`active: false`) an active rate still attached to a charge type or plan is
// refused (conflict) unless `detach: true` confirms removing it from every one
// of them in the same step.
export const updateTaxRateRequestSchema = taxRateFieldsSchema.partial().extend({
  revision: revisionSchema,
  detach: z.literal(true).optional(),
}).refine((value) => Object.keys(value).some((key) => key !== 'revision' && key !== 'detach'), 'Supply a change.')
  .refine((value) => value.detach === undefined || value.active === false,
    { message: 'Detach only when archiving.', path: ['detach'] });
export const taxRateSchema = z.strictObject({
  id: idSchema,
  createdAt: instantSchema,
  name: nameSchema,
  rateMillionths: taxRateMillionthsSchema,
  inclusive: z.boolean(),
  active: z.boolean(),
  revision: revisionSchema,
});
export const taxRateResponseSchema = z.strictObject({ data: taxRateSchema });
export const taxRateListResponseSchema = listResponseSchema(taxRateSchema);
const countSchema = z.int32().nonnegative();
const usageItemSchema = z.strictObject({ id: idSchema, name: nameSchema, active: z.boolean() });
// Every charge type, class pack, private lesson type, private lesson pack and plan the rate is attached to.
// A plan's memberships count when they are not cancelled: their next cycle invoices apply the
// plan's rates as they are then.
export const taxRateUsageSchema = z.strictObject({
  chargeTypes: z.array(usageItemSchema),
  packs: z.array(usageItemSchema),
  privateLessonTypes: z.array(usageItemSchema),
  privateLessonPacks: z.array(usageItemSchema),
  plans: z.array(usageItemSchema.extend({ memberships: countSchema })),
  memberships: countSchema,
});
export const taxRateUsageResponseSchema = z.strictObject({ data: taxRateUsageSchema });

const planFieldsSchema = z.strictObject({
  name: nameSchema,
  ...priceFields,
  interval: billingIntervalSchema,
  signupFeeCents: amountCentsSchema.nonnegative(),
  trialDays: z.int32().nonnegative(),
  commitmentMonths: z.int32().positive().nullable(),
  active: z.boolean(),
  taxRateIds: taxRateIdsSchema,
});
export const createPlanRequestSchema = planFieldsSchema.extend({
  signupFeeCents: planFieldsSchema.shape.signupFeeCents.default(0),
  trialDays: planFieldsSchema.shape.trialDays.default(0),
  commitmentMonths: planFieldsSchema.shape.commitmentMonths.default(null),
  active: planFieldsSchema.shape.active.default(true),
  taxRateIds: taxRateIdsSchema.default([]),
}).superRefine(planPrices);
export const updatePlanRequestSchema = planFieldsSchema.partial().extend({
  revision: revisionSchema,
}).refine((value) => Object.keys(value).some((key) => key !== 'revision'), 'Supply a change.').superRefine(planPrices);
export const planSchema = z.strictObject({
  id: idSchema,
  createdAt: instantSchema,
  name: nameSchema,
  ...priceFields,
  interval: billingIntervalSchema,
  signupFeeCents: amountCentsSchema.nonnegative(),
  trialDays: z.int32().nonnegative(),
  commitmentMonths: z.int32().positive().nullable(),
  active: z.boolean(),
  revision: revisionSchema,
  taxRateIds: taxRateIdsSchema,
});
export const planResponseSchema = z.strictObject({ data: planSchema });
export const planListResponseSchema = listResponseSchema(planSchema);

const chargeTypeFieldsSchema = z.strictObject({
  name: nameSchema,
  ...priceFields,
  active: z.boolean(),
  taxRateIds: taxRateIdsSchema,
});
export const createChargeTypeRequestSchema = chargeTypeFieldsSchema.extend({
  active: z.boolean().default(true), taxRateIds: taxRateIdsSchema.default([]),
}).superRefine(chargePrices);
export const updateChargeTypeRequestSchema = chargeTypeFieldsSchema.partial().extend({
  revision: revisionSchema,
}).refine((value) => Object.keys(value).some((key) => key !== 'revision'), 'Supply a change.').superRefine(chargePrices);
export const chargeTypeSchema = z.strictObject({
  id: idSchema,
  createdAt: instantSchema,
  name: nameSchema,
  ...priceFields,
  active: z.boolean(),
  revision: revisionSchema,
  taxRateIds: taxRateIdsSchema,
});
export const chargeTypeResponseSchema = z.strictObject({ data: chargeTypeSchema });
export const chargeTypeListResponseSchema = listResponseSchema(chargeTypeSchema);

// Query strings use explicit booleans; an empty string must not become false.
export const billingCatalogListQuerySchema = paginationSchema.extend({
  active: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
  currency: currencySchema.optional(),
});
export const billingTaxRateListQuerySchema = paginationSchema.extend({
  active: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
});

export type BillingInterval = z.infer<typeof billingIntervalSchema>;
export type TaxRate = z.infer<typeof taxRateSchema>;
export type CreateTaxRateRequest = z.input<typeof createTaxRateRequestSchema>;
export type UpdateTaxRateRequest = z.input<typeof updateTaxRateRequestSchema>;
export type TaxRateUsage = z.infer<typeof taxRateUsageSchema>;
export type Plan = z.infer<typeof planSchema>;
export type CreatePlanRequest = z.input<typeof createPlanRequestSchema>;
export type UpdatePlanRequest = z.input<typeof updatePlanRequestSchema>;
export type ChargeType = z.infer<typeof chargeTypeSchema>;
export type CreateChargeTypeRequest = z.input<typeof createChargeTypeRequestSchema>;
export type UpdateChargeTypeRequest = z.input<typeof updateChargeTypeRequestSchema>;
export type BillingCatalogListQuery = z.infer<typeof billingCatalogListQuerySchema>;

const classPackFieldsSchema = z.strictObject({
  name: nameSchema, ...priceFields, credits: z.int32().min(1).max(100),
  expiryDays: z.int32().min(1).max(3650).nullable(), active: z.boolean(), taxRateIds: taxRateIdsSchema,
});
export const createClassPackRequestSchema = classPackFieldsSchema.extend({
  expiryDays: classPackFieldsSchema.shape.expiryDays.default(null),
  active: z.boolean().default(true), taxRateIds: taxRateIdsSchema.default([]),
}).superRefine(chargePrices);
export const updateClassPackRequestSchema = classPackFieldsSchema.partial().extend({ revision: revisionSchema })
  .refine(value => Object.keys(value).some(key => key !== 'revision'), 'Supply a change.').superRefine(chargePrices);
export const classPackSchema = classPackFieldsSchema.extend({ id: idSchema, createdAt: instantSchema, revision: revisionSchema });
export const classPackResponseSchema = z.strictObject({ data: classPackSchema });
export const classPackListResponseSchema = listResponseSchema(classPackSchema);
export type ClassPack = z.infer<typeof classPackSchema>;
export type CreateClassPackRequest = z.input<typeof createClassPackRequestSchema>;
export type UpdateClassPackRequest = z.input<typeof updateClassPackRequestSchema>;

const discountFieldsSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  code: z.string().regex(/^[A-Za-z0-9-]{3,40}$/).nullable(),
  percentBasisPoints: z.int32().min(1).max(10_000).nullable(),
  amountCents: amountCentsSchema.positive().nullable(), currency: currencySchema,
  waivesSignupFee: z.boolean(), duration: z.enum(['once', 'cycles', 'forever']).nullable(),
  cycles: z.int32().positive().nullable(), endsOn: dateSchema.nullable(), maxUses: z.int32().positive().nullable(),
  active: z.boolean(), planIds: z.array(idSchema).refine(ids => new Set(ids).size === ids.length, 'Plans must be distinct.'),
});
function discountTerms(value: z.infer<typeof discountFieldsSchema>, ctx: z.RefinementCtx) {
  const price = value.percentBasisPoints !== null || value.amountCents !== null;
  if (value.percentBasisPoints !== null && value.amountCents !== null)
    ctx.addIssue({ code: 'custom', path: ['amountCents'], message: 'Choose a percentage or an amount.' });
  if (!price && !value.waivesSignupFee)
    ctx.addIssue({ code: 'custom', path: ['waivesSignupFee'], message: 'Supply a price discount or waive the signup fee.' });
  if (price === (value.duration === null))
    ctx.addIssue({ code: 'custom', path: ['duration'], message: 'A duration is required only for a price discount.' });
  if (value.duration === 'cycles' ? value.cycles === null : value.cycles !== null)
    ctx.addIssue({ code: 'custom', path: ['cycles'], message: 'Supply a cycle count only for a cycles duration.' });
}
export const createDiscountRequestSchema = discountFieldsSchema.extend({
  code: discountFieldsSchema.shape.code.default(null), percentBasisPoints: discountFieldsSchema.shape.percentBasisPoints.default(null),
  amountCents: discountFieldsSchema.shape.amountCents.default(null), waivesSignupFee: z.boolean().default(false),
  duration: discountFieldsSchema.shape.duration.default(null), cycles: discountFieldsSchema.shape.cycles.default(null),
  endsOn: discountFieldsSchema.shape.endsOn.default(null), maxUses: discountFieldsSchema.shape.maxUses.default(null),
  active: z.boolean().default(true), planIds: discountFieldsSchema.shape.planIds.default([]),
}).superRefine(discountTerms).superRefine(chargePrices);
// Partial edits are merged with the stored terms and revalidated by the service under the row lock.
export const updateDiscountRequestSchema = discountFieldsSchema.partial().extend({ revision: revisionSchema })
  .refine(value => Object.keys(value).some(key => key !== 'revision'), 'Supply a change.').superRefine(chargePrices);
export const discountSchema = discountFieldsSchema.extend({
  id: idSchema, createdAt: instantSchema, uses: z.int32().nonnegative(), termsLocked: z.boolean(), revision: revisionSchema,
}).superRefine(discountTerms).refine(value => value.maxUses === null || value.uses <= value.maxUses, 'Uses exceed the limit.');
export const discountResponseSchema = z.strictObject({ data: discountSchema });
export const discountListResponseSchema = listResponseSchema(discountSchema);
export const discountListQuerySchema = billingTaxRateListQuerySchema;
export type Discount = z.infer<typeof discountSchema>;
export type CreateDiscountRequest = z.input<typeof createDiscountRequestSchema>;
export type UpdateDiscountRequest = z.input<typeof updateDiscountRequestSchema>;

const discountParamsSchema = z.strictObject({ discountId: idSchema });
const manageDiscounts = { kind: 'staff', capability: 'plans.manage' } as const;
export const discountContracts = {
  listDiscounts: { method: 'get', path: '/api/billing/discounts', permission: manageDiscounts,
    query: discountListQuerySchema, response: discountListResponseSchema, successStatus: 200 },
  getDiscount: { method: 'get', path: '/api/billing/discounts/{discountId}', permission: manageDiscounts,
    params: discountParamsSchema, response: discountResponseSchema, successStatus: 200 },
  createDiscount: { method: 'post', path: '/api/billing/discounts', permission: manageDiscounts,
    body: createDiscountRequestSchema, response: discountResponseSchema, successStatus: 201 },
  updateDiscount: { method: 'patch', path: '/api/billing/discounts/{discountId}', permission: manageDiscounts,
    params: discountParamsSchema, body: updateDiscountRequestSchema, response: discountResponseSchema, successStatus: 200 },
} as const satisfies Record<string, EndpointContract>;
