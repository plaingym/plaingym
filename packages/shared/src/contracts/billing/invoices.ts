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
  /**
   * What lost disputes took out of the books of the invoice's own payment, absent when nothing was. The status stays paid
   * or refunded: the money is collected again only with an invoice staff make for it (`collectAgainContract`).
   */
  reversedCents: amountCentsSchema.positive().optional(),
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
const stripeObjectIdSchema = z.string().min(1).max(255);
/** What of a completed Checkout's payment doesn't match its invoice, or that Stripe hasn't finished the payment. */
export const checkoutMismatchSchema = z.enum(['invoice', 'customer', 'currency', 'amount', 'unresolved']);
export type CheckoutMismatch = z.infer<typeof checkoutMismatchSchema>;
/** An amount Stripe reports, in its own currency's minor units: that currency can have more of them than the invoice's. */
const reportedAmountSchema = z.number().int().nonnegative();
export const invoiceDetailSchema = z.strictObject({
  invoice: invoiceSchema,
  lineItems: z.array(invoiceLineItemSchema),
  /**
   * Each payment with what a lost dispute took of it (`lostToDisputeCents`, absent when none did): the bank repaid that part,
   * so a refund the app makes can't take it again. A lost dispute recorded without its amount counts as the whole payment.
   * A payment staff recorded from a Checkout that didn't match its invoice says what the app can't refund:
   * `refundInStripeOnly` when Stripe took it in another currency, and `notChargedCents` for the part of the recorded amount
   * Stripe never took. `overchargedCents` is how much of a payment of an invoice that collects lost money again is more than
   * is still owed, while the invoices collecting it ask for too much: a refund of it says whether it gives that back.
   */
  payments: z.array(paymentSchema.extend({ lostToDisputeCents: amountCentsSchema.positive().optional(),
    overchargedCents: amountCentsSchema.positive().optional(), refundInStripeOnly: z.literal(true).optional(), notChargedCents: amountCentsSchema.positive().optional() })),
  refunds: z.array(refundSchema),
  /**
   * The earliest completed Checkout of this invoice whose payment the app couldn't record and staff haven't settled, with
   * what Stripe reported when it was found. Nothing charges the invoice while there is one.
   */
  checkoutReview: z.strictObject({
    paymentIntentId: stripeObjectIdSchema,
    mismatch: checkoutMismatchSchema,
    reportedAmountCents: reportedAmountSchema,
    reportedCurrency: currencySchema,
    reportedAt: instantSchema,
  }).optional(),
  /** True when the invoice is processing and its latest bank debit was flagged for checking; a release is offered only then. */
  debitFlagged: z.boolean().optional(),
  /**
   * True when that debit was flagged because its Stripe customer isn't the household's (`customer_mismatch`) and any
   * charge-runner attempt on it is this invoice's and ended as failed or canceled; recording it once it settles is
   * offered only then.
   */
  debitMismatch: z.boolean().optional(),
  /**
   * What the card and bank payments of a cancelled private lesson still hold when their refund is left to staff, by a
   * Stripe disconnect or because Stripe took them in another currency, in the invoice's currency. Absent when nothing is
   * left or a refund of them is pending; recording them as already refunded in Stripe is offered only with it.
   */
  stripeRefundLeftCents: amountCentsSchema.positive().optional(),
  /**
   * Each lost dispute's reversal of one of these payments, dated when the app recorded the loss; absent without one. With
   * the payment's refunds it never passes the payment. One of a duplicate payment isn't part of `reversedCents`.
   */
  reversals: z.array(z.strictObject({ id: idSchema, paymentId: idSchema, ...moneySchema.shape,
    amountCents: amountCentsSchema.positive(), reversedAt: instantSchema })).optional(),
  /**
   * Collecting reversed money again, shown on the invoice it was reversed on (`original` absent) and on each one-off made
   * for it. `leftCents` is what is reversed on all of them and that no such one-off collects yet, not counting void ones;
   * `invoices` are those one-offs, oldest first. Absent when nothing was reversed.
   */
  collectAgain: z.strictObject({
    leftCents: amountCentsSchema.nonnegative(),
    original: z.strictObject({ id: idSchema, number: z.int32().positive() }).optional(),
    invoices: z.array(z.strictObject({ id: idSchema, number: z.int32().positive(), status: invoiceStatusSchema,
      amountCents: amountCentsSchema.nonnegative() })),
  }).optional(),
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
  for (const [index, reversal] of (detail.reversals ?? []).entries()) {
    if (reversal.currency !== detail.invoice.currency || !paymentIds.has(reversal.paymentId)) {
      context.addIssue({ code: 'custom', path: ['reversals', index], message: 'Reversal must match an invoice payment.' });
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
 * when that refund was left to them (`stripeRefundLeftCents`). Nothing is sent to Stripe, connected or not.
 */
export const recordStripeRefundContract = {
  method: 'post', path: '/api/billing/invoices/{invoiceId}/record-stripe-refund',
  permission: { kind: 'staff', capability: 'refunds.create' },
  params: z.strictObject({ invoiceId: idSchema }), body: recordStripeRefundRequestSchema,
  response: invoiceResponseSchema, successStatus: 200,
} as const satisfies EndpointContract;
/** The whole amount staff confirmed (`collectAgain.leftCents`): the request fails if it has changed since. */
export const collectAgainRequestSchema = moneySchema.extend({ amountCents: amountCentsSchema.positive() });
export type CollectAgainRequest = z.input<typeof collectAgainRequestSchema>;
/**
 * Owners and admins make one new one-off invoice, due today, for what lost disputes reversed and nothing collects yet. The
 * request may name the original invoice or a one-off made for it. Nothing is charged or sent: the new invoice is collected
 * like any other, with a card charge, a pay link or cash, and no automatic run ever charges it.
 */
export const collectAgainContract = {
  method: 'post', path: '/api/billing/invoices/{invoiceId}/collect-again',
  permission: { kind: 'staff', capability: 'refunds.create' },
  params: z.strictObject({ invoiceId: idSchema }), body: collectAgainRequestSchema,
  response: invoiceResponseSchema, successStatus: 201,
} as const satisfies EndpointContract;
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
/**
 * A check sends no `confirm` and settles nothing. `record` marks the invoice as paid for its own amount with the named
 * payment; `release` lets go of the Checkout, so the invoice can be collected, voided or paid by hand.
 */
export const settleCheckoutRequestSchema = z.strictObject({
  confirm: z.strictObject({ paymentIntentId: stripeObjectIdSchema, action: z.enum(['record', 'release']) }).optional(),
});
export type SettleCheckoutRequest = z.input<typeof settleCheckoutRequestSchema>;
/**
 * The payment as Stripe reports it for this request, beside what didn't match when it was found. `unknown`: no Stripe key
 * is saved, or the saved one has no such payment; the amount is then the one first reported. `open`: Stripe still waits
 * for the payer. `refunded`: Stripe gave back more than it took over the invoice's amount, if anything.
 * `canRecord` and `canRelease` say which way `confirm` accepts now.
 */
export const checkoutPaymentSchema = z.strictObject({
  paymentIntentId: stripeObjectIdSchema,
  mismatch: checkoutMismatchSchema,
  status: z.enum(['succeeded', 'processing', 'open', 'failed', 'unknown']),
  amountCents: reportedAmountSchema,
  currency: currencySchema,
  stripeCustomerId: stripeObjectIdSchema.nullable(),
  householdCustomerId: stripeObjectIdSchema.nullable(),
  refunded: z.boolean(),
  canRecord: z.boolean(),
  canRelease: z.boolean(),
});
export type CheckoutPayment = z.infer<typeof checkoutPaymentSchema>;
/** `invoice` is the invoice after it was settled, null after a check. */
export const settleCheckoutResponseSchema = z.strictObject({
  data: z.strictObject({ payment: checkoutPaymentSchema.nullable(), invoice: invoiceSchema.nullable() }),
});
/**
 * Owners and admins settle a completed Checkout whose payment the app couldn't record (`checkoutReview`). The server reads
 * the payment from Stripe on every call. Nothing is sent to Stripe: a payment let go of is refunded there. Repeating a
 * confirmed action answers with the invoice and changes nothing (`payment` is then null).
 */
export const settleCheckoutContract = {
  method: 'post', path: '/api/billing/invoices/{invoiceId}/settle-checkout',
  permission: { kind: 'staff', capability: 'refunds.create' },
  params: z.strictObject({ invoiceId: idSchema }), body: settleCheckoutRequestSchema,
  response: settleCheckoutResponseSchema, successStatus: 200,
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
  dispute: z.enum(['open', 'lost']).optional().describe('`open`: only invoices with a non-terminal dispute. `lost`: only invoices with a payment a lost dispute reversed.'),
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
