// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { paymentAttemptStatusSchema } from '../states.js';
import {
  amountCentsSchema, idSchema, instantSchema, listResponseSchema, moneySchema, paginationSchema,
} from '../common.js';

export const paymentMethodTypeSchema = z.enum(['card', 'us_bank_account', 'acss_debit']);
// Safe to share with the payer portal: no processor ID, customer ID, or mandate ID.
export const maskedPaymentMethodSchema = z.strictObject({
  id: idSchema,
  createdAt: instantSchema,
  householdId: idSchema,
  type: paymentMethodTypeSchema,
  bankName: z.string().nullable(),
  brand: z.string().nullable(),
  last4: z.string().regex(/^[0-9]{4}$/).nullable(),
  expiryMonth: z.int32().min(1).max(12).nullable(),
  expiryYear: z.int32().min(2000).nullable(),
  isDefault: z.boolean(),
  /** Only on an active method in the staff list: false when the gym can't charge it automatically (a bank account of another currency's type, or a Canadian PAD with no mandate), so it can't be the default. */
  canBeDefault: z.boolean().optional(),
  revokedAt: instantSchema.nullable(),
  /** Only on a revoked method: `finished` once Stripe's detach returned, `pending` until then. */
  removal: z.enum(['pending', 'finished']).optional(),
}).refine((value) => !value.isDefault || value.revokedAt === null, 'A revoked payment method cannot be the default.')
  .refine((value) => value.removal === undefined || value.revokedAt !== null, 'Only a revoked payment method has a removal state.');
export const paymentMethodResponseSchema = z.strictObject({ data: maskedPaymentMethodSchema });
export const paymentMethodListResponseSchema = listResponseSchema(maskedPaymentMethodSchema).refine(
  (page) => {
    const defaults = page.data.filter((method) => method.isDefault).map((method) => method.householdId);
    return new Set(defaults).size === defaults.length;
  }, 'A household has at most one default payment method.',
);
export const billingPaymentMethodListQuerySchema = paginationSchema;
export const billingEmptyRequestSchema = z.strictObject({});

export const billingPaymentMethodSchema = z.enum(['card', 'bank_debit', 'cash', 'check', 'other']);
export const paymentSchema = z.strictObject({
  id: idSchema,
  createdAt: instantSchema,
  invoiceId: idSchema,
  method: billingPaymentMethodSchema,
  ...moneySchema.shape,
  amountCents: amountCentsSchema.positive(),
  reference: z.string().nullable(),
  paidAt: instantSchema,
});
export const paymentResponseSchema = z.strictObject({ data: paymentSchema });
export const paymentListResponseSchema = listResponseSchema(paymentSchema);
export const billingPaymentListQuerySchema = paginationSchema.extend({
  invoiceId: idSchema.optional(),
  method: billingPaymentMethodSchema.optional(),
});
export const recordManualPaymentRequestSchema = moneySchema.extend({
  amountCents: amountCentsSchema.positive(),
  method: z.enum(['cash', 'check', 'other']),
  reference: z.string().trim().min(1).nullable().default(null),
  paidAt: instantSchema,
});

export const refundStatusSchema = z.enum(['pending', 'succeeded', 'failed', 'canceled']);
/** A failed or canceled refund returned nothing and never moves again, so its amount can be refunded again. */
export const refundReleased = (refund: { readonly status: string }) => refund.status === 'failed' || refund.status === 'canceled';
/** The stored reason of a refund staff recorded as already made in Stripe; screens show it as text. */
export const refundedInStripeReason = 'refunded_in_stripe';
export const refundSchema = z.strictObject({
  id: idSchema,
  createdAt: instantSchema,
  paymentId: idSchema,
  ...moneySchema.shape,
  amountCents: amountCentsSchema.positive(),
  status: refundStatusSchema,
  reason: z.string().nullable(),
  resolvedAt: instantSchema.nullable(),
});
export const createRefundRequestSchema = moneySchema.extend({
  amountCents: amountCentsSchema.positive(),
  reason: z.string().trim().min(1).nullable().default(null),
  /**
   * For a payment with `overchargedCents`: true when the refund gives that overcharge back, false when it is goodwill. The
   * server works out how much of it did, never more than was overcharged. Without it, the overcharge goes back first. A
   * repeated request keeps the first answer, and a refund of any other payment has none.
   */
  overcharge: z.boolean().optional(),
});
export const refundResponseSchema = z.strictObject({ data: refundSchema });
export const refundListResponseSchema = listResponseSchema(refundSchema);
export const billingRefundListQuerySchema = paginationSchema.extend({
  paymentId: idSchema.optional(),
  status: refundStatusSchema.optional(),
});

export { paymentAttemptStatusSchema } from '../states.js';
// Staff diagnostics omit savedPaymentMethod, stripeCustomerId and raw errors.
export const paymentAttemptSchema = z.strictObject({
  id: idSchema,
  createdAt: instantSchema,
  invoiceId: idSchema,
  attemptNumber: z.int32().positive(),
  ...moneySchema.shape,
  amountCents: amountCentsSchema.nonnegative(),
  status: paymentAttemptStatusSchema,
  declineCode: z.string().nullable(),
  resolvedAt: instantSchema.nullable(),
});
export const chargeInvoiceResponseSchema = z.strictObject({ data: paymentAttemptSchema });

// URLs and session identifiers are transient Checkout results, not stored card
// data. The server builds its own return URLs; the client cannot redirect it.
export const billingCheckoutResultSchema = z.strictObject({
  sessionId: z.string().min(1),
  url: z.url({ protocol: /^https$/ }),
});
export const invoiceCheckoutResponseSchema = z.strictObject({
  data: billingCheckoutResultSchema.extend({
    mode: z.literal('payment'), invoiceId: idSchema, householdId: idSchema,
  }),
});
export const cardSetupCheckoutResponseSchema = z.strictObject({
  data: billingCheckoutResultSchema.extend({ mode: z.literal('setup'), householdId: idSchema }),
});
export const resendReceiptResponseSchema = z.strictObject({ data: z.strictObject({ queued: z.literal(true) }) });

export type MaskedPaymentMethod = z.infer<typeof maskedPaymentMethodSchema>;
export type BillingPaymentMethod = z.infer<typeof billingPaymentMethodSchema>;
export type Payment = z.infer<typeof paymentSchema>;
export type RecordManualPaymentRequest = z.input<typeof recordManualPaymentRequestSchema>;
export type Refund = z.infer<typeof refundSchema>;
export type RefundStatus = z.infer<typeof refundStatusSchema>;
export type CreateRefundRequest = z.input<typeof createRefundRequestSchema>;
export type PaymentAttempt = z.infer<typeof paymentAttemptSchema>;
export type PaymentAttemptStatus = z.infer<typeof paymentAttemptStatusSchema>;
export type BillingCheckoutResult = z.infer<typeof billingCheckoutResultSchema>;
export type InvoiceCheckoutResponse = z.infer<typeof invoiceCheckoutResponseSchema>;
export type CardSetupCheckoutResponse = z.infer<typeof cardSetupCheckoutResponseSchema>;
