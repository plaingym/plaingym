// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { invoices, paymentMethods, payments } from './billing.js';
import { base, choice, instant, ref, scoped } from './common.js';
import { households } from './members.js';

/**
 * What the gym's app keeps about its Stripe account and the customers, disputes and saved payment methods it found
 * there. Every column that names an event (a snapshot, a switch, a reservation or an attempt) holds the ID of the
 * `audit_events` row that records it; audit rows stay history only, so these tables are the state that is read back.
 */
const stripeModes = ['test', 'live'] as const;

/**
 * One row per gym. `saved_mode` is the mode of the latest Stripe save (null when none was saved, or when the setup
 * step was skipped last); `last_saved_mode` is the mode of the latest save that had one. The switch snapshot names
 * the latest snapshot taken when test data was cleared, Stripe was removed or its mode changed, and why; the test
 * switch fields name the latest test-mode switch and when it ran.
 */
export const gymStripeStates = pgTable('gym_stripe_states', {
  ...base(), savedMode: text('saved_mode'), lastSavedMode: text('last_saved_mode'),
  switchSnapshotId: uuid('switch_snapshot_id'), switchSnapshotReason: text('switch_snapshot_reason'),
  testSwitchId: uuid('test_switch_id'), testSwitchedAt: instant('test_switched_at'),
}, (t) => [...scoped('gym_stripe_states', t), unique('gym_stripe_states_gym_key').on(t.gymId),
  choice('gym_stripe_states_saved_mode_check', t.savedMode, stripeModes),
  choice('gym_stripe_states_last_saved_mode_check', t.lastSavedMode, stripeModes),
  choice('gym_stripe_states_switch_snapshot_reason_check', t.switchSnapshotReason,
    ['stripe_test_cleared', 'stripe_removed', 'stripe_mode_changed']),
]).enableRLS();

/**
 * Each time the gym's owner disconnected Stripe. A row's ID is that of the disconnect's audit row.
 *
 * The other columns outlive the deleted settings, so what Stripe sent meanwhile can be read back when the same account is
 * connected again. `account_reference` is the Stripe path of one of the gym's payments there, which only a key for that
 * account and `mode` can read; null when the gym had none, or an earlier release disconnected. `last_event_at` is when the
 * last webhook arrived, or the last finished read of missed events was noted if that is later. `unread_since` is where the
 * gap of a read that hadn't finished began, or the dates Health still named as unread, if earlier.
 */
export const stripeDisconnects = pgTable('stripe_disconnects', {
  ...base(), disconnectedAt: instant('disconnected_at').notNull(),
  accountReference: text('account_reference'), mode: text('mode'), lastEventAt: instant('last_event_at'), unreadSince: instant('unread_since'),
}, (t) => [...scoped('stripe_disconnects', t), index('stripe_disconnects_at_idx').on(t.gymId, t.disconnectedAt),
  choice('stripe_disconnects_mode_check', t.mode, stripeModes)]).enableRLS();

/** Checkout sessions known to have expired at Stripe, one row each: an expired session can never be paid. */
export const expiredCheckoutSessions = pgTable('expired_checkout_sessions', {
  ...base(), sessionId: text('session_id').notNull(), recordedAt: instant('recorded_at').notNull(),
}, (t) => [...scoped('expired_checkout_sessions', t),
  unique('expired_checkout_sessions_session_key').on(t.gymId, t.sessionId)]).enableRLS();

/**
 * Every Stripe customer a household has been linked to, whether the app created it or matched an existing one, and
 * when the household adopted it. Rows go only with their household, so a past link stays known after the household
 * moves on.
 */
export const householdStripeCustomers = pgTable('household_stripe_customers', {
  ...base(), householdId: uuid('household_id').notNull(), customerId: text('customer_id').notNull(),
  linkedAt: instant('linked_at'), linkSource: text('link_source'), adoptedAt: instant('adopted_at'),
}, (t) => [...scoped('household_stripe_customers', t),
  ref('household_stripe_customers_household_fk', t.gymId, t.householdId, households),
  unique('household_stripe_customers_customer_key').on(t.gymId, t.householdId, t.customerId),
  choice('household_stripe_customers_link_source_check', t.linkSource, ['created', 'matched']),
]).enableRLS();

/**
 * One row per household: the state of creating its Stripe customer, so a creation is reserved before Stripe is
 * called, each attempt is recorded, and an attempt with an unknown outcome is held until it is settled.
 */
export const stripeCustomerCreations = pgTable('stripe_customer_creations', {
  ...base(), householdId: uuid('household_id').notNull(),
  generationId: uuid('generation_id'), reservationId: uuid('reservation_id'), requestHash: text('request_hash'),
  reservedAt: instant('reserved_at'), attemptId: uuid('attempt_id'), attemptAt: instant('attempt_at'),
  releasedAttemptId: uuid('released_attempt_id'), ambiguousAt: instant('ambiguous_at'),
  ambiguousReservationId: uuid('ambiguous_reservation_id'), heldReservationId: uuid('held_reservation_id'),
  lastReservedAt: instant('last_reserved_at'),
}, (t) => [...scoped('stripe_customer_creations', t),
  ref('stripe_customer_creations_household_fk', t.gymId, t.householdId, households),
  unique('stripe_customer_creations_household_key').on(t.gymId, t.householdId),
]).enableRLS();

/**
 * Each Stripe dispute seen on an invoice, the payment it disputed and how much of what Stripe took for it (in the payment's
 * currency, null when unknown, as for a dispute an earlier release recorded), and when clearing test data closed it. That can
 * be more than the payment, when staff recorded a Checkout that took more than its invoice.
 *
 * `status` is the dispute's latest status, null when only an earlier release recorded it. For the dispute the invoice names
 * (`dispute_id`), the invoice's own `dispute_status` counts instead: an earlier release updates only that one.
 * `reversed_amount_cents` is what losing the dispute takes out of the books, at most what the payment's refunds leave of it,
 * and `reversed_at` is when the app recorded the loss. Both stay null for a dispute that isn't lost, and for one already
 * lost before the app recorded reversals. `dispute_reversal_entries` says when that amount changed.
 *
 * `owner_alerted_at` is when this release settled the owner's alert of the dispute (sent, or possibly sent), null for one an
 * earlier release alerted.
 */
export const invoiceDisputeRecords = pgTable('invoice_dispute_records', {
  ...base(), invoiceId: uuid('invoice_id').notNull(), disputeId: text('dispute_id').notNull(),
  paymentId: uuid('payment_id'), testClosedAt: instant('test_closed_at'), disputedAmountCents: integer('disputed_amount_cents'),
  status: text('status'), reversedAmountCents: integer('reversed_amount_cents'), reversedAt: instant('reversed_at'),
  ownerAlertedAt: instant('owner_alerted_at'),
}, (t) => [check('invoice_dispute_records_disputed_amount_check', sql`${t.disputedAmountCents} > 0`),
...scoped('invoice_dispute_records', t),
  ref('invoice_dispute_records_invoice_fk', t.gymId, t.invoiceId, invoices),
  ref('invoice_dispute_records_payment_fk', t.gymId, t.paymentId, payments),
  unique('invoice_dispute_records_dispute_key').on(t.gymId, t.invoiceId, t.disputeId),
  index('invoice_dispute_records_payment_idx').on(t.gymId, t.paymentId),
  index('invoice_dispute_records_reversed_idx').on(t.gymId, t.reversedAt).where(sql`${t.reversedAt} is not null`),
  check('invoice_dispute_records_reversed_check', sql`(${t.reversedAmountCents} is null) = (${t.reversedAt} is null)
    and (${t.reversedAmountCents} is null or (${t.reversedAmountCents} >= 0 and ${t.paymentId} is not null))`),
]).enableRLS();

/**
 * What a lost dispute took out of the books, as dated changes: the loss on its own day (`reversed_at`), 0 when refunds left
 * nothing of it, and a later change of it, as by a refund, on the day the app recorded that. Amounts are in the payment's
 * currency, negative when the reversal went down, and a dispute's entries add up to its `reversed_amount_cents`, except after
 * an earlier release changed that, which writes none. The revenue report reads these, so a month that is over keeps its
 * figures. They go with their dispute's record.
 */
export const disputeReversalEntries = pgTable('dispute_reversal_entries', {
  ...base(), disputeRecordId: uuid('dispute_record_id').notNull(), amountCents: integer('amount_cents').notNull(),
  occurredAt: instant('occurred_at').notNull(),
}, (t) => [...scoped('dispute_reversal_entries', t),
  ref('dispute_reversal_entries_record_fk', t.gymId, t.disputeRecordId, invoiceDisputeRecords).onDelete('cascade'),
  index('dispute_reversal_entries_record_idx').on(t.gymId, t.disputeRecordId),
  index('dispute_reversal_entries_occurred_idx').on(t.gymId, t.occurredAt),
]).enableRLS();

/** Saved payment methods the app imported from Stripe rather than collected itself, and when. */
export const paymentMethodImports = pgTable('payment_method_imports', {
  ...base(), paymentMethodId: uuid('payment_method_id').notNull(), importedAt: instant('imported_at').notNull(),
}, (t) => [...scoped('payment_method_imports', t),
  ref('payment_method_imports_payment_method_fk', t.gymId, t.paymentMethodId, paymentMethods),
  unique('payment_method_imports_payment_method_key').on(t.gymId, t.paymentMethodId),
]).enableRLS();
