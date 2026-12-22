// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'drizzle-orm';
import { bigint, boolean, check, date, foreignKey, index, integer, jsonb, pgTable, text, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { AppliedMembershipDiscount } from '@plaingym/shared/contracts';
import { base, choice, currencyCheck, gymCurrency, instant, ref, revision, revisionCheck, scoped } from './common.js';
import { households, members } from './members.js';
import { authUser } from './auth.js';
import { auditEvents } from './activity.js';
/** rate_millionths is the rate in millionths of the taxable amount: 99_750 = 9.975%. */
export const taxRates = pgTable('tax_rates', {
  ...base(), name: text('name').notNull(), rateMillionths: integer('rate_millionths').notNull(),
  inclusive: boolean('inclusive').notNull().default(false), active: boolean('active').notNull().default(true), ...revision(),
}, (t) => [...scoped('tax_rates', t), check('tax_rates_rate_check', sql`${t.rateMillionths} between 0 and 1000000`),
  revisionCheck('tax_rates_revision_check', t.revision)]).enableRLS();
export const plans = pgTable('plans', {
  ...base(), name: text('name').notNull(), amountCents: integer('amount_cents').notNull(),
  currency: text('currency').notNull(), interval: text('interval').notNull(),
  signupFeeCents: integer('signup_fee_cents').notNull().default(0), trialDays: integer('trial_days').notNull().default(0),
  // Optional fixed term; a membership records its own commitment_ends_on when assigned.
  commitmentMonths: integer('commitment_months'), active: boolean('active').notNull().default(true), ...revision(),
}, (t) => [...scoped('plans', t), gymCurrency('plans_currency_fk', t),
  currencyCheck('plans_currency_check', t.currency), choice('plans_interval_check', t.interval, ['monthly', 'annual']),
  check('plans_amount_check', sql`${t.amountCents} >= 0 and ${t.signupFeeCents} >= 0 and ${t.trialDays} >= 0`),
  check('plans_commitment_check', sql`${t.commitmentMonths} is null or ${t.commitmentMonths} > 0`),
  revisionCheck('plans_revision_check', t.revision)]).enableRLS();
export const planTaxRates = pgTable('plan_tax_rates', {
  ...base(), planId: uuid('plan_id').notNull(), taxRateId: uuid('tax_rate_id').notNull(),
}, (t) => [...scoped('plan_tax_rates', t), ref('plan_tax_rates_plan_fk', t.gymId, t.planId, plans),
  ref('plan_tax_rates_tax_fk', t.gymId, t.taxRateId, taxRates),
  unique('plan_tax_rates_pair_key').on(t.gymId, t.planId, t.taxRateId)]).enableRLS();
export const chargeTypes = pgTable('charge_types', {
  ...base(), name: text('name').notNull(), amountCents: integer('amount_cents').notNull(),
  currency: text('currency').notNull(), active: boolean('active').notNull().default(true), ...revision(),
}, (t) => [...scoped('charge_types', t), gymCurrency('charge_types_currency_fk', t),
  currencyCheck('charge_types_currency_check', t.currency), check('charge_types_amount_check', sql`${t.amountCents} >= 0`),
  revisionCheck('charge_types_revision_check', t.revision)]).enableRLS();
export const chargeTypeTaxRates = pgTable('charge_type_tax_rates', {
  ...base(), chargeTypeId: uuid('charge_type_id').notNull(), taxRateId: uuid('tax_rate_id').notNull(),
}, (t) => [...scoped('charge_type_tax_rates', t), ref('charge_type_tax_rates_charge_type_fk', t.gymId, t.chargeTypeId, chargeTypes),
  ref('charge_type_tax_rates_tax_fk', t.gymId, t.taxRateId, taxRates),
  unique('charge_type_tax_rates_pair_key').on(t.gymId, t.chargeTypeId, t.taxRateId)]).enableRLS();
export const memberships = pgTable('memberships', {
  ...base(), householdId: uuid('household_id').notNull(), memberId: uuid('member_id').notNull(), planId: uuid('plan_id').notNull(),
  status: text('status').notNull().default('pending'), interval: text('interval').notNull(),
  amountCents: integer('amount_cents').notNull(), currency: text('currency').notNull(),
  nextDueOn: date('next_due_on').notNull(), startsOn: date('starts_on').notNull(), trialEndsOn: date('trial_ends_on'),
  // Original annual billing anniversary; retained when next_due_on advances or clamps in a short year.
  anniversaryOn: date('anniversary_on'),
  frozenAt: instant('frozen_at'), resumesOn: date('resumes_on'), cancelledAt: instant('cancelled_at'),
  // Recorded, never enforced; kept when the plan changes.
  commitmentEndsOn: date('commitment_ends_on'),
  // A scheduled plan switch: all four set or all null. The amount and interval are quoted when the
  // switch is scheduled, so a later price change on the plan doesn't alter it.
  scheduledPlanId: uuid('scheduled_plan_id'), scheduledAmountCents: integer('scheduled_amount_cents'),
  scheduledInterval: text('scheduled_interval'), scheduledOn: date('scheduled_on'),
  // Where the scheduled change came from: a plan switch (`switch`), the price a downgrade now keeps until the next
  // due date (`downgrade`) or a plan price change (`price_change`). Null on changes scheduled before the column,
  // which follow the switch rules; read only while a change is scheduled.
  scheduledOrigin: text('scheduled_origin'),
  // The reason given for the latest commitment override; member erasure clears it.
  switchOverrideReason: text('switch_override_reason'), ...revision(),
}, (t) => [...scoped('memberships', t), ref('memberships_household_fk', t.gymId, t.householdId, households),
  foreignKey({ name: 'memberships_member_fk', columns: [t.gymId, t.householdId, t.memberId], foreignColumns: [members.gymId, members.householdId, members.id] }),
  ref('memberships_plan_fk', t.gymId, t.planId, plans), ref('memberships_scheduled_plan_fk', t.gymId, t.scheduledPlanId, plans),
  gymCurrency('memberships_currency_fk', t),
  unique('memberships_gym_household_id_key').on(t.gymId, t.householdId, t.id),
  index('memberships_due_idx').on(t.gymId, t.status, t.nextDueOn),
  index('memberships_member_idx').on(t.gymId, t.memberId),
  choice('memberships_status_check', t.status, ['pending', 'trial', 'active', 'frozen', 'cancelled']),
  choice('memberships_interval_check', t.interval, ['monthly', 'annual']),
  currencyCheck('memberships_currency_check', t.currency), check('memberships_amount_check', sql`${t.amountCents} >= 0`),
  check('memberships_scheduled_check', sql`(${t.scheduledPlanId} is null and ${t.scheduledAmountCents} is null and ${t.scheduledInterval} is null and ${t.scheduledOn} is null)
    or (${t.scheduledPlanId} is not null and ${t.scheduledAmountCents} is not null and ${t.scheduledAmountCents} >= 0
      and ${t.scheduledInterval} in ('monthly', 'annual') and ${t.scheduledOn} is not null)`),
  choice('memberships_scheduled_origin_check', t.scheduledOrigin, ['switch', 'downgrade', 'price_change']),
  check('memberships_switch_override_reason_check', sql`${t.switchOverrideReason} is null or char_length(${t.switchOverrideReason}) between 1 and 500`),
  revisionCheck('memberships_revision_check', t.revision)]).enableRLS();

/** Named catalog terms; application history keeps its own snapshot. */
export const discounts = pgTable('discounts', {
  ...base(), name: text('name').notNull(), code: text('code'),
  percentBasisPoints: integer('percent_basis_points'), amountCents: integer('amount_cents'), currency: text('currency').notNull(),
  waivesSignupFee: boolean('waives_signup_fee').notNull().default(false), duration: text('duration'), cycles: integer('cycles'),
  endsOn: date('ends_on'), maxUses: integer('max_uses'), uses: integer('uses').notNull().default(0),
  active: boolean('active').notNull().default(true), ...revision(),
}, (t) => [...scoped('discounts', t), gymCurrency('discounts_currency_fk', t),
  uniqueIndex('discounts_name_key').on(t.gymId, sql`lower(${t.name})`),
  uniqueIndex('discounts_code_key').on(t.gymId, sql`lower(${t.code})`).where(sql`${t.code} is not null`),
  check('discounts_name_check', sql`char_length(btrim(${t.name})) between 1 and 100 and ${t.name} = btrim(${t.name})`),
  check('discounts_code_check', sql`${t.code} is null or ${t.code} ~ '^[A-Za-z0-9-]{3,40}$'`),
  currencyCheck('discounts_currency_check', t.currency),
  check('discounts_price_check', sql`(${t.percentBasisPoints} is null or ${t.percentBasisPoints} between 1 and 10000)
    and (${t.amountCents} is null or ${t.amountCents} > 0)
    and (${t.percentBasisPoints} is null or ${t.amountCents} is null)
    and (${t.percentBasisPoints} is not null or ${t.amountCents} is not null or ${t.waivesSignupFee})`),
  check('discounts_duration_check', sql`(${t.percentBasisPoints} is null and ${t.amountCents} is null and ${t.duration} is null and ${t.cycles} is null)
    or ((${t.percentBasisPoints} is not null or ${t.amountCents} is not null) and ${t.duration} is not null
      and ((${t.duration} in ('once', 'forever') and ${t.cycles} is null)
        or (${t.duration} = 'cycles' and ${t.cycles} is not null and ${t.cycles} >= 1)))`),
  check('discounts_uses_check', sql`${t.uses} >= 0 and (${t.maxUses} is null or (${t.maxUses} > 0 and ${t.uses} <= ${t.maxUses}))`),
  revisionCheck('discounts_revision_check', t.revision),
]).enableRLS();

export const discountPlans = pgTable('discount_plans', {
  ...base(), discountId: uuid('discount_id').notNull(), planId: uuid('plan_id').notNull(),
}, (t) => [...scoped('discount_plans', t), ref('discount_plans_discount_fk', t.gymId, t.discountId, discounts),
  ref('discount_plans_plan_fk', t.gymId, t.planId, plans),
  unique('discount_plans_pair_key').on(t.gymId, t.discountId, t.planId),
  index('discount_plans_plan_idx').on(t.gymId, t.planId),
]).enableRLS();

/** Snapshot of the terms at application time, including the then-eligible plan list (empty means all). */
export const membershipDiscounts = pgTable('membership_discounts', {
  ...base(), householdId: uuid('household_id').notNull(), membershipId: uuid('membership_id').notNull(),
  discountId: uuid('discount_id').notNull(), name: text('name').notNull(), percentBasisPoints: integer('percent_basis_points'),
  amountCents: integer('amount_cents'), currency: text('currency').notNull(), waivesSignupFee: boolean('waives_signup_fee').notNull(),
  duration: text('duration'), cyclesLeft: integer('cycles_left'), planIds: uuid('plan_ids').array().notNull().default(sql`'{}'::uuid[]`),
  appliedAt: instant('applied_at').notNull(), endedAt: instant('ended_at'), endReason: text('end_reason'), ...revision(),
}, (t) => [...scoped('membership_discounts', t),
  foreignKey({ name: 'membership_discounts_membership_fk', columns: [t.gymId, t.householdId, t.membershipId],
    foreignColumns: [memberships.gymId, memberships.householdId, memberships.id] }),
  ref('membership_discounts_discount_fk', t.gymId, t.discountId, discounts),
  gymCurrency('membership_discounts_currency_fk', t),
  uniqueIndex('membership_discounts_live_key').on(t.gymId, t.membershipId).where(sql`${t.endedAt} is null`),
  index('membership_discounts_discount_idx').on(t.gymId, t.discountId),
  check('membership_discounts_name_check', sql`char_length(btrim(${t.name})) between 1 and 100`),
  currencyCheck('membership_discounts_currency_check', t.currency),
  check('membership_discounts_price_check', sql`(${t.percentBasisPoints} is null or ${t.percentBasisPoints} between 1 and 10000)
    and (${t.amountCents} is null or ${t.amountCents} > 0)
    and (${t.percentBasisPoints} is null or ${t.amountCents} is null)
    and (${t.percentBasisPoints} is not null or ${t.amountCents} is not null or ${t.waivesSignupFee})`),
  check('membership_discounts_duration_check', sql`(${t.percentBasisPoints} is null and ${t.amountCents} is null and ${t.duration} is null and ${t.cyclesLeft} is null)
    or ((${t.percentBasisPoints} is not null or ${t.amountCents} is not null) and ${t.duration} is not null
      and ((${t.duration} = 'forever' and ${t.cyclesLeft} is null)
        or (${t.duration} in ('once', 'cycles') and ${t.cyclesLeft} is not null and ${t.cyclesLeft} >= 0
          and (${t.duration} <> 'once' or ${t.cyclesLeft} <= 1))))`),
  check('membership_discounts_end_check', sql`(${t.endedAt} is null and ${t.endReason} is null)
    or (${t.endedAt} is not null and ${t.endedAt} >= ${t.appliedAt} and ${t.endReason} is not null
      and ${t.endReason} in ('replaced', 'removed', 'switch', 'completed', 'released'))`),
  check('membership_discounts_plans_check', sql`array_position(${t.planIds}, null) is null`),
  revisionCheck('membership_discounts_revision_check', t.revision),
]).enableRLS();
/** number is the per-gym display number, allocated by allocateInvoiceNumber when the invoice is issued; drafts have none. */
export const invoices = pgTable('invoices', {
  ...base(), householdId: uuid('household_id').notNull(), kind: text('kind').notNull(),
  status: text('status').notNull().default('draft'), number: integer('number'), dueOn: date('due_on').notNull(),
  periodStartsOn: date('period_starts_on'), periodEndsOn: date('period_ends_on'),
  amountCents: integer('amount_cents').notNull(), currency: text('currency').notNull(),
  paidAt: instant('paid_at'), checkoutSessionId: text('checkout_session_id'),
  checkoutExpiresAt: instant('checkout_expires_at'), needsReview: boolean('needs_review').notNull().default(false),
  disputeId: text('dispute_id'), disputeStatus: text('dispute_status'),
  // Dunning state, null on invoices that never entered dunning: when it started, the retry days counted from that
  // start (null on a started invoice means the original [3, 7]), and when automatic retries stopped.
  dunningStartedAt: instant('dunning_started_at'), dunningRetryDays: jsonb('dunning_retry_days').$type<number[]>(),
  retriesStoppedAt: instant('retries_stopped_at'),
  /** When the invoice's first refund succeeded; null until then. */
  firstRefundedAt: instant('first_refunded_at'),
  /**
   * What lost disputes took out of the books of the invoice's accepted payments (`invoice_dispute_records` holds each
   * part). The invoice keeps its paid or refunded status, so nothing collects it again by itself.
   */
  reversedCents: integer('reversed_cents').notNull().default(0),
  /** On a one-off staff made to collect reversed money again: the invoice whose payment was reversed first. */
  collectsInvoiceId: uuid('collects_invoice_id'),
}, (t) => [...scoped('invoices', t), ref('invoices_household_fk', t.gymId, t.householdId, households),
  ref('invoices_collects_fk', t.gymId, t.collectsInvoiceId, t),
  index('invoices_collects_idx').on(t.gymId, t.collectsInvoiceId).where(sql`${t.collectsInvoiceId} is not null`),
  check('invoices_reversed_check', sql`${t.reversedCents} >= 0`),
  check('invoices_collects_check', sql`${t.collectsInvoiceId} is null or (${t.kind} = 'one_off' and ${t.collectsInvoiceId} <> ${t.id})`),
  gymCurrency('invoices_currency_fk', t),
  unique('invoices_gym_household_id_key').on(t.gymId, t.householdId, t.id),
  unique('invoices_gym_household_id_currency_key').on(t.gymId, t.householdId, t.id, t.currency),
  unique('invoices_gym_id_currency_key').on(t.gymId, t.id, t.currency),
  unique('invoices_number_key').on(t.gymId, t.number),
  uniqueIndex('invoices_cycle_key').on(t.gymId, t.householdId, t.kind, t.dueOn).where(sql`${t.kind} = 'cycle'`),
  choice('invoices_kind_check', t.kind, ['cycle', 'one_off']),
  choice('invoices_status_check', t.status, ['draft', 'open', 'processing', 'past_due', 'paid', 'void', 'partially_refunded', 'refunded']),
  check('invoices_number_check', sql`(${t.status} = 'draft' and ${t.number} is null) or (${t.status} <> 'draft' and ${t.number} is not null and ${t.number} > 0)`),
  currencyCheck('invoices_currency_check', t.currency), check('invoices_amount_check', sql`${t.amountCents} >= 0`),
  check('invoices_period_check', sql`${t.kind} <> 'cycle' or (${t.periodStartsOn} is not null and ${t.periodEndsOn} is not null and ${t.periodEndsOn} > ${t.periodStartsOn})`),
  // Positive whole days, or an empty list (no automatic retries). A strict path, as a lax one would look inside a nested list.
  check('invoices_dunning_retry_days_check', sql`${t.dunningRetryDays} is null or (jsonb_typeof(${t.dunningRetryDays}) = 'array'
    and not jsonb_path_exists(${t.dunningRetryDays}, 'strict $[*] ? (!(@.type() == "number" && @ >= 1 && @.floor() == @))', '{}', true))`),
]).enableRLS();
/** One row per gym; allocation upserts and increments it, so concurrent issuers serialize on the row lock. */
export const invoiceSequences = pgTable('invoice_sequences', {
  ...base(), lastNumber: integer('last_number').notNull().default(0),
}, (t) => [...scoped('invoice_sequences', t), unique('invoice_sequences_gym_key').on(t.gymId),
  check('invoice_sequences_number_check', sql`${t.lastNumber} >= 0`)]).enableRLS();
/** Tax lines snapshot the rate and treatment applied at issue; description holds the tax name, so later rate edits never rewrite receipts. */
export const invoiceLineItems = pgTable('invoice_line_items', {
  ...base(), householdId: uuid('household_id').notNull(), invoiceId: uuid('invoice_id').notNull(),
  membershipId: uuid('membership_id'), chargeTypeId: uuid('charge_type_id'), taxRateId: uuid('tax_rate_id'),
  kind: text('kind').notNull(), description: text('description').notNull(),
  amountCents: integer('amount_cents').notNull(), currency: text('currency').notNull(), quantity: integer('quantity').notNull().default(1),
  taxRateMillionths: integer('tax_rate_millionths'), taxInclusive: boolean('tax_inclusive'),
  // The plan a membership or signup-fee line was billed under, recorded when the line is written; null on
  // other kinds and on lines written before it was recorded.
  planId: uuid('plan_id'),
  // Full-period terms, independent of proration, tax and later edits; null price means unknown historical terms.
  billedUnitAmountCents: integer('billed_unit_amount_cents'),
  billedDiscount: jsonb('billed_discount').$type<AppliedMembershipDiscount>(),
}, (t) => [...scoped('invoice_line_items', t),
  foreignKey({ name: 'invoice_line_items_invoice_fk', columns: [t.gymId, t.householdId, t.invoiceId, t.currency],
    foreignColumns: [invoices.gymId, invoices.householdId, invoices.id, invoices.currency] }),
  foreignKey({ name: 'invoice_line_items_membership_fk', columns: [t.gymId, t.householdId, t.membershipId], foreignColumns: [memberships.gymId, memberships.householdId, memberships.id] }),
  ref('invoice_line_items_charge_type_fk', t.gymId, t.chargeTypeId, chargeTypes), ref('invoice_line_items_tax_fk', t.gymId, t.taxRateId, taxRates),
  ref('invoice_line_items_plan_fk', t.gymId, t.planId, plans),
  check('invoice_line_items_plan_check', sql`${t.planId} is null or ${t.kind} in ('membership', 'signup_fee')`),
  check('invoice_line_items_billed_terms_check', sql`(${t.billedUnitAmountCents} is null and ${t.billedDiscount} is null)
    or (${t.kind} = 'membership' and ${t.billedUnitAmountCents} is not null and ${t.billedUnitAmountCents} >= 0
      and (${t.billedDiscount} is null or jsonb_typeof(${t.billedDiscount}) = 'object'))`),
  index('invoice_line_items_invoice_idx').on(t.gymId, t.invoiceId),
  choice('invoice_line_items_kind_check', t.kind, ['membership', 'signup_fee', 'charge', 'discount', 'tax']),
  check('invoice_line_items_tax_check', sql`(${t.kind} = 'tax' and ${t.taxRateMillionths} is not null and ${t.taxRateMillionths} between 0 and 1000000 and ${t.taxInclusive} is not null)
    or (${t.kind} <> 'tax' and ${t.taxRateMillionths} is null and ${t.taxInclusive} is null and ${t.taxRateId} is null)`),
  currencyCheck('invoice_line_items_currency_check', t.currency), check('invoice_line_items_quantity_check', sql`${t.quantity} > 0`),
]).enableRLS();
/** is_default marks the card the charge runner uses; the row itself belongs to the household, so the default always does. */
const paymentMethodTypes = ['card', 'us_bank_account', 'acss_debit'] as const;
export const paymentMethods = pgTable('payment_methods', {
  ...base(), householdId: uuid('household_id').notNull(), processorId: text('processor_id').notNull(),
  type: text('type', { enum: paymentMethodTypes }).notNull().default('card'),
  bankName: text('bank_name'), mandateId: text('mandate_id'),
  brand: text('brand'), last4: text('last4'), expiryMonth: integer('expiry_month'), expiryYear: integer('expiry_year'),
  isDefault: boolean('is_default').notNull().default(false), revokedAt: instant('revoked_at'),
  processorCreatedAt: instant('processor_created_at'),
}, (t) => [...scoped('payment_methods', t), ref('payment_methods_household_fk', t.gymId, t.householdId, households),
  unique('payment_methods_processor_key').on(t.gymId, t.processorId),
  unique('payment_methods_gym_household_id_key').on(t.gymId, t.householdId, t.id),
  uniqueIndex('payment_methods_default_key').on(t.gymId, t.householdId).where(sql`${t.isDefault}`),
  check('payment_methods_default_check', sql`not ${t.isDefault} or ${t.revokedAt} is null`),
  check('payment_methods_last4_check', sql`${t.last4} ~ '^[0-9]{4}$'`),
  check('payment_methods_expiry_check', sql`${t.expiryMonth} between 1 and 12 and ${t.expiryYear} >= 2000`),
  choice('payment_methods_type_check', t.type, paymentMethodTypes),
  check('payment_methods_bank_expiry_check', sql`${t.type} = 'card' or (${t.expiryMonth} is null and ${t.expiryYear} is null)`),
]).enableRLS();
export const paymentAttempts = pgTable('payment_attempts', {
  ...base(), invoiceId: uuid('invoice_id').notNull(), attemptNumber: integer('attempt_number').notNull(),
  amountCents: integer('amount_cents').notNull(), currency: text('currency').notNull(),
  savedPaymentMethod: text('saved_payment_method').notNull(), stripeCustomerId: text('stripe_customer_id').notNull(),
  paymentIntentId: text('payment_intent_id'), status: text('status').notNull().default('pending'),
  declineCode: text('decline_code'), error: text('error'), resolvedAt: instant('resolved_at'),
  processingAt: instant('processing_at'),
  // Who reserved the attempt: the runner's own run (`automatic`), a retry job (`retry`, with the job's ID when it has
  // one) or staff (`staff`). Null on attempts with no usable reservation audit.
  reservedMode: text('reserved_mode'), reservedJobId: uuid('reserved_job_id'),
}, (t) => [...scoped('payment_attempts', t),
  foreignKey({ name: 'payment_attempts_invoice_fk', columns: [t.gymId, t.invoiceId, t.currency], foreignColumns: [invoices.gymId, invoices.id, invoices.currency] }),
  unique('payment_attempts_number_key').on(t.gymId, t.invoiceId, t.attemptNumber),
  unique('payment_attempts_intent_key').on(t.gymId, t.paymentIntentId),
  uniqueIndex('payment_attempts_unresolved_key').on(t.gymId, t.invoiceId).where(sql`${t.status} in ('pending', 'processing')`),
  choice('payment_attempts_status_check', t.status, ['pending', 'processing', 'succeeded', 'failed', 'requires_action']),
  choice('payment_attempts_reserved_mode_check', t.reservedMode, ['automatic', 'retry', 'staff']),
  check('payment_attempts_reserved_job_check', sql`${t.reservedJobId} is null or ${t.reservedMode} = 'retry'`),
  check('payment_attempts_processing_check', sql`${t.status} <> 'processing' or ${t.processingAt} is not null`),
  currencyCheck('payment_attempts_currency_check', t.currency),
  check('payment_attempts_amount_check', sql`${t.amountCents} >= 0 and ${t.attemptNumber} > 0`),
]).enableRLS();
export const payments = pgTable('payments', {
  ...base(), invoiceId: uuid('invoice_id').notNull(), method: text('method').notNull(),
  amountCents: integer('amount_cents').notNull(), currency: text('currency').notNull(),
  paymentIntentId: text('payment_intent_id'), chargeId: text('charge_id'), reference: text('reference'),
  paidAt: instant('paid_at').notNull(),
  /** False for an excess payment on an invoice that was already settled or void; it is refunded as a duplicate. */
  accepted: boolean('accepted').notNull().default(true),
}, (t) => [...scoped('payments', t),
  foreignKey({ name: 'payments_invoice_fk', columns: [t.gymId, t.invoiceId, t.currency], foreignColumns: [invoices.gymId, invoices.id, invoices.currency] }),
  unique('payments_gym_id_currency_key').on(t.gymId, t.id, t.currency),
  unique('payments_intent_key').on(t.gymId, t.paymentIntentId),
  unique('payments_charge_key').on(t.gymId, t.chargeId),
  index('payments_invoice_idx').on(t.gymId, t.invoiceId),
  index('payments_gym_paid_at_idx').on(t.gymId, t.paidAt),
  choice('payments_method_check', t.method, ['card', 'bank_debit', 'cash', 'check', 'other']),
  currencyCheck('payments_currency_check', t.currency), check('payments_amount_check', sql`${t.amountCents} > 0`)]).enableRLS();
export const refunds = pgTable('refunds', {
  ...base(), paymentId: uuid('payment_id').notNull(), amountCents: integer('amount_cents').notNull(),
  currency: text('currency').notNull(), processorId: text('processor_id'), status: text('status').notNull().default('pending'),
  reason: text('reason'), resolvedAt: instant('resolved_at'),
  /** Set when the app created this reservation to send its row ID on the processor refund; null on rows from before the column. */
  taggedAt: instant('tagged_at'),
  // Provenance and once-only markers, null (or false) until recorded: whether the refund's failure released a missing
  // follow-up, when a missing refund was found, its found refund's failure, a failure recorded before it was found,
  // the corrected release, the reversal, the staff request, and the duplicate-payment reservation.
  releasedMissing: boolean('released_missing'), missingFoundAt: instant('missing_found_at'),
  missingFoundFailedAt: instant('missing_found_failed_at'), missingFailedBeforeFoundAt: instant('missing_failed_before_found_at'),
  releaseCorrectedAt: instant('release_corrected_at'), reversedAt: instant('reversed_at'),
  staffRequestedAt: instant('staff_requested_at'), duplicateReservedAt: instant('duplicate_reserved_at'),
  /** True for an untagged reservation the app created (recorded pending with no processor ID), not an external refund. */
  legacyAppReservation: boolean('legacy_app_reservation').notNull().default(false),
  /** Of a refund of an invoice that collects lost money again, how much gave an overcharge back; the rest was goodwill. Null
   * for a refund of any other invoice, and for one from before the column. It can exceed the amount only when an earlier
   * release split the refund after a rollback, so no check refuses that, and billing counts it up to the amount. */
  overchargeCents: integer('overcharge_cents'),
}, (t) => [...scoped('refunds', t),
  check('refunds_overcharge_check', sql`${t.overchargeCents} >= 0`),
  foreignKey({ name: 'refunds_payment_fk', columns: [t.gymId, t.paymentId, t.currency], foreignColumns: [payments.gymId, payments.id, payments.currency] }),
  unique('refunds_processor_key').on(t.gymId, t.processorId),
  index('refunds_payment_idx').on(t.gymId, t.paymentId),
  index('refunds_gym_resolved_at_idx').on(t.gymId, t.resolvedAt),
  choice('refunds_status_check', t.status, ['pending', 'succeeded', 'failed', 'canceled']),
  currencyCheck('refunds_currency_check', t.currency), check('refunds_amount_check', sql`${t.amountCents} > 0`)]).enableRLS();
/**
 * Follow-up work an invoice transition committed: one row per instruction, whose ID is also its job's payload and
 * idempotency key. `created_at` is the transition's time (retry days count from it). `exhausted_at` is the open
 * recovery exhaustion, cleared by a staff retry; `recovery_resets` counts automatic resets since the last staff retry.
 */
export const billingTransitionEffects = pgTable('billing_transition_effects', {
  ...base(), invoiceId: uuid('invoice_id').notNull(), kind: text('kind').notNull(), work: jsonb('work').notNull(),
  publishedAt: instant('published_at'), completedAt: instant('completed_at'), dismissedAt: instant('dismissed_at'),
  exhaustedAt: instant('exhausted_at'), staffRetriedAt: instant('staff_retried_at'),
  recoveryResets: integer('recovery_resets').notNull().default(0),
}, (t) => [...scoped('billing_transition_effects', t),
  ref('billing_transition_effects_invoice_fk', t.gymId, t.invoiceId, invoices),
  index('billing_transition_effects_unpublished_idx').on(t.gymId, t.createdAt).where(sql`${t.publishedAt} is null`),
  index('billing_transition_effects_open_idx').on(t.gymId, t.id)
    .where(sql`${t.publishedAt} is not null and ${t.completedAt} is null and ${t.dismissedAt} is null`),
  index('billing_transition_effects_exhausted_idx').on(t.gymId, t.exhaustedAt)
    .where(sql`${t.exhaustedAt} is not null and ${t.completedAt} is null and ${t.dismissedAt} is null`),
  index('billing_transition_effects_invoice_idx').on(t.gymId, t.invoiceId),
  choice('billing_transition_effects_kind_check', t.kind,
    ['receipt', 'activate_memberships', 'reverse_credits', 'dunning', 'retry', 'refund_duplicate', 'staff_notice']),
  check('billing_transition_effects_work_check', sql`jsonb_typeof(${t.work}) = 'object'`),
  check('billing_transition_effects_resets_check', sql`${t.recoveryResets} >= 0`)]).enableRLS();
const paymentIntentKinds = ['processing', 'late', 'review'] as const;
const checkoutFailureCodes = ['declined', 'canceled', 'provider_error', 'insufficient_funds', 'payment_method_unusable'] as const;
const checkoutMismatches = ['invoice', 'customer', 'currency', 'amount', 'unresolved'] as const;
/**
 * An invoice's payment intent history: a `processing` row per intent that moved the invoice to processing (with its
 * per-invoice `sequence`), a `late` row per intent that began processing after the invoice was settled (per Stripe
 * switch generation: `stripe_test_switch_id` is the gym's latest switch from test to live, null before any), and a
 * `review` row per Checkout debit staff must review (per `review_reason`). `resolved_at` and `resolved_code` are set
 * on a `late` row whose debit failed, and on a `checkout_refused` review once it is settled.
 *
 * A `checkout_refused` review is a completed Checkout (`checkout_session_id`) whose payment the app couldn't record:
 * what didn't match its invoice (`mismatch`) and the amount and currency Stripe reports, in that currency's minor units.
 * While it is open nothing charges the invoice. `resolved_code` is how it ended: staff recorded the invoice as paid with
 * it (`recorded`) or let go of it (`released`), no money was taken (`failed`), Stripe later reported a payment that
 * matches (`matched`), or a switch to live cleared the test data (`test_cleared`). One row per payment intent in a gym,
 * so a payment is never attached twice. `refund_reported_at` is when Stripe last reported a refund of it while it waited.
 * After staff recorded it from another currency, whose refunds have no row in `refunds`, it is set only while Stripe has
 * refunded all of it. `dispute_id` and `dispute_status` are the first dispute Stripe reported of it before staff recorded
 * it, or after they let go of it, with its latest status, and `other_disputes` lists any others: recording puts them all on
 * the invoice. `excess_refunds` lists, for one recorded although Stripe took more than the invoice's amount, the refunds made
 * in Stripe that give that excess back first. Those within it have no row in `refunds`, so this is their only record.
 * For one recorded from another currency it lists instead the refunds known to have failed, each with amount 0, so a
 * replayed report is told from a new failure.
 *
 * On a `processing` row, `failure_code` is why a Checkout debit failed or the
 * code a staff release read (null for an app charge that failed, whose attempt holds its code, and for debits from before
 * the column), and `staff_released` is set when staff stopped waiting for the debit, which sends the payer no notice.
 * `started_at` is when the debit began by the database's clock, read under the invoice's lock. It is null on a row an
 * earlier release or the audit catch-up wrote, where `recorded_at`, the app's time for it, says when.
 */
export const invoicePaymentIntents = pgTable('invoice_payment_intents', {
  ...base(), invoiceId: uuid('invoice_id').notNull(), paymentIntentId: text('payment_intent_id').notNull(),
  kind: text('kind', { enum: paymentIntentKinds }).notNull(), sequence: integer('sequence'),
  stripeTestSwitchId: text('stripe_test_switch_id'), reviewReason: text('review_reason'),
  resolvedAt: instant('resolved_at'), resolvedCode: text('resolved_code'), recordedAt: instant('recorded_at').notNull(),
  failureCode: text('failure_code', { enum: checkoutFailureCodes }), staffReleased: boolean('staff_released').notNull().default(false),
  startedAt: instant('started_at'),
  checkoutSessionId: text('checkout_session_id'), mismatch: text('mismatch', { enum: checkoutMismatches }),
  // Stripe's own amount, which can be in a currency with more minor units than the invoice's: wider than an invoice amount.
  reportedAmountCents: bigint('reported_amount_cents', { mode: 'number' }), reportedCurrency: text('reported_currency'),
  refundReportedAt: instant('refund_reported_at'), disputeId: text('dispute_id'), disputeStatus: text('dispute_status'),
  otherDisputes: jsonb('other_disputes').$type<{ id: string; status: string }[]>(),
  excessRefunds: jsonb('excess_refunds').$type<{ id: string; amountCents: number }[]>(),
}, (t) => [...scoped('invoice_payment_intents', t),
  ref('invoice_payment_intents_invoice_fk', t.gymId, t.invoiceId, invoices),
  uniqueIndex('invoice_payment_intents_processing_key').on(t.gymId, t.invoiceId, t.paymentIntentId)
    .where(sql`${t.kind} = 'processing'`),
  uniqueIndex('invoice_payment_intents_late_key').on(t.gymId, t.invoiceId, t.paymentIntentId, t.stripeTestSwitchId)
    .where(sql`${t.kind} = 'late' and ${t.stripeTestSwitchId} is not null`),
  uniqueIndex('invoice_payment_intents_late_live_key').on(t.gymId, t.invoiceId, t.paymentIntentId)
    .where(sql`${t.kind} = 'late' and ${t.stripeTestSwitchId} is null`),
  uniqueIndex('invoice_payment_intents_review_key').on(t.gymId, t.invoiceId, t.paymentIntentId, t.reviewReason)
    .where(sql`${t.kind} = 'review'`),
  uniqueIndex('invoice_payment_intents_refused_key').on(t.gymId, t.paymentIntentId)
    .where(sql`${t.reviewReason} = 'checkout_refused'`),
  index('invoice_payment_intents_open_idx').on(t.gymId, t.kind, t.recordedAt).where(sql`${t.resolvedAt} is null`),
  choice('invoice_payment_intents_kind_check', t.kind, paymentIntentKinds),
  choice('invoice_payment_intents_review_reason_check', t.reviewReason, ['customer_mismatch', 'pending', 'attempt_resolved', 'checkout_refused']),
  choice('invoice_payment_intents_mismatch_check', t.mismatch, checkoutMismatches),
  check('invoice_payment_intents_refused_check', sql`num_nonnulls(${t.checkoutSessionId}, ${t.mismatch}, ${t.reportedAmountCents}, ${t.reportedCurrency})
    = case when ${t.reviewReason} = 'checkout_refused' then 4 else 0 end`),
  check('invoice_payment_intents_refund_reported_check', sql`${t.refundReportedAt} is null or ${t.checkoutSessionId} is not null`),
  check('invoice_payment_intents_dispute_check', sql`(${t.disputeId} is null) = (${t.disputeStatus} is null)
    and (${t.disputeId} is null or ${t.checkoutSessionId} is not null)`),
  check('invoice_payment_intents_other_disputes_check', sql`jsonb_typeof(${t.otherDisputes}) = 'array'`),
  check('invoice_payment_intents_excess_refunds_check', sql`jsonb_typeof(${t.excessRefunds}) = 'array'`),
  check('invoice_payment_intents_review_check', sql`(${t.kind} = 'review') = (${t.reviewReason} is not null)`),
  // Any kind of an invoice's rows, or of one intent's: each key above covers only part of one kind.
  index('invoice_payment_intents_invoice_idx').on(t.gymId, t.invoiceId, t.paymentIntentId),
  check('invoice_payment_intents_sequence_check', sql`${t.sequence} is null or ${t.sequence} > 0`),
  // Not unique per invoice: the audit catch-up renumbers an invoice's rows one at a time.
  check('invoice_payment_intents_processing_check', sql`(${t.kind} = 'processing') = (${t.sequence} is not null)`),
  check('invoice_payment_intents_resolved_check', sql`${t.resolvedCode} is null or ${t.resolvedAt} is not null`),
  choice('invoice_payment_intents_failure_code_check', t.failureCode, checkoutFailureCodes),
  check('invoice_payment_intents_outcome_check', sql`${t.kind} = 'processing' or (${t.failureCode} is null and not ${t.staffReleased})`),
]).enableRLS();
/**
 * A household's bank method that was never saved as a payment method, by its processor ID: when it was revoked (and
 * the invoice whose failed debit revoked it), when its collection was skipped (with the mandate and SetupIntent IDs
 * the skip recorded), and when the deferred collection finished, with its outcome.
 */
export const unsavedPaymentMethods = pgTable('unsaved_payment_methods', {
  ...base(), householdId: uuid('household_id').notNull(), processorId: text('processor_id').notNull(),
  revokedAt: instant('revoked_at'), revokedInvoiceId: uuid('revoked_invoice_id'),
  skippedAt: instant('skipped_at'), skipMandateId: text('skip_mandate_id'), skipSetupId: text('skip_setup_id'),
  collectionCompletedAt: instant('collection_completed_at'), collectionOutcome: text('collection_outcome'),
}, (t) => [...scoped('unsaved_payment_methods', t),
  ref('unsaved_payment_methods_household_fk', t.gymId, t.householdId, households),
  foreignKey({ name: 'unsaved_payment_methods_invoice_fk', columns: [t.gymId, t.householdId, t.revokedInvoiceId],
    foreignColumns: [invoices.gymId, invoices.householdId, invoices.id] }),
  unique('unsaved_payment_methods_processor_key').on(t.gymId, t.householdId, t.processorId),
  choice('unsaved_payment_methods_outcome_check', t.collectionOutcome, ['completed', 'abandoned', 'unlinked']),
  check('unsaved_payment_methods_collection_check', sql`(${t.collectionOutcome} is null) = (${t.collectionCompletedAt} is null)`),
  check('unsaved_payment_methods_revoked_check', sql`${t.revokedInvoiceId} is null or ${t.revokedAt} is not null`),
  check('unsaved_payment_methods_skipped_check',
    sql`(${t.skipMandateId} is null and ${t.skipSetupId} is null) or ${t.skippedAt} is not null`),
]).enableRLS();
/**
 * Webhook dispatch recovery for one of the gym's `stripe_events` rows (`event_id` is that row's ID): automatic resets
 * since the last exhaustion, the latest reset's own time and its commit stamp, the open exhaustion, and the stamp of
 * the latest dispatch audit (each stamp at least 1 ms after the one before, under the event's row lock). An open row
 * can still hold an exhaustion that a reset reopened, which nothing reads. `restarted_at` is when a saved Stripe key
 * started the event's count again: a failure at or after it is a try under that key. `saved_restart_at` is the start the
 * latest such save gave, which stays when `restarted_at` moves past an attempt that may have used an older key; a row
 * restarted before the column existed has none. An exhaustion, and a reset that reopens one, clear both.
 */
export const stripeEventRecovery = pgTable('stripe_event_recovery', {
  ...base(), eventId: uuid('event_id').notNull(), resets: integer('resets').notNull().default(0),
  lastResetAt: instant('last_reset_at'), lastResetStamp: instant('last_reset_stamp'), exhaustedAt: instant('exhausted_at'),
  lastDispatchStamp: instant('last_dispatch_stamp'), restartedAt: instant('restarted_at'), savedRestartAt: instant('saved_restart_at'),
}, (t) => [...scoped('stripe_event_recovery', t), unique('stripe_event_recovery_event_key').on(t.gymId, t.eventId),
  check('stripe_event_recovery_resets_check', sql`${t.resets} >= 0`)]).enableRLS();
/** One row per completed database restore in the gym, naming the restore's `restore.completed` audit row. */
export const gymRestores = pgTable('gym_restores', {
  ...base(), restoreAuditId: uuid('restore_audit_id').notNull(), completedAt: instant('completed_at').notNull(),
}, (t) => [...scoped('gym_restores', t), ref('gym_restores_audit_fk', t.gymId, t.restoreAuditId, auditEvents),
  unique('gym_restores_audit_key').on(t.gymId, t.restoreAuditId),
  index('gym_restores_completed_idx').on(t.gymId, t.completedAt)]).enableRLS();

export const classPacks = pgTable('class_packs', {
  ...base(), name: text('name').notNull(), amountCents: integer('amount_cents').notNull(),
  currency: text('currency').notNull(), credits: integer('credits').notNull(), expiryDays: integer('expiry_days'),
  active: boolean('active').notNull().default(true), ...revision(),
}, (t) => [...scoped('class_packs', t), gymCurrency('class_packs_currency_fk', t),
  currencyCheck('class_packs_currency_check', t.currency), check('class_packs_amount_check', sql`${t.amountCents} >= 0`),
  check('class_packs_credits_check', sql`${t.credits} between 1 and 100`),
  check('class_packs_expiry_check', sql`${t.expiryDays} is null or ${t.expiryDays} between 1 and 3650`),
  revisionCheck('class_packs_revision_check', t.revision)]).enableRLS();
export const classPackTaxRates = pgTable('class_pack_tax_rates', {
  ...base(), packId: uuid('pack_id').notNull(), taxRateId: uuid('tax_rate_id').notNull(),
}, (t) => [...scoped('class_pack_tax_rates', t), ref('class_pack_tax_rates_pack_fk', t.gymId, t.packId, classPacks),
  ref('class_pack_tax_rates_tax_fk', t.gymId, t.taxRateId, taxRates),
  unique('class_pack_tax_rates_pair_key').on(t.gymId, t.packId, t.taxRateId)]).enableRLS();
/** The invoice keeps its original payer; credits follow the member through household moves. */
export const classPackSales = pgTable('class_pack_sales', {
  ...base(), invoiceId: uuid('invoice_id').notNull(), householdId: uuid('household_id').notNull(),
  memberId: uuid('member_id').notNull(), packId: uuid('pack_id').notNull(),
  credits: integer('credits').notNull(), expiryDays: integer('expiry_days'),
  /** When the sale was marked as one whose credits were not granted; null otherwise. */
  creditsNotGrantedAt: instant('credits_not_granted_at'),
}, (t) => [...scoped('class_pack_sales', t),
  foreignKey({ name: 'class_pack_sales_invoice_fk', columns: [t.gymId, t.householdId, t.invoiceId],
    foreignColumns: [invoices.gymId, invoices.householdId, invoices.id] }),
  ref('class_pack_sales_household_fk', t.gymId, t.householdId, households),
  ref('class_pack_sales_member_fk', t.gymId, t.memberId, members), ref('class_pack_sales_pack_fk', t.gymId, t.packId, classPacks),
  unique('class_pack_sales_invoice_key').on(t.gymId, t.invoiceId),
  unique('class_pack_sales_member_id_key').on(t.gymId, t.memberId, t.id),
  check('class_pack_sales_credits_check', sql`${t.credits} between 1 and 100`),
  check('class_pack_sales_expiry_check', sql`${t.expiryDays} is null or ${t.expiryDays} between 1 and 3650`),
]).enableRLS();
/** Only reason may be redacted; grants and spends are never edited or deleted by app. */
export const classCreditEntries = pgTable('class_credit_entries', {
  ...base(), memberId: uuid('member_id').notNull(), kind: text('kind').notNull(), credits: integer('credits').notNull(),
  lotId: uuid('lot_id'), saleId: uuid('sale_id'),
  // Undo deletes attendance, but its ID must remain available for idempotency.
  attendanceId: uuid('attendance_id'), expiresAt: instant('expires_at'), reason: text('reason'),
  adjustmentId: uuid('adjustment_id'), createdBy: uuid('created_by').references(() => authUser.id),
}, (t) => [...scoped('class_credit_entries', t), ref('class_credit_entries_member_fk', t.gymId, t.memberId, members),
  unique('class_credit_entries_member_id_key').on(t.gymId, t.memberId, t.id),
  foreignKey({ name: 'class_credit_entries_lot_fk', columns: [t.gymId, t.memberId, t.lotId],
    foreignColumns: [t.gymId, t.memberId, t.id] }),
  foreignKey({ name: 'class_credit_entries_sale_fk', columns: [t.gymId, t.memberId, t.saleId],
    foreignColumns: [classPackSales.gymId, classPackSales.memberId, classPackSales.id] }),
  choice('class_credit_entries_kind_check', t.kind, ['grant', 'use', 'expire', 'reverse', 'adjust']),
  check('class_credit_entries_sign_check', sql`${t.credits} <> 0 and
    (${t.kind} <> 'grant' or ${t.credits} > 0) and (${t.kind} <> 'use' or ${t.credits} = -1) and
    (${t.kind} <> 'expire' or ${t.credits} < 0) and
    (${t.kind} <> 'reverse' or (${t.saleId} is not null and ${t.credits} < 0) or (${t.attendanceId} is not null and ${t.credits} = 1))`),
  check('class_credit_entries_lot_check', sql`(${t.lotId} is null) = (${t.kind} = 'grant' or (${t.kind} = 'adjust' and ${t.credits} > 0))`),
  check('class_credit_entries_expiry_check', sql`${t.expiresAt} is null or ${t.lotId} is null`),
  check('class_credit_entries_source_check', sql`
    (${t.kind} = 'grant' and ${t.saleId} is not null and ${t.attendanceId} is null) or
    (${t.kind} = 'use' and ${t.attendanceId} is not null and ${t.saleId} is null) or
    (${t.kind} = 'reverse' and ((${t.saleId} is not null) <> (${t.attendanceId} is not null))) or
    (${t.kind} in ('expire', 'adjust') and ${t.saleId} is null and ${t.attendanceId} is null)`),
  check('class_credit_entries_adjustment_check', sql`
    (${t.kind} = 'adjust' and ${t.adjustmentId} is not null and ${t.reason} is not null and char_length(${t.reason}) <= 500) or
    (${t.kind} <> 'adjust' and ${t.adjustmentId} is null and ${t.reason} is null)`),
  uniqueIndex('class_credit_entries_grant_sale_key').on(t.gymId, t.saleId).where(sql`${t.kind} = 'grant'`),
  uniqueIndex('class_credit_entries_reverse_sale_key').on(t.gymId, t.saleId).where(sql`${t.kind} = 'reverse' and ${t.saleId} is not null`),
  uniqueIndex('class_credit_entries_use_attendance_key').on(t.gymId, t.attendanceId).where(sql`${t.kind} = 'use'`),
  uniqueIndex('class_credit_entries_reverse_attendance_key').on(t.gymId, t.attendanceId).where(sql`${t.kind} = 'reverse' and ${t.attendanceId} is not null`),
  uniqueIndex('class_credit_entries_expire_lot_key').on(t.gymId, t.lotId).where(sql`${t.kind} = 'expire'`),
  uniqueIndex('class_credit_entries_adjust_lot_key').on(t.gymId, t.adjustmentId, t.lotId).where(sql`${t.kind} = 'adjust' and ${t.lotId} is not null`),
  uniqueIndex('class_credit_entries_adjust_open_key').on(t.gymId, t.adjustmentId).where(sql`${t.kind} = 'adjust' and ${t.lotId} is null`),
  index('class_credit_entries_member_idx').on(t.gymId, t.memberId, t.createdAt),
  index('class_credit_entries_lot_idx').on(t.gymId, t.lotId).where(sql`${t.lotId} is not null`),
  index('class_credit_entries_expiry_idx').on(t.gymId, t.expiresAt).where(sql`${t.lotId} is null`),
]).enableRLS();
