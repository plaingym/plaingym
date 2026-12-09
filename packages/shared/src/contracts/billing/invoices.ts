// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { invoiceKindSchema, invoiceStatusSchema } from '../states.js';
import {
  amountCentsSchema, currencySchema, dateSchema, idSchema, instantSchema, listResponseSchema,
  moneySchema, paginationSchema, taxRateMillionthsSchema,
} from '../common.js';
import { refinePriceStep } from './catalog.js';
import { paymentSchema, refundSchema } from './payments.js';
import { appliedMembershipDiscountSchema } from './memberships.js';
import type { EndpointContract } from '../definition.js';

export { invoiceKindSchema } from '../states.js';
export { invoiceStatusSchema } from '../states.js';
export const invoiceSchema = z.strictObject({
  id: idSchema,
  createdAt: instantSchema,
  householdId: idSchema,
  kind: invoiceKindSchema,
  status: invoiceStatusSchema,
  number: z.int32().positive().nullable(),
  dueOn: dateSchema,
  periodStartsOn: dateSchema.nullable(),
  periodEndsOn: dateSchema.nullable(),
  ...moneySchema.shape,
  amountCents: amountCentsSchema.nonnegative(),
  paidAt: instantSchema.nullable(),
  needsReview: z.boolean(),
  disputeId: z.string().nullable(),
  disputeStatus: z.string().nullable(),
}).superRefine((invoice, context) => {
  if ((invoice.status === 'draft') !== (invoice.number === null)) {
    context.addIssue({ code: 'custom', path: ['number'], message: 'Only drafts have no display number.' });
  }
  if (invoice.kind === 'cycle' && (
    invoice.periodStartsOn === null || invoice.periodEndsOn === null || invoice.periodEndsOn <= invoice.periodStartsOn
  )) {
    context.addIssue({ code: 'custom', path: ['periodEndsOn'], message: 'A cycle needs an increasing billing period.' });
  }
});

const lineFields = {
  id: idSchema,
  createdAt: instantSchema,
  householdId: idSchema,
  invoiceId: idSchema,
  membershipId: idSchema.nullable(),
  chargeTypeId: idSchema.nullable(),
  description: z.string().min(1),
  ...moneySchema.shape,
  quantity: z.int32().positive(),
  billedUnitAmountCents: z.null().default(null),
  billedDiscount: z.null().default(null),
};
export const invoiceLineItemSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...lineFields,
    kind: z.literal('tax'),
    planId: z.null(),
    taxRateId: idSchema.nullable(),
    taxRateMillionths: taxRateMillionthsSchema,
    taxInclusive: z.boolean(),
  }),
  // planId is the plan the line was billed under; lines written before it was recorded have none.
  z.strictObject({
    ...lineFields,
    kind: z.literal('membership'),
    billedUnitAmountCents: amountCentsSchema.nonnegative().nullable().default(null),
    billedDiscount: appliedMembershipDiscountSchema.nullable().default(null),
    planId: idSchema.nullable(),
    taxRateId: z.null(),
    taxRateMillionths: z.null(),
    taxInclusive: z.null(),
  }),
  z.strictObject({
    ...lineFields,
    kind: z.literal('signup_fee'),
    planId: idSchema.nullable(),
    taxRateId: z.null(),
    taxRateMillionths: z.null(),
    taxInclusive: z.null(),
  }),
  z.strictObject({
    ...lineFields,
    kind: z.enum(['charge', 'discount']),
    planId: z.null(),
    taxRateId: z.null(),
    taxRateMillionths: z.null(),
    taxInclusive: z.null(),
  }),
]).superRefine((line, context) => {
  if (line.billedDiscount !== null && (line.billedUnitAmountCents === null || line.billedDiscount.currency !== line.currency))
    context.addIssue({ code: 'custom', path: ['billedDiscount'], message: 'Billed discount needs a known price in the line currency.' });
});
export const invoiceDetailSchema = z.strictObject({
  invoice: invoiceSchema,
  lineItems: z.array(invoiceLineItemSchema),
  /**
   * Each payment with what a lost dispute took of it (`lostToDisputeCents`, absent when none did): the bank repaid that part,
   * so a refund the app makes can't take it again. A lost dispute recorded without its amount counts as the whole payment.
   */
  payments: z.array(paymentSchema.extend({ lostToDisputeCents: amountCentsSchema.positive().optional() })),
  refunds: z.array(refundSchema),
  /** True when the invoice is processing and its latest bank debit was flagged for checking; a release is offered only then. */
  debitFlagged: z.boolean().optional(),
  /**
   * True when that debit was flagged because its Stripe customer isn't the household's (`customer_mismatch`) and any
   * charge-runner attempt on it is this invoice's and ended as failed or canceled; recording it once it settles is
   * offered only then.
   */
  debitMismatch: z.boolean().optional(),
  /**
   * What the card and bank payments of a cancelled private lesson still hold when a Stripe disconnect left their refund
   * to staff, in the invoice's currency. Absent when nothing is left or a refund of them is pending; recording them as
   * already refunded in Stripe is offered only with it.
   */
  stripeRefundLeftCents: amountCentsSchema.positive().optional(),
}).superRefine((detail, context) => {
  for (const [index, line] of detail.lineItems.entries()) {
    if (line.currency !== detail.invoice.currency || line.invoiceId !== detail.invoice.id ||
      line.householdId !== detail.invoice.householdId) {
      context.addIssue({ code: 'custom', path: ['lineItems', index], message: 'Line must match its invoice and household.' });
    }
  }
  for (const [index, payment] of detail.payments.entries()) {
    if (payment.currency !== detail.invoice.currency || payment.invoiceId !== detail.invoice.id) {
      context.addIssue({ code: 'custom', path: ['payments', index], message: 'Payment must match its invoice.' });
    }
  }
  const paymentIds = new Set(detail.payments.map((payment) => payment.id));
  for (const [index, refund] of detail.refunds.entries()) {
    if (refund.currency !== detail.invoice.currency || !paymentIds.has(refund.paymentId)) {
      context.addIssue({ code: 'custom', path: ['refunds', index], message: 'Refund must match an invoice payment.' });
    }
  }
});
export const invoiceResponseSchema = z.strictObject({ data: invoiceSchema });
export const voidInvoiceRequestSchema = z.strictObject({ reason: z.string().trim().min(1).max(1000) });
export type VoidInvoiceRequest = z.input<typeof voidInvoiceRequestSchema>;
/** Owners and admins cancel an unpaid invoice with an audited reason. */
export const voidInvoiceContract = {
  method: 'post', path: '/api/billing/invoices/{invoiceId}/void',
  permission: { kind: 'staff', capability: 'refunds.create' },
  params: z.strictObject({ invoiceId: idSchema }), body: voidInvoiceRequestSchema,
  response: invoiceResponseSchema, successStatus: 200,
} as const satisfies EndpointContract;
/** Staff confirmation clears a review hold without collecting money. */
export const releaseInvoiceHoldContract = {
  method: 'post', path: '/api/billing/invoices/{invoiceId}/release-hold',
  permission: { kind: 'staff', capability: 'refunds.create' },
  params: z.strictObject({ invoiceId: idSchema }), body: z.strictObject({}),
  response: invoiceResponseSchema, successStatus: 200,
} as const satisfies EndpointContract;
/**
 * Staff stop waiting for a flagged Checkout bank debit. The server reads the debit from Stripe first and makes the
 * invoice collectible again only when Stripe reports it failed or cancelled.
 */
export const releaseInvoiceProcessingContract = {
  method: 'post', path: '/api/billing/invoices/{invoiceId}/release-processing',
  permission: { kind: 'staff', capability: 'refunds.create' },
  params: z.strictObject({ invoiceId: idSchema }), body: z.strictObject({}),
  response: invoiceResponseSchema, successStatus: 200,
} as const satisfies EndpointContract;
/** The whole amount staff confirmed (`stripeRefundLeftCents`): the request fails if it has changed since. */
export const recordStripeRefundRequestSchema = moneySchema.extend({ amountCents: amountCentsSchema.positive() });
export type RecordStripeRefundRequest = z.input<typeof recordStripeRefundRequestSchema>;
/**
 * Staff record that they already refunded a cancelled private lesson's card and bank payments in the Stripe Dashboard,
 * after a Stripe disconnect left that refund to them. Nothing is sent to Stripe, connected or not.
 */
export const recordStripeRefundContract = {
  method: 'post', path: '/api/billing/invoices/{invoiceId}/record-stripe-refund',
  permission: { kind: 'staff', capability: 'refunds.create' },
  params: z.strictObject({ invoiceId: idSchema }), body: recordStripeRefundRequestSchema,
  response: invoiceResponseSchema, successStatus: 200,
} as const satisfies EndpointContract;
const stripeObjectIdSchema = z.string().min(1).max(255);
/**
 * A check sends no `confirm` and records nothing. A record sends the payment and customer the check showed, and fails
 * if Stripe's answer no longer names them.
 */
export const recordFlaggedDebitRequestSchema = z.strictObject({
  confirm: z.strictObject({ paymentIntentId: stripeObjectIdSchema, stripeCustomerId: stripeObjectIdSchema }).optional(),
});
export type RecordFlaggedDebitRequest = z.input<typeof recordFlaggedDebitRequestSchema>;
/** Stripe's settled payment as read for this request, beside the household's own Stripe customer it doesn't match. */
export const flaggedDebitSchema = z.strictObject({
  paymentIntentId: stripeObjectIdSchema,
  amountCents: amountCentsSchema,
  currency: currencySchema,
  stripeCustomerId: stripeObjectIdSchema,
  householdCustomerId: stripeObjectIdSchema.nullable(),
  settledAt: instantSchema,
});
export type FlaggedDebit = z.infer<typeof flaggedDebitSchema>;
/** `invoice` is the paid invoice after a record, null after a check. */
export const recordFlaggedDebitResponseSchema = z.strictObject({
  data: z.strictObject({ debit: flaggedDebitSchema, invoice: invoiceSchema.nullable() }),
});
/**
 * The owner records a settled Checkout bank debit that the sweep left unrecorded because its Stripe customer doesn't
 * match the household's. The server reads the payment from Stripe on every call and records it, once, only when Stripe
 * reports it succeeded for this gym and invoice with the invoice's amount and currency.
 */
export const recordFlaggedDebitContract = {
  method: 'post', path: '/api/billing/invoices/{invoiceId}/record-flagged-debit',
  permission: { kind: 'staff', capability: 'integrations.manage' },
  params: z.strictObject({ invoiceId: idSchema }), body: recordFlaggedDebitRequestSchema,
  response: recordFlaggedDebitResponseSchema, successStatus: 200,
} as const satisfies EndpointContract;
export const invoiceDetailResponseSchema = z.strictObject({ data: invoiceDetailSchema });
export const invoiceListResponseSchema = listResponseSchema(invoiceSchema);
export const terminalDisputeStatuses = ['won', 'lost', 'closed', 'warning_closed'] as const;
export const invoiceListQuerySchema = paginationSchema.extend({
  householdId: idSchema.optional(),
  kind: invoiceKindSchema.optional(),
  status: invoiceStatusSchema.optional(),
  dueFrom: dateSchema.optional(),
  dueThrough: dateSchema.optional(),
  dispute: z.literal('open').optional().describe('Only invoices with a non-terminal dispute.'),
  refundOwed: z.literal('cash').optional().describe('Only invoices with a cancelled private lesson whose payment staff still owe back (cash, check or other, or a card or bank payment left to them by a Stripe disconnect), as the billing dashboard counts them.'),
}).refine((value) => !value.dueFrom || !value.dueThrough || value.dueThrough >= value.dueFrom,
  'The due-date range must be increasing.');

const oneOffFields = { householdId: idSchema, dueOn: dateSchema };
export const createOneOffInvoiceRequestSchema = z.discriminatedUnion('source', [
  z.strictObject({ ...oneOffFields, source: z.literal('charge_type'), chargeTypeId: idSchema }),
  z.strictObject({
    ...oneOffFields,
    source: z.literal('custom'),
    description: z.string().trim().min(1),
    ...moneySchema.shape,
    amountCents: amountCentsSchema.nonnegative(),
    taxRateIds: z.array(idSchema).refine((ids) => new Set(ids).size === ids.length, 'Tax rates must be distinct.').default([]),
  }),
]).superRefine(refinePriceStep(['amountCents']));

export type InvoiceKind = z.infer<typeof invoiceKindSchema>;
export type InvoiceStatus = z.infer<typeof invoiceStatusSchema>;
export type Invoice = z.infer<typeof invoiceSchema>;
export type InvoiceLineItem = z.infer<typeof invoiceLineItemSchema>;
export type InvoiceDetail = z.infer<typeof invoiceDetailSchema>;
export type InvoiceListQuery = z.infer<typeof invoiceListQuerySchema>;
export type CreateOneOffInvoiceRequest = z.input<typeof createOneOffInvoiceRequestSchema>;
