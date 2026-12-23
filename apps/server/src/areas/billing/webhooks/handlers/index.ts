// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, gt, or } from 'drizzle-orm';
import { z } from 'zod';
import { forGym, gymRestores, households, invoices, paymentAttempts, payments, signedLinkSessions, uuidv7 } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { clock as defaultClock } from '../../../../core/clock.js';
import { logWarn } from '../../../../core/log.js';
import type { BillingInvoiceTransitions } from '../../transitions/index.js';
import type { ChargeOutcome, CheckoutSession, Dispute, PaymentMetadata, Payments, PaymentObjectReference, Refund } from '../../../../infra/payments/index.js';
import type { WebhookHandler, WebhookInbox } from '../inbox.js';
import { applyChargeOutcome } from '../../transitions/outcomes.js';
import { audit } from '../../transitions/store.js';
import { createDisputeRefundWriter, type DisputeRefundOptions } from '../../disputes-refunds.js';
import { recordExpiredSessions } from '../../expired-sessions.js';
import { createCardHandlers } from './methods.js';
import { stripeWriteScope } from '../../stripe-writes.js';

export const billingWebhookTypes = [
  'payment_intent.succeeded', 'payment_intent.payment_failed', 'payment_intent.requires_action', 'payment_intent.processing',
  'checkout.session.completed', 'checkout.session.expired', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed',
  'setup_intent.succeeded', 'payment_method.updated', 'payment_method.automatically_updated',
  'charge.refunded', 'refund.created', 'refund.updated', 'refund.failed',
  'charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed',
] as const;
export interface HandlerOptions {
  transitions: BillingInvoiceTransitions;
  afterCheckoutRecorded?(gymId: string, linkId: string, sessionId: string): Promise<void>;
  disputeAlerts?: DisputeRefundOptions['disputeAlerts'];
  scope?: typeof forGym;
  clock?: Clock;
}
export async function readCurrent(provider: Payments, reference: PaymentObjectReference) {
  if (reference.kind === 'charge') return { kind: 'charge' as const,
    object: await provider.findCharge({ kind: 'charge', id: reference.id }, { includeSuccessTime: true }) };
  const result = await provider.readPaymentObject(reference);
  if (result.status !== 'found' || result.value.kind !== reference.kind)
    throw new Error('Webhook payment object is unresolved');
  return result.value;
}
function successTime(outcome: Extract<ChargeOutcome, { status: 'succeeded' }>): string {
  if (!outcome.succeededAt || !Number.isFinite(outcome.succeededAt.getTime())) throw new Error('Payment success time is unresolved');
  return outcome.succeededAt.toISOString();
}
/** This database has neither the invoice nor the attempt a payment names. `handle` decides whether a restore lost them. */
class PaymentUnknown extends Error {
  constructor(readonly outcome: Exclude<ChargeOutcome, { status: 'unknown' }>) { super('Webhook invoice is unresolved'); }
}
/** Current objects only; a missing dependency stays retryable in the inbox. */
export function registerBillingWebhookHandlers(inbox: Pick<WebhookInbox, 'register'>, options: HandlerOptions) {
  const scope = stripeWriteScope(options.scope ?? forGym), clock = options.clock ?? defaultClock;
  const system = (gymId: string) => ({ gymId, actor: { kind: 'system' as const } });
  const cards = createCardHandlers({ scope, clock });
  const writer = createDisputeRefundWriter({ ...options, scope, clock });
  type UnlinkedReason = 'Checkout link gym mismatch' | 'Webhook payment object is unresolved'
    | 'Checkout link session is unresolved' | 'Checkout link session mismatch' | 'Checkout link association is unresolved';
  async function linkCompletion(gymId: string, provider: Payments, metadata: PaymentMetadata,
    reference: PaymentObjectReference, checkout?: CheckoutSession): Promise<{ status: 'done' } | { status: 'unlinked'; reason: UnlinkedReason }> {
    const linkId = metadata.linkId;
    if (!linkId || !options.afterCheckoutRecorded) return { status: 'done' }; // Checkouts issued without link metadata retain their existing behavior.
    if (metadata.gymId !== gymId) return { status: 'unlinked', reason: 'Checkout link gym mismatch' };
    // Only the exact link's recorded Checkout sessions may locate a session.
    const starts = await scope(gymId, tx => tx.select({ sessionId: signedLinkSessions.sessionId }).from(signedLinkSessions)
      .where(and(eq(signedLinkSessions.gymId, gymId), eq(signedLinkSessions.linkId, linkId))));
    const ids = new Set(starts.map(({ sessionId }) => sessionId));
    let unresolved = false;
    for (const id of ids) {
      if (checkout && id !== checkout.id) continue;
      let current;
      if (checkout) current = { kind: 'checkout' as const, object: checkout };
      else {
        const result = await provider.readPaymentObject({ kind: 'checkout', id });
        // Another recorded session of the same link may still be the one that completes it.
        if (result.status === 'unknown') { unresolved = true; continue; }
        current = result.value;
      }
      if (current.kind !== 'checkout') return { status: 'unlinked', reason: 'Checkout link session is unresolved' };
      const session = current.object;
      if ((reference.kind === 'setup' && session.setupId !== reference.id)
        || (reference.kind === 'charge' && session.chargeId !== reference.id)) continue;
      if (session.metadata.gymId !== gymId || session.metadata.linkId !== linkId)
        return { status: 'unlinked', reason: 'Checkout link session mismatch' };
      // A successful intent can be visible before Checkout's terminal state. Its
      // session-completed event performs link completion after that state catches up.
      if (reference.kind === 'charge' && session.status !== 'complete') return { status: 'done' };
      if (session.status !== 'complete') throw new Error('Checkout link session mismatch');
      await options.afterCheckoutRecorded(gymId, linkId, session.id);
      return { status: 'done' };
    }
    return { status: 'unlinked', reason: unresolved ? 'Webhook payment object is unresolved' : 'Checkout link association is unresolved' };
  }
  async function afterCheckoutRecorded(gymId: string, provider: Payments, metadata: PaymentMetadata,
    reference: PaymentObjectReference, checkout?: CheckoutSession) {
    const outcome = await linkCompletion(gymId, provider, metadata, reference, checkout);
    if (outcome.status === 'done') return;
    // Keep literal fixed texts here so the inbox failure-reason check stays in sync with handler throws.
    switch (outcome.reason) {
      case 'Checkout link gym mismatch': throw new Error('Checkout link gym mismatch');
      case 'Webhook payment object is unresolved': throw new Error('Webhook payment object is unresolved');
      case 'Checkout link session is unresolved': throw new Error('Checkout link session is unresolved');
      case 'Checkout link session mismatch': throw new Error('Checkout link session mismatch');
      case 'Checkout link association is unresolved': throw new Error('Checkout link association is unresolved');
    }
  }
  /**
   * `skip` names the paths where a payment already stored on the matched invoice (which the single-invoice check below
   * ties to the intent) stands without the customer check, since the owner may have recorded a debit under another
   * customer: `returns` on the refund and dispute paths, `replay` for a succeeded intent whose payment is stored, which
   * records nothing again. Wherever a payment would be recorded the customer must be the household's.
   */
  async function match(gymId: string, outcome: ChargeOutcome, skip?: 'returns' | 'replay') {
    if (outcome.status === 'unknown') throw new Error('Webhook PaymentIntent is unresolved');
    if (outcome.metadata.gymId !== gymId) throw new Error('Webhook payment gym mismatch');
    return scope(gymId, async tx => {
      const attempt = (await tx.select().from(paymentAttempts).where(eq(paymentAttempts.paymentIntentId, outcome.id)))[0];
      const payment = (await tx.select().from(payments).where(or(eq(payments.paymentIntentId, outcome.id),
        ...(outcome.latestChargeId ? [eq(payments.chargeId, outcome.latestChargeId)] : []))))[0];
      const ids = new Set([outcome.metadata.invoiceId, attempt?.invoiceId, payment?.invoiceId].filter(Boolean));
      if (ids.size !== 1) throw new Error('Webhook invoice is unmatched or ambiguous');
      const invoice = (await tx.select().from(invoices).where(eq(invoices.id, [...ids][0]!)))[0];
      if (!invoice) {
        const named = z.uuid().safeParse(outcome.metadata.attemptId).data;
        const known = attempt ?? payment
          ?? (named && (await tx.select({ id: paymentAttempts.id }).from(paymentAttempts).where(eq(paymentAttempts.id, named)))[0]);
        if (!known) throw new PaymentUnknown(outcome);
        throw new Error('Webhook invoice is unresolved');
      }
      const household = (await tx.select().from(households).where(eq(households.id, invoice.householdId)))[0];
      const recorded = payment?.invoiceId === invoice.id && (skip === 'returns' || (skip === 'replay' && outcome.status === 'succeeded'));
      if (!household || (household.stripeCustomerId !== outcome.customerId && !recorded))
        throw new Error('Webhook payment customer mismatch');
      if (outcome.metadata.attemptId && outcome.metadata.attemptId !== attempt?.id)
        throw new Error('Webhook attempt is unresolved');
      // A stored payment under another customer is already complete: the stored row stands and nothing is applied again.
      return { invoice, attempt, payment, standing: !!household && household.stripeCustomerId !== outcome.customerId && recorded };
    });
  }
  /** False when the payment is a completed Checkout's that staff must settle or have settled: its report records nothing. */
  async function applyIntent(gymId: string, outcome: ChargeOutcome): Promise<boolean> {
    if (outcome.status !== 'unknown' && (await options.transitions.refuseCheckout(system(gymId), { outcome })).status !== 'matches') return false;
    const matched = await match(gymId, outcome, 'replay');
    if (outcome.status === 'unknown') throw new Error('Webhook PaymentIntent is unresolved');
    if (matched.standing) return true;
    if (matched.invoice.amountCents !== outcome.amount || matched.invoice.currency !== outcome.currency.toUpperCase())
      throw new Error('Webhook payment amount mismatch');
    if (matched.attempt && outcome.paymentMethodType && outcome.paymentMethodType !== 'card' && outcome.paymentMethodId
      && matched.attempt.savedPaymentMethod !== outcome.paymentMethodId) throw new Error('Webhook bank account mismatch');
    if (!matched.attempt && (outcome.status === 'action_required' || outcome.status === 'pending')) return true;
    await applyChargeOutcome(options.transitions, system(gymId), {
      invoiceId: matched.invoice.id, paymentId: matched.payment?.id ?? uuidv7(),
      ...(matched.attempt ? { attemptId: matched.attempt.id } : {}),
      paidAt: outcome.status === 'succeeded' ? successTime(outcome) : clock.now().toISOString(),
    }, { ...outcome, metadata: { ...outcome.metadata, invoiceId: matched.invoice.id } });
    return true;
  }
  /**
   * The recorded payment behind a refund or dispute, recording its succeeded intent first when needed; null when a
   * completed Checkout's review leaves nothing to record (`writer.reviewed`).
   */
  async function parentPayment(gymId: string, provider: Payments, intentId: string, dispute?: Dispute) {
    const reviewed = await writer.reviewed(gymId, intentId, provider, dispute), kind = dispute ? 'Dispute' : 'Refund';
    if (reviewed?.status === 'payment') return reviewed.payment;
    if (reviewed) return null;
    // The adapter's chargeId on refunds/disputes is their parent PaymentIntent, including dashboard objects.
    const { outcome, payment } = await writer.parentPayment(gymId, provider, intentId, success => applyIntent(gymId, success));
    await match(gymId, outcome, 'returns');
    if (!payment) throw new Error(`${kind} payment is unresolved`);
    return payment;
  }
  async function applyRefund(gymId: string, provider: Payments, refund: Refund) {
    const payment = await parentPayment(gymId, provider, refund.chargeId);
    if (payment && !await writer.refund(gymId, payment, refund, provider)) throw new Error('Refund payment mismatch');
  }
  /**
   * Closes the page the invoice stores when another one of its pages took money, such as one a Stripe disconnect left open:
   * the payer must not pay twice. A page that was paid meanwhile has its own event.
   */
  async function closeOtherPage(gymId: string, provider: Payments, invoiceId: string, paidSessionId: string) {
    const [invoice] = await scope(gymId, tx => tx.select({ sessionId: invoices.checkoutSessionId }).from(invoices).where(eq(invoices.id, invoiceId)));
    if (!invoice?.sessionId || invoice.sessionId === paidSessionId) return;
    if ((await provider.expireCheckout(invoice.sessionId)).status === 'uncertain') throw new Error('Another Checkout page is unresolved');
  }
  /** Whether the gym was restored after all of these times, so what happened then may be missing here because the snapshot is older. */
  const restoredSince = (gymId: string, times: readonly Date[]) => scope(gymId, async tx => (await tx.select({ id: gymRestores.id }).from(gymRestores)
    .where(and(eq(gymRestores.gymId, gymId), ...times.map(at => gt(gymRestores.completedAt, at)))).limit(1)).length > 0);
  /**
   * An event read back about a payment that a restore lost can never be applied, so it ends unread: the restore check
   * reports the payment itself. Both the payment, when it took money, and the event must be older than the restore. Without
   * those times, or without such a restore, the event goes on failing. So does one a webhook delivers. A later event is
   * news, such as a dispute with a deadline, and the failure is what shows it to staff.
   */
  const handle: WebhookHandler = async (event, context) => {
    try { await apply(event, context); }
    catch (error) {
      if (!(error instanceof PaymentUnknown)) throw error;
      const { outcome } = error, madeAt = outcome.status === 'succeeded' ? outcome.succeededAt : event.createdAt;
      if (event.readBack && event.createdAt && madeAt && await restoredSince(context.gymId, [event.createdAt, madeAt]))
        return { lostPaymentIntentId: outcome.id };
      throw new Error('Webhook invoice is unresolved', { cause: error });
    }
  };
  const apply = async (event: Parameters<WebhookHandler>[0], context: Parameters<WebhookHandler>[1]): Promise<void> => {
    const { gymId, payments: provider } = context;
    if (event.gymId !== gymId) throw new Error('Webhook gym mismatch');
    const expected = event.type.startsWith('payment_intent.') || event.type === 'charge.refunded' ? 'charge'
      : event.type.startsWith('charge.dispute.') ? 'dispute'
      : event.type.startsWith('refund.') ? 'refund'
      : event.type.startsWith('checkout.session.') ? 'checkout'
      : event.type === 'setup_intent.succeeded' ? 'setup' : 'payment_method';
    if (event.objectKind !== expected) throw new Error('Webhook object kind mismatch');
    if (expected === 'payment_method') {
      const found = await provider.readPaymentObject({ kind: expected, id: event.objectId });
      if (found.status === 'unknown') return;
      if (found.value.kind !== 'payment_method') throw new Error('Webhook object kind mismatch');
      const method = found.value.object;
      const collected = await cards.update(gymId, method, event.id, event.readBack);
      if (collected) {
        const current = await readCurrent(provider, { kind: 'setup', id: collected.setupId });
        if (current.kind === 'setup') {
          let outcome: 'succeeded' | 'abandoned' | 'unlinked' | undefined;
          if (current.object.status === 'succeeded') {
            const completion = await linkCompletion(gymId, provider, current.object.metadata, { kind: 'setup', id: current.object.id });
            outcome = completion.status === 'done' ? 'succeeded' : 'unlinked';
          } else if (current.object.status === 'failed') {
            outcome = 'abandoned';
          }
          if (outcome) {
            const terminal = outcome === 'succeeded' ? undefined : outcome;
            if (await cards.markCollectionCompleted(gymId, method.customerId, method.id, collected.setupId, terminal) && terminal) {
              logWarn('billing.payment_method.deferred_collection_ended', {
                gymId, paymentMethodId: method.id, setupId: collected.setupId, outcome: terminal,
              });
            }
          }
        }
      }
      return;
    }
    const current = await readCurrent(provider, { kind: expected, id: event.objectId });
    if (event.type === 'charge.refunded') {
      if (current.kind !== 'charge') throw new Error('Expected PaymentIntent');
      const reviewed = await writer.reviewed(gymId, event.objectId, provider);
      if (reviewed?.status === 'done') return;
      if (!reviewed) await match(gymId, current.object, 'returns');
      const listed = await provider.listRefunds(event.objectId);
      if (!listed.length) throw new Error('Refunded charge has no resolved refunds');
      for (const id of new Set(listed.map(refund => refund.id))) {
        const refreshed = await readCurrent(provider, { kind: 'refund', id });
        if (refreshed.kind !== 'refund' || refreshed.object.chargeId !== event.objectId) throw new Error('Refund parent mismatch');
        await applyRefund(gymId, provider, refreshed.object);
      }
    } else if (current.kind === 'charge') {
      if (await applyIntent(gymId, current.object) && current.object.status === 'succeeded')
        await afterCheckoutRecorded(gymId, provider, current.object.metadata, { kind: 'charge', id: current.object.id });
    } else if (current.kind === 'refund') await applyRefund(gymId, provider, current.object);
    else if (current.kind === 'dispute') {
      const payment = await parentPayment(gymId, provider, current.object.chargeId, current.object);
      if (payment) await writer.dispute(gymId, payment, current.object);
    } else if (current.kind === 'checkout') {
      const session = current.object;
      if (session.status === 'expired') {
        if (session.metadata.gymId !== gymId) throw new Error('Checkout gym mismatch');
        if (session.mode !== 'payment') {
          // Recorded once, whether or not the link that started it is stored yet: with Stripe disconnected, an unpaid
          // join's cleanup can't ask about it. A newly recorded page is audited on its link, or on a fresh target without one.
          await scope(gymId, async tx => {
            const added = (await recordExpiredSessions(tx, gymId, [session.id], clock.now())).length > 0;
            const [start] = await tx.select({ linkId: signedLinkSessions.linkId }).from(signedLinkSessions)
              .where(and(eq(signedLinkSessions.gymId, gymId), eq(signedLinkSessions.sessionId, session.id)));
            if (added) await audit(tx, system(gymId), clock, 'billing.webhook.checkout_expired', start ? 'signed_link' : 'checkout_session',
              start?.linkId ?? uuidv7(), { expiredSessionId: session.id });
          });
          return;
        }
        // Only the invoice still storing this exact session loses its reservation; a newer session keeps its own.
        await scope(gymId, async tx => {
          const [invoice] = await tx.select().from(invoices).where(eq(invoices.checkoutSessionId, session.id)).for('update');
          // Also when no invoice stores it any more: a disconnect may have dropped the page without closing it.
          const added = (await recordExpiredSessions(tx, gymId, [session.id], clock.now())).length > 0;
          if (invoice && ['open', 'past_due'].includes(invoice.status)) {
            await tx.update(invoices).set({ checkoutSessionId: null, checkoutExpiresAt: null }).where(eq(invoices.id, invoice.id));
            await audit(tx, system(gymId), clock, 'billing.webhook.checkout_expired', 'invoice', invoice.id,
              { checkoutSessionId: null, expiredSessionId: session.id });
          } else if (added) {
            await audit(tx, system(gymId), clock, 'billing.webhook.checkout_expired', 'checkout_session', uuidv7(), { expiredSessionId: session.id });
          }
        });
        return;
      }
      if (session.status !== 'complete') return;
      if (session.metadata.gymId !== gymId) throw new Error('Checkout gym mismatch');
      if (session.mode === 'payment') {
        const outcome = await provider.findCharge({ kind: 'checkout', id: session.id }, { includeSuccessTime: true });
        if (outcome.status === 'unknown') throw new Error('Webhook PaymentIntent is unresolved');
        if (outcome.metadata.gymId !== gymId) throw new Error('Webhook payment gym mismatch');
        // A payment that doesn't match its invoice, or that Stripe hasn't finished, waits for staff and ends this event.
        const review = await options.transitions.refuseCheckout(system(gymId), { session, outcome });
        if (review.status === 'open' && review.invoiceId) await closeOtherPage(gymId, provider, review.invoiceId, session.id);
        if (review.status !== 'matches') return;
        const { invoice, payment, standing } = await match(gymId, outcome, 'replay');
        if (outcome.status === 'failed') {
          // Delivery can start after the debit has already failed. Establish the intent once so the
          // failure has its processing predecessor; a replay is ignored by both transitions.
          const identity = { invoiceId: invoice.id, paymentIntentId: outcome.id };
          const processing = await options.transitions.paymentProcessing(system(gymId), identity);
          if (processing.invoice.status === 'processing')
            await afterCheckoutRecorded(gymId, provider, session.metadata, { kind: 'checkout', id: session.id }, session);
          await options.transitions.processingFailed(system(gymId), { ...identity, code: outcome.code });
          return;
        }
        if (!standing) await applyChargeOutcome(options.transitions, system(gymId), { invoiceId: invoice.id, paymentId: payment?.id ?? uuidv7(),
          paidAt: outcome.status === 'succeeded' ? successTime(outcome) : clock.now().toISOString() }, outcome);
        // The other page comes last, and also when a step before it fails: a page Stripe can't close holds back neither the
        // card nor the link, and either way the event is retried until all three are done.
        try {
          // The payment's customer was matched to the household; a session naming another one saves no card under it. A
          // standing payment is another customer's, and so is its card: it is never saved on the household.
          if (session.savesCard && !standing && session.customerId === outcome.customerId) {
            if (!session.paymentMethodId) throw new Error('Collected payment method is unresolved');
            await cards.collect(gymId, provider, session.customerId, session.paymentMethodId, session.mandateId, undefined,
              { readBack: event.readBack });
          }
          await afterCheckoutRecorded(gymId, provider, session.metadata, { kind: 'checkout', id: session.id }, session);
        } finally { await closeOtherPage(gymId, provider, invoice.id, session.id); }
        return;
      } else {
        if (!session.setupId) throw new Error('Completed Checkout setup is unresolved');
        await cards.setup(gymId, provider, session.setupId, { readBack: event.readBack });
      }
      await afterCheckoutRecorded(gymId, provider, session.metadata, { kind: 'checkout', id: session.id }, session);
    } else if (current.kind === 'setup') {
      await cards.setup(gymId, provider, current.object.id, { readBack: event.readBack });
      if (current.object.status === 'succeeded')
        await afterCheckoutRecorded(gymId, provider, current.object.metadata, { kind: 'setup', id: current.object.id });
    }
  };
  for (const type of billingWebhookTypes) inbox.register(type, handle);
  return {
    /**
     * Completes the signed link a recorded payment's Checkout was started from, as that payment's own event does. A failed
     * Stripe read throws, so the caller tries again; a link whose stored data can't complete it, or whose Checkout Stripe
     * doesn't have for this gym (another account since, say), is only logged, since trying again changes nothing.
     */
    async completeLink(gymId: string, provider: Payments, linkId: string, paymentIntentId: string): Promise<void> {
      const outcome = await linkCompletion(gymId, provider, { gymId, linkId }, { kind: 'charge', id: paymentIntentId });
      if (outcome.status === 'done') return;
      logWarn('billing.recorded_debit.link_not_completed', { gymId, linkId, paymentIntentId, reason: outcome.reason });
    },
  };
}
