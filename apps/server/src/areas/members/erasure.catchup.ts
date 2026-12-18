// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The reviewed backfill of the erasure tables as upserts, bound to one gym in every read, with every value bound as data.
import { sql } from 'drizzle-orm';
import { attendances, leads, memberRanks, members, publicRequests, type Transaction } from '@plaingym/db';
import type { AuditCatchupStep, CatchupAuditRow } from '../../core/audit-catchup.js';
import { eraseRemovalReasons } from './erasure-redaction.js';
import { billingEmailAbandonedAction, billingEmailClearedAction, billingEmailMissingAction, billingEmailNoMatchAction, billingEmailQueuedAction,
  billingEmailResetAction, billingEmailSkippedAction, customerRedactedAction, customerRedactionAbandonedAction, customerRedactionResetAction,
  customerRedactionSkippedAction, redactionQueuedAction } from './erasure-redaction.query.js';

const erasedAction = 'household.anonymized', unlinkedAction = 'billing.customer.unlinked', revokedAction = 'billing.card.revoked';
const memberErasedAction = 'member.anonymized';
// Read when used, not when this module loads, so an import loop can't leave a name unset.
const redactionJobActions = () => [redactionQueuedAction, customerRedactionSkippedAction, customerRedactionResetAction,
  customerRedactionAbandonedAction];
const billingEmailActions = () => [billingEmailQueuedAction, billingEmailClearedAction, billingEmailNoMatchAction, billingEmailSkippedAction,
  billingEmailMissingAction, billingEmailResetAction, billingEmailAbandonedAction, revokedAction];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The text values the rows recorded under `name`, each once. */
function recorded(rows: readonly CatchupAuditRow[], name: 'erasure' | 'stripeCustomerId'): string[] {
  const values = rows.map(row => (row.after as Record<string, unknown> | null)?.[name]);
  return [...new Set(values.filter(value => typeof value === 'string'))];
}

/**
 * The erasures of these households, and of these redacted customers. A stored erasure only gets a time it lacks: its
 * customer ID is never written, so one dropped after its redaction stays dropped.
 *
 * A redaction, an unlink, a later erasure or an old marker counts as after an erasure only when both its `created_at` and
 * its ID are: `created_at` is when its transaction began, which can be before it waited for a lock, and the ID is made as
 * the row is written. One in doubt leaves the customer to be redacted again, which does no harm, rather than never.
 *
 * Returns every erasure it wrote, which can include ones whose own audit rows are on a later page.
 */
async function catchUpErasures(tx: Transaction, gymId: string, householdIds: readonly string[], customerIds: readonly string[]): Promise<string[]> {
  if (!householdIds.length && !customerIds.length) return [];
  // eslint-disable-next-line database/system-tables -- Gym-scoped upsert from the gym's own audit rows.
  const written = await tx.execute<{ id: string }>(sql`insert into erasure_customer_redactions as stored
      (id, gym_id, created_at, household_id, stripe_customer_id, redacted_at, link_ended_at)
    select erased.id, erased.gym_id, erased.created_at, erased.target_id, erased.before->>'stripeCustomerId',
      (select min(redacted.created_at) from audit_events redacted where redacted.gym_id = ${gymId} and redacted.action = ${customerRedactedAction}
        and redacted.after->>'stripeCustomerId' = erased.before->>'stripeCustomerId'
        and redacted.created_at >= erased.created_at and redacted.id > erased.id),
      (select min(moved.created_at) from audit_events moved where moved.gym_id = ${gymId} and moved.action in (${erasedAction}, ${unlinkedAction})
        and moved.target_type = 'household' and moved.target_id = erased.target_id
        and moved.created_at >= erased.created_at and moved.id > erased.id)
    from audit_events erased
    where erased.gym_id = ${gymId} and erased.action = ${erasedAction} and erased.before->>'stripeCustomerId' ~ '^cus_[A-Za-z0-9_]+$'
      and (${inArray(sql`erased.target_id`, [...householdIds])} or ${inArray(sql`erased.before->>'stripeCustomerId'`, [...customerIds])})
      -- A marker from before markers named their erasure handled its customer's earlier erasures for good.
      and not exists (select 1 from audit_events legacy where legacy.gym_id = ${gymId} and legacy.action = ${redactionQueuedAction}
        and legacy.after->>'erasure' is null and legacy.after->>'stripeCustomerId' = erased.before->>'stripeCustomerId'
        and legacy.created_at >= erased.created_at and legacy.id > erased.id)
    order by erased.id
    on conflict (id) do update set redacted_at = coalesce(stored.redacted_at, excluded.redacted_at),
      link_ended_at = coalesce(stored.link_ended_at, excluded.link_ended_at)
    returning stored.id`);
  return written.map(row => row.id);
}

/**
 * The daily check's jobs for these erasures, and for every erasure of these customers (a gym-wide linked skip names only
 * the customer). A stored job gets an end it lacks, a newer linked skip that released it and a larger count of resets
 * (every release audits each one). Once its erasure is redacted nothing reads those, so it stays as it is.
 */
async function catchUpRedactionJobs(tx: Transaction, gymId: string, erasureIds: readonly string[], customerIds: readonly string[]) {
  if (!erasureIds.length && !customerIds.length) return;
  // eslint-disable-next-line database/system-tables -- Gym-scoped upsert from the gym's own audit rows.
  await tx.execute(sql`insert into erasure_redaction_jobs as stored
      (id, gym_id, created_at, erasure_id, job_key, ended_at, ended_reason, released_by, resets)
    select marker.id, marker.gym_id, marker.created_at, erasure.id, coalesce(marker.after->>'key', 'redact-earlier:' || (marker.after->>'erasure')),
      ended.created_at, ended.reason, released.id,
      (select count(*) from audit_events reset where reset.gym_id = ${gymId} and reset.action = ${customerRedactionResetAction}
        and reset.target_id = marker.id)
    from audit_events marker
    join erasure_customer_redactions erasure on erasure.gym_id = marker.gym_id and erasure.id::text = marker.after->>'erasure'
    left join lateral (select own.created_at, case when own.action = ${customerRedactionAbandonedAction} then 'abandoned'
        when own.target_id = marker.id and own.after->>'reason' = 'missing_job' then 'missing_job' else 'linked' end as reason
      from audit_events own where own.gym_id = ${gymId} and (
        (own.action in (${customerRedactionAbandonedAction}, ${customerRedactionSkippedAction}) and own.target_id = marker.id)
        or (own.action = ${customerRedactionSkippedAction} and own.target_type = 'gym' and own.after->>'reason' = 'linked'
          and own.after->>'stripeCustomerId' = erasure.stripe_customer_id and own.created_at >= marker.created_at))
      order by own.created_at, own.id limit 1) ended on true
    left join lateral (select own.id from audit_events own where own.gym_id = ${gymId} and own.action = ${customerRedactionSkippedAction}
        and own.after->>'reason' = 'linked' and (own.target_id = marker.id or (own.target_type = 'gym'
          and own.after->>'stripeCustomerId' = erasure.stripe_customer_id and own.created_at >= marker.created_at))
      order by own.id desc limit 1) released on true
    where marker.gym_id = ${gymId} and marker.action = ${redactionQueuedAction}
      and (${inArray(sql`marker.after->>'erasure'`, [...erasureIds])} or ${inArray(sql`erasure.stripe_customer_id`, [...customerIds])})
      and (erasure.redacted_at is null or not exists (select 1 from erasure_redaction_jobs job where job.gym_id = ${gymId} and job.id = marker.id))
    order by marker.id
    on conflict (id) do update set ended_at = coalesce(stored.ended_at, excluded.ended_at),
      ended_reason = coalesce(stored.ended_reason, excluded.ended_reason),
      released_by = greatest(stored.released_by, excluded.released_by), resets = greatest(stored.resets, excluded.resets)`);
}

/**
 * The billing email clears of these erasures. A stored clear gets the times it lacks and a larger count of resets. They
 * are matched by the erasure each audit row names, not by the marker's ID: a clear whose job ran before this step has a
 * row under another ID.
 */
async function catchUpBillingEmailClears(tx: Transaction, gymId: string, erasureIds: readonly string[]) {
  if (!erasureIds.length) return;
  const first = (action: string) => sql`(select min(outcome.created_at) from audit_events outcome where outcome.gym_id = ${gymId}
    and outcome.action = ${action} and outcome.target_id = queued.target_id and outcome.after->>'erasure' = queued.after->>'erasure')`;
  // eslint-disable-next-line database/system-tables -- Gym-scoped upsert from the gym's own audit rows.
  await tx.execute(sql`insert into erasure_billing_email_clears as stored
      (id, gym_id, created_at, erasure_id, household_id, cleared_at, no_match_at, skipped_at, missing_at, abandoned_at, retired_at, resets)
    select distinct on (queued.after->>'erasure') queued.id, queued.gym_id, queued.created_at, (queued.after->>'erasure')::uuid, queued.target_id,
      ${first(billingEmailClearedAction)}, ${first(billingEmailNoMatchAction)}, ${first(billingEmailSkippedAction)}, ${first(billingEmailMissingAction)},
      (select min(ended.created_at) from audit_events ended where ended.gym_id = ${gymId} and ended.action = ${billingEmailAbandonedAction}
        and ended.after->>'erasure' = queued.after->>'erasure'),
      (select min(revoked.created_at) from audit_events revoked
        join payment_methods method on method.gym_id = revoked.gym_id and method.id = revoked.target_id and method.household_id = queued.target_id
        where revoked.gym_id = ${gymId} and revoked.action = ${revokedAction} and revoked.target_type = 'payment_method'
          and revoked.after->>'reason' = 'notice_email_erased' and revoked.after->>'erasure' = queued.after->>'erasure'),
      (select count(*) from audit_events reset where reset.gym_id = ${gymId} and reset.action = ${billingEmailResetAction}
        and reset.after->>'erasure' = queued.after->>'erasure')
    from audit_events queued
    where queued.gym_id = ${gymId} and queued.action = ${billingEmailQueuedAction} and ${inArray(sql`queued.after->>'erasure'`, [...erasureIds])}
    order by queued.after->>'erasure', queued.created_at, queued.id
    on conflict (gym_id, erasure_id) do update set cleared_at = coalesce(stored.cleared_at, excluded.cleared_at),
      no_match_at = coalesce(stored.no_match_at, excluded.no_match_at), skipped_at = coalesce(stored.skipped_at, excluded.skipped_at),
      missing_at = coalesce(stored.missing_at, excluded.missing_at), abandoned_at = coalesce(stored.abandoned_at, excluded.abandoned_at),
      retired_at = coalesce(stored.retired_at, excluded.retired_at), resets = greatest(stored.resets, excluded.resets)`);
}

/** The members these rows name who are erased now: only they lose what a release before this left on them. */
async function erasedAmong(tx: Transaction, gymId: string, memberIds: readonly string[]): Promise<string[]> {
  if (!memberIds.length) return [];
  return (await tx.select({ id: members.id }).from(members)
    .where(and(eq(members.gymId, gymId), inArray(members.id, [...memberIds]), isNotNull(members.anonymizedAt)))).map(member => member.id);
}

const memberIdsOf = (rows: readonly CatchupAuditRow[]) => [...new Set(rows.filter(row => row.action === memberErasedAction).map(row => row.targetId))];

/**
 * What a release before removal reasons leaves when it erases a member, who can't be erased again: the reasons on their
 * removed private lesson credits. One who has none isn't written.
 */
async function catchUpRemovalReasons(tx: Transaction, gymId: string, memberIds: readonly string[]) {
  const erased = await erasedAmong(tx, gymId, memberIds);
  if (erased.length) await eraseRemovalReasons(tx, erased);
}

/**
 * What a release before saved languages and public request records leaves when it erases a member: the language saved on
 * the member and on their lead, and the public request they came from. One who has none isn't written.
 */
async function catchUpErasedLanguages(tx: Transaction, gymId: string, memberIds: readonly string[]) {
  const erased = await erasedAmong(tx, gymId, memberIds);
  if (!erased.length) return;
  await tx.update(members).set({ language: null }).where(and(eq(members.gymId, gymId), inArray(members.id, erased), isNotNull(members.language)));
  await tx.update(leads).set({ language: null }).where(and(eq(leads.gymId, gymId), inArray(leads.memberId, erased), isNotNull(leads.language)));
  await tx.delete(publicRequests).where(and(eq(publicRequests.gymId, gymId), inArray(publicRequests.memberId, erased)));
}

/**
 * The languages and public requests a release left on the members it erased. A step of its own: a release that already
 * ran the `erasure` step past its `member.anonymized` rows would never have cleared them, since it didn't know them yet.
 */
export const erasedMemberLanguagesCatchup: AuditCatchupStep = {
  key: 'erased_member_languages',
  actions: [memberErasedAction],
  async apply(tx, gymId, rows) {
    await catchUpErasedLanguages(tx, gymId, memberIdsOf(rows));
  },
};

/**
 * What a release before stored override reasons leaves when it erases a member: why staff checked them in or promoted them
 * short of a required credential. One who has none isn't written.
 */
export const erasedOverrideReasonsCatchup: AuditCatchupStep = {
  key: 'erased_override_reasons',
  actions: [memberErasedAction],
  async apply(tx, gymId, rows) {
    const erased = await erasedAmong(tx, gymId, memberIdsOf(rows));
    if (!erased.length) return;
    await tx.update(attendances).set({ credentialOverrideReason: null })
      .where(and(eq(attendances.gymId, gymId), inArray(attendances.memberId, erased), isNotNull(attendances.credentialOverrideReason)));
    await tx.update(memberRanks).set({ credentialOverrideReason: null, revision: sql`${memberRanks.revision} + 1` })
      .where(and(eq(memberRanks.gymId, gymId), inArray(memberRanks.memberId, erased), isNotNull(memberRanks.credentialOverrideReason)));
  },
};

/**
 * What a release left of a member's erasure. First, the reasons on the member's removed private lesson credits (the
 * languages and public request are `erasedMemberLanguagesCatchup`'s). Then the
 * Stripe cleanup it recorded only as audit rows: erased customers still to redact, the daily check's jobs and billing
 * email clears. The page's rows only name what may have changed. Each of those states then comes from its whole audit
 * history, by the rules of the migration that first filled the tables (`0061_erasure_redactions`), so neither their order
 * nor reading a row again matters.
 */
export const erasureCatchup: AuditCatchupStep = {
  key: 'erasure',
  get actions() {
    return [memberErasedAction, erasedAction, unlinkedAction, customerRedactedAction, ...redactionJobActions(), ...billingEmailActions()];
  },
  async apply(tx, gymId, rows) {
    const of = (...actions: string[]) => rows.filter(row => actions.includes(row.action));
    const jobs = of(...redactionJobActions()), skipped = of(customerRedactionSkippedAction);
    await catchUpRemovalReasons(tx, gymId, memberIdsOf(rows));
    // Jobs refer to their erasure's row, so the erasures go first. An erasure brings its jobs whichever was read first, in
    // the same transaction: the daily check would queue one without them again.
    const erasures = await catchUpErasures(tx, gymId, [...new Set(of(erasedAction, unlinkedAction).map(row => row.targetId))],
      recorded(of(customerRedactedAction), 'stripeCustomerId'));
    await catchUpRedactionJobs(tx, gymId, [...new Set([...erasures, ...recorded(jobs, 'erasure')])],
      recorded(skipped, 'stripeCustomerId'));
    await catchUpBillingEmailClears(tx, gymId, recorded(of(...billingEmailActions()), 'erasure').filter(id => uuid.test(id)));
  },
};
