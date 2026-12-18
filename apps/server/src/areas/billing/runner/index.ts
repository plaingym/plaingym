// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, exists, gte, inArray, isNull, lt, lte, ne, notExists, or } from 'drizzle-orm';
import { auditEvents, forGym, households, invoiceLineItems, invoices, memberships, paymentAttempts, paymentMethods, uuidv7, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { addDays, localDate } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../../core/clock.js';
import type { GymSettingsAccessor } from '../../../core/interfaces/gym-settings.js';
import type { BillingInvoiceTransitions } from '../transitions/index.js';
import type { JobContext, Jobs } from '../../../infra/jobs/index.js';
import { PaymentMethodUnusable, type Payments } from '../../../infra/payments/index.js';
import type { MutationContext } from '../../../core/interfaces/common.js';
import { logError, logInfo, logWarn } from '../../../core/log.js';
import { assignmentInvoices, audit, generateCycle, latestAttempt, system } from './store.js';
import { stripeSwitchSnapshot, stripeWriteCurrent, stripeWriteScope, StripeTestModeSwitched, withProviderWrites } from '../stripe-writes.js';
import { customerAdoptedAction, recordCustomerAdoption } from '../customer-adoption.js';
import { createReconciliation } from './reconciliation.js';
import type { DisputeRefundOptions } from '../disputes-refunds.js';
import { assignmentInvoiceCondition, eligibility, isAssignmentInvoice, retryAt, retryDeadlines, skipped, type ChargeMode,
  type Skipped } from './eligibility.js';
import { abandonedAttempt, createAbandoned, recorded } from '../transitions/store.js';
import { checkoutReviewReason, openCheckoutReview } from '../refused-checkout.js';
import { releaseActionNeeded, releaseCheckout } from './releases.js';
import { dismissChargeFailures, failureCause, openChargeFailures, ReconciliationRequired, reportChargeFailures,
  type ChargeFailureCause } from './failures.js';
export type { ChargeFailureCause, ChargeFailureReport } from './failures.js';
export { releaseActionNeeded, releaseCheckout } from './releases.js';

/** A retry names its callback's job, so the job and its replays recognize the attempts it reserved. */
export type ChargeOptions = { mode?: 'automatic' } | { mode: 'retry'; jobId?: string } | { mode: 'staff'; context: MutationContext };
export type ChargeResult = Skipped | { status: 'succeeded' | 'failed' | 'action_required' | 'processing' | 'pending' | 'unknown' | 'settled_zero' };
export interface CollectionError { invoiceId: string; cause: ChargeFailureCause; }
/** What an assignment issued, which its collection never holds: a new membership's invoices, or one invoice. */
export type AssignmentIssued = { membershipId: string } | { invoiceId: string };
/** The daily run's job. A stopped collection enqueues it again as its continuation. */
export const dailyRunJob = 'billing.runner.daily';
/** The previous release's report of a stopped run's other failures; a queued one becomes the run's failure report. */
export const chargeFailuresJob = 'billing.runner.charge_failures';
export const retryJob = 'billing.runner.retry';
const reserved = 'billing.runner.reserved', retryExtended = 'billing.runner.retry_extended';
/** Consecutive provider outage errors that stop the daily collection, and how long its continuation waits. */
const outageLimit = 3, continueAfterMs = 3_600_000;
/**
 * Another assignment's invoices created this recently are that assignment's collection's to charge or leave, so neither a
 * named collection nor the daily run's hold holds them, and the daily run doesn't charge one over seven days overdue; a
 * daily run holds what it leaves once they are older. As long as the runner's default `staleAfterMs`.
 */
const assignmentWindowMs = 15 * 60_000;

export interface RunnerOptions {
  scope?: typeof forGym;
  clock?: Clock;
  settings: GymSettingsAccessor;
  transitions: BillingInvoiceTransitions;
  jobs: Pick<Jobs, 'enqueue'>;
  payments(gymId: string): Promise<Payments>;
  /**
   * Whether the gym has a Stripe key saved. While it answers false, the daily run holds no overdue invoice: staff collect
   * every household's payments at the gym. Absent, or a throw, counts as a key saved.
   */
  paymentsConfigured?: (gymId: string) => Promise<boolean>;
  /** Publishes owner alerts for disputes that restore reconciliation records. */
  disputeAlerts?: DisputeRefundOptions['disputeAlerts'];
  /** Must exceed the provider's entire request/retry timeout. Default: fifteen minutes. */
  staleAfterMs?: number;
}
export function createChargeRunner(options: RunnerOptions) {
  const scope = stripeWriteScope(options.scope ?? forGym), clock = options.clock ?? defaultClock;
  const reconciliation = createReconciliation({ ...options, scope, clock });
  /** The invoice's household doesn't pay at the gym, so the run collects it. */
  const payerCollects = (tx: Transaction) => notExists(tx.select({ id: households.id }).from(households).where(and(
    eq(households.gymId, invoices.gymId), eq(households.id, invoices.householdId), eq(households.collection, 'manual'))));
  /** A resolver that throws, or none, counts as a Stripe key saved, so the run holds overdue invoices as before. */
  async function paymentsConfigured(gymId: string) {
    if (!options.paymentsConfigured) return true;
    try { return await options.paymentsConfigured(gymId); }
    catch (error) {
      logWarn('billing.runner.payments_read_failed', { gymId }, error);
      return true;
    }
  }
  /**
   * `switched` is the gym's switch snapshot (`stripeSwitchSnapshot`) as read before the provider was resolved. A switch
   * holds the gym row for its whole save, so the reservation waits for one in progress; if one committed since, the
   * provider may hold the old key, and nothing is reserved (`switched`): the caller resolves the provider again.
   */
  async function reserve(context: MutationContext, invoiceId: string, mode: ChargeMode, expiredSession: string | null,
    jobId: string | undefined, switched: string | null) {
    const { gymId } = context;
    const gym = await options.settings.get(gymId);
    return scope(gymId, async tx => {
      // Before the invoice lock: the switch locks the gym row first, then the payable invoices.
      // This catches a switch for a live-key provider, which runs outside the guard, whether it was resolved before or after it.
      if (!await stripeWriteCurrent(tx, gymId, switched)) return { status: 'switched' as const };
      const check = await eligibility(tx, gym, clock, invoiceId, mode, true);
      if (check.status === 'skipped') return check;
      const { invoice, latest, payment } = check;
      if (!payment) return skipped('not_payable'); // Zero settlement does not reserve an attempt.
      if (invoice.checkoutSessionId !== expiredSession) return skipped('checkout_changed');
      // A newer action-needed attempt must be cancelled before this reservation can proceed.
      if (latest?.status === 'requires_action') return skipped('action_required');
      const attempt = (await tx.insert(paymentAttempts).values({ id: uuidv7(), gymId, invoiceId,
        attemptNumber: (latest?.attemptNumber ?? 0) + 1, amountCents: invoice.amountCents,
        currency: invoice.currency, stripeCustomerId: payment.customerId, savedPaymentMethod: payment.methodId,
        status: 'pending', reservedMode: mode, reservedJobId: jobId ?? null, createdAt: clock.now() }).returning())[0]!;
      await audit(tx, context, clock, reserved, 'payment_attempt', attempt.id,
        { invoiceId, attemptNumber: attempt.attemptNumber, mode, ...(jobId ? { jobId } : {}) });
      return { status: 'reserved' as const, attempt, mandateId: payment.mandateId };
    });
  }
  /**
   * Rechecks eligibility under the invoice lock. Provider exceptions leave a pending attempt for reconciliation. A switch
   * from test to live that commits after the provider was resolved makes the charge start again, once, with the provider
   * resolved again (`resolvedAgain`).
   */
  async function charge(gymId: string, invoiceId: string, request: ChargeOptions = {}, resolvedAgain = false): Promise<ChargeResult> {
    const mode = request.mode ?? 'automatic';
    const context = request.mode === 'staff' ? request.context : system(gymId);
    if (context.gymId !== gymId || request.mode === 'staff' && context.actor.kind !== 'user')
      throw new Error('Staff charge requires this gym and a user actor');
    const gym = await options.settings.get(gymId);
    const { check, switched } = await scope(gymId, async tx => ({
      check: await eligibility(tx, gym, clock, invoiceId, mode), switched: await stripeSwitchSnapshot(tx, gymId) }));
    if (check.status === 'skipped') return check;
    const { invoice, latest } = check;
    if (invoice.amountCents === 0) {
      const result = await options.transitions.settleZero(context, { invoiceId });
      return result.outcome === 'applied' ? { status: 'settled_zero' } : skipped('not_payable');
    }
    const provider = await options.payments(gymId);
    try {
      return await withProviderWrites(provider, gymId, switched, collectResolved);
    } catch (error) {
      if (!(error instanceof StripeTestModeSwitched)) throw error;
      return resolvedAgain ? skipped('collection_changed') : charge(gymId, invoiceId, request, true);
    }
    async function collectResolved(): Promise<ChargeResult> {
      // A switch that committed between the reads above and resolving the provider cleared the test session or action-needed
      // intent read above, and the provider may hold the live key, which can't release them: start again, as `reserve` does.
      // Only a live-key provider reaches this after a switch, since it runs outside the guard: one resolved before a save
      // back to test, or after a switch to live.
      if ((latest?.status === 'requires_action' || invoice.checkoutSessionId)
        && await scope(gymId, tx => stripeSwitchSnapshot(tx, gymId)) !== switched)
        return resolvedAgain ? skipped('collection_changed') : charge(gymId, invoiceId, request, true);
      if (latest?.status === 'requires_action') {
        if (!latest.paymentIntentId) throw new Error('Action-needed attempt has no PaymentIntent ID');
        if (await releaseActionNeeded(gymId, latest.paymentIntentId, provider, reconciliation, context) === 'paid') return skipped('not_payable');
      }
      if (invoice.checkoutSessionId) {
        const released = await releaseCheckout(gymId, invoiceId, invoice.checkoutSessionId, provider, reconciliation, scope, context);
        if (released === 'paid') return skipped('not_payable');
        if (released === 'processing') return skipped('pending_attempt');
        if (released === 'changed') return skipped('checkout_changed');
        if (released === 'review') return skipped(checkoutReviewReason);
      }
      const reservation = await reserve(context, invoiceId, mode, null, request.mode === 'retry' ? request.jobId : undefined, switched);
      if (reservation.status === 'switched')
        return resolvedAgain ? skipped('collection_changed') : charge(gymId, invoiceId, request, true);
      if (reservation.status === 'skipped') return reservation;
      const { attempt } = reservation;
      // Closes an attempt that never got an intent, unless a reconciler resolved it first.
      const abandon = () => scope(gymId, async tx => {
        const changed = await tx.update(paymentAttempts).set({ status: 'failed', declineCode: createAbandoned, resolvedAt: clock.now() })
          .where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, 'pending'),
            isNull(paymentAttempts.paymentIntentId), isNull(paymentAttempts.resolvedAt))).returning();
        if (changed.length) await audit(tx, context, clock, 'billing.runner.create_abandoned', 'payment_attempt', attempt.id, { invoiceId });
      });
      // The invoice still collects with this household's customer and an active saved method.
      const eligible = () => scope(gymId, async tx => {
        const row = (await tx.select().from(invoices).where(eq(invoices.id, invoiceId)))[0];
        if (!row || !['open', 'past_due'].includes(row.status) || row.checkoutSessionId || row.needsReview
          || await openCheckoutReview(tx, invoiceId)) return false;
        const home = (await tx.select().from(households).where(eq(households.id, row.householdId)))[0];
        const card = (await tx.select({ id: paymentMethods.id }).from(paymentMethods).where(and(
          eq(paymentMethods.householdId, row.householdId), eq(paymentMethods.processorId, attempt.savedPaymentMethod), isNull(paymentMethods.revokedAt))))[0];
        return home?.stripeCustomerId === attempt.stripeCustomerId && !!card;
      });
      let createStarted = false;
      try {
        // Adoption is idempotent and refuses a stored customer belonging to another gym.
        const adoption = await provider.adoptCustomer(attempt.stripeCustomerId);
        if (adoption.adopted) await recordCustomerAdoption(scope, gymId, invoice.householdId, attempt.stripeCustomerId,
          tx => audit(tx, context, clock, customerAdoptedAction, 'household', invoice.householdId,
            { customerId: attempt.stripeCustomerId, invoiceId, attemptId: attempt.id, source: 'charge' }));
        if (!(await options.settings.get(gymId)).billingEnabled) return skipped('billing_disabled');
        createStarted = true;
      } finally {
        if (!createStarted) await abandon();
      }
      const key = `${invoiceId}:${attempt.attemptNumber}`;
      let intent: { id: string };
      try {
        intent = await provider.createCharge({ amount: attempt.amountCents, currency: attempt.currency.toLowerCase(),
          customerId: attempt.stripeCustomerId, paymentMethodId: attempt.savedPaymentMethod,
          ...(reservation.mandateId ? { mandateId: reservation.mandateId } : {}),
          invoiceId, attemptId: attempt.id, idempotencyKey: `${key}:create` });
      } catch (error) {
        // The provider no longer has the saved method for this customer: charging it again can never work, so the
        // attempt fails once (no intent exists) and the invoice moves as for a decline. Other errors stay pending.
        if (!(error instanceof PaymentMethodUnusable)) throw error;
        // The transition rechecks collection under its locks: if billing went off or collection changed, the attempt
        // only closes and the method stays for the next eligible charge to meet. Recorded: the attempt failed and the
        // method was revoked, but the invoice couldn't move (paid meanwhile, say).
        const failed = await options.transitions.cardFailed(context, { invoiceId, attemptId: attempt.id, paymentIntentId: null, outcome: 'method_unusable' });
        if (failed.outcome === 'applied' || failed.outcome === 'recorded') return { status: 'failed' };
        if (failed.outcome === 'abandoned') return skipped(failed.reason ?? 'collection_changed');
        // A reconciler that abandoned the attempt first leaves nothing changed.
        return skipped('reservation_lost');
      }
      const saved = await scope(gymId, async tx => {
        const changed = await tx.update(paymentAttempts).set({ paymentIntentId: intent.id }).where(and(
          eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, 'pending'),
          isNull(paymentAttempts.paymentIntentId), isNull(paymentAttempts.resolvedAt))).returning();
        if (changed.length) await audit(tx, context, clock, 'billing.runner.intent_saved', 'payment_attempt', attempt.id,
          { invoiceId, paymentIntentId: intent.id });
        return changed.length > 0;
      });
      if (!saved) {
        // A reconciler invalidated this reservation. This worker must NEVER confirm it.
        const current = await scope(gymId, async tx => (await tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, attempt.id)))[0]);
        if (current?.paymentIntentId !== intent.id) await provider.cancelCharge(intent.id);
        return skipped('reservation_lost');
      }
      const stillEligible = await eligible();
      const enabled = (await options.settings.get(gymId)).billingEnabled;
      if (!stillEligible || !enabled) {
        await reconciliation.apply(gymId, await provider.cancelCharge(intent.id), context);
        return skipped(enabled ? 'collection_changed' : 'billing_disabled');
      }
      const outcome = await provider.confirmCharge(intent.id, { idempotencyKey: `${key}:confirm` });
      const applied = await reconciliation.apply(gymId, outcome, context);
      if (!applied && outcome.status !== 'unknown' && outcome.status !== 'pending')
        throw new ReconciliationRequired();
      return { status: outcome.status };
    }
  }
  /** With `stopAfter`, that many consecutive provider outage errors stop the collection; the rest stays uncollected. */
  async function collect(gymId: string, due: readonly { id: string }[], stopAfter = Infinity) {
    const errors: CollectionError[] = [];
    let attempted = 0, outages = 0, stopped = false;
    for (const invoice of due) {
      try {
        // A skip may never have reached the provider, and a $0 settlement never does, so only a charge outcome shows
        // that it answered.
        const { status } = await charge(gymId, invoice.id);
        if (status !== 'skipped') attempted++;
        if (status !== 'skipped' && status !== 'settled_zero') outages = 0;
      } catch (error) {
        const cause = failureCause(error);
        errors.push({ invoiceId: invoice.id, cause });
        logError('billing.runner.charge_failed', { gymId, invoiceId: invoice.id, cause }, error);
        outages = cause === 'provider_outage' ? outages + 1 : 0;
        // Each remaining charge would wait out the provider's whole timeout and fail the same way.
        if (outages >= stopAfter) { stopped = true; break; }
      }
    }
    return { attempted, errors, stopped };
  }
  /**
   * An open invoice over seven days overdue that staff haven't released, which the run holds for review instead of
   * charging. A household that pays at the gym owes its invoices in person, so none of its invoices is held.
   */
  const needsOverdueReview = (tx: Transaction, today: string) => and(eq(invoices.status, 'open'),
    eq(invoices.needsReview, false), lt(invoices.dueOn, addDays(today, -7)),
    or(eq(invoices.kind, 'cycle'), assignmentInvoiceCondition(tx)), payerCollects(tx),
    notExists(tx.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.gymId, invoices.gymId),
      eq(auditEvents.action, 'billing.invoice.review_released'), eq(auditEvents.targetId, invoices.id)))));
  /** The lines of an invoice that belong to the assignment's membership. */
  const membershipLines = (tx: Transaction, membershipId: string) => tx.select({ id: invoiceLineItems.id }).from(invoiceLineItems)
    .where(and(eq(invoiceLineItems.gymId, invoices.gymId), eq(invoiceLineItems.invoiceId, invoices.id),
      eq(invoiceLineItems.membershipId, membershipId)));
  /** Leaves out what an assignment issued: each invoice with a line of that membership, or that one invoice. */
  const notIssued = (tx: Transaction, issued: AssignmentIssued) => 'invoiceId' in issued ? ne(invoices.id, issued.invoiceId)
    : notExists(membershipLines(tx, issued.membershipId));
  /** What an assignment issued: each invoice with a line of that membership, or that one invoice. */
  const issuedBy = (tx: Transaction, issued: AssignmentIssued) => 'invoiceId' in issued ? eq(invoices.id, issued.invoiceId)
    : exists(membershipLines(tx, issued.membershipId));
  /**
   * Holds each invoice `needsOverdueReview` matches, one short transaction and one audit row each. The daily run's form
   * (`assignedBefore`) leaves out an assignment invoice created at or after that instant: its assignment's collection,
   * which runs right after the assignment commits, charges or leaves it. With a household, only that household's invoices created
   * before `issuedBefore`, but those the assignment issued (`except`).
   */
  async function holdOverdue(gymId: string, today: string,
    filter: { assignedBefore: Date } | { id: string; issuedBefore: Date; except?: AssignmentIssued }) {
    const only = (tx: Transaction) => 'id' in filter ? and(needsOverdueReview(tx, today), eq(invoices.householdId, filter.id),
      lt(invoices.createdAt, filter.issuedBefore), filter.except ? notIssued(tx, filter.except) : undefined)
      : and(needsOverdueReview(tx, today), or(eq(invoices.kind, 'cycle'), lt(invoices.createdAt, filter.assignedBefore)));
    const overdue = await scope(gymId, tx => tx.select({ id: invoices.id }).from(invoices).where(only(tx)));
    for (const bill of overdue) await scope(gymId, async tx => {
      const changed = await tx.update(invoices).set({ needsReview: true }).where(and(eq(invoices.id, bill.id),
        only(tx))).returning();
      if (changed.length) await audit(tx, system(gymId), clock, 'billing.runner.overdue_held', 'invoice', bill.id, { needsReview: true });
    });
  }
  async function collectAssigned(gymId: string, householdId: string, issued?: AssignmentIssued) {
    // An assignment can reach a household whose earlier invoices nobody held, such as one that paid at the gym until
    // now: the run holds those first, as its daily run would, so only staff release one for charging. What this
    // assignment issued is never held, so a membership that starts in the past (its invoices fall due on its start
    // date) is still charged when it is assigned. An invoice it didn't issue that was created in the last 15 minutes,
    // such as another assignment's, is neither held nor charged: that assignment's own collection runs right after its commit, and the daily run holds
    // one it leaves open and overdue, so two assignments at once each charge their own invoices in either order. A
    // caller that names nothing leaves out invoices issued in the last seven days instead, which waited no longer than
    // the run's grace. With no Stripe key nothing is held and only $0 invoices are read, as in the daily run.
    const gym = await options.settings.get(gymId), now = clock.now(), stripe = await paymentsConfigured(gymId);
    const since = new Date(now.getTime() - (issued ? assignmentWindowMs : 7 * 24 * 60 * 60 * 1000));
    if (gym.billingEnabled && stripe) await holdOverdue(gymId, localDate(now, gym.timezone),
      { id: householdId, issuedBefore: since, ...(issued ? { except: issued } : {}) });
    const due = await scope(gymId, async tx => {
      const rows = await tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.householdId, householdId),
        eq(invoices.kind, 'one_off'), eq(invoices.status, 'open'), eq(invoices.needsReview, false),
        issued ? or(issuedBy(tx, issued), lt(invoices.createdAt, since)) : undefined,
        stripe ? undefined : eq(invoices.amountCents, 0)))
        .orderBy(asc(invoices.dueOn), asc(invoices.id));
      const eligible = [];
      for (const row of rows) if (await isAssignmentInvoice(tx, row.id) && !(await tx.select({ id: paymentAttempts.id })
        .from(paymentAttempts).where(eq(paymentAttempts.invoiceId, row.id)).limit(1)).length) eligible.push(row);
      return eligible;
    });
    // Assigned collection never stops early, so its result keeps the counts and errors only.
    const { attempted, errors } = await collect(gymId, due);
    return { attempted, errors };
  }
  /**
   * Generates due cycles and collects due invoices. After three consecutive provider outage errors it stops
   * (`stopped`) and enqueues one continuation an hour later, keyed by its gym-local date. A continuation (`continues`
   * names the stopped run's date) that stops again queues nothing: the next daily run collects the rest. `runId` keys
   * a stopped run's failure report; its job's ID, so a replayed run keeps one report.
   */
  async function daily(gymId: string, run: { continues?: string; runId?: string } = {}) {
    const gym = await options.settings.get(gymId);
    if (!gym.billingEnabled) return { generatedPeriods: 0, attempted: 0, errors: [] as CollectionError[], stopped: false };
    const stripe = await paymentsConfigured(gymId);
    const now = localDate(clock.now(), gym.timezone);
    // A continuation delayed past local midnight finishes its own day; that day's 09:00 run collects the next one.
    const today = run.continues && run.continues < now ? run.continues : now;
    const homes = await scope(gymId, tx => tx.selectDistinct({ id: memberships.householdId }).from(memberships)
      .where(and(inArray(memberships.status, ['active', 'frozen']), lte(memberships.nextDueOn, today))));
    let generatedPeriods = 0;
    for (const home of homes) {
      while (await scope(gymId, tx => generateCycle(tx, gym, clock, home.id, today, stripe))) generatedPeriods++;
    }
    // Also hold invoices issued before the outage, e.g. a gym that was missing its saved card. With no Stripe key every
    // household pays at the gym, so none is held. An assignment invoice from the last 15 minutes is left to its
    // assignment's collection, which would otherwise read it held. If it is over seven days overdue the run doesn't
    // charge it either, as that collection may already have skipped it (a household that paid at the gym, or had no
    // saved card): a later run holds it if it is still open.
    const assignedBefore = new Date(clock.now().getTime() - assignmentWindowMs);
    if (stripe) await holdOverdue(gymId, today, { assignedBefore });
    // Only staff collect a household that pays at the gym, so the run leaves out its invoices but a $0 one, which it
    // settles without a charge (`eligibility` still checks, for a household switched mid-run). With no Stripe key every
    // household pays at the gym, so the run reads only $0 invoices.
    const due = await scope(gymId, tx => tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.status, 'open'),
      eq(invoices.needsReview, false), lte(invoices.dueOn, today), or(eq(invoices.kind, 'cycle'), assignmentInvoiceCondition(tx)),
      or(eq(invoices.kind, 'cycle'), gte(invoices.dueOn, addDays(today, -7)), lt(invoices.createdAt, assignedBefore)),
      stripe ? or(eq(invoices.amountCents, 0), payerCollects(tx)) : eq(invoices.amountCents, 0)))
      .orderBy(asc(invoices.dueOn), asc(invoices.id)));
    const result = await collect(gymId, due, outageLimit);
    if (result.stopped) {
      // The continuation collects what is left, including these abandoned creates. The key makes a replayed run
      // reuse it; a continuation, even one delayed past midnight, never takes the next day's.
      const continuesAt = run.continues ? null : new Date(clock.now().getTime() + continueAfterMs);
      if (continuesAt) await options.jobs.enqueue(dailyRunJob, { continues: today }, { gymId, timezone: gym.timezone,
        runAt: continuesAt, idempotencyKey: `continue:${today}` });
      logInfo('billing.runner.collection_stopped', { gymId, failures: result.errors.length,
        continuesAt: continuesAt?.toISOString() ?? null });
      // The stopped run's job succeeds, so a retry never reruns the collection into the outage. Failures the outage
      // didn't cause still need staff: the run's report shows them on the charge run health tile until each is
      // collected or staff dismiss it.
      const failures = result.errors.filter(error => error.cause !== 'provider_outage');
      if (failures.length) await reportFailures(gymId, run.runId ?? uuidv7(), today, failures);
    }
    return { generatedPeriods, ...result };
  }
  async function reportFailures(gymId: string, runId: string, day: string, failures: readonly CollectionError[]) {
    await scope(gymId, tx => reportChargeFailures(tx, system(gymId), clock, runId, day, failures));
  }
  /** `owner`, when given, is the job whose attempt the continuation carries on with (see `retry`). */
  async function deferPendingRetry(invoiceId: string, context: JobContext, owner?: string,
    latest?: Awaited<ReturnType<typeof latestAttempt>>) {
    latest ??= await scope(context.gymId, tx => latestAttempt(tx, invoiceId));
    // Reconciliation may have abandoned the reservation, or cancelled its unconfirmed intent, between charge() and this read.
    if (!latest || latest.status !== 'pending' && !abandonedAttempt(latest)) return;
    // Queue backoff can exhaust before the stale threshold plus the hourly sweep.
    // Commit a continuation before acknowledging this callback. Replays of the same
    // source job reuse it; a continuation can defer again if reconciliation is delayed.
    await options.jobs.enqueue(retryJob, { invoiceId, ...(owner ? { owner } : {}) }, {
      gymId: context.gymId, timezone: context.timezone,
      runAt: new Date(clock.now().getTime() + (options.staleAfterMs ?? 15 * 60_000) + 61 * 60_000),
      idempotencyKey: `pending:${invoiceId}:${context.jobId}`, maxAttempts: 12,
    });
  }
  /**
   * A retry that abandoned its own charge (card removed or billing paused mid-charge) used no retry window. Before the
   * last retry day a later one collects the invoice; on the last day it gets one more retry the next day, at most once
   * per invoice. That retry goes through the normal eligibility checks, so a paused gym or a removed card stops it.
   */
  async function retryNextDay(invoiceId: string, context: JobContext, owner: string) {
    const { gymId } = context, gym = await options.settings.get(gymId);
    const last = await scope(gymId, async tx => {
      // Paid, held for review or given a pay link meanwhile: staff or the member collect it, not another retry.
      const invoice = (await tx.select().from(invoices).where(eq(invoices.id, invoiceId)).for('update'))[0];
      if (invoice?.status !== 'past_due' || invoice.needsReview || invoice.checkoutSessionId) return null;
      // Only an attempt this job reserved and gave up on, which its replays find too. The invoice lock keeps it the
      // latest: a staff charge reserved meanwhile is the latest instead, and isn't this job's.
      const latest = await latestAttempt(tx, invoiceId);
      if (!latest || !abandonedAttempt(latest) || latest.reservedJobId !== owner) return null;
      const deadline = (await retryDeadlines(tx, gym, invoiceId)).at(-1);
      if (!deadline || deadline > clock.now() || latest.createdAt < deadline) return null;
      const extended = (await recorded(tx, retryExtended, invoiceId))?.after as { window: string; runAt: string } | undefined;
      // One extra retry per invoice. A replay whose enqueue failed after this audit committed queues it again, as stored.
      if (extended) return extended.window === deadline.toISOString() ? { deadline, runAt: new Date(extended.runAt) } : null;
      const runAt = retryAt(localDate(clock.now(), gym.timezone), 1, gym.timezone);
      await audit(tx, system(gymId), clock, retryExtended, 'invoice', invoiceId,
        { window: deadline.toISOString(), runAt: runAt.toISOString() });
      return { deadline, runAt };
    });
    // The key keeps a replayed enqueue, or the extra retry abandoning its own charge in turn, from queueing a second job.
    if (last) await options.jobs.enqueue(retryJob, { invoiceId }, { gymId, timezone: gym.timezone, runAt: last.runAt,
      idempotencyKey: `extend:${invoiceId}:${last.deadline.toISOString()}`, maxAttempts: 12 });
  }
  /**
   * `owner` is the job whose attempts this retry carries on with: its own, unless it is the continuation of a charge a
   * retry gave up on whose cancel answered `unknown`. That continuation acts for the retry, so the attempt can still
   * earn the extra retry day once reconciliation settles it.
   */
  async function retry(invoiceId: string, context: JobContext, owner = context.jobId) {
    const carried = owner === context.jobId ? undefined : owner;
    let result: ChargeResult;
    try { result = await charge(context.gymId, invoiceId, { mode: 'retry', jobId: owner }); }
    catch (error) {
      await deferPendingRetry(invoiceId, context, carried);
      throw error;
    }
    // Reconciliation can also abandon the reservation before its intent ID is saved (`reservation_lost`).
    if (result.status === 'pending' || result.status === 'unknown' || result.status === 'skipped'
      && (result.reason === 'pending_attempt' || result.reason === 'reservation_lost')) await deferPendingRetry(invoiceId, context, carried);
    else if (result.status === 'skipped') {
      // Any skip: a replay of a callback that failed after abandoning its charge skips before reserving. Only this job's
      // attempts count, never a staff charge's or another retry's.
      const latest = await scope(context.gymId, async tx => {
        const row = await latestAttempt(tx, invoiceId);
        return row?.reservedJobId === owner ? row : undefined;
      });
      // A charge given up on whose cancel answered `unknown` stays pending until reconciliation settles it.
      if (latest?.status === 'pending' && (result.reason === 'collection_changed' || result.reason === 'billing_disabled'))
        await deferPendingRetry(invoiceId, context, owner, latest);
      else if (latest && abandonedAttempt(latest)) await retryNextDay(invoiceId, context, owner);
    }
  }
  /** A switch seen mid-run stops its Stripe reads; the next hourly run reads with the new key. */
  async function reconcile(gymId: string) {
    try { return await reconciliation.pending(gymId); }
    catch (error) {
      if (error instanceof StripeTestModeSwitched) return { inspected: 0, issues: [] };
      throw error;
    }
  }
  /** A busy or switched job's one follow-up per attempt: the key names the job and its attempt, so a replay of the same attempt queues none and a reclaimed later attempt queues its own. */
  function queueRestoreCheck(gymId: string, timezone: string, payload: { snapshotAt: string; restoreId?: string; after: string }, runAt: Date, attempt: number) {
    return options.jobs.enqueue('billing.runner.restore', payload, { gymId, timezone, runAt,
      idempotencyKey: 'restore-check:' + gymId + ':after:' + payload.after + ':' + attempt });
  }
  return { daily, charge, collectAssigned, retry, reconcile, postRestore: reconciliation.postRestore,
    followUpRestore: reconciliation.followUpRestore, restoreRecorded: reconciliation.restoreRecorded, queueRestoreCheck,
    onAssigned: assignmentInvoices(clock), reportFailures,
    /** Stopped runs' failure reports, with only the invoices that still need staff. */
    chargeFailures: (gymId: string) => scope(gymId, tx => openChargeFailures(tx, clock.now())),
    /** Staff dismiss what the named stopped runs' reports still list. */
    dismissChargeFailures: (context: MutationContext, runIds: readonly string[]) =>
      scope(context.gymId, tx => dismissChargeFailures(tx, context, clock, runIds)) };
}
export type ChargeRunner = ReturnType<typeof createChargeRunner>;
