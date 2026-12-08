// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, exists, gt, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { assertRevised, auditEvents, databaseCode, gyms, invoices, paymentAttempts, payments, privateBookingRefunds, type forGym, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import type { RemoveStripeIntegrationRequest } from '@plaingym/shared/contracts';
import type { MutationContext } from '../../core/interfaces/common.js';
import { logError } from '../../core/log.js';
import { StripePayments } from '../../infra/payments/stripe.js';
import type { PaymentTransport } from '../../infra/payments/transport.js';
import { hasLateDebit } from '../billing/runner/reconciliation.js';
import { recordStripeSave, stripeRemovedAction } from '../billing/stripe-writes.js';
import { finishStripeEvents, unfinishedStripeEvents } from '../billing/webhooks/inbox-unfinished.js';
import { readStripeConfig, type StripeConfig, type createStripeConnection } from '../setup/stripe-step.js';
import type { IntegrationSave } from './integrations.js';

type Gym = typeof gyms.$inferSelect;
/** What a payer could still complete at Stripe: payment pages, card setup pages and action-needed PaymentIntents. */
interface StripePages { checkouts: string[]; setups: string[]; intents: string[] }
const every = (pages: StripePages) => [...pages.checkouts, ...pages.setups, ...pages.intents];
/** A page opened while the others were being closed is closed too, this many times over, before the owner is asked to try again. */
const maxRounds = 3;
/** A cancelled private lesson's refund normally runs within seconds; one older than this is no longer on its way. */
const refundUnderWayMs = 24 * 60 * 60 * 1000;
/** Found inside the save's transaction, which rolls back: a page opened since the others were closed. */
class PagesOpened extends Error {}

export interface DisconnectOptions {
  key: Buffer; scope: typeof forGym; clock: Clock;
  transportFor: (apiKey: string) => PaymentTransport;
  origin: (gymId: string) => Promise<string>;
  connection: Pick<ReturnType<typeof createStripeConnection>, 'retireStale'>;
  save: IntegrationSave;
  openSetups: (tx: Transaction) => Promise<string[]>;
  assertSettled: (tx: Transaction) => Promise<void>;
  paymentsInProgress: () => never;
  rowBusy: () => never;
}

/** Stripe answered that this key can't reach the object: a rejected key, a missing permission, or another account's object. */
const refusedByStripe = (error: unknown) => [401, 403, 404].includes((error as { statusCode?: number } | null)?.statusCode ?? 0);

/**
 * Disconnects the gym's Stripe key (owners only; the caller checks that payments are the gym's to change). Money paid
 * after the key is gone would be real and unseen, so the order is: close every Stripe page the app opened, then delete
 * the stored settings in one transaction that checks everything again, then remove the webhook endpoint. A failure before
 * the transaction commits leaves Stripe connected (a closed page opens again from its link); one after it is logged.
 * Customers, saved cards and payment history stay, and hold a later key to the same account and mode.
 */
export function createStripeDisconnect(options: DisconnectOptions) {
  const { scope, clock } = options;
  const payable = inArray(invoices.status, ['open', 'past_due']);

  /** Refuses while something at Stripe isn't recorded yet. `closed` holds the objects this request closed itself. */
  async function assertQuiet(tx: Transaction, gym: Gym, closed: ReadonlySet<string>): Promise<string[]> {
    if (!gym.stripeConfig) throw new AppError('conflict', 'Stripe is not connected', { stripe: ['not_configured'] });
    if (gym.billingEnabled) throw new AppError('conflict', 'Turn billing off before disconnecting Stripe', { stripe: ['billing_on'] });
    await options.assertSettled(tx);
    // A debit still settling on an invoice paid another way, and a cancelled lesson's refund not yet sent to Stripe.
    if (await hasLateDebit(tx, gym.id, clock)) options.paymentsInProgress();
    const processorPaid = tx.select({ id: payments.id }).from(payments)
      .where(and(eq(payments.invoiceId, privateBookingRefunds.invoiceId), inArray(payments.method, ['card', 'bank_debit'])));
    const [refund] = await tx.select({ id: privateBookingRefunds.id }).from(privateBookingRefunds).where(and(isNull(privateBookingRefunds.completedAt),
      gt(privateBookingRefunds.createdAt, new Date(clock.now().getTime() - refundUnderWayMs)), exists(processorPaid))).limit(1);
    if (refund) options.paymentsInProgress();
    // Closing a page makes Stripe report it: those events hold nothing this change doesn't record itself.
    const events = await unfinishedStripeEvents(tx, gym.id);
    if (events.some(event => event.closing === null || !closed.has(event.closing)))
      throw new AppError('conflict', 'A Stripe event is still being processed; try again in a moment', { stripe: ['events_pending'] });
    return events.map(event => event.id);
  }

  async function openPages(tx: Transaction): Promise<StripePages> {
    const stored = await tx.select({ sessionId: invoices.checkoutSessionId }).from(invoices).where(and(payable, isNotNull(invoices.checkoutSessionId)));
    const actionNeeded = await tx.select({ intentId: paymentAttempts.paymentIntentId }).from(paymentAttempts)
      .where(and(eq(paymentAttempts.status, 'requires_action'), isNotNull(paymentAttempts.paymentIntentId)));
    return { checkouts: stored.map(row => row.sessionId!), setups: await options.openSetups(tx), intents: actionNeeded.map(row => row.intentId!) };
  }

  /**
   * Closes the pages not in `closed` with the stored key, adding each one Stripe confirms. Returns false when Stripe
   * refuses the key for one of them, or the settings can't be read. Throws when a page turns out paid (its webhook records
   * it) or Stripe can't be reached.
   */
  async function closePages(gymId: string, config: StripeConfig | null, pages: StripePages, closed: Set<string>): Promise<boolean> {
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
      if (expiry.status === 'already_completed' && !setup) options.paymentsInProgress();
      if (expiry.status === 'uncertain') {
        // The provider hides why. Ask Stripe again for its answer, and expire only a session tagged for this gym.
        const path = '/v1/checkout/sessions/' + encodeURIComponent(id);
        const session = await transport.request({ method: 'GET', path });
        if ((session.metadata as { gym_id?: unknown } | undefined)?.gym_id !== gymId) { reachable = false; return; }
        if (session.status === 'complete' && !setup) options.paymentsInProgress();
        if (session.status === 'open') await transport.request({ method: 'POST', path: path + '/expire', params: {} });
      }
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
    const { gymId } = context, closed = new Set<string>();
    const origin = await options.origin(gymId);
    for (let round = 1; ; round++) {
      const { config, pages } = await scope(gymId, async (tx) => {
        const [gym] = await tx.select().from(gyms).where(eq(gyms.id, gymId));
        if (!gym) throw new AppError('not_found', 'Gym not found');
        assertRevised(gym.revision === input.revision ? [gym] : []);
        await assertQuiet(tx, gym, closed);
        return { config: readStripeConfig(options.key, gym.stripeConfig, gymId), pages: await openPages(tx) };
      });
      const reachable = await closePages(gymId, config, pages, closed);
      if (!reachable && !input.leavePagesOpen)
        throw new AppError('conflict', 'Stripe refused the stored key, so open payment pages could not be closed', { stripe: ['pages_open'] });
      // Read again under the gym row lock: the endpoint check may have replaced the endpoint meanwhile.
      let removed = null as StripeConfig | null;
      try {
        await options.save(context, input.revision, async (before, tx) => {
          const events = await assertQuiet(tx, before, closed);
          const dropped = await dropPages(tx, gymId, userId, closed, !reachable);
          await finishStripeEvents(tx, gymId, events, clock.now());
          removed = readStripeConfig(options.key, before.stripeConfig, gymId);
          const mode = removed?.mode ?? null;
          return { set: { stripeConfig: null }, action: stripeRemovedAction, before: { mode, endpointId: removed?.endpointId ?? null },
            after: () => ({ mode: null, endpointId: null, ...dropped }),
            recorded: (tx, audit) => recordStripeSave(tx, gymId, { auditId: audit.id, before: mode, after: null }) };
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
