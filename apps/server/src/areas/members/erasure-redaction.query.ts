// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, lte, notExists, or } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Isolated fragments: counters and first-time stamps (coalesce), the newest release, the page cursor and an advisory lock, with values bound as data.
import { sql } from 'drizzle-orm';
import { auditEvents, erasureBillingEmailClears, erasureCustomerRedactions, erasureRedactionJobs, households, members, paymentMethods, stripeCustomerCreations, uuidv7, type Transaction } from '@plaingym/db';
import { cardDetachedAction } from '../billing/payments.mutations.js';

/**
 * The erasure cleanup's state lives in its own tables (`packages/db/src/schema/erasure.ts`); the audit actions below are
 * still written beside each change, as history only.
 */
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
 * markers recorded before it: while a household links the customer a reset would only skip again, and once none does the
 * erasure query queues their erasures again.
 */
export const customerRedactionSkippedAction = 'members.erasure.customer_redaction_skipped';
/** Audited (target: the marker) when the daily check lets an erasure whose redaction it had given up be queued again. */
export const customerRedactionRetriedAction = 'members.erasure.customer_redaction_retried';
/** Audited (target: the clear's marker) when the daily check resets the failed job of a billing email clear it had given up. */
export const billingEmailRetriedAction = 'members.erasure.billing_email_retried';
/** Audited when staff confirm on Health that they cleaned a customer at Stripe (target: the gym, or the household whose clear it settles). */
export const customerConfirmedAction = 'members.erasure.customer_confirmed';

const erasures = erasureCustomerRedactions, markers = erasureRedactionJobs, clears = erasureBillingEmailClears;
const stripeCustomerId = /^cus_[A-Za-z0-9_]+$/;

/**
 * Records a last-member erasure of a household (`erasureId`: its `household.anonymized` audit): the household's earlier
 * erasures no longer stand for its customer link, and an erasure that cleared a Stripe customer keeps it until its
 * redaction. A stored value that isn't a Stripe customer ID gets no row (nothing at Stripe can be redacted by it), so it
 * never fails the erasure. Called in the erasure's own transaction.
 */
export async function recordErasedCustomer(tx: Transaction, gymId: string, erasure: { id: string; householdId: string; customerId: string | null; at: Date }) {
  await endErasedCustomerLinks(tx, gymId, [erasure.householdId], erasure.at);
  if (erasure.customerId && stripeCustomerId.test(erasure.customerId))
    await tx.insert(erasures).values({ id: erasure.id, gymId, householdId: erasure.householdId, stripeCustomerId: erasure.customerId });
}

/**
 * Called when a household's customer link is cleared (an unlink) or replaced by a later erasure: a card detach no longer
 * falls back to the customer an earlier erasure of the household cleared. The redaction of that customer goes on.
 */
export async function endErasedCustomerLinks(tx: Transaction, gymId: string, householdIds: readonly string[], at: Date) {
  if (householdIds.length === 0) return;
  await tx.update(erasures).set({ linkEndedAt: at })
    .where(and(eq(erasures.gymId, gymId), inArray(erasures.householdId, [...householdIds]), isNull(erasures.linkEndedAt)));
}

/** The customer the household's latest erasure cleared, while no unlink or later erasure of the household came after it. */
export async function erasedCustomerOf(tx: Transaction, gymId: string, householdId: string): Promise<string | undefined> {
  const [row] = await tx.select({ customerId: erasures.stripeCustomerId, linkEndedAt: erasures.linkEndedAt }).from(erasures)
    .where(and(eq(erasures.gymId, gymId), eq(erasures.householdId, householdId)))
    .orderBy(desc(erasures.createdAt), desc(erasures.id)).limit(1);
  return row && !row.linkEndedAt ? row.customerId ?? undefined : undefined;
}

/** The addresses of the household's members who aren't erased, trimmed and lowercased; called in the clear's job. */
export async function remainingMemberAddresses(tx: Transaction, gymId: string, householdId: string): Promise<string[]> {
  const rows = await tx.select({ address: members.emailAddress }).from(members)
    .where(and(eq(members.gymId, gymId), eq(members.householdId, householdId), isNull(members.anonymizedAt), isNotNull(members.emailAddress)));
  return rows.map(row => row.address!);
}

/**
 * The daily check job an erasure's redaction runs as: `markerId`, the one its payload names, when it is a job of this
 * gym for the erasure; for a job queued before payloads named their marker, the erasure's newest job (the check queues
 * an erasure again only once every earlier job's own linked skip no longer holds).
 */
export async function redactionMarkerFor(tx: Transaction, gymId: string, erasureId: string, markerId?: string): Promise<string | undefined> {
  const [row] = await tx.select({ id: markers.id }).from(markers).where(and(eq(markers.gymId, gymId), eq(markers.erasureId, erasureId),
    markerId ? eq(markers.id, markerId) : undefined)).orderBy(desc(markers.id)).limit(1);
  return row?.id;
}

/** Records the daily check's job for an erasure, under its marker's ID; committed with the job and its marker audit. */
export async function recordRedactionQueued(tx: Transaction, gymId: string, job: { id: string; erasureId: string; key: string }) {
  await tx.insert(markers).values({ id: job.id, gymId, erasureId: job.erasureId, jobKey: job.key });
}

/**
 * A redaction of the customer succeeded: every erasure of it recorded so far is redacted, so the daily check queues none
 * of them again and resets none of their jobs. The customer ID itself stays until no redaction or card detach job that
 * needs it waits or runs, and no failed detach can still be retried (`dropRedactedCustomers`).
 */
export async function recordCustomerRedacted(tx: Transaction, gymId: string, customerId: string, at: Date) {
  await tx.update(erasures).set({ redactedAt: at })
    .where(and(eq(erasures.gymId, gymId), eq(erasures.stripeCustomerId, customerId), isNull(erasures.redactedAt)));
}

/**
 * A redaction skipped the customer because a household links it (`skipId`: the skip's audit). With `markerId`, it ends
 * and releases that job only; otherwise every job recorded so far for the customer's erasures still due. A released job
 * lets its erasure be queued again once no household links the customer, under a key naming the newest such skip.
 */
export async function recordLinkedSkip(tx: Transaction, gymId: string, skip: { id: string; at: Date; markerId?: string; customerId?: string }) {
  const target = skip.markerId ? eq(markers.id, skip.markerId)
    : inArray(markers.erasureId, tx.select({ id: erasures.id }).from(erasures).where(and(eq(erasures.gymId, gymId),
      eq(erasures.stripeCustomerId, skip.customerId!), isNull(erasures.redactedAt))));
  await tx.update(markers).set({ releasedBy: skip.id, endedAt: sql`coalesce(${markers.endedAt}, ${skip.at.toISOString()}::timestamptz)`,
    endedReason: sql`coalesce(${markers.endedReason}, 'linked')` }).where(and(eq(markers.gymId, gymId), target));
}

/** Ends a daily check job for the reset sweep: its job is gone from the queue, or its resets ran out. */
export async function recordRedactionEnded(tx: Transaction, gymId: string, markerId: string, reason: 'missing_job' | 'abandoned', at: Date) {
  await tx.update(markers).set({ endedAt: at, endedReason: reason }).where(and(eq(markers.gymId, gymId), eq(markers.id, markerId), isNull(markers.endedAt)));
}

/** A redaction the daily check gave up (its resets ran out, or its job is gone) whose customer hasn't been redacted since. */
const givenUp = (gymId: string) => and(eq(markers.gymId, gymId), inArray(markers.endedReason, ['abandoned', 'missing_job']), isNull(erasures.redactedAt),
  isNotNull(erasures.stripeCustomerId));
const erasureOfMarker = and(eq(erasures.gymId, markers.gymId), eq(erasures.id, markers.erasureId));

/** The given-up daily check jobs that ended by `until` and that nothing has released, oldest first, at most `limit`. */
export function givenUpRedactions(tx: Transaction, gymId: string, until: Date, limit: number) {
  return tx.select({ id: markers.id, erasureId: markers.erasureId }).from(markers).innerJoin(erasures, erasureOfMarker)
    .where(and(givenUp(gymId), isNull(markers.releasedBy), lte(markers.endedAt, until))).orderBy(asc(markers.endedAt), asc(markers.id)).limit(limit);
}

/** Releases a given-up job (`retryId`: the retry's audit), so its erasure is queued again under a key naming the retry. */
export async function releaseGivenUpRedaction(tx: Transaction, gymId: string, markerId: string, retryId: string) {
  await tx.update(markers).set({ releasedBy: retryId }).where(and(eq(markers.gymId, gymId), eq(markers.id, markerId), isNull(markers.releasedBy)));
}

/**
 * The Stripe customers that still hold an erased household's details, for Health: those whose redaction the daily check
 * gave up, then, with Stripe `disconnected`, every other one still due (`waiting`), since its job waits for a key and is
 * never given up. One stays until a redaction of it succeeds, also while it is tried again. A customer a household of the
 * gym links today is left out: the gym reused it, so its details are that household's.
 */
export async function unredactedCustomers(tx: Transaction, gymId: string, disconnected: boolean): Promise<{ customerId: string; waiting: boolean }[]> {
  const linked = tx.select({ id: households.id }).from(households)
    .where(and(eq(households.gymId, gymId), eq(households.stripeCustomerId, erasures.stripeCustomerId)));
  const abandoned = (await tx.selectDistinct({ customerId: erasures.stripeCustomerId }).from(markers).innerJoin(erasures, erasureOfMarker)
    .where(and(givenUp(gymId), notExists(linked))).orderBy(asc(erasures.stripeCustomerId))).map(row => row.customerId!);
  const due = disconnected ? (await tx.selectDistinct({ customerId: erasures.stripeCustomerId }).from(erasures)
    .where(and(eq(erasures.gymId, gymId), isNotNull(erasures.stripeCustomerId), isNull(erasures.redactedAt), notExists(linked)))
    .orderBy(asc(erasures.stripeCustomerId))).map(row => row.customerId!) : [];
  return [...abandoned.map(customerId => ({ customerId, waiting: false })),
    ...due.filter(customerId => !abandoned.includes(customerId)).map(customerId => ({ customerId, waiting: true }))];
}

/**
 * A billing email clear nothing has settled. One whose run found nothing to clear left nothing at the provider, also
 * once its finished job is gone.
 */
const openClear = (gymId: string) => and(eq(clears.gymId, gymId), isNull(clears.clearedAt), isNull(clears.noMatchAt), isNull(clears.skippedAt));
/** One the daily check gave up: its resets ran out, or its job is gone. */
const givenUpClear = (gymId: string) => and(openClear(gymId), or(isNotNull(clears.abandonedAt), isNotNull(clears.missingAt)));

/**
 * The billing email clears whose household has the Stripe customer they were queued for, for Health: that customer may
 * hold the erased member's email, name or phone. Those given up, and, with Stripe `disconnected`, every other one nothing
 * settled (`waiting`), since its job waits for a key. A household without that customer is left out, also once it has
 * another, which never held them: its clear would only skip. A clear with no stored customer (queued before it was
 * stored) counts for the household's customer until an unlink, which starts a new customer generation: a generation's ID
 * and an erasure's are both audit IDs, which are time-ordered.
 */
export async function clearsToCheck(tx: Transaction, gymId: string, disconnected: boolean): Promise<{ erasureId: string; householdId: string; customerId: string; waiting: boolean }[]> {
  const unlinkedSince = tx.select({ id: stripeCustomerCreations.id }).from(stripeCustomerCreations)
    .where(and(eq(stripeCustomerCreations.gymId, clears.gymId), eq(stripeCustomerCreations.householdId, clears.householdId),
      gt(stripeCustomerCreations.generationId, clears.erasureId)));
  const rows = await tx.select({ erasureId: clears.erasureId, householdId: clears.householdId, customerId: households.stripeCustomerId,
    abandonedAt: clears.abandonedAt, missingAt: clears.missingAt }).from(clears)
    .innerJoin(households, and(eq(households.gymId, clears.gymId), eq(households.id, clears.householdId)))
    .where(and(disconnected ? openClear(gymId) : givenUpClear(gymId), isNotNull(households.stripeCustomerId),
      or(eq(clears.stripeCustomerId, households.stripeCustomerId), and(isNull(clears.stripeCustomerId), notExists(unlinkedSince)))))
    .orderBy(asc(households.stripeCustomerId), asc(clears.id));
  return rows.map(({ abandonedAt, missingAt, ...row }) => ({ ...row, customerId: row.customerId!, waiting: !abandonedAt && !missingAt }));
}

/**
 * `clearsToCheck` by household, one row each, those given up first: its customer and name, and its oldest member who isn't
 * erased, whose page shows it. A household waits only while none of its clears was given up.
 */
export async function householdsToCheck(tx: Transaction, gymId: string, disconnected: boolean) {
  const customers = new Map<string, { customerId: string; waiting: boolean }>();
  for (const { householdId, customerId, waiting } of (await clearsToCheck(tx, gymId, disconnected)).sort((a, b) => Number(a.waiting) - Number(b.waiting)))
    if (!customers.has(householdId)) customers.set(householdId, { customerId, waiting });
  if (customers.size === 0) return [];
  const ids = [...customers.keys()];
  const homes = new Map((await tx.select({ id: households.id, name: households.name }).from(households)
    .where(and(eq(households.gymId, gymId), inArray(households.id, ids)))).map(home => [home.id, home.name]));
  const people = await tx.select({ id: members.id, householdId: members.householdId }).from(members)
    .where(and(eq(members.gymId, gymId), inArray(members.householdId, ids), isNull(members.anonymizedAt)))
    .orderBy(asc(members.createdAt), asc(members.id));
  return ids.map(id => ({ ...customers.get(id)!, household: { id, name: homes.get(id) ?? '',
    memberId: people.find(person => person.householdId === id)?.id ?? null } }));
}

/** The clears whose resets ran out, in ID order after `afterId`: the weekly retry resets their failed jobs. */
export function abandonedClears(tx: Transaction, gymId: string, limit: number, afterId?: string) {
  return tx.select({ id: clears.id, erasureId: clears.erasureId, abandonedAt: clears.abandonedAt }).from(clears)
    .where(and(givenUpClear(gymId), isNotNull(clears.abandonedAt), afterId ? gt(clears.id, afterId) : undefined))
    .orderBy(asc(clears.id)).limit(limit);
}

/** Counts one reset of a daily check job or a billing email clear. */
export async function recordRetryReset(tx: Transaction, gymId: string, kind: 'customer' | 'billing_email', markerId: string) {
  if (kind === 'customer') await tx.update(markers).set({ resets: sql`${markers.resets} + 1` }).where(and(eq(markers.gymId, gymId), eq(markers.id, markerId)));
  else await tx.update(clears).set({ resets: sql`${clears.resets} + 1` }).where(and(eq(clears.gymId, gymId), eq(clears.id, markerId)));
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

/**
 * Records the billing email clear an erasure queued, under its marker's ID, with the customer it is for; committed with
 * the job and its marker audit. A stored value that isn't a Stripe customer ID is left out, so it never fails the erasure.
 * `at`, the erasure's time, is compared with a redaction's (`clearsOfRedacted`), so both come from the app's clock.
 */
export async function recordBillingEmailQueued(tx: Transaction, gymId: string, clear: { id: string; erasureId: string; householdId: string; customerId: string; at: Date }) {
  await tx.insert(clears).values({ id: clear.id, gymId, erasureId: clear.erasureId, householdId: clear.householdId, createdAt: clear.at,
    stripeCustomerId: stripeCustomerId.test(clear.customerId) ? clear.customerId : null });
}

export type BillingEmailEvent = typeof billingEmailClearedAction | typeof billingEmailNoMatchAction | typeof billingEmailSkippedAction
  | typeof billingEmailMissingAction | typeof billingEmailAbandonedAction | 'retired';

/** One event's column, set at `at` unless it already holds a time. */
function eventField(event: BillingEmailEvent, at: Date) {
  const first = (column: typeof clears.clearedAt) => sql`coalesce(${column}, ${at.toISOString()}::timestamptz)`;
  switch (event) {
    case billingEmailClearedAction: return { values: { clearedAt: at }, set: { clearedAt: first(clears.clearedAt) } };
    case billingEmailNoMatchAction: return { values: { noMatchAt: at }, set: { noMatchAt: first(clears.noMatchAt) } };
    case billingEmailSkippedAction: return { values: { skippedAt: at }, set: { skippedAt: first(clears.skippedAt) } };
    case billingEmailMissingAction: return { values: { missingAt: at }, set: { missingAt: first(clears.missingAt) } };
    case billingEmailAbandonedAction: return { values: { abandonedAt: at }, set: { abandonedAt: first(clears.abandonedAt) } };
    case 'retired': return { values: { retiredAt: at }, set: { retiredAt: first(clears.retiredAt) } };
  }
}

/**
 * Records, once, an event of one erasure's billing email clear: an outcome, its abandonment or a retired method. A
 * clear with no row (none is expected) gets one, so its outcome still counts.
 */
export async function recordBillingEmailEvent(tx: Transaction, gymId: string, clear: { erasureId: string; householdId: string }, event: BillingEmailEvent, at: Date) {
  const field = eventField(event, at);
  await tx.insert(clears).values({ id: uuidv7(), gymId, erasureId: clear.erasureId, householdId: clear.householdId, ...field.values })
    .onConflictDoUpdate({ target: [clears.gymId, clears.erasureId], set: field.set });
}

/** The outcomes (cleared, no match, skipped) already recorded on the household for one erasure, and whether it retired a method. */
export async function billingEmailOutcomes(tx: Transaction, gymId: string, householdId: string, erasureId: string): Promise<{ recorded: ReadonlySet<string>; retired: boolean }> {
  const [row] = await tx.select().from(clears).where(and(eq(clears.gymId, gymId), eq(clears.erasureId, erasureId), eq(clears.householdId, householdId)));
  const recorded = new Set<string>();
  if (row?.clearedAt) recorded.add(billingEmailClearedAction);
  if (row?.noMatchAt) recorded.add(billingEmailNoMatchAction);
  if (row?.skippedAt) recorded.add(billingEmailSkippedAction);
  return { recorded, retired: row?.retiredAt != null };
}

/**
 * The gym's billing email clears that may still need a reset: no cleared, skipped or missing-job outcome, and not
 * abandoned. In ID order, after `afterId`.
 */
export function billingEmailErasuresToRetry(tx: Transaction, gymId: string, limit: number, afterId?: string) {
  return tx.select({ id: clears.id, erasureId: clears.erasureId, householdId: clears.householdId, resets: clears.resets }).from(clears)
    .where(and(eq(clears.gymId, gymId), afterId ? gt(clears.id, afterId) : undefined, isNull(clears.clearedAt), isNull(clears.skippedAt),
      isNull(clears.missingAt), isNull(clears.abandonedAt)))
    .orderBy(asc(clears.id)).limit(limit);
}

/**
 * The gym's daily check jobs whose customer redaction may still need a reset: the erasure isn't redacted and the job
 * hasn't ended (a linked skip, a missing job or an abandonment). A gym-wide linked skip ends every job recorded before
 * it, whether or not a household still links the customer: once none does, `erasuresToRedact` queues the erasure again
 * under the newest such skip's ID, and a reset beside it would redact the customer twice. In ID order, after `afterId`,
 * each with its job's key.
 */
export function customerRedactionsToRetry(tx: Transaction, gymId: string, limit: number, afterId?: string) {
  return tx.select({ id: markers.id, erasureId: markers.erasureId, householdId: erasures.householdId, customerId: erasures.stripeCustomerId,
    key: markers.jobKey, resets: markers.resets }).from(markers)
    .innerJoin(erasures, and(eq(erasures.gymId, markers.gymId), eq(erasures.id, markers.erasureId)))
    .where(and(eq(markers.gymId, gymId), afterId ? gt(markers.id, afterId) : undefined, isNull(markers.endedAt), isNull(erasures.redactedAt)))
    .orderBy(asc(markers.id)).limit(limit);
}

/**
 * Called inside forGym: the oldest erasures whose customer still needs a redaction queued, at most `limit`. An erasure
 * is handled once a redaction of its customer succeeded after it, or while the check has a job for it that nothing
 * released (a linked skip, or the retry of one given up). A customer a household of the gym links today is left out: the
 * gym reused it. Once none does, an erasure whose every job was released is due again, and `released` names the newest
 * release, which the check puts in the new job's key (`redact-earlier:<erasure>:<release>`) since the first job's key
 * stays taken. The selection and the limit run in the database, so a page holds only erasures still due (the caller
 * reads on past one it leaves waiting for an unfinished job). `afterId`: the last erasure an earlier page read; this
 * page starts after it, in the same order.
 */
export function erasuresToRedact(tx: Transaction, gymId: string, limit: number, afterId?: string) {
  const handled = tx.select({ id: markers.id }).from(markers)
    .where(and(eq(markers.gymId, gymId), eq(markers.erasureId, erasures.id), isNull(markers.releasedBy)));
  const linked = tx.select({ id: households.id }).from(households).where(eq(households.stripeCustomerId, erasures.stripeCustomerId));
  // Drizzle leaves a select list's columns unqualified, so this one names its tables itself.
  const released = sql<string | null>`(select released.released_by::text from erasure_redaction_jobs released where released.gym_id = ${gymId}
    and released.erasure_id = erasure_customer_redactions.id and released.released_by is not null order by released.released_by desc limit 1)`;
  return tx.select({ id: erasures.id, householdId: erasures.householdId, customerId: erasures.stripeCustomerId, released }).from(erasures)
    .where(and(eq(erasures.gymId, gymId), isNotNull(erasures.stripeCustomerId), isNull(erasures.redactedAt), notExists(handled), notExists(linked),
      afterErasure(gymId, afterId)))
    .orderBy(asc(erasures.createdAt), asc(erasures.id)).limit(limit);
}

/** The page cursor of erasures read oldest first: those after the erasure `afterId`, or every one without it. */
function afterErasure(gymId: string, afterId?: string) {
  // Compared in SQL, since `created_at` holds microseconds.
  return afterId ? sql`(${erasures.createdAt}, ${erasures.id}) > (select last_row.created_at, last_row.id
    from erasure_customer_redactions last_row where last_row.gym_id = ${gymId} and last_row.id = ${afterId})` : undefined;
}

/**
 * The job keys of every redaction job for these customers the gym may hold, each with its customer: each daily check
 * job's for an erasure of the customer, and each erasure's own (`redact:<erasure>`, queued by `eraseMember`). A redacted
 * erasure counts while it keeps the ID.
 */
export async function customerRedactionKeys(tx: Transaction, gymId: string, customerIds: readonly string[]): Promise<Map<string, string>> {
  if (customerIds.length === 0) return new Map();
  const rows = await tx.select({ id: erasures.id, customerId: erasures.stripeCustomerId, key: markers.jobKey }).from(erasures)
    .leftJoin(markers, and(eq(markers.gymId, erasures.gymId), eq(markers.erasureId, erasures.id)))
    .where(and(eq(erasures.gymId, gymId), inArray(erasures.stripeCustomerId, [...customerIds])));
  return new Map(rows.flatMap(row => [`redact:${row.id}`, ...row.key ? [row.key] : []].map(key => [key, row.customerId!] as const)));
}

/** The keys of the daily check's jobs for this customer that the reset sweep still reads and has reset fewer than `maxResets` times. */
export async function resettableRedactionKeys(tx: Transaction, gymId: string, customerId: string, maxResets: number): Promise<string[]> {
  const rows = await tx.select({ key: markers.jobKey }).from(markers)
    .innerJoin(erasures, and(eq(erasures.gymId, markers.gymId), eq(erasures.id, markers.erasureId)))
    .where(and(eq(markers.gymId, gymId), eq(erasures.stripeCustomerId, customerId), isNull(erasures.redactedAt), isNull(markers.endedAt),
      lt(markers.resets, maxResets)));
  return rows.map(row => row.key);
}

/** Whether nothing is owed for this erased customer any more: a job's redaction succeeded, or staff confirmed it, for every erasure of it. */
export async function customerSettled(tx: Transaction, gymId: string, customerId: string): Promise<boolean> {
  const rows = await tx.select({ redactedAt: erasures.redactedAt }).from(erasures)
    .where(and(eq(erasures.gymId, gymId), eq(erasures.stripeCustomerId, customerId)));
  return rows.length > 0 && rows.every(row => row.redactedAt !== null);
}

/** Whether a redaction of the erasure's customer succeeded at or after the erasure. */
export async function redactedSinceErasure(tx: Transaction, gymId: string, erasureId: string): Promise<boolean> {
  const [row] = await tx.select({ redactedAt: erasures.redactedAt }).from(erasures).where(and(eq(erasures.gymId, gymId), eq(erasures.id, erasureId)));
  return row?.redactedAt != null;
}

/**
 * Redacted erasures that still keep their customer ID, oldest first, at most `limit`, after the erasure `afterId`. Each
 * comes with the keys of its redaction jobs (`keys`) and of the card detaches of its household's revoked methods
 * (`detachKeys`): a detach queued before the erasure finds its customer through the ID (`erasedCustomerOf`).
 * `undetachedKeys` are those of the methods with no finished detach recorded. Once the household's link moved on
 * (`link_ended_at`) no detach reads the ID, so both are empty.
 */
export async function redactedCustomers(tx: Transaction, gymId: string, limit: number, afterId?: string) {
  const rows = await tx.select({ id: erasures.id, householdId: erasures.householdId, linkEndedAt: erasures.linkEndedAt }).from(erasures)
    .where(and(eq(erasures.gymId, gymId), isNotNull(erasures.redactedAt), isNotNull(erasures.stripeCustomerId), afterErasure(gymId, afterId)))
    .orderBy(asc(erasures.createdAt), asc(erasures.id)).limit(limit);
  if (rows.length === 0) return [];
  const keys = await tx.select({ erasureId: markers.erasureId, key: markers.jobKey }).from(markers)
    .where(and(eq(markers.gymId, gymId), inArray(markers.erasureId, rows.map(row => row.id))));
  const linked = rows.filter(row => row.linkEndedAt === null).map(row => row.householdId);
  const revoked = linked.length === 0 ? [] : await tx.select({ id: paymentMethods.id, householdId: paymentMethods.householdId }).from(paymentMethods)
    .where(and(eq(paymentMethods.gymId, gymId), inArray(paymentMethods.householdId, linked), isNotNull(paymentMethods.revokedAt)));
  const detached = new Set(revoked.length === 0 ? [] : (await tx.select({ id: auditEvents.targetId }).from(auditEvents)
    .where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, cardDetachedAction), eq(auditEvents.targetType, 'payment_method'),
      inArray(auditEvents.targetId, revoked.map(method => method.id))))).map(audit => audit.id));
  return rows.map(row => {
    const methods = row.linkEndedAt === null ? revoked.filter(method => method.householdId === row.householdId) : [];
    return { id: row.id,
      keys: [`redact:${row.id}`, ...keys.filter(key => key.erasureId === row.id).map(key => key.key)],
      detachKeys: methods.map(method => `detach:${method.id}`),
      undetachedKeys: methods.filter(method => !detached.has(method.id)).map(method => `detach:${method.id}`) };
  });
}

const redactedAmong = (gymId: string, erasureIds: readonly string[]) =>
  and(eq(erasures.gymId, gymId), inArray(erasures.id, [...erasureIds]), isNotNull(erasures.redactedAt), isNotNull(erasures.stripeCustomerId));
/**
 * The billing email clears a redaction of these erasures covered: queued for the same customer by the time it was redacted.
 * One queued later is for details a household that reused the customer wrote after the redaction, so it stays. So does one
 * whose household has the customer now.
 */
const clearsOfRedacted = (tx: Transaction, gymId: string, erasureIds: readonly string[]) => and(eq(clears.gymId, gymId),
  exists(tx.select({ id: erasures.id }).from(erasures).where(and(redactedAmong(gymId, erasureIds),
    eq(erasures.stripeCustomerId, clears.stripeCustomerId), gte(erasures.redactedAt, clears.createdAt)))),
  notExists(tx.select({ id: households.id }).from(households).where(and(eq(households.gymId, gymId), eq(households.id, clears.householdId),
    eq(households.stripeCustomerId, clears.stripeCustomerId)))));

/**
 * The clears `dropRedactedCustomers` drops the customer ID of that nothing has settled. The caller settles them first: the
 * redaction removed what they would have, and one left open with no customer would count for the household's next one.
 */
export async function openClearsOfRedacted(tx: Transaction, gymId: string, erasureIds: readonly string[]) {
  if (erasureIds.length === 0) return [];
  return tx.select({ erasureId: clears.erasureId, householdId: clears.householdId, customerId: clears.stripeCustomerId }).from(clears)
    .where(and(openClear(gymId), clearsOfRedacted(tx, gymId, erasureIds))).orderBy(asc(clears.id));
}

/** Drops the customer ID of redacted erasures, and of the billing email clears their redactions covered. */
export async function dropRedactedCustomers(tx: Transaction, gymId: string, erasureIds: readonly string[]) {
  if (erasureIds.length === 0) return;
  await tx.update(clears).set({ stripeCustomerId: null }).where(clearsOfRedacted(tx, gymId, erasureIds));
  await tx.update(erasures).set({ stripeCustomerId: null }).where(redactedAmong(gymId, erasureIds));
}
