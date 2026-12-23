// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, count, eq, gt, inArray, isNotNull, isNull, lte } from 'drizzle-orm';
import { billingTransitionEffects as effects, classCreditEntries, classPackSales, forGym, invoiceDisputeRecords, invoiceLineItems, invoices, paymentAttempts, payments, privateLessonPackSales, refunds,
  type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { stripeTestPaymentReference, type ExhaustedEffect } from '@plaingym/shared/contracts';
import { localDate } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../../core/clock.js';
import { logError } from '../../../core/log.js';
import { conflict, notFound, type MutationContext } from '../../../core/interfaces/common.js';
import type { InvoiceTransitions } from '../../../core/interfaces/invoice-transitions.js';
import type { MembershipLifecycle } from '../../../core/interfaces/membership-lifecycle.js';
import type { GymSettings, GymSettingsAccessor } from '../../../core/interfaces/gym-settings.js';
import type { Jobs, JobContext, JobRecovery } from '../../../infra/jobs/index.js';
import { withJobTransaction } from '../../../infra/jobs/index.js';
import type { Payments, Refund } from '../../../infra/payments/index.js';
import type { TransitionNotifications } from './notifications.js';
import { retryAt } from '../runner/eligibility.js';
import { overAsking } from '../collection.js';
import { createPackCredits } from '../packs/credits.js';
import { paidPack } from '../packs/lost-payment.js';
import { returnedLessons, soldInvoiceId } from '../sale-invoices.js';
import { refusedPayment, reviewDisputes, reviewEnd, reviewState } from '../refused-checkout.js';
import { isTerminalDispute } from '../dispute-records.js';
import type { PromotionNoticeOptions } from '../../bookings/bookings.js';
import { createPrivatePackCredits, reinstatePrivateCredits } from '../../privates/packs.credits.js';
import { pastRefundWindow, sameRefund, settleLapsed } from './lapsed-refunds.js';
import { acknowledgeFailedJob, effectJob, listOpenExhaustions, listUnpublished, markCompleted, markDismissed, markPublished, readEffect,
  recordExhausted, recordReset, recordStaffRetry } from './effect-rows.js';
import { abandonedAttempt, audit, lockInvoice, snapshot, systemContext as system, terminal, type TransitionEffect } from './store.js';

export { effectJob };
/** How far back the publisher looks. A publish normally follows its commit at once, or within the hour. */
export const publishWindowDays = 30;
export const effectRecoveryDelayMs = 15 * 60_000, effectRecoveryLimit = 5;
/** Queue attempts for one effect job, whether published or enqueued again by a staff Retry. */
const effectMaxAttempts = 12;
/** Staff actions stay audited as history of who did what; only the audit catch-up reads these records back. */
export const effectStaffRetried = 'billing.transition.effect.staff_retried';
export const effectDismissed = 'billing.transition.effect.dismissed';
/** An open exhaustion: recovery gave up, and no completion, dismissal or staff retry has closed it since. */
const exhaustedOpen = () => and(isNotNull(effects.exhaustedAt), isNull(effects.completedAt), isNull(effects.dismissedAt));
/** The Health tile's count: the open exhaustions alone, so the tile stays in error even if the list can't load. */
export async function countExhaustedEffects(gymId: string, scope: typeof forGym = forGym): Promise<number> {
  return scope(gymId, async tx => (await tx.select({ count: count() }).from(effects)
    .where(and(eq(effects.gymId, gymId), exhaustedOpen())))[0]?.count ?? 0);
}
/** Independent of queue retention: Health reads the effect rows, including arbitrarily old effects. */
export async function listExhaustedEffects(gymId: string, scope: typeof forGym = forGym): Promise<ExhaustedEffect[]> {
  return scope(gymId, async tx => {
    const exhausted = await listOpenExhaustions(tx, gymId);
    if (!exhausted.length) return [];
    const work = new Map(exhausted.map(row => [row.id, row.work as TransitionEffect]));
    const bills = await tx.select().from(invoices).where(inArray(invoices.id, [...work.values()].map(row => row.invoiceId)));
    const byInvoice = new Map(bills.map(row => [row.id, row]));
    const paymentIds = [...work.values()].flatMap(row => row.kind === 'refund_duplicate' && row.paymentId ? [row.paymentId] : []);
    const paid = paymentIds.length ? await tx.select().from(payments).where(inArray(payments.id, paymentIds)) : [];
    return exhausted.map(row => {
      const effect = work.get(row.id) ?? notFound(), bill = byInvoice.get(effect.invoiceId) ?? notFound();
      const payment = paid.find(payment => payment.id === effect.paymentId && payment.invoiceId === bill.id);
      if (effect.kind === 'refund_duplicate' && !payment) notFound();
      return { effectId: row.id, invoiceId: bill.id, number: bill.number, kind: effect.kind,
        refund: effect.kind === 'refund_duplicate' && payment ? { amountCents: payment.amountCents, currency: payment.currency } : null,
        exhaustedAt: row.exhaustedAt!.toISOString() };
    });
  });
}
export interface TransitionEffectOptions extends PromotionNoticeOptions {
  scope?: typeof forGym;
  clock?: Clock;
  jobs: Jobs;
  /** The runtime's queue recovery capability; the hourly sweep resets the original exhausted jobs. */
  recovery?: JobRecovery;
  settings: GymSettingsAccessor;
  transitions: InvoiceTransitions;
  memberships: MembershipLifecycle;
  payments(gymId: string): Promise<Payments>;
  notifications: TransitionNotifications;
  /** Charge runner must recheck unpaid state and expire/reconcile Checkout before charging. */
  retry(invoiceId: string, context: JobContext): Promise<void>;
  /** Runs after a paid or zero-settled invoice's memberships are activated, however it was paid. It may run again
   * until the effect completes, so it must be idempotent; throwing retries the effect job. */
  afterInvoicePaid?(gymId: string, invoiceId: string): Promise<void>;
  /** Completes the signed link of a Checkout debit the owner recorded, as its own Stripe event would. Runs last and, like
   * `afterInvoicePaid`, may run again; it reads Stripe, so never inside a transaction. */
  completeLink?(gymId: string, linkId: string, paymentIntentId: string): Promise<void>;
}
export function createTransitionEffects(options: TransitionEffectOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const credits = createPackCredits({ scope, clock, settings: options.settings, promotionNotices: options.promotionNotices });
  const privatePacks = createPrivatePackCredits({ scope, clock, settings: options.settings });
  /** The effect's invoice locked, then the effect's state read under that lock (every writer takes it). */
  async function lockedEffect(tx: Transaction, effectId: string) {
    const work = ((await readEffect(tx, effectId)) ?? notFound()).work as TransitionEffect;
    // A failed refund can put back credits of the pack its invoice paid for. When the invoice only collects that sale's lost
    // payment again, the sale's own invoice is locked too, and first, as everywhere (`lockSaleInvoices`).
    const [named] = await tx.select({ id: invoices.id, collectsInvoiceId: invoices.collectsInvoiceId }).from(invoices).where(eq(invoices.id, work.invoiceId));
    const soldId = named ? soldInvoiceId(named) : work.invoiceId;
    const original = work.notice === 'refund_failed' && soldId !== work.invoiceId ? await lockInvoice(tx, soldId) : undefined;
    const invoice = await lockInvoice(tx, work.invoiceId);
    const row = (await readEffect(tx, effectId)) ?? notFound();
    const completed = row.completedAt !== null, dismissed = row.dismissedAt !== null;
    return { work, invoice, soldId, sold: original ?? invoice, completed, dismissed, resets: row.recoveryResets, staffRetried: row.staffRetriedAt !== null,
      // A completed or dismissed effect has no open exhaustion, whatever its column still holds.
      exhaustedAt: completed || dismissed ? null : row.exhaustedAt };
  }
  async function retryEffect(context: MutationContext, effectId: string) {
    const recovery = options.recovery;
    if (!recovery) conflict('Effect recovery is unavailable');
    const gym = await options.settings.get(context.gymId);
    return withJobTransaction(scope, context.gymId, async transaction => {
      const { tx } = transaction, state = await lockedEffect(tx, effectId);
      if (state.completed || state.dismissed) conflict('Effect is completed or dismissed');
      if (!state.exhaustedAt) {
        if (state.staffRetried) return { changed: false };
        conflict('Effect has not exhausted recovery');
      }
      const [failed] = await recovery.failedJobs(effectJob, [effectId], { gymId: context.gymId }, transaction);
      if (!failed || !await recovery.retryFailed(failed.jobId, { gymId: context.gymId, runAt: clock.now() }, transaction))
        await options.jobs.enqueue(effectJob, { effectId }, { gymId: context.gymId, timezone: gym.timezone,
        idempotencyKey: effectId, runAt: clock.now(), maxAttempts: effectMaxAttempts }, transaction);
      await recordStaffRetry(tx, effectId, clock.now());
      // History only: the exhaustion this retry closed and the automatic resets it had used.
      await audit(tx, context, clock, effectStaffRetried, 'invoice_effect', effectId, { invoiceId: state.work.invoiceId,
        kind: state.work.kind, exhaustedAt: state.exhaustedAt.toISOString(), resets: state.resets });
      return { changed: true };
    });
  }
  async function dismissEffect(context: MutationContext, effectId: string) {
    return withJobTransaction(scope, context.gymId, async transaction => {
      const { tx } = transaction, state = await lockedEffect(tx, effectId);
      if (state.completed || state.dismissed || !state.exhaustedAt) conflict('Effect is no longer exhausted');
      await acknowledgeFailedJob(options.recovery, transaction, effectId, clock.now());
      await markDismissed(tx, effectId, clock.now());
      await audit(tx, context, clock, effectDismissed, 'invoice_effect', effectId,
        { invoiceId: state.work.invoiceId, kind: state.work.kind, reason: 'handled_by_hand' });
      return { changed: true };
    });
  }
  async function settleZeroInvoices(gymId: string, settings?: GymSettings) {
    const gym = settings ?? await options.settings.get(gymId);
    const rows = await scope(gymId, tx => tx.select({ id: invoices.id }).from(invoices).where(and(
      eq(invoices.kind, 'one_off'), eq(invoices.amountCents, 0), inArray(invoices.status, ['open', 'past_due']),
      lte(invoices.dueOn, localDate(clock.now(), gym.timezone)), isNull(invoices.checkoutSessionId),
      // A held invoice waits for staff, as it does in the charge runner.
      eq(invoices.needsReview, false)))
      .orderBy(asc(invoices.dueOn), asc(invoices.id)).limit(100));
    // One invoice that can't settle (voided meanwhile, say) doesn't hold up the rest; the job still fails after them.
    let failure: unknown;
    for (const row of rows) {
      try { await options.transitions.settleZero(system(gymId), { invoiceId: row.id }); }
      catch (error) { failure ??= error; }
    }
    if (failure !== undefined) throw failure;
    return rows.length;
  }
  async function publish(gymId: string, settings?: GymSettings) {
    const gym = settings ?? await options.settings.get(gymId);
    // Effects are published right after their transition commits, or by the hourly sweep, which looks back a bounded
    // window on the unpublished rows' (gym, time) index.
    const since = new Date(clock.now().getTime() - publishWindowDays * 86_400_000);
    const rows = await scope(gymId, tx => listUnpublished(tx, gymId, since));
    for (const row of rows) {
      const work = row.work as TransitionEffect;
      const canceled = work.kind === 'retry' && (await scope(gymId, tx => tx.select({ stoppedAt: invoices.retriesStoppedAt })
        .from(invoices).where(eq(invoices.id, work.invoiceId))))[0]?.stoppedAt;
      // A retry runs on its day counted from the transition.
      const runAt = work.kind !== 'retry' ? clock.now() : work.runAt ? new Date(work.runAt)
        : retryAt(localDate(row.createdAt, gym.timezone), work.retryDay!, gym.timezone);
      // The effect ID is the job's idempotency key: publishing again after a lost acknowledgement enqueues nothing new.
      if (!canceled) await options.jobs.enqueue(effectJob, { effectId: row.id },
        { gymId, timezone: gym.timezone, runAt, idempotencyKey: row.id, maxAttempts: effectMaxAttempts });
      await scope(gymId, async tx => {
        await lockInvoice(tx, work.invoiceId);
        await markPublished(tx, row.id, clock.now());
      });
    }
    return rows.length;
  }
  async function recoverFailed(gymId: string) {
    const recovery = options.recovery;
    let recovered = 0, exhausted = 0;
    if (!recovery) return { recovered, exhausted };
    let cursor: string | undefined;
    for (;;) {
      // Published, unfinished effects of any age without an open exhaustion, by ID on their partial index.
      const rows = await scope(gymId, tx => tx.select({ id: effects.id, resets: effects.recoveryResets })
        .from(effects).where(and(eq(effects.gymId, gymId), cursor ? gt(effects.id, cursor) : undefined,
          isNotNull(effects.publishedAt), isNull(effects.completedAt), isNull(effects.dismissedAt), isNull(effects.exhaustedAt)))
        .orderBy(asc(effects.id)).limit(100));
      if (!rows.length) break;
      const resets = new Map(rows.map(row => [row.id, row.resets]));
      for (const job of await recovery.failedJobs(effectJob, rows.map(row => row.id), { gymId })) {
        const effectId = job.idempotencyKey;
        try {
          // A spent budget can be exhausted immediately. Check it without locking the invoice while backoff is active;
          // the transaction below rereads the count under the lock.
          if (clock.now().getTime() - job.failedAt.getTime() < effectRecoveryDelayMs
            && (resets.get(effectId) ?? 0) < effectRecoveryLimit) continue;
          const outcome = await withJobTransaction(scope, gymId, async transaction => {
            const { tx } = transaction, state = await lockedEffect(tx, effectId);
            if (state.completed || state.dismissed || state.exhaustedAt) return 'none';
            const [current] = await recovery.failedJobs(effectJob, [effectId], { gymId }, transaction);
            if (!current) return 'none';
            const now = clock.now();
            if (state.resets >= effectRecoveryLimit) return await recordExhausted(tx, effectId, now) ? 'exhausted' : 'none';
            const delayMs = effectRecoveryDelayMs * 2 ** state.resets;
            if (now.getTime() - current.failedAt.getTime() < delayMs) return 'none';
            if (!await recovery.retryFailed(current.jobId, { gymId, runAt: now }, transaction)) return 'none';
            await recordReset(tx, effectId);
            return 'recovered';
          });
          if (outcome === 'exhausted') exhausted++;
          if (outcome === 'recovered') recovered++;
        } catch (error) {
          logError('billing.transition.effect.recovery_failed', { gymId, effectId, jobId: job.jobId }, error);
        }
      }
      cursor = rows.at(-1)!.id;
    }
    return { recovered, exhausted };
  }
  async function run(effectId: string, context: JobContext) {
    const { gymId } = context;
    const loaded = await scope(gymId, async tx => {
      const { work, invoice, soldId, sold, completed, dismissed } = await lockedEffect(tx, effectId);
      if (completed || dismissed) return null;
      const payment = work.paymentId ? (await tx.select().from(payments).where(eq(payments.id, work.paymentId)))[0] : undefined;
      if (payment && payment.invoiceId !== invoice.id) notFound();
      const refund = (work.notice === 'refund_failed' || work.notice === 'refund_canceled' || work.notice === 'refund_released'
        || work.notice === 'refund_missing' || work.notice === 'refund_found' || work.notice === 'refund_found_failed'
        || work.notice === 'refund_arrived') && work.refundId
        ? (await tx.select().from(refunds).where(eq(refunds.id, work.refundId)))[0] : undefined;
      if (refund && refund.paymentId !== payment?.id) notFound();
      const missingRefundFound = work.notice === 'refund_missing' && refund?.missingFoundAt;
      // Read under the invoice lock, so a failure recorded before this point always retires the found notice.
      const foundRefundFailed = work.notice === 'refund_found' && refund?.missingFoundFailedAt;
      const refunded = work.notice === 'duplicate_released' && payment
        ? await tx.select({ amountCents: refunds.amountCents }).from(refunds).where(and(eq(refunds.paymentId, payment.id), eq(refunds.status, 'succeeded'))) : [];
      // A refund that failed after it was reported successful gets its own wording.
      const reversed = Boolean(refund?.reversedAt);
      const attempt = work.attemptId ? (await tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, work.attemptId)))[0] : undefined;
      // An attempt abandoned before the card was charged never replaces the failure a member must hear about.
      const latestAttempt = (await tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, invoice.id))
        .orderBy(asc(paymentAttempts.attemptNumber))).filter(row => !abandonedAttempt(row)).at(-1);
      const lines = work.kind === 'activate_memberships' ? await tx.select({ membershipId: invoiceLineItems.membershipId })
        .from(invoiceLineItems).where(and(eq(invoiceLineItems.invoiceId, invoice.id), eq(invoiceLineItems.kind, 'membership'))) : [];
      // A class pack sale's credits: those not granted (an erased member), or those a full refund took back before it failed.
      const [sale] = work.kind === 'activate_memberships' || work.notice === 'credits_not_granted' || work.notice === 'refund_failed'
        ? await tx.select().from(classPackSales).where(eq(classPackSales.invoiceId, sold.id)) : [];
      const reversedCredits = sale && work.notice === 'refund_failed'
        ? (await tx.select({ credits: classCreditEntries.credits }).from(classCreditEntries).where(and(
          eq(classCreditEntries.saleId, sale.id), eq(classCreditEntries.kind, 'reverse')))).reduce((total, row) => total - row.credits, 0) : 0;
      // A private lesson pack's standing reversal is put back here, under the invoice lock, unless the reversal sweep did
      // first. The notice names its credits only when this refund is the one that was reversed (it succeeded first) and,
      // once they are back, the one they were put back for: another failed refund's notice names none.
      const reinstated = work.notice === 'refund_failed' ? await reinstatePrivateCredits(tx, gymId, clock, sold, refund?.id) : undefined;
      const privateCredits = reinstated && reversed ? reinstated : undefined;
      const [privateSale] = work.notice === 'private_credits_not_granted'
        ? await tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.invoiceId, invoice.id)) : [];
      const refusedCheckout = (work.notice === 'checkout_refused' || work.notice === 'checkout_disputed') && work.paymentIntentId ? await refusedPayment(tx, work.paymentIntentId) : undefined;
      const [lost] = work.notice === 'dispute_lost' && work.disputeId ? await tx.select({ reversedCents: invoiceDisputeRecords.reversedAmountCents })
        .from(invoiceDisputeRecords).where(and(eq(invoiceDisputeRecords.invoiceId, invoice.id), eq(invoiceDisputeRecords.disputeId, work.disputeId))) : [];
      // A refund reported since took the place of the whole reversal, or a switch to live made this a test payment: nothing
      // is missing. Completed under the invoice lock, so a reversal that a failed refund brings back queues its own notice.
      if (lost && (!lost.reversedCents || payment?.reference === stripeTestPaymentReference)) {
        await markCompleted(tx, effectId, clock.now());
        return null;
      }
      // The invoices collecting this sale's money again that still ask too much, read as the notice goes out: a refund that
      // failed, a voided invoice or a switch to live since can leave nothing to tell.
      const [original] = work.notice === 'collection_too_high' ? await tx.select().from(invoices).where(eq(invoices.id, soldId)) : [];
      const asking = original && payment?.reference !== stripeTestPaymentReference ? await overAsking(tx, original) : [];
      if (original && !asking.length) {
        await markCompleted(tx, effectId, clock.now());
        return null;
      }
      // The pack the lost payment was for, also when it was one that collected an earlier loss again.
      const pack = lost ? await paidPack(tx, soldId, clock.now()) : undefined;
      const lessonCancelled = !!lost && (await returnedLessons(tx, soldId)).length > 0;
      const retryStopped = work.kind === 'retry' && invoice.retriesStoppedAt;
      return { lost, pack, lessonCancelled, soldId, original, asking, work, invoice, payment, refund, refunded, reversed, attempt, latestAttempt,
        lines, sale, reversedCredits, retryStopped, missingRefundFound, foundRefundFailed, privateCredits, privateSale, refusedCheckout };
    });
    if (!loaded) return;
    const { work, invoice, payment, refund, refunded, reversed, attempt, latestAttempt, lines, sale, reversedCredits, privateCredits } = loaded;
    const data = { gymId, generation: effectId, invoice: snapshot(invoice), ...(payment ? { payment } : {}) };
    if (work.kind === 'receipt') await options.notifications.receipt(data);
    else if (work.kind === 'activate_memberships') {
      for (const membershipId of new Set(lines.map(line => line.membershipId).filter((id): id is string => id !== null))) {
        const membership = await options.memberships.get(gymId, membershipId);
        if (membership.householdId !== invoice.householdId) throw new Error('Membership household mismatch');
        // Never resume a frozen membership or revive a cancellation because an old invoice was paid.
        if (membership.status === 'pending' || membership.status === 'trial')
          await options.memberships.activate(system(gymId), { membershipId, revision: membership.revision });
      }
      if (sale) await credits.grant(gymId, invoice.id);
      await options.afterInvoicePaid?.(gymId, invoice.id);
      if (work.linkId && payment?.paymentIntentId) await options.completeLink?.(gymId, work.linkId, payment.paymentIntentId);
    } else if (work.kind === 'reverse_credits') {
      await credits.reverse(gymId, invoice.id, work.collectedAgain);
    } else if (work.kind === 'dunning') {
      const bankFailure = work.bankCode || work.checkoutBankFailure;
      // Only an assignment invoice can be a past-due one-off: a bank failure made it past due.
      if ((invoice.kind === 'cycle' || invoice.status === 'past_due' || bankFailure || work.staffCharge || work.assignmentCharge)
        && ['open', 'past_due'].includes(invoice.status)
        && (bankFailure && !work.attemptId || attempt?.id === latestAttempt?.id))
        await options.notifications.dunning({ ...data, actionRequired: attempt?.status === 'requires_action',
          ...(work.bankCode ? { bankCode: work.bankCode } : {}) });
    } else if (work.kind === 'retry') {
      if (!loaded.retryStopped && (invoice.kind === 'cycle' || invoice.status === 'past_due') && !terminal(invoice)
        && invoice.status !== 'processing' && (await options.settings.get(gymId)).billingEnabled)
        await options.retry(invoice.id, context);
    } else if (work.kind === 'staff_notice') {
      if (work.notice === 'duplicate_released') {
        if (!payment) throw new Error('Released duplicate refund notice has no payment');
        // Only succeeded refunds count; a pending one may still fail or be canceled.
        const unrefundedCents = refunded.reduce((left, row) => left - row.amountCents, payment.amountCents);
        if (unrefundedCents > 0) await options.notifications.staffNotice({ ...data, reason: 'duplicate_released', unrefundedCents });
      } else if (work.notice === 'paid_by_hand') {
        if (!payment) throw new Error('Notice of a payment recorded by hand has no payment');
        await options.notifications.staffNotice({ ...data, reason: 'paid_by_hand' });
      } else if (work.notice === 'credits_not_granted') {
        if (!sale) throw new Error('Credits notice has no class pack sale');
        await options.notifications.staffNotice({ ...data, reason: 'credits_not_granted', credits: sale.credits });
      } else if (work.notice === 'private_credits_not_granted') {
        if (!loaded.privateSale) throw new Error('Credits notice has no private lesson pack sale');
        await options.notifications.staffNotice({ ...data, reason: 'private_credits_not_granted', credits: loaded.privateSale.lessons });
      } else if (work.notice === 'checkout_refused') {
        if (!loaded.refusedCheckout) throw new Error('Refused Checkout notice has no review');
        // Settled, or ended by a later report, before this notice went out: nothing is left to ask staff.
        if (reviewState(loaded.refusedCheckout) === 'open')
          await options.notifications.staffNotice({ ...data, reason: 'checkout_refused', checkout: loaded.refusedCheckout });
      } else if (work.notice === 'checkout_disputed') {
        const review = loaded.refusedCheckout;
        if (!review) throw new Error('Disputed Checkout notice has no review');
        // A dispute that is over needs no answer, and one staff have since put on the invoice has the owner's own alert. A
        // notice that names none is about the review's first dispute.
        const dispute = reviewDisputes(review).find(({ id }) => id === (work.disputeId ?? review.disputeId));
        if ((reviewState(review) === 'open' || review.resolvedCode === reviewEnd.released) && !isTerminalDispute(dispute?.status ?? null))
          await options.notifications.staffNotice({ ...data, reason: 'checkout_disputed', checkout: review });
      } else if (work.notice === 'dispute_lost') {
        if (!loaded.lost?.reversedCents || !work.disputeId) throw new Error('Lost dispute notice has no dispute');
        await options.notifications.staffNotice({ ...data, reason: 'dispute_lost', disputeId: work.disputeId, reversedCents: loaded.lost.reversedCents,
          ...(loaded.pack ? { pack: loaded.pack } : {}), ...(loaded.lessonCancelled ? { lessonCancelled: true as const } : {}) });
      } else if (work.notice === 'collection_too_high') {
        if (!loaded.original) throw new Error('Collection notice has no invoice');
        await options.notifications.staffNotice({ ...data, invoice: snapshot(loaded.original), reason: 'collection_too_high', asking: loaded.asking });
      } else if (work.notice === 'refund_canceled') {
        if (!refund) throw new Error('Canceled refund notice has no refund');
        await options.notifications.staffNotice({ ...data, reason: 'refund_canceled', refund });
      } else if (work.notice === 'refund_released') {
        if (!refund) throw new Error('Released refund notice has no refund');
        await options.notifications.staffNotice({ ...data, reason: 'refund_released', refund });
      } else if (work.notice === 'refund_arrived') {
        if (!refund) throw new Error('Late refund notice has no refund');
        // A later processor failure has its own notice; don't send an obsolete success correction after it.
        if (refund.status === 'succeeded') await options.notifications.staffNotice({ ...data, reason: 'refund_arrived', refund });
      } else if (work.notice === 'refund_missing') {
        if (!refund) throw new Error('Missing refund notice has no refund');
        if (!loaded.missingRefundFound) await options.notifications.staffNotice({ ...data, reason: 'refund_missing', refund });
      } else if (work.notice === 'refund_found') {
        if (!refund) throw new Error('Found refund notice has no refund');
        // Stripe has since reported the refund failed: its follow-up replaces this obsolete correction.
        if (!loaded.foundRefundFailed) await options.notifications.staffNotice({ ...data, reason: 'refund_found', refund });
      } else if (work.notice === 'refund_found_failed') {
        if (!refund) throw new Error('Failed found refund notice has no refund');
        await options.notifications.staffNotice({ ...data, reason: 'refund_found_failed', refund });
      } else if (work.notice !== 'refund_failed') await options.notifications.staffNotice(data);
      else if (refund) {
        // A full refund that succeeded before a private lesson pack's grant ran left no credits to take back; with the
        // invoice paid again, the pack is granted now (once).
        await privatePacks.grant(gymId, loaded.soldId);
        await options.notifications.staffNotice({ ...data, reason: 'refund_failed', refund, reversed,
          ...(reversedCredits > 0 ? { reversedCredits } : {}), ...(privateCredits ? { privateCredits } : {}) });
      } else throw new Error('Failed refund notice has no refund');
    }
    else if (work.kind === 'refund_duplicate') {
      if (!payment || !work.refundId || !payment.paymentIntentId) throw new Error('Duplicate payment has no processor identity');
      const reservation = await scope(gymId, async tx => (await tx.select().from(refunds).where(eq(refunds.id, work.refundId!)))[0] ?? notFound());
      // A failed or canceled refund is final (the transition that recorded a failure or a release queued its staff
      // notice), so this work is done.
      if (reservation.status === 'pending') {
        const provider = await options.payments(gymId);
        let refund: Refund | undefined;
        if (reservation.processorId) {
          const found = await provider.readPaymentObject({ kind: 'refund', id: reservation.processorId });
          if (found.status !== 'found' || found.value.kind !== 'refund') throw new Error('Refund cannot be reconciled');
          refund = found.value.object;
        } else {
          // A lost response must be reconciled before another refund request, including after process restart. A tagged
          // reservation takes only the refund that names it; any other is external, which the webhook records. An
          // untagged one, from before the marker, can only match by its payment.
          const lapsed = () => reservation.taggedAt !== null && pastRefundWindow(reservation, clock);
          const settle = () => settleLapsed({ scope, clock, transitions: options.transitions }, system(gymId), async () => provider, payment, [reservation]);
          if (lapsed()) await settle();
          else {
            const tag = reservation.taggedAt ? { reservationId: reservation.id } : {};
            const matches = new Map<string, Refund>();
            if (reservation.taggedAt) {
              for (const refund of await provider.listRefunds(payment.paymentIntentId))
                if (refund.reservationId === reservation.id) matches.set(refund.id, refund);
            } else {
              let cursor: string | undefined;
              do {
                const page = await provider.listChangesSince(reservation.createdAt, cursor ? { cursor } : {});
                for (const change of page.changes) if (change.kind === 'refund'
                  && [payment.chargeId, payment.paymentIntentId].includes(change.object.chargeId)) matches.set(change.object.id, change.object);
                cursor = page.nextCursor ?? undefined;
              } while (cursor !== undefined);
            }
            if (matches.size > 1) throw new Error('Ambiguous duplicate refund; staff resolution required');
            refund = [...matches.values()][0];
            // The window may have passed while Stripe was read: a tagged reservation is then settled like any lapsed one.
            if (!refund && lapsed()) await settle();
            else if (!refund) {
              if (pastRefundWindow(reservation, clock))
                throw new Error('Refund idempotency window elapsed; reconciliation required');
              refund = await provider.refund({ chargeId: payment.paymentIntentId, amount: payment.amountCents,
                idempotencyKey: `invoice:${invoice.id}:duplicate:${payment.id}`, ...tag });
            }
          }
        }
        if (refund) {
          if (!sameRefund(refund, payment, payment, gymId)) throw new Error('Refund identity or money mismatch');
          await options.transitions.refund(system(gymId), { invoiceId: invoice.id, paymentId: payment.id,
            refundId: reservation.id, processorId: refund.id, amountCents: refund.amount,
            currency: payment.currency, status: refund.status });
        }
      }
    }
    await scope(gymId, async tx => {
      await lockInvoice(tx, invoice.id);
      await markCompleted(tx, effectId, clock.now());
    });
  }
  const settings = (gymId: string) => options.settings.get(gymId);
  return { publish, run, settleZeroInvoices, recoverFailed, settings, retryEffect, dismissEffect,
    exhaustedEffects: (gymId: string) => listExhaustedEffects(gymId, scope) };
}
export type TransitionEffects = ReturnType<typeof createTransitionEffects>;
