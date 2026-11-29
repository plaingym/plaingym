// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, gt, not, notExists } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The scoped erasure query needs isolated JSON extraction and one aliased audit anti-join.
import { sql } from 'drizzle-orm';
import { auditEvents, households, type Transaction } from '@plaingym/db';

/** Audited (target: the erased household) when the daily check queued an erasure's customer (`after.erasure`: its `household.anonymized` audit). */
export const redactionQueuedAction = 'members.erasure.redaction_queued';
/** Audited (target: the gym) when a customer redaction succeeded (`after.stripeCustomerId`). */
export const customerRedactedAction = 'members.erasure.customer_redacted';
/** Identifier-only markers for narrow billing email cleanup and its completion. */
export const billingEmailQueuedAction = 'members.erasure.billing_email_queued';
export const billingEmailClearedAction = 'members.erasure.billing_email_cleared';
export const billingEmailSkippedAction = 'members.erasure.billing_email_skipped_linked';
export const billingEmailNoMatchAction = 'members.erasure.billing_email_no_match';
export const billingEmailMissingAction = 'members.erasure.billing_email_job_missing';
export const billingEmailResetAction = 'members.erasure.billing_email_reset';
export const billingEmailAbandonedAction = 'members.erasure.billing_email_abandoned';
/** Audited (target: the `redaction_queued` marker) when the daily check reset its exhausted customer redaction, or gave it up. */
export const customerRedactionResetAction = 'members.erasure.customer_redaction_reset';
export const customerRedactionAbandonedAction = 'members.erasure.customer_redaction_abandoned';
/**
 * Audited when a customer redaction can no longer settle a marker: `reason: 'linked'` when the redaction skipped a
 * customer a household links (target: the `redaction_queued` marker of the daily check's job that skipped, with
 * `after.erasure`; or, for a redaction with no marker, the gym, with `after.stripeCustomerId`, settling every earlier
 * marker for the customer), and `reason: 'missing_job'` (target: the marker) when the daily check found the marker's job
 * gone from the queue.
 */
export const customerRedactionSkippedAction = 'members.erasure.customer_redaction_skipped';

/** The `redaction_queued` marker naming one erasure (the daily check writes at most one), if any. */
export async function redactionMarkerFor(tx: Transaction, gymId: string, erasureId: string): Promise<string | undefined> {
  const [row] = await tx.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    eq(auditEvents.action, redactionQueuedAction), sql`${auditEvents.after}->>'erasure' = ${erasureId}`)).orderBy(asc(auditEvents.id)).limit(1);
  return row?.id;
}

/**
 * Waits for, then holds until `tx` ends, the lock on one erasure's billing email outcome: the skip and the provider
 * result both take it before rereading the erasure's outcomes, so overlapping attempts record one. It needs no row, so
 * it holds after the household row is gone.
 */
export async function lockBillingEmailErasure(tx: Transaction, gymId: string, erasureId: string): Promise<void> {
  // eslint-disable-next-line database/system-tables -- Transaction-scoped advisory lock only, with the gym and erasure ID bound as data.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'members.erasure.billing_email:' + gymId + ':' + erasureId}, 0))`);
}

/** A small durable reset history per queued marker, bounded by the recovery cap (email clears' resets by default). */
export function billingEmailResets(tx: Transaction, gymId: string, markerId: string, limit: number, action: string = billingEmailResetAction) {
  return tx.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    eq(auditEvents.action, action), eq(auditEvents.targetId, markerId))).limit(limit);
}

/**
 * The gym's `redaction_queued` markers naming an erasure whose customer redaction may still need a reset: no
 * `customer_redacted` or customer-wide linked `customer_redaction_skipped` audit for the marker's customer at or after the
 * marker, and neither abandoned nor skipped (a linked skip of its own job, or a missing job) on the marker itself. In ID
 * order, after `afterId`.
 */
export function customerRedactionsToRetry(tx: Transaction, gymId: string, limit: number, afterId?: string) {
  const erasure = sql<string>`${auditEvents.after}->>'erasure'`;
  return tx.select({ id: auditEvents.id, erasureId: erasure, householdId: auditEvents.targetId }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    eq(auditEvents.action, redactionQueuedAction),
    afterId ? gt(auditEvents.id, afterId) : undefined,
    sql`${erasure} ~ '^[a-f0-9-]{36}$'`,
    sql`not exists (select 1 from audit_events settled where settled.gym_id = ${gymId}
      and (settled.action = ${customerRedactedAction} or (settled.action = ${customerRedactionSkippedAction} and settled.after->>'reason' = 'linked'))
      and settled.after->>'stripeCustomerId' = ${auditEvents.after}->>'stripeCustomerId'
      and settled.created_at >= ${auditEvents.createdAt})`,
    sql`not exists (select 1 from audit_events ended where ended.gym_id = ${gymId}
      and ended.action in (${customerRedactionAbandonedAction}, ${customerRedactionSkippedAction}) and ended.target_id = ${auditEvents.id})`))
    .orderBy(asc(auditEvents.id)).limit(limit);
}

export function billingEmailErasuresToRetry(tx: Transaction, gymId: string, limit: number, afterId?: string) {
  const erasure = sql<string>`${auditEvents.after}->>'erasure'`;
  return tx.select({ id: auditEvents.id, erasureId: erasure, householdId: auditEvents.targetId }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    eq(auditEvents.action, billingEmailQueuedAction),
    afterId ? gt(auditEvents.id, afterId) : undefined,
    sql`${erasure} ~ '^[a-f0-9-]{36}$'`,
    sql`not exists (select 1 from audit_events completed where completed.gym_id = ${gymId}
      and completed.target_id = ${auditEvents.targetId}
      and completed.action in (${billingEmailClearedAction}, ${billingEmailSkippedAction}, ${billingEmailMissingAction})
      and completed.after->>'erasure' = ${erasure})`,
    sql`not exists (select 1 from audit_events abandoned where abandoned.gym_id = ${gymId}
      and abandoned.action = ${billingEmailAbandonedAction} and abandoned.target_id = ${auditEvents.id})`))
    .orderBy(asc(auditEvents.id)).limit(limit);
}

/**
 * Called inside forGym: the oldest erasures (`household.anonymized` audits that recorded a Stripe customer ID) whose
 * customer still needs a redaction queued, at most `limit`. An erasure is handled once the check queued it (a marker
 * naming the erasure, or, from before markers named one, a marker for its customer written after it) or once a
 * redaction of its customer succeeded after it. A customer a household of the gym links today is left out: the gym
 * reused it. The isolated SQL fragments extract the audit JSON's customer and erasure, and alias the marker audits
 * apart from the erasure's own row; the anti-joins and the limit run in the database, so a run reads only what it queues.
 */
export function erasuresToRedact(tx: Transaction, gymId: string, limit: number) {
  const customer = sql<string>`${auditEvents.before}->>'stripeCustomerId'`;
  const handled = sql`exists (select 1 from audit_events marker where marker.gym_id = ${gymId} and (
    (marker.action = ${redactionQueuedAction} and (marker.after->>'erasure' = ${auditEvents.id}::text
      or (marker.after->>'erasure' is null and marker.after->>'stripeCustomerId' = ${customer} and marker.created_at >= ${auditEvents.createdAt})))
    or (marker.action = ${customerRedactedAction} and marker.after->>'stripeCustomerId' = ${customer} and marker.created_at >= ${auditEvents.createdAt})))`;
  return tx.select({ id: auditEvents.id, householdId: auditEvents.targetId, customerId: customer }).from(auditEvents)
    .where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, 'household.anonymized'), sql`${customer} ~ '^cus_[A-Za-z0-9_]+$'`,
      not(handled), notExists(tx.select({ id: households.id }).from(households).where(eq(households.stripeCustomerId, customer)))))
    .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id)).limit(limit);
}
