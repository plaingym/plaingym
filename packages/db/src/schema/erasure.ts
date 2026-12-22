// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { base, choice, instant, ref, scoped } from './common.js';

/**
 * The Stripe customer an erasure cleared from its household, kept until its redaction at Stripe is confirmed. The ID is
 * the erasure's own (its `household.anonymized` audit row's), which its redaction jobs' keys name; `created_at` is the
 * erasure's time. `redacted_at` is set when a redaction of the customer succeeds, for every erasure of it recorded then;
 * the customer ID is dropped once no redaction job for it waits or runs, and none of the card detaches of the
 * household's revoked methods waits, runs or has failed for good (the daily erasure check does that). A detach that
 * failed for good holds the ID so staff can retry it, for as long as the queue keeps that job (90 days from the failure)
 * and the card has no detached audit. The exception is a row with `link_ended_at` set: no detach reads its ID, so none
 * holds it. No reference to the household: the erasure must outlive its row.
 * `link_ended_at` is set when the household's customer link moved on after the erasure (an unlink, or a later erasure of
 * the household), so a card detach no longer adopts the erased customer.
 */
export const erasureCustomerRedactions = pgTable('erasure_customer_redactions', {
  ...base(),
  householdId: uuid('household_id').notNull(),
  stripeCustomerId: text('stripe_customer_id'),
  redactedAt: instant('redacted_at'),
  linkEndedAt: instant('link_ended_at'),
}, (t) => [...scoped('erasure_customer_redactions', t),
  check('erasure_customer_redactions_customer_check', sql`${t.stripeCustomerId} ~ '^cus_[A-Za-z0-9_]+$'`),
  check('erasure_customer_redactions_kept_check', sql`${t.stripeCustomerId} is not null or ${t.redactedAt} is not null`),
  index('erasure_customer_redactions_customer_idx').on(t.gymId, t.stripeCustomerId),
  index('erasure_customer_redactions_household_idx').on(t.gymId, t.householdId),
  index('erasure_customer_redactions_due_idx').on(t.gymId, t.createdAt, t.id)]).enableRLS();

/**
 * A redaction job the daily erasure check queued for an erasure, under `job_key`. The ID is the job's marker (its
 * `members.erasure.redaction_queued` audit row's), which the job's payload names. `ended_reason`: `linked` when a
 * redaction skipped the customer because a household linked it, `missing_job` when the queue no longer held the job,
 * `abandoned` when its resets ran out; an ended job is never reset again. `released_by` names what released the
 * job (an audit row's ID), the newest linked skip or, for a job given up (`missing_job`, `abandoned`), the daily check's
 * retry a week later: once no household links the customer, the erasure is queued again under a key naming it. `resets`
 * counts the times the check reset the job after it ran out of attempts.
 */
export const erasureRedactionJobs = pgTable('erasure_redaction_jobs', {
  ...base(),
  erasureId: uuid('erasure_id').notNull(),
  jobKey: text('job_key').notNull(),
  endedAt: instant('ended_at'),
  endedReason: text('ended_reason'),
  releasedBy: uuid('released_by'),
  resets: integer('resets').notNull().default(0),
}, (t) => [...scoped('erasure_redaction_jobs', t),
  ref('erasure_redaction_jobs_erasure_fk', t.gymId, t.erasureId, erasureCustomerRedactions).onDelete('cascade'),
  choice('erasure_redaction_jobs_ended_reason_check', t.endedReason, ['linked', 'missing_job', 'abandoned']),
  check('erasure_redaction_jobs_ended_check', sql`(${t.endedAt} is null) = (${t.endedReason} is null)`),
  check('erasure_redaction_jobs_resets_check', sql`${t.resets} >= 0`),
  index('erasure_redaction_jobs_erasure_idx').on(t.gymId, t.erasureId)]).enableRLS();

/**
 * The billing email clear an erasure queued for a household that keeps its Stripe customer (a payer erased while other
 * members remain). The ID is its marker (its `members.erasure.billing_email_queued` audit row's); `erasure_id` is the
 * erasure's (its `household.pin.cleared` audit row's), which the job's key names. Each outcome is recorded once, at its
 * time: `cleared_at`, `no_match_at`, `skipped_at` (the household no longer held the customer), `missing_at` (the queue
 * no longer held the job), `abandoned_at` (its resets ran out). `retired_at`: when the clear first revoked a method left
 * holding the placeholder email. `resets` counts the times the daily check reset the job. `stripe_customer_id` is the
 * customer the household had when the clear was queued, the one that may hold the erased details: null for a clear
 * queued before the column existed or by an earlier release, and once the customer's own erasure drops its ID.
 */
export const erasureBillingEmailClears = pgTable('erasure_billing_email_clears', {
  ...base(),
  erasureId: uuid('erasure_id').notNull(),
  householdId: uuid('household_id').notNull(),
  clearedAt: instant('cleared_at'),
  noMatchAt: instant('no_match_at'),
  skippedAt: instant('skipped_at'),
  missingAt: instant('missing_at'),
  abandonedAt: instant('abandoned_at'),
  retiredAt: instant('retired_at'),
  resets: integer('resets').notNull().default(0),
  stripeCustomerId: text('stripe_customer_id'),
}, (t) => [...scoped('erasure_billing_email_clears', t),
  unique('erasure_billing_email_clears_erasure_key').on(t.gymId, t.erasureId),
  check('erasure_billing_email_clears_customer_check', sql`${t.stripeCustomerId} ~ '^cus_[A-Za-z0-9_]+$'`),
  check('erasure_billing_email_clears_resets_check', sql`${t.resets} >= 0`)]).enableRLS();
