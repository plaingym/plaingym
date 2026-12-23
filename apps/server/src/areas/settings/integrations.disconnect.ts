// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, exists, gt, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { assertRevised, auditEvents, databaseCode, gyms, invoicePaymentIntents, invoices, paymentAttempts, payments, privateBookingRefunds, refunds, type forGym, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import type { RemoveStripeIntegrationRequest } from '@plaingym/shared/contracts';
import type { MutationContext } from '../../core/interfaces/common.js';
import { logError } from '../../core/log.js';
import { StripePayments } from '../../infra/payments/stripe.js';
import type { PaymentTransport } from '../../infra/payments/transport.js';
import { recordExpiredSessions } from '../billing/expired-sessions.js';
import { checkoutReviewReason } from '../billing/refused-checkout.js';
import { countLateDebits } from '../billing/runner/reconciliation.js';
import { lastSavedStripeMode, recordStripeSave, stripeRemovedAction } from '../billing/stripe-writes.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import type { CheckoutReviewTransitions } from '../billing/transitions/refused-checkout.js';
import { finishStripeEvents, unfinishedStripeEvents, unprocessedExpiredSessions } from '../billing/webhooks/inbox-unfinished.js';
import { readStripeConfig, type StripeConfig, type createStripeConnection } from '../setup/stripe-step.js';
import { disconnectedGap } from '../setup/stripe-step.missed.js';
import type { IntegrationSave } from './integrations.js';
import { recordStripeDisconnect } from './stripe-disconnected.js';

type Gym = typeof gyms.$inferSelect;
/** What a payer could still complete at Stripe: payment pages, card setup pages and action-needed PaymentIntents. */
interface StripePages { checkouts: string[]; setups: string[]; intents: string[] }
/**
 * Counts of what the app still waits for Stripe to settle: invoices being paid, refunds, and received events. `reviews`,
 * counted in `payments` too, names the invoice of each completed Checkout staff must settle first: without the key they
 * can't read its payment.
 */
interface Unfinished { payments: number; reviews: string[]; refunds: number; events: number }
const every = (pages: StripePages) => [...pages.checkouts, ...pages.setups, ...pages.intents];
/** A page opened while the others were being closed is closed too, this many times over, before the owner is asked to try again. */
const maxRounds = 3;
/** A cancelled private lesson's refund normally runs within seconds; one older than this is no longer on its way. */
const refundUnderWayMs = 24 * 60 * 60 * 1000;
/** Found inside the save's transaction, which rolls back: a page opened since the others were closed. */
class PagesOpened extends Error {}

export type StripeDisconnectTransitions = Pick<CheckoutReviewTransitions, 'refuseCheckout'>;
export interface DisconnectOptions {
  key: Buffer; scope: typeof forGym; clock: Clock;
  transportFor: (apiKey: string) => PaymentTransport;
  origin: (gymId: string) => Promise<string>;
  connection: Pick<ReturnType<typeof createStripeConnection>, 'retireStale'>;
  save: IntegrationSave;
  openSetups: (tx: Transaction) => Promise<string[]>;
  /** The audit catch-up: the keys of the steps that aren't caught up. */
  caughtUp: (gymId: string) => Promise<readonly string[]>;
  /** Without the runtime's transitions, the staff notice of a Checkout found here goes out with the hourly sweep. */
  transitions?: StripeDisconnectTransitions;
  paymentsInProgress: () => never;
  rowBusy: () => never;
}

const statusOf = (error: unknown) => (error as { statusCode?: number } | null)?.statusCode ?? 0;
/** The number of the invoice of each completed Checkout that waits for staff (`refused-checkout.ts`), the earliest first. */
async function waitingInvoices(tx: Transaction): Promise<string[]> {
  const rows = await tx.select({ number: invoices.number }).from(invoicePaymentIntents).innerJoin(invoices, eq(invoices.id, invoicePaymentIntents.invoiceId))
    .where(and(eq(invoicePaymentIntents.reviewReason, 'checkout_refused'), isNull(invoicePaymentIntents.resolvedAt)))
    .orderBy(asc(invoicePaymentIntents.recordedAt), asc(invoicePaymentIntents.id));
  return rows.map(row => String(row.number ?? ''));
}
/** Waiting doesn't help here, unlike for a payment in progress: staff must settle the Checkout on its invoice first. */
function checkoutWaits(numbers: readonly string[]): never {
  throw new AppError('conflict', 'A completed Checkout must be settled on its invoice before Stripe is disconnected',
    { stripe: [checkoutReviewReason], invoices: numbers.slice(0, 5) });
}
/** Stripe answered that this key can't reach the object: a rejected key, a missing permission, or another account's object. */
const refusedByStripe = (error: unknown) => [401, 403, 404].includes(statusOf(error));

/**
 * Disconnects the gym's Stripe key (owners only; the caller checks that payments are the gym's to change). Money paid
 * after the key is gone would be real and unseen, so the order is: close every Stripe page the app opened, then delete
 * the stored settings in one transaction that checks everything again, then remove the webhook endpoint. A failure before
 * the transaction commits leaves Stripe connected (a closed page opens again from its link); one after it is logged.
 * Customers, saved cards and payment history stay, and hold a later key to the same account and mode.
 *
 * Payments and refunds in progress and unprocessed events refuse the disconnect. With a key Stripe refuses they would
 * never finish, so the second confirmation (`leavePagesOpen`) covers them too: their rows stay as they are, for a
 * reconnect to the same account to settle, and the audit counts them.
 */
export function createStripeDisconnect(options: DisconnectOptions) {
  const { scope, clock } = options;
  const payable = inArray(invoices.status, ['open', 'past_due']);

  function assertReady(gym: Gym) {
    if (!gym.stripeConfig) throw new AppError('conflict', 'Stripe is not connected', { stripe: ['not_configured'] });
    if (gym.billingEnabled) throw new AppError('conflict', 'Turn billing off before disconnecting Stripe', { stripe: ['billing_on'] });
  }

  /**
   * What at Stripe isn't recorded yet, and `closings`, the events of the objects in `closed`, which this request closed
   * itself: they hold nothing this change doesn't record.
   */
  async function readUnfinished(tx: Transaction, gymId: string, closed: ReadonlySet<string>): Promise<Unfinished & { closings: string[] }> {
    const paying = new Set([...await tx.select({ id: paymentAttempts.invoiceId }).from(paymentAttempts).where(inArray(paymentAttempts.status, ['pending', 'processing'])),
      ...await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.status, 'processing'))].map(row => row.id));
    const refunding = await tx.select({ invoiceId: payments.invoiceId }).from(refunds).innerJoin(payments, eq(payments.id, refunds.paymentId))
      .where(eq(refunds.status, 'pending'));
    // A cancelled lesson's refund not yet sent to Stripe; one already reserved is counted above.
    const processorPaid = tx.select({ id: payments.id }).from(payments)
      .where(and(eq(payments.invoiceId, privateBookingRefunds.invoiceId), inArray(payments.method, ['card', 'bank_debit'])));
    const lessons = (await tx.select({ invoiceId: privateBookingRefunds.invoiceId }).from(privateBookingRefunds).where(and(isNull(privateBookingRefunds.completedAt),
      gt(privateBookingRefunds.createdAt, new Date(clock.now().getTime() - refundUnderWayMs)), exists(processorPaid))))
      .filter(lesson => !refunding.some(refund => refund.invoiceId === lesson.invoiceId));
    const events = await unfinishedStripeEvents(tx, gymId);
    const closings = events.filter(event => event.closing !== null && closed.has(event.closing)).map(event => event.id);
    const reviews = await waitingInvoices(tx);
    // A debit still settling on an invoice paid another way counts as a payment too.
    return { payments: paying.size + await countLateDebits(tx, gymId, clock) + reviews.length, reviews, refunds: refunding.length + lessons.length,
      events: events.length - closings.length, closings };
  }
  const isQuiet = (work: Unfinished) => !work.payments && !work.refunds && !work.events;
  /** The key works, or Stripe can't be asked: what is unfinished still settles, so the disconnect waits for it. */
  function assertQuiet(work: Unfinished) {
    if (work.reviews.length) checkoutWaits(work.reviews);
    if (work.payments || work.refunds) options.paymentsInProgress();
    if (work.events) throw new AppError('conflict', 'A Stripe event is still being processed; try again in a moment', { stripe: ['events_pending'] });
  }
  /** The same refusals for a key Stripe refuses, after the reason with the counts the second confirmation names. */
  function askToLeave(work: Unfinished, pages: number): never {
    throw new AppError('conflict', 'The stored key is refused or unreadable, so what is in progress at Stripe can’t finish', {
      ...(work.payments || work.refunds ? { restrictedKey: ['payments_in_progress'] } : { stripe: ['events_pending'] }),
      payments: [String(work.payments)], refunds: [String(work.refunds)], events: [String(work.events)], pages: [String(pages)] });
  }

  /**
   * Whether the stored key is of no more use: it can't be read, or Stripe refuses to read the account's payments with it.
   * Reads only. Any other failure, such as Stripe not answering, is no refusal.
   */
  async function keyRefused(gymId: string, config: StripeConfig | null): Promise<boolean> {
    if (!config) return true;
    let transport: PaymentTransport;
    try { transport = options.transportFor(config.apiKey); }
    catch (error) { logError('settings.stripe_disconnect_key_invalid', { gymId }, error); return true; }
    try { await transport.request({ method: 'GET', path: '/v1/payment_intents', params: { limit: 1 } }); return false; }
    catch (error) {
      logError('settings.stripe_disconnect_key_check_failed', { gymId }, error);
      return [401, 403].includes(statusOf(error));
    }
  }

  async function openPages(tx: Transaction): Promise<StripePages> {
    const stored = await tx.select({ sessionId: invoices.checkoutSessionId }).from(invoices).where(and(payable, isNotNull(invoices.checkoutSessionId)));
    const actionNeeded = await tx.select({ intentId: paymentAttempts.paymentIntentId }).from(paymentAttempts)
      .where(and(eq(paymentAttempts.status, 'requires_action'), isNotNull(paymentAttempts.paymentIntentId)));
    return { checkouts: stored.map(row => row.sessionId!), setups: await options.openSetups(tx), intents: actionNeeded.map(row => row.intentId!) };
  }

  /**
   * Closes the pages not in `closed` with the stored key, adding each one Stripe confirms, and to `expired` each Checkout
   * session that ended unused (a completed card setup is closed, not expired). Returns false when Stripe refuses the key
   * for one of them, or the settings can't be read. Throws when a page turns out paid (its webhook records it) or Stripe
   * can't be reached.
   */
  async function closePages(gymId: string, config: StripeConfig | null, pages: StripePages, closed: Set<string>, expired: Set<string>): Promise<boolean> {
    const open = (ids: string[]) => ids.filter(id => !closed.has(id));
    if (!open(every(pages)).length) return true;
    if (!config) return false;
    let transport: PaymentTransport, reachable = true;
    try { transport = options.transportFor(config.apiKey); }
    catch (error) { logError('settings.stripe_disconnect_key_invalid', { gymId }, error); return false; }
    const provider = new StripePayments(gymId, { transport, webhookSecret: config.webhookSecret, mode: config.mode });
    async function closeCheckout(id: string, setup: boolean) {
      const expiry = await provider.expireCheckout(id);
      // A completed card setup moved no money: its card is recorded by its webhook, or imported from Stripe later.
      if (expiry.status === 'already_completed' && !setup) {
        // Its payment is recorded by its webhook, unless the app can't: then it goes to staff here, also when an earlier
        // release left the invoice stuck on it. One that took no money left the invoice, so its page is closed.
        const outcome = await provider.findCharge({ kind: 'checkout', id });
        const review = outcome.status === 'unknown' ? null : await (options.transitions ?? createInvoiceTransitions({ scope, clock }))
          .refuseCheckout({ gymId, actor: { kind: 'system' } }, { session: expiry.session, outcome });
        if (review?.status === 'open') checkoutWaits(await scope(gymId, waitingInvoices));
        if (review?.status !== 'failed') options.paymentsInProgress();
      }
      if (expiry.status === 'uncertain') {
        // The provider hides why. Ask Stripe again for its answer, and expire only a session tagged for this gym.
        const path = '/v1/checkout/sessions/' + encodeURIComponent(id);
        const session = await transport.request({ method: 'GET', path });
        if ((session.metadata as { gym_id?: unknown } | undefined)?.gym_id !== gymId) { reachable = false; return; }
        if (session.status === 'complete' && !setup) options.paymentsInProgress();
        if (session.status === 'open') await transport.request({ method: 'POST', path: path + '/expire', params: {} });
        if (session.status === 'open' || session.status === 'expired') expired.add(id);
      }
      if (expiry.status === 'expired') expired.add(id);
      closed.add(id);
    }
    async function cancelIntent(id: string) {
      const { status } = await provider.cancelCharge(id);
      if (status === 'unknown') { reachable = false; return; }
      if (status !== 'failed') options.paymentsInProgress();
      closed.add(id);
    }
    const work = [...open(pages.checkouts).map(id => () => closeCheckout(id, false)), ...open(pages.setups).map(id => () => closeCheckout(id, true)),
      ...open(pages.intents).map(id => () => cancelIntent(id))];
    for (let index = 0; index < work.length; index += 4) {
      // Every call of a group ends before a refusal is answered, so none runs on after the request.
      const results = await Promise.allSettled(work.slice(index, index + 4).map(async (step) => {
        try { await step(); }
        catch (error) {
          if (error instanceof AppError) throw error;
          logError('settings.stripe_disconnect_page_open', { gymId }, error);
          if (!refusedByStripe(error)) throw new AppError('unavailable', 'Stripe could not be reached, so it is still connected', { stripe: ['unreachable'] });
          reachable = false;
        }
      }));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }
    return reachable;
  }

  /**
   * Inside the save's transaction, under the gym row lock: drops the invoices' sessions and reservations, so a Checkout
   * start in flight can't store its page and cash or a check needs no Stripe call, and closes the action-needed attempts:
   * as cancelled when Stripe cancelled the intent, otherwise as failed with the code they had, since a cancelled attempt
   * ignores a later success. Their invoices moved when the attempt needed action, so nothing else changes. No row lock
   * waits: a payment write that holds one may be waiting for the gym row.
   */
  async function dropPages(tx: Transaction, gymId: string, userId: string, closed: ReadonlySet<string>, leaveOpen: boolean) {
    const now = clock.now();
    const held = await tx.select({ id: invoices.id }).from(invoices)
      .where(and(payable, or(isNotNull(invoices.checkoutSessionId), isNotNull(invoices.checkoutExpiresAt)))).for('update', { noWait: true });
    const attempts = await tx.select({ id: paymentAttempts.id, intentId: paymentAttempts.paymentIntentId, declineCode: paymentAttempts.declineCode }).from(paymentAttempts)
      .where(eq(paymentAttempts.status, 'requires_action')).for('update', { noWait: true });
    const pages = every(await openPages(tx)), left = pages.filter(id => !closed.has(id));
    if (left.length && !leaveOpen) throw new PagesOpened();
    for (let index = 0; index < held.length; index += 500)
      await tx.update(invoices).set({ checkoutSessionId: null, checkoutExpiresAt: null })
        .where(inArray(invoices.id, held.slice(index, index + 500).map(row => row.id)));
    const canceled = (row: { intentId: string | null }) => row.intentId === null || closed.has(row.intentId);
    for (const [rows, code] of [[attempts.filter(canceled), { declineCode: 'intent_canceled' }], [attempts.filter(row => !canceled(row)), {}]] as const) {
      for (let index = 0; index < rows.length; index += 500) {
        const chunk = rows.slice(index, index + 500);
        await tx.update(paymentAttempts).set({ status: 'failed', ...code, error: null, resolvedAt: now }).where(inArray(paymentAttempts.id, chunk.map(row => row.id)));
        await tx.insert(auditEvents).values(chunk.map(row => ({ gymId, actorKind: 'user', actorUserId: userId,
          action: 'billing.attempt.resolved', targetType: 'payment_attempt', targetId: row.id,
          before: { status: 'requires_action', declineCode: row.declineCode }, after: { status: 'failed', declineCode: row.declineCode, ...code }, occurredAt: now })));
      }
    }
    return { pagesClosed: closed.size, pagesLeftOpen: left.length, actionNeeded: attempts.length };
  }

  return async function disconnect(context: MutationContext, userId: string, input: RemoveStripeIntegrationRequest): Promise<void> {
    const { gymId } = context, closed = new Set<string>(), expired = new Set<string>();
    const origin = await options.origin(gymId);
    // Before any check: a debit or refund an earlier release recorded may be only in its audit row.
    const behind = await options.caughtUp(gymId);
    for (let round = 1; ; round++) {
      const { config, pages, work } = await scope(gymId, async (tx) => {
        const [gym] = await tx.select().from(gyms).where(eq(gyms.id, gymId));
        if (!gym) throw new AppError('not_found', 'Gym not found');
        assertRevised(gym.revision === input.revision ? [gym] : []);
        assertReady(gym);
        if (behind.length) throw new AppError('unavailable', "Couldn't finish the upgrade's catch-up, so Stripe is still connected. Try again.", { stripe: ['catchup_failed'] });
        return { config: readStripeConfig(options.key, gym.stripeConfig, gymId), pages: await openPages(tx), work: await readUnfinished(tx, gymId, closed) };
      });
      // Asked only when something is unfinished, before any page is closed.
      const refusedKey = !isQuiet(work) && await keyRefused(gymId, config);
      if (!refusedKey) assertQuiet(work);
      else if (!input.leavePagesOpen) askToLeave(work, every(pages).length);
      const reachable = await closePages(gymId, config, pages, closed, expired);
      if (!reachable && !input.leavePagesOpen)
        throw new AppError('conflict', 'Stripe refused the stored key, so open payment pages could not be closed', { stripe: ['pages_open'] });
      // Read again under the gym row lock: the endpoint check may have replaced the endpoint meanwhile.
      let removed = null as StripeConfig | null;
      try {
        await options.save(context, input.revision, async (before, tx) => {
          assertReady(before);
          const left = await readUnfinished(tx, gymId, closed);
          if (!refusedKey) assertQuiet(left);
          const dropped = await dropPages(tx, gymId, userId, closed, !reachable);
          // With the pages it closed, those whose expiry Stripe reported in an event no handler finished.
          const expiredSessions = [...new Set([...expired, ...await unprocessedExpiredSessions(tx, gymId)])].sort();
          // Only the events of its own closings: any other stays for a reconnect.
          await finishStripeEvents(tx, gymId, left.closings, clock.now());
          removed = readStripeConfig(options.key, before.stripeConfig, gymId);
          const mode = removed?.mode ?? null;
          return { set: { stripeConfig: null }, action: stripeRemovedAction, before: { mode, endpointId: removed?.endpointId ?? null },
            after: () => ({ mode: null, endpointId: null, ...dropped, expiredSessions,
              paymentsInProgress: left.payments, refundsInProgress: left.refunds, eventsUnprocessed: left.events }),
            recorded: async (tx, audit) => {
              const gap = await disconnectedGap(tx, gymId, removed, await lastSavedStripeMode(tx, gymId), audit.occurredAt);
              await recordStripeSave(tx, gymId, { auditId: audit.id, before: mode, after: null });
              await recordStripeDisconnect(tx, gymId, audit, gap);
              // The unpaid joins' cleanup reads these: with no key, it can't ask Stripe about them.
              await recordExpiredSessions(tx, gymId, expiredSessions, audit.occurredAt);
            } };
        });
      } catch (error) {
        if (error instanceof PagesOpened && round < maxRounds) continue;
        if (error instanceof PagesOpened || databaseCode(error) === '55P03') return options.rowBusy();
        throw error;
      }
      // Only the endpoint just deleted from the settings: the owner may already be connecting again with a new one.
      await options.connection.retireStale(gymId, origin, removed, null, false);
      return;
    }
  };
}
