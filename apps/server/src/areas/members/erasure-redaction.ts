// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import { classCreditEntries, forGym, households, paymentMethods, privateCreditEntries, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { z } from 'zod';
import { withJobTransaction, type JobRecovery, type Jobs } from '../../infra/jobs/index.js';
import type { Uploads } from '../../infra/storage/index.js';
import { billingEmailKeyId, matchesBillingEmail, type ClearCustomerEmail, type ClearedCustomerEmail } from '../../infra/payments/index.js';
import { detachJob } from '../billing/payments.mutations.js';
import { stripeDisconnected } from '../settings/stripe-disconnected.js';
import { logError, logInfo } from '../../core/log.js';
import { abandonedClears, billingEmailAbandonedAction, billingEmailClearedAction, billingEmailErasuresToRetry, billingEmailMissingAction, billingEmailNoMatchAction,
  billingEmailOutcomes, billingEmailQueuedAction, billingEmailResetAction, billingEmailRetriedAction, billingEmailSkippedAction, customerConfirmedAction, customerRedactedAction,
  customerRedactionAbandonedAction, customerRedactionKeys, customerRedactionResetAction, customerRedactionRetriedAction, customerRedactionSkippedAction,
  clearsToCheck, customerRedactionsToRetry, customerSettled, dropRedactedCustomers, erasuresToRedact, givenUpRedactions, lockBillingEmailErasure,
  openClearsOfRedacted, recordBillingEmailEvent,
  recordCustomerRedacted, recordLinkedSkip, recordRedactionEnded, recordRedactionQueued, recordRetryReset, redactedCustomers, redactedSinceErasure,
  redactionMarkerFor, redactionQueuedAction, releaseGivenUpRedaction, remainingMemberAddresses, resettableRedactionKeys, unredactedCustomers } from './erasure-redaction.query.js';

/**
 * With `eraseRemovalReasons`, the only updates of either credit ledger: erase free text while preserving the append-only
 * credit history.
 */
export async function eraseCreditReasons(tx: Transaction, memberId: string) {
  await tx.update(classCreditEntries).set({ reason: '' })
    .where(and(eq(classCreditEntries.memberId, memberId), eq(classCreditEntries.kind, 'adjust')));
  await eraseRemovalReasons(tx, [memberId]);
}

/** Blanks the reasons on these members' removed private lesson credits; one already blank isn't written again. */
export async function eraseRemovalReasons(tx: Transaction, memberIds: readonly string[]) {
  await tx.update(privateCreditEntries).set({ reason: '' }).where(and(inArray(privateCreditEntries.memberId, memberIds),
    eq(privateCreditEntries.kind, 'remove'), ne(privateCreditEntries.reason, '')));
}

/** Queues the provider redaction of the customer an erased household had. */
export const redactCustomerJob = 'members.erasure.redact_customer';
/** Clears the erased member's email, and the contact name and phone the erasure cleared, while the household keeps its customer and cards. */
export const clearBillingEmailJob = 'members.erasure.clear_billing_email';
const contactDigest = z.string().regex(/^k1:[a-f0-9]{64}$/);
const billingEmailPayload = z.object({ householdId: z.uuid(), customerId: z.string().regex(/^cus_[A-Za-z0-9_]+$/),
  erasureId: z.uuid().optional(), emailDigest: z.string().regex(/^(?:k1:)?[a-f0-9]{64}$/).optional(), // Absent when only the name or phone goes.
  nameDigest: contactDigest.optional(), phoneDigests: z.array(contactDigest).optional(), country: z.string().optional(),
  keyId: z.string().regex(/^[a-f0-9]{16}$/).optional(), // The key the digest was made with; older jobs carry none.
  addressReplaced: z.boolean().optional(), // The erased address wasn't the billing email at the erasure.
  erasedOwnAddress: z.boolean().optional(), // A replaced address that is the erased person's own; older jobs don't say.
  paymentMethodIds: z.array(z.string().regex(/^(?:pm|card|ba|src)_[A-Za-z0-9_]+$/)).optional(),
  paymentMethodId: z.string().regex(/^(?:pm|card|ba|src)_[A-Za-z0-9_]+$/).optional() }); // Imported cards and already queued jobs keep legacy IDs.
export type ClearBillingEmail = (gymId: string, customerId: string, options: ClearCustomerEmail) => Promise<ClearedCustomerEmail>;

/** The outcomes (cleared, no match, skipped) already recorded on the household for one erasure. */
async function erasureOutcomes(tx: Transaction, gymId: string, householdId: string, erasureId: string): Promise<ReadonlySet<string>> {
  return (await billingEmailOutcomes(tx, gymId, householdId, erasureId)).recorded;
}

const retiredReason = 'notice_email_erased';

/**
 * Recheck the local customer link before calling out; a reassigned customer is left alone. A method the clear leaves
 * holding the placeholder email (the processor won't leave it blank) has no notice address for the household's debits:
 * its local row is revoked, audited and queued for a plain detach, so no new charge attempt selects it (a charge the
 * runner already released for confirmation can still confirm once). When the clear reports a method it couldn't write,
 * the retirements still commit, no outcome audit is written, and the call throws so the job retries. With an erasure ID,
 * a run after the erasure's cleared or skipped outcome is recorded writes nothing, and each outcome is recorded once:
 * the skip and the provider result both take the erasure's lock and reread its outcomes before writing, and a skip is
 * written only while the erasure has no outcome. A revocation names the erasure, so a retry that finds nothing left to
 * clear after the retired account was detached still records the erasure as cleared.
 */
export async function clearErasedBillingEmail(payload: unknown, gymId: string, clear: ClearBillingEmail,
  config: { secret: string; clock: Clock; timezone: string; jobs?: Pick<Jobs, 'enqueue'> | undefined; scope?: typeof forGym }): Promise<void> {
  const { customerId, erasureId, keyId, addressReplaced, erasedOwnAddress, ...options } = billingEmailPayload.parse(payload);
  if ([options.emailDigest, options.nameDigest, ...options.phoneDigests ?? []].some(digest => digest?.startsWith('k1:')) && !config.secret) throw new Error('Billing email erasure is not configured');
  const jobs = config.jobs;
  if (!jobs) throw new Error('Billing email erasure is not configured');
  const scope = config.scope ?? forGym;
  // A replay of an erasure whose outcome is already recorded (its job ran again after committing) changes nothing.
  const settled = (recorded: ReadonlySet<string>) => recorded.has(billingEmailClearedAction) || recorded.has(billingEmailSkippedAction);
  if (erasureId && settled(await scope(gymId, tx => erasureOutcomes(tx, gymId, options.householdId, erasureId)))) {
    logInfo('members.erasure.billing_email_replayed', { gymId, householdId: options.householdId });
    return;
  }
  const linked = await scope(gymId, tx => tx.select({ id: households.id }).from(households).where(eq(households.stripeCustomerId, customerId)));
  if (linked.length !== 1 || linked[0]!.id !== options.householdId) {
    logInfo('members.erasure.billing_email_skipped_linked', { gymId, householdId: options.householdId });
    await scope(gymId, async tx => {
      // An overlapping attempt of the same erasure may have recorded an outcome since the check above: under the
      // erasure's lock, the skip is written only while the erasure has none. A legacy payload records one per run.
      if (erasureId) {
        await lockBillingEmailErasure(tx, gymId, erasureId);
        if ((await erasureOutcomes(tx, gymId, options.householdId, erasureId)).size > 0) return;
      }
      const now = config.clock.now();
      await writeAudit(tx, { gymId, actorKind: 'system', action: billingEmailSkippedAction,
        targetType: 'household', targetId: options.householdId, after: { stripeCustomerId: customerId, ...(erasureId ? { erasure: erasureId } : {}) },
        occurredAt: now });
      if (erasureId) await recordBillingEmailEvent(tx, gymId, { erasureId, householdId: options.householdId }, billingEmailSkippedAction, now);
    });
    return;
  }
  // A digest made under an earlier install secret matches nothing now, so a placeholder method alone would certify an
  // erasure while another method still holds the address. Such a run calls nothing and records nothing; the job retries
  // until the earlier secret is back or the sweep abandons it.
  if (keyId !== undefined && keyId !== billingEmailKeyId(config.secret)) {
    logError('members.erasure.billing_email_key_changed', { gymId, householdId: options.householdId, ...(erasureId ? { erasureId } : {}) });
    throw new Error('Billing email erasure key changed');
  }
  // A family that joined online shares the contact's address. When the erased one wasn't the billing email, a member who
  // stays may still have it: unless it is the erased person's own, it then goes from the customer only, and the saved
  // methods keep it, so a bank account that must keep an email goes on being debited. The payload says whether it was the
  // billing email and whose it was (both may have changed since); who still has the address is judged now. An address
  // that was the billing email, or the erased person's own, goes from all.
  const keepSavedMethods = addressReplaced === true && erasedOwnAddress !== true
    && (await scope(gymId, tx => remainingMemberAddresses(tx, gymId, options.householdId)))
      .some(address => matchesBillingEmail(address, options.emailDigest, config.secret));
  const { matched, placeholderMethods, failedMethods } = await clear(gymId, customerId,
    { ...options, secret: config.secret, ...(keepSavedMethods ? { keepSavedMethods } : {}) });
  const complete = failedMethods.length === 0;
  // One transaction for the outcome: the retirements and the household's outcome audit commit or roll back together, so
  // recovery keeps retrying the erasure until both have. With a failed method no outcome audit is written, but the
  // retirements commit and the job then fails, so its retry writes only the methods still left.
  if (placeholderMethods.length > 0 || complete) await withJobTransaction(scope, gymId, async transaction => {
    const { tx } = transaction;
    // The erasure's lock first (the skip takes it too), then the household before its methods, as staff default changes
    // lock them.
    if (erasureId) await lockBillingEmailErasure(tx, gymId, erasureId);
    await tx.select({ id: households.id }).from(households).where(eq(households.id, options.householdId)).for('update');
    const outcomes = erasureId ? await billingEmailOutcomes(tx, gymId, options.householdId, erasureId) : { recorded: new Set<string>(), retired: false };
    const recorded = outcomes.recorded;
    if (settled(recorded)) return;
    // A bank account holding the placeholder email holds no erased address: when a run that wrote it rolled back (a
    // failed detach enqueue, say), its recovery finds nothing left to match, and the erasure is still cleared. So is
    // one whose retirement for this erasure committed earlier: once its detach has run, the provider no longer lists it.
    const cleared = matched || placeholderMethods.length > 0
      || (complete && erasureId !== undefined && outcomes.retired);
    const outcome = cleared ? billingEmailClearedAction : billingEmailNoMatchAction;
    if (placeholderMethods.length > 0) {
      // Only this household's unrevoked rows: a retry finds them revoked, and the detach key queues no second job.
      const rows = await tx.select({ id: paymentMethods.id }).from(paymentMethods)
        .where(and(eq(paymentMethods.householdId, options.householdId), inArray(paymentMethods.processorId, [...placeholderMethods]),
          isNull(paymentMethods.revokedAt))).orderBy(paymentMethods.id).for('update');
      for (const row of rows) {
        const now = config.clock.now();
        await tx.update(paymentMethods).set({ revokedAt: now, isDefault: false }).where(eq(paymentMethods.id, row.id));
        await writeAudit(tx, { gymId, actorKind: 'system', action: 'billing.card.revoked', targetType: 'payment_method', targetId: row.id,
          after: { reason: retiredReason, ...(erasureId ? { erasure: erasureId } : {}) }, occurredAt: now });
        if (erasureId) await recordBillingEmailEvent(tx, gymId, { erasureId, householdId: options.householdId }, 'retired', now);
        // A plain detach, like a staff removal: the method's name may be a surviving payer's.
        await jobs.enqueue(detachJob, { paymentMethodId: row.id },
          { gymId, timezone: config.timezone, idempotencyKey: `detach:${row.id}`, maxAttempts: 12 }, transaction);
      }
    }
    // An erasure records each outcome once; a legacy payload (no erasure ID) records one per run.
    if (complete && !recorded.has(outcome)) {
      const now = config.clock.now();
      await writeAudit(tx, { gymId, actorKind: 'system', action: outcome,
        targetType: 'household', targetId: options.householdId, after: { stripeCustomerId: customerId, ...(erasureId ? { erasure: erasureId } : {}) },
        occurredAt: now });
      if (erasureId) await recordBillingEmailEvent(tx, gymId, { erasureId, householdId: options.householdId }, outcome, now);
    }
  });
  if (!complete) {
    logError('members.erasure.billing_email_incomplete', { gymId, householdId: options.householdId, failed: failedMethods.length });
    throw new Error('Billing email erasure incomplete');
  }
}
/** Marks deleted the photo and signature images an erasure released; committed with the erasure, under `release:<member ID>`. */
export const releaseErasedFilesJob = 'members.erasure.release_files';
const releasePayload = z.object({ keys: z.array(z.string().min(1)).min(1) });
/**
 * The release job's work: every key must carry the job's gym prefix, and marking a key deleted again is harmless, so a retry
 * after a partial run repeats only what is left. A storage failure throws, and the queue retries it.
 */
export async function releaseErasedFiles(payload: unknown, gymId: string, uploadsFor: (gymId: string) => Promise<Pick<Uploads, 'markDeleted'>>) {
  const { keys } = releasePayload.parse(payload);
  if (keys.some(key => !key.startsWith(`${gymId}/`))) throw new Error('Erased file key outside the job gym');
  const uploads = await uploadsFor(gymId);
  for (const key of keys) await uploads.markDeleted(key);
}
/** Daily check that every erased household's provider customer has a redaction queued (see `queueEarlierRedactions`). */
export const redactEarlierJob = 'members.erasure.redact_earlier';
export { billingEmailClearedAction, billingEmailQueuedAction, customerRedactedAction, redactionQueuedAction };
export { endErasedCustomerLinks, erasedCustomerOf, recordBillingEmailQueued, recordErasedCustomer } from './erasure-redaction.query.js';
/** Each run queues at most this many customer redactions, and resets at most this many exhausted email clears and as many exhausted customer redactions. */
export const redactEarlierBatch = 200;
/** Each run reads at most this many redacted erasures that still keep their customer ID. */
export const redactedReadLimit = 1_000;
/** At most four extra sets of queue attempts, after exponentially increasing delays from the final failure. */
export const billingEmailMaxResets = 4;
export const billingEmailResetDelayMs = 24 * 60 * 60_000;
/** A customer redaction or billing email clear the daily check gave up is tried again this long after, as long as Health shows it. */
export const givenUpRetryDelayMs = 7 * 24 * 60 * 60_000;

/**
 * Redaction of erased households' provider customers that erasure's own job missed: customers erased before the
 * redaction covered every personal field (or before it existed), and an erasure whose own job ran out of attempts before
 * one succeeded. Reads the gym's erasures that cleared a Stripe customer (`erasure_customer_redactions`, written with
 * each erasure, which keeps the customer ID until its redaction) and queues one redaction job per erasure under a stable
 * key (`redact-earlier:<erasure ID>`), each recorded with a marker (`erasure_redaction_jobs`, beside a
 * `members.erasure.redaction_queued` audit) naming the erasure, so a rerun queues nothing new even after the job queue has
 * pruned its finished rows, and a customer erased, reused and erased again is queued again for the second erasure. An
 * erasure whose customer was redacted after it (recorded by `guardRedaction`) needs none. Each job commits with its
 * marker, so neither exists without the other. A customer that a household of the gym links today is skipped (and not
 * marked): the gym has since reused it, and redacting it would erase a live customer (`guardRedaction` checks again when
 * the job runs). The selection and the batch limit run in SQL (`erasuresToRedact`). Also resets, through JobRecovery with
 * a durable cap and backoff, exhausted billing email clears and exhausted `redact-earlier:<erasure>` customer
 * redactions. A marker whose customer was redacted after it needs none, nor does one whose customer a redaction skipped
 * as linked after it (on the marker, or for the customer gym-wide), or whose job the queue no longer holds (the marker
 * ends as `missing_job`): neither can settle. Once no household links the customer, an erasure whose marker a linked
 * skip released is queued again with a new marker and key (`redact-earlier:<erasure>:<skip audit ID>`, in the marker's
 * `after.key`), since its first job keeps its key. An erasure is queued, the first time or again, only while no
 * redaction job for its customer (a marker's, or an erasure's own `redact:<erasure>`) is still pending or running
 * (`unfinishedJobs`), and only while no redaction of its customer was recorded at or after it; otherwise a later run
 * queues it once that job has finished without redacting. An erasure left waiting keeps no place in the batch: the run
 * reads on past it, and asks for a page's waiting jobs all at once. Either skip settles its markers for the reset sweep for good, so their exhausted jobs are left and
 * only the new job redacts the customer. Each is reset, while no other redaction job for its customer is pending or
 * running, after 1, 2, 4 and 8 days from its final failure, at most four times, then audited and logged (identifiers
 * only) as abandoned and never selected again. A customer redaction out of resets isn't abandoned while another job for
 * its customer is pending or running, or failed with resets left: the run logs that (info, identifiers only), and a later run decides again.
 * Health shows a customer whose redaction was given up (abandoned, or its job gone) until one succeeds
 * (`unredactedCustomers`), and a week after each is given up its erasure is queued again with a new marker and key, so
 * what staff fix at the provider settles it (`retryGivenUp`). A billing email clear given up shows there too, and its own
 * failed job is reset a week after each final failure (`retryGivenUpClears`). First,
 * drops the customer ID of redacted erasures once no redaction or card detach job that needs it waits or runs, and no
 * failed detach can still be retried (`dropRedactedIds`). Returns
 * the number of customer redactions queued plus email clears and customer redactions reset (each capped at `batch`).
 */
export async function queueEarlierRedactions(options: { gymId: string; timezone: string; jobs: Pick<Jobs, 'enqueue'> & Partial<JobRecovery>; clock: Clock; scope?: typeof forGym; batch?: number }): Promise<number> {
  const { gymId, timezone, jobs, clock, scope = forGym, batch = redactEarlierBatch } = options;
  await dropRedactedIds(options);
  await retryGivenUp({ gymId, clock, scope, batch });
  /** Those of these customers with a redaction job that still waits or runs (a marker's, or an erasure's own). */
  const customersWaiting = async (customerIds: readonly string[]) => {
    if (!jobs.unfinishedJobs || customerIds.length === 0) return new Set<string>();
    const keys = await scope(gymId, tx => customerRedactionKeys(tx, gymId, customerIds));
    return new Set((await jobs.unfinishedJobs(redactCustomerJob, [...keys.keys()], { gymId })).map(key => keys.get(key)!));
  };
  let queued = 0, afterId: string | undefined;
  // An erasure left waiting keeps no place in the batch: read on past it until `batch` are queued or none are left.
  for (;;) {
    const pending = await scope(gymId, tx => erasuresToRedact(tx, gymId, batch, afterId));
    // Asked once for the whole page, so a page of waiting erasures costs no more than one.
    const waiting = await customersWaiting([...new Set(pending.map(erasure => erasure.customerId!))]);
    for (const { id, householdId, customerId: kept, released } of pending) {
      if (queued >= batch) break;
      const customerId = kept!; // The query reads only erasures that keep their customer ID.
      // An erasure queued again after its marker's linked skip stopped holding takes a key of its own, named in its marker.
      const key = released ? `redact-earlier:${id}:${released}` : `redact-earlier:${id}`;
      // An erasure waits while a redaction job for its customer still waits or runs: that job may redact the customer.
      if (waiting.has(customerId)) continue;
      // The job and its marker commit together, so the job can't run (and record its redaction or skip) before the marker exists.
      const added = await withJobTransaction(scope, gymId, async transaction => {
        // Read after the job check: a job that redacted the customer and then finished recorded the redaction first.
        if (await redactedSinceErasure(transaction.tx, gymId, id)) return 0;
        const marker = await writeAudit(transaction.tx, { gymId, actorKind: 'system', action: redactionQueuedAction, targetType: 'household',
          targetId: householdId, after: { stripeCustomerId: customerId, erasure: id, ...released ? { key } : {} }, occurredAt: clock.now() });
        await recordRedactionQueued(transaction.tx, gymId, { id: marker.id, erasureId: id, key });
        // The payload names the erasure its key does and this job's marker, so a linked skip settles that marker only.
        await jobs.enqueue(redactCustomerJob, { customerId, erasure: id, marker: marker.id }, { gymId, timezone, idempotencyKey: key, maxAttempts: 12 }, transaction);
        return 1;
      });
      queued += added;
      // The page's next erasure of this customer waits for the job just queued.
      if (added && jobs.unfinishedJobs) waiting.add(customerId);
    }
    if (pending.length < batch || queued >= batch) break;
    afterId = pending.at(-1)!.id;
  }
  if (!jobs.failedJobs || !jobs.retryFailed) return queued;
  const recovery = { gymId, jobs: { failedJobs: jobs.failedJobs.bind(jobs), retryFailed: jobs.retryFailed.bind(jobs) }, clock, scope, batch };
  const emails = await resetExhausted(recovery, {
    job: clearBillingEmailJob, keyPrefix: 'clear-billing-email:', resetAction: billingEmailResetAction, abandonedAction: billingEmailAbandonedAction,
    page: afterId => scope(gymId, tx => billingEmailErasuresToRetry(tx, gymId, batch, afterId)),
    async beforeReset(markers) {
      if (!jobs.existingJobs) return;
      const existing = new Set(await jobs.existingJobs(clearBillingEmailJob, [...markers.keys()], { gymId }));
      for (const [key, marker] of markers) if (!existing.has(key)) await scope(gymId, async tx => {
        const now = clock.now();
        await writeAudit(tx, { gymId, actorKind: 'system', action: billingEmailMissingAction, targetType: 'household', targetId: marker.householdId,
          after: { erasure: marker.erasureId }, occurredAt: now });
        await recordBillingEmailEvent(tx, gymId, marker, billingEmailMissingAction, now);
      });
    },
    reset: (tx, marker) => recordRetryReset(tx, gymId, 'billing_email', marker.id),
    abandoned: (tx, marker, at) => recordBillingEmailEvent(tx, gymId, marker, billingEmailAbandonedAction, at),
  }) + await retryGivenUpClears(recovery);
  const customers = await resetExhausted(recovery, {
    job: redactCustomerJob, keyPrefix: 'redact-earlier:', resetAction: customerRedactionResetAction, abandonedAction: customerRedactionAbandonedAction,
    page: afterId => scope(gymId, tx => customerRedactionsToRetry(tx, gymId, batch, afterId)),
    // A marker whose job the queue no longer holds (retention pruned it) can never be reset: record it, so no later run reads it.
    async beforeReset(markers) {
      if (!jobs.existingJobs) return;
      const existing = new Set(await jobs.existingJobs(redactCustomerJob, [...markers.keys()], { gymId }));
      for (const [key, marker] of markers) if (!existing.has(key)) await scope(gymId, async tx => {
        const now = clock.now();
        await writeAudit(tx, { gymId, actorKind: 'system', action: customerRedactionSkippedAction, targetType: 'audit_event', targetId: marker.id,
          after: { erasure: marker.erasureId, reason: 'missing_job' }, occurredAt: now });
        await recordRedactionEnded(tx, gymId, marker.id, 'missing_job', now);
      });
    },
    reset: (tx, marker) => recordRetryReset(tx, gymId, 'customer', marker.id),
    abandoned: (tx, marker, at) => recordRedactionEnded(tx, gymId, marker.id, 'abandoned', at),
    // Another redaction job for the customer still waits or runs (one this run queued, a marker's or an erasure's own): a
    // reset beside it would redact the customer twice, and it may yet redact a customer whose marker is out of resets.
    hold: {
      abandonEvent: 'members.erasure.customer_redaction_abandon_deferred',
      async applies(marker) {
        return marker.customerId != null && (await customersWaiting([marker.customerId])).size > 0;
      },
      // Another job for the customer failed but has resets left, so this run or a later one resets it. It holds back only
      // an abandonment: were it to hold back a reset too, two such jobs would wait for each other.
      async abandonment(marker) {
        if (!marker.customerId) return false;
        const keys = await scope(gymId, tx => resettableRedactionKeys(tx, gymId, marker.customerId!, billingEmailMaxResets));
        return (await recovery.jobs.failedJobs(redactCustomerJob, keys, { gymId })).length > 0;
      },
    },
  });
  return queued + emails + customers;
}

/**
 * Releases each redaction given up at least `givenUpRetryDelayMs` ago, so the run queues its erasure again as it does one a
 * linked skip released: never while a household links the customer or another redaction job for it waits or runs.
 */
async function retryGivenUp(options: { gymId: string; clock: Clock; scope: typeof forGym; batch: number }) {
  const { gymId, clock, scope, batch } = options, now = clock.now();
  await scope(gymId, async tx => {
    for (const marker of await givenUpRedactions(tx, gymId, new Date(now.getTime() - givenUpRetryDelayMs), batch)) {
      const retry = await writeAudit(tx, { gymId, actorKind: 'system', action: customerRedactionRetriedAction, targetType: 'audit_event',
        targetId: marker.id, after: { erasure: marker.erasureId }, occurredAt: now });
      await releaseGivenUpRedaction(tx, gymId, marker.id, retry.id);
    }
  });
}

/**
 * Resets the failed job of each billing email clear given up, once it was given up, and last failed, at least
 * `givenUpRetryDelayMs` ago: only that job holds the erased address's digest, so a clear whose job is gone can't be tried again and waits for staff.
 * The clear stays given up, on Health, until a run settles it. Returns the resets, at most `batch`.
 */
async function retryGivenUpClears(options: { gymId: string; jobs: Pick<JobRecovery, 'failedJobs' | 'retryFailed'>; clock: Clock; scope: typeof forGym; batch: number }) {
  const { gymId, jobs, clock, scope, batch } = options, now = clock.now();
  let retried = 0, afterId: string | undefined;
  for (;;) {
    const page = await scope(gymId, tx => abandonedClears(tx, gymId, batch, afterId));
    const clears = new Map(page.map(clear => [`clear-billing-email:${clear.erasureId}`, clear]));
    for (const job of await jobs.failedJobs(clearBillingEmailJob, [...clears.keys()], { gymId })) {
      if (retried >= batch) return retried;
      const clear = clears.get(job.idempotencyKey)!;
      // From giving it up the first time, and from each retry's own final failure after that.
      if (now.getTime() - Math.max(job.failedAt.getTime(), clear.abandonedAt!.getTime()) < givenUpRetryDelayMs) continue;
      retried += await withJobTransaction(scope, gymId, async transaction => {
        if (!await jobs.retryFailed(job.jobId, { gymId, runAt: now }, transaction)) return 0;
        await writeAudit(transaction.tx, { gymId, actorKind: 'system', action: billingEmailRetriedAction, targetType: 'audit_event',
          targetId: clear.id, after: { erasure: clear.erasureId, jobId: job.jobId }, occurredAt: now });
        return 1;
      });
    }
    if (page.length < batch) return retried;
    afterId = page.at(-1)!.id;
  }
}

/**
 * Staff cleaned a customer Health's Erased customers in Stripe tile lists by hand, so nothing is owed for it any more and
 * no later check tries it again: an erased household's customer deleted at Stripe counts as redacted, and a household's
 * customer whose old details staff removed counts as cleared. While Stripe is disconnected that includes the ones whose
 * job waits for a key: the job then ends without calling Stripe. Settles only a customer the tile lists for this gym;
 * anything else is not found.
 */
export async function confirmErasedCustomer(actor: { gymId: string; userId: string }, customerId: string,
  options: { clock: Clock; scope?: typeof forGym }): Promise<void> {
  const { gymId, userId } = actor;
  await (options.scope ?? forGym)(gymId, async tx => {
    const now = options.clock.now();
    const record = (targetType: string, targetId: string, erasure?: string) => writeAudit(tx, { gymId, actorKind: 'user', actorUserId: userId,
      action: customerConfirmedAction, targetType, targetId, after: { stripeCustomerId: customerId, ...(erasure ? { erasure } : {}) }, occurredAt: now });
    const disconnected = await stripeDisconnected(tx, gymId);
    if ((await unredactedCustomers(tx, gymId, disconnected)).some(customer => customer.customerId === customerId)) {
      await recordCustomerRedacted(tx, gymId, customerId, now);
      await record('gym', gymId);
      return;
    }
    let settled = 0;
    for (const clear of (await clearsToCheck(tx, gymId, disconnected)).filter(clear => clear.customerId === customerId)) {
      // As a run of the clear's job: its lock, then its outcomes again, so one settled meanwhile keeps its own.
      await lockBillingEmailErasure(tx, gymId, clear.erasureId);
      if ((await billingEmailOutcomes(tx, gymId, clear.householdId, clear.erasureId)).recorded.size > 0) continue;
      await recordBillingEmailEvent(tx, gymId, clear, billingEmailClearedAction, now);
      await record('household', clear.householdId, clear.erasureId);
      settled++;
    }
    if (!settled) throw new AppError('not_found', 'Resource not found');
  });
}

/**
 * Drops the customer ID of each redacted erasure once no redaction job for it and no card detach of its household's
 * revoked methods waits or runs: until then the customer's keys still name its redaction jobs, so no other job for the
 * customer is queued or reset beside them, and a detach queued before the erasure finds its customer through the ID. A
 * redaction that failed for good holds nothing. A detach that did holds the ID while the queue keeps the job (90 days)
 * and no finished detach of its card is recorded: staff can still retry the removal, and the retry needs the ID. Reads the
 * oldest first, `batch` a page and at most `redactedReadLimit` a run, past those it keeps. The billing email clears queued
 * for the same customers before their redaction lose the ID too; one still open is settled as skipped, as its own run would.
 */
async function dropRedactedIds(options: { gymId: string; jobs: Partial<Pick<JobRecovery, 'unfinishedJobs' | 'failedJobs'>>; clock: Clock; scope?: typeof forGym; batch?: number }) {
  const { gymId, jobs, clock, scope = forGym, batch = redactEarlierBatch } = options;
  const unfinished = async (name: string, keys: string[]) =>
    new Set(keys.length > 0 && jobs.unfinishedJobs ? await jobs.unfinishedJobs(name, keys, { gymId }) : []);
  let read = 0, afterId: string | undefined;
  while (read < redactedReadLimit) {
    const limit = Math.min(batch, redactedReadLimit - read);
    const page = await scope(gymId, tx => redactedCustomers(tx, gymId, limit, afterId));
    const redactions = await unfinished(redactCustomerJob, page.flatMap(erasure => erasure.keys));
    const detaches = await unfinished(detachJob, page.flatMap(erasure => erasure.detachKeys));
    // Read after the jobs that wait or run, so one that fails for good between the two reads still counts.
    const undetached = page.flatMap(erasure => erasure.undetachedKeys);
    const failed = new Set(undetached.length > 0 && jobs.failedJobs
      ? (await jobs.failedJobs(detachJob, undetached, { gymId })).map(job => job.idempotencyKey) : []);
    // Asked again after the failed ones: staff can retry a failed removal between the two reads, which puts it in neither.
    const retried = await unfinished(detachJob, undetached);
    const done = page.filter(erasure => !erasure.keys.some(key => redactions.has(key)) && !erasure.detachKeys.some(key => detaches.has(key))
      && !erasure.undetachedKeys.some(key => failed.has(key) || retried.has(key)));
    if (done.length > 0) await scope(gymId, async tx => {
      const ids = done.map(erasure => erasure.id), now = clock.now();
      for (const clear of await openClearsOfRedacted(tx, gymId, ids)) {
        // As the clear's own skip: its lock, then its outcomes again, so one settled meanwhile keeps its own.
        await lockBillingEmailErasure(tx, gymId, clear.erasureId);
        if ((await erasureOutcomes(tx, gymId, clear.householdId, clear.erasureId)).size > 0) continue;
        await writeAudit(tx, { gymId, actorKind: 'system', action: billingEmailSkippedAction, targetType: 'household', targetId: clear.householdId,
          after: { stripeCustomerId: clear.customerId, erasure: clear.erasureId }, occurredAt: now });
        await recordBillingEmailEvent(tx, gymId, clear, billingEmailSkippedAction, now);
      }
      await dropRedactedCustomers(tx, gymId, ids);
    });
    if (page.length < limit) return;
    read += page.length;
    afterId = page.at(-1)!.id;
  }
}

/**
 * `key`: the marker's job key, for a customer redaction; a billing email clear's is the kind's prefix and the erasure.
 * `customerId`: the marker's customer, for a customer redaction. `resets`: the resets recorded so far.
 */
interface RetryMarker { id: string; erasureId: string; householdId: string; key?: string; customerId?: string | null; resets: number }
/**
 * Pages through one kind of recovery marker (by marker ID) and resets its exhausted job once the backoff from the final
 * failure has passed; after `billingEmailMaxResets` resets, the next exhausted failure is audited and logged as abandoned
 * unless `hold` applies. A marker `hold.applies` to is neither reset nor abandoned in this run, and one
 * `hold.abandonment` is true for isn't abandoned; one held back from abandonment is logged as `hold.abandonEvent` (info). Audits target the marker and carry identifiers only. Returns the
 * resets, at most `batch`.
 */
async function resetExhausted(options: { gymId: string; jobs: Pick<JobRecovery, 'failedJobs' | 'retryFailed'>; clock: Clock; scope: typeof forGym; batch: number },
  kind: { job: string; keyPrefix: string; resetAction: string; abandonedAction: string; page(afterId?: string): Promise<RetryMarker[]>;
    beforeReset?(markers: ReadonlyMap<string, RetryMarker>): Promise<void>;
    reset(tx: Transaction, marker: RetryMarker): Promise<void>; abandoned(tx: Transaction, marker: RetryMarker, at: Date): Promise<void>;
    hold?: { abandonEvent: string; applies(marker: RetryMarker): Promise<boolean>; abandonment(marker: RetryMarker): Promise<boolean> } }): Promise<number> {
  const { gymId, jobs, clock, scope, batch } = options;
  let retried = 0, afterId: string | undefined;
  for (;;) {
    const rows = await kind.page(afterId);
    const markers = new Map(rows.map(row => [row.key ?? kind.keyPrefix + row.erasureId, row]));
    await kind.beforeReset?.(markers);
    const failed = await jobs.failedJobs(kind.job, [...markers.keys()], { gymId });
    for (const job of failed) {
      const marker = markers.get(job.idempotencyKey)!;
      const resets = Math.min(marker.resets, billingEmailMaxResets);
      const now = clock.now(), delay = billingEmailResetDelayMs * 2 ** resets;
      if (resets >= billingEmailMaxResets) {
        const identifiers = { gymId, householdId: marker.householdId, erasureId: marker.erasureId, jobId: job.jobId };
        // Asked before anything is recorded: a held marker stays selected, and a later run decides again.
        if (kind.hold && (await kind.hold.applies(marker) || await kind.hold.abandonment(marker))) {
          logInfo(kind.hold.abandonEvent, identifiers);
          continue;
        }
        await scope(gymId, async tx => {
          await writeAudit(tx, { gymId, actorKind: 'system', action: kind.abandonedAction,
            targetType: 'audit_event', targetId: marker.id, after: { erasure: marker.erasureId, jobId: job.jobId }, occurredAt: now });
          await kind.abandoned(tx, marker, now);
        });
        // The erased data may still be at the provider, and nothing retries it again: tell the operator.
        logError(kind.abandonedAction, identifiers);
        continue;
      }
      if (now.getTime() - job.failedAt.getTime() < delay) continue;
      if (await kind.hold?.applies(marker)) continue;
      if (!await jobs.retryFailed(job.jobId, { gymId, runAt: now })) continue;
      await scope(gymId, async tx => {
        await writeAudit(tx, { gymId, actorKind: 'system', action: kind.resetAction,
          targetType: 'audit_event', targetId: marker.id, after: { erasure: marker.erasureId, jobId: job.jobId, delayMs: delay }, occurredAt: now });
        await kind.reset(tx, marker);
      });
      if (++retried >= batch) break;
    }
    // Pending or deliberately skipped jobs must not hide exhausted jobs on a later page.
    if (rows.length < batch || retried >= batch) return retried;
    afterId = rows.at(-1)!.id;
  }
}

/** What runs a customer redaction: the erasure and marker a daily check job names, or `immediate`, the erasure's inline attempt. */
export interface RedactionRun { erasure?: string | undefined; marker?: string | undefined; immediate?: boolean }

/**
 * Wraps the provider's customer redaction for erasure (its inline attempt and the `members.erasure.redact_customer` job):
 * a customer that a household of the gym links when the redaction runs is skipped and logged, since the gym has reused it
 * since it was queued (an import, say, while Stripe was down and the job retried), and redacting it would erase a live
 * customer; the skip is audited (`members.erasure.customer_redaction_skipped`, `linked`, identifiers only), so the daily
 * check stops resetting what it settles: the marker of the daily check's job that skipped (`job.marker`, which its
 * payload names beside `job.erasure`, the erasure its key names; a job queued before payloads named their marker settles
 * the erasure's newest marker), or, for a redaction with no marker (the erasure's own attempt and job, or a daily check
 * job queued before its payload named the erasure), every earlier marker for the customer. A household that lets the
 * customer go without an erasure makes its redaction due again: the daily check queues again the erasure of every
 * marker either skip released and keeps the reset sweep off the markers either skip settled, so one job redacts the
 * customer. A job's redaction that succeeds is recorded and audited
 * (`members.erasure.customer_redacted`), so the daily check doesn't queue that erasure again. The erasure's inline attempt
 * (`job.immediate`) records neither: details can still reach the customer just after it (a card saved on a setup page left
 * open), so the erasure stays due until its own job has redacted once more, a minute later. A job whose customer has
 * nothing owed any more (another job redacted it, or staff confirmed it while the job waited for a Stripe key) ends without
 * calling the provider. The check and the call can't share a transaction (no network call runs in one).
 */
export function guardRedaction(redact: (gymId: string, customerId: string) => Promise<void>, options: { clock: Clock; scope?: typeof forGym }) {
  const scope = options.scope ?? forGym;
  return async (gymId: string, customerId: string, job?: RedactionRun): Promise<void> => {
    const linked = await scope(gymId, async tx => {
      const [row] = await tx.select({ id: households.id }).from(households).where(eq(households.stripeCustomerId, customerId)).limit(1);
      if (!row) return row;
      const erasure = job?.erasure, marker = erasure ? await redactionMarkerFor(tx, gymId, erasure, job?.marker) : undefined;
      // A daily check job settles only its own marker: another marker for the customer (say one whose job failed and
      // waits for a reset) stays open, so its reset redacts the customer once no household links it.
      const now = options.clock.now();
      if (erasure && marker) {
        const skip = await writeAudit(tx, { gymId, actorKind: 'system', action: customerRedactionSkippedAction, targetType: 'audit_event', targetId: marker,
          after: { erasure, reason: 'linked' }, occurredAt: now });
        await recordLinkedSkip(tx, gymId, { id: skip.id, at: now, markerId: marker });
      } else {
        // Otherwise settles every marker for this customer recorded before the read: a reset of its job would only skip
        // again. Recorded in the read's transaction, so a marker committed after it stays unsettled.
        const skip = await writeAudit(tx, { gymId, actorKind: 'system', action: customerRedactionSkippedAction, targetType: 'gym', targetId: gymId,
          after: { stripeCustomerId: customerId, reason: 'linked' }, occurredAt: now });
        await recordLinkedSkip(tx, gymId, { id: skip.id, at: now, customerId });
      }
      return row;
    });
    if (linked) { logInfo('members.erasure.redaction_skipped_linked', { gymId, householdId: linked.id }); return; }
    if (await scope(gymId, tx => customerSettled(tx, gymId, customerId))) return;
    await redact(gymId, customerId);
    const [relinked] = await scope(gymId, tx => tx.select({ id: households.id }).from(households).where(eq(households.stripeCustomerId, customerId)).limit(1));
    if (relinked) logError('members.erasure.redaction_relinked', { gymId, householdId: relinked.id });
    if (job?.immediate) return;
    await scope(gymId, async tx => {
      const now = options.clock.now();
      await writeAudit(tx, { gymId, actorKind: 'system', action: customerRedactedAction, targetType: 'gym', targetId: gymId,
        after: { stripeCustomerId: customerId }, occurredAt: now });
      await recordCustomerRedacted(tx, gymId, customerId, now);
    });
  };
}
