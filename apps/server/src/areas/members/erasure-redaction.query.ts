// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, gt, not, notExists, type SQL } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The scoped erasure queries need isolated JSON extraction and aliased audit reads.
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
 * gone from the queue. A linked skip settles for the reset sweep, for good, the marker it is on, and a gym-wide one the
 * markers written before it: while a household links the customer a reset would only skip again, and once none does the
 * erasure query queues their erasures again.
 */
export const customerRedactionSkippedAction = 'members.erasure.customer_redaction_skipped';

/**
 * The `redaction_queued` marker a daily check job belongs to: `markerId`, the one its payload names, when it is a marker
 * of this gym naming the erasure; for a job queued before payloads named their marker, the erasure's newest marker (the
 * check queues an erasure again only once every earlier marker's own linked skip no longer holds).
 */
export async function redactionMarkerFor(tx: Transaction, gymId: string, erasureId: string, markerId?: string): Promise<string | undefined> {
  const [row] = await tx.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    eq(auditEvents.action, redactionQueuedAction), sql`${auditEvents.after}->>'erasure' = ${erasureId}`,
    markerId ? eq(auditEvents.id, markerId) : undefined)).orderBy(desc(auditEvents.id)).limit(1);
  return row?.id;
}

/**
 * A `redaction_queued` marker's job key: `after.key` for an erasure the check queued again, else the first key,
 * `redact-earlier:<erasure>`.
 */
export const redactionJobKey = sql<string>`coalesce(${auditEvents.after}->>'key', 'redact-earlier:' || (${auditEvents.after}->>'erasure'))`;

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
 * marker, and neither abandoned nor skipped (a linked skip, or a missing job) on the marker itself. Either linked skip
 * counts whether or not a household still links the customer: once none does, `erasuresToRedact` queues the marker's
 * erasure again under the newest such skip's ID, and a reset beside it would redact the customer twice. In ID order,
 * after `afterId`, each with its job's key (`redactionJobKey`).
 */
export function customerRedactionsToRetry(tx: Transaction, gymId: string, limit: number, afterId?: string) {
  const erasure = sql<string>`${auditEvents.after}->>'erasure'`, customer = sql<string>`${auditEvents.after}->>'stripeCustomerId'`;
  return tx.select({ id: auditEvents.id, erasureId: erasure, householdId: auditEvents.targetId, customerId: customer, key: redactionJobKey }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    eq(auditEvents.action, redactionQueuedAction),
    afterId ? gt(auditEvents.id, afterId) : undefined,
    sql`${erasure} ~ '^[a-f0-9-]{36}$'`,
    sql`not exists (select 1 from audit_events settled where settled.gym_id = ${gymId}
      and (settled.action = ${customerRedactedAction} or (settled.action = ${customerRedactionSkippedAction}
        and settled.target_type = 'gym' and settled.after->>'reason' = 'linked'))
      and settled.after->>'stripeCustomerId' = ${customer}
      and settled.created_at >= ${auditEvents.createdAt})`,
    sql`not exists (select 1 from audit_events ended where ended.gym_id = ${gymId}
      and ended.action in (${customerRedactionAbandonedAction}, ${customerRedactionSkippedAction})
      and ended.target_id = ${auditEvents.id})`))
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
 * reused it. So a marker whose own job skipped its customer as linked (a skip on the marker, or on the gym for the
 * customer at or after the marker, as a job queued before its payload named the erasure writes) handles the erasure only
 * while a household links the customer: once none does, the erasure is due again, and `released` names the newest such
 * skip, which the check puts in the new job's key (`redact-earlier:<erasure>:<skip>`) since the first job's key stays
 * taken. For either skip, the reset sweep (`customerRedactionsToRetry`) leaves the marker's exhausted job alone,
 * so the new job is the only one that redacts the customer. The isolated SQL fragments extract the audit JSON's customer and erasure, and alias the marker audits apart from the erasure's own
 * row; the anti-joins and the limit run in the database, so a page holds only erasures still due (the caller reads on
 * past one it leaves waiting for an unfinished job). `afterId`: the last erasure
 * an earlier page read; this page starts after it, in the same order, compared in SQL since `created_at` holds microseconds.
 */
export function erasuresToRedact(tx: Transaction, gymId: string, limit: number, afterId?: string) {
  const customer = sql<string>`${auditEvents.before}->>'stripeCustomerId'`;
  // A linked skip (`own`) that releases a marker naming the erasure: one on the marker itself (its own job's), or one on
  // the gym for the erasure's customer written at or after the marker (a daily check job queued before its payload named
  // the erasure skips there, as do linked skips written before markers were named).
  const releases = (erasureCustomer: SQL) => sql`own.gym_id = ${gymId} and own.action = ${customerRedactionSkippedAction} and own.after->>'reason' = 'linked'
    and (own.target_id = marker.id or (own.target_type = 'gym' and own.after->>'stripeCustomerId' = ${erasureCustomer}
      and own.created_at >= marker.created_at))`;
  const handled = sql`exists (select 1 from audit_events marker where marker.gym_id = ${gymId} and (
    (marker.action = ${redactionQueuedAction} and ((marker.after->>'erasure' = ${auditEvents.id}::text
        and not exists (select 1 from audit_events own where ${releases(customer)}))
      or (marker.after->>'erasure' is null and marker.after->>'stripeCustomerId' = ${customer} and marker.created_at >= ${auditEvents.createdAt})))
    or (marker.action = ${customerRedactedAction} and marker.after->>'stripeCustomerId' = ${customer} and marker.created_at >= ${auditEvents.createdAt})))`;
  // Drizzle leaves a select list's columns unqualified, so this one names the erasure's row (the unaliased table) itself.
  const released = sql<string | null>`(select own.id::text from audit_events own
    where exists (select 1 from audit_events marker where marker.gym_id = ${gymId} and marker.action = ${redactionQueuedAction}
      and marker.after->>'erasure' = audit_events.id::text and ${releases(sql`audit_events.before->>'stripeCustomerId'`)})
    order by own.id desc limit 1)`;
  return tx.select({ id: auditEvents.id, householdId: auditEvents.targetId, customerId: customer, released }).from(auditEvents)
    .where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, 'household.anonymized'), sql`${customer} ~ '^cus_[A-Za-z0-9_]+$'`,
      not(handled), notExists(tx.select({ id: households.id }).from(households).where(eq(households.stripeCustomerId, customer))),
      afterId ? sql`(${auditEvents.createdAt}, ${auditEvents.id}) > (select last_row.created_at, last_row.id from audit_events last_row
        where last_row.gym_id = ${gymId} and last_row.id = ${afterId})` : undefined))
    .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id)).limit(limit);
}

/**
 * The job keys of every redaction job for this customer the gym may hold: each `redaction_queued` marker's naming an
 * erasure (`redactionJobKey`), and each erasure's own (`redact:<household.anonymized audit ID>`, queued by `eraseMember`).
 */
export async function customerRedactionKeys(tx: Transaction, gymId: string, customerId: string): Promise<string[]> {
  const markers = await tx.select({ key: redactionJobKey }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    eq(auditEvents.action, redactionQueuedAction), sql`${auditEvents.after}->>'stripeCustomerId' = ${customerId}`,
    sql`${auditEvents.after}->>'erasure' ~ '^[a-f0-9-]{36}$'`));
  const erasures = await tx.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    eq(auditEvents.action, 'household.anonymized'), sql`${auditEvents.before}->>'stripeCustomerId' = ${customerId}`));
  return [...markers.map(row => row.key), ...erasures.map(row => `redact:${row.id}`)];
}

/** Whether a redaction of this customer was audited at or after the erasure (its `household.anonymized` audit). */
export async function redactedSinceErasure(tx: Transaction, gymId: string, erasureId: string, customerId: string): Promise<boolean> {
  const [row] = await tx.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    eq(auditEvents.action, customerRedactedAction), sql`${auditEvents.after}->>'stripeCustomerId' = ${customerId}`,
    sql`${auditEvents.createdAt} >= (select erased.created_at from audit_events erased where erased.gym_id = ${gymId} and erased.id = ${erasureId})`))
    .limit(1);
  return row !== undefined;
}
