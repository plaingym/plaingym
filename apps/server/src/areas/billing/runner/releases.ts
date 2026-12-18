// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { forGym, invoices } from '@plaingym/db';
import type { MutationContext } from '../../../core/interfaces/common.js';
import type { Payments } from '../../../infra/payments/index.js';
import { openCheckoutReview } from '../refused-checkout.js';
import type { createReconciliation } from './reconciliation.js';

type Reconciliation = Pick<ReturnType<typeof createReconciliation>, 'apply' | 'checkout'>;
export async function releaseActionNeeded(gymId: string, intentId: string, provider: Payments,
  reconciliation: Reconciliation, context: MutationContext): Promise<'released' | 'paid'> {
  const outcome = await provider.cancelCharge(intentId);
  if (!await reconciliation.apply(gymId, outcome, context)) throw new Error('Action-needed intent remains unresolved');
  if (outcome.status === 'succeeded') return 'paid';
  if (outcome.status !== 'failed' || outcome.code !== 'canceled') throw new Error('Action-needed intent was not cancelled');
  return 'released';
}

/**
 * Expires the invoice's stored Checkout and reconciles it, so the invoice can be collected another way. `review`: a
 * completed Checkout of it waits for staff, which is no Stripe outage: asking again changes nothing until they settle it.
 * One already under review is answered without asking Stripe.
 */
export async function releaseCheckout(gymId: string, invoiceId: string, sessionId: string, provider: Payments,
  reconciliation: Reconciliation, scope: typeof forGym, context: MutationContext): Promise<'released' | 'paid' | 'changed' | 'processing' | 'review'> {
  const waiting = () => scope(gymId, async tx => await openCheckoutReview(tx, invoiceId) !== undefined);
  if (await waiting()) return 'review';
  const expiry = await provider.expireCheckout(sessionId);
  if (!await reconciliation.checkout(gymId, sessionId, provider, context)) {
    if (await waiting()) return 'review';
    const current = await scope(gymId, async tx => (await tx.select().from(invoices).where(eq(invoices.id, invoiceId)))[0]);
    // The expired-Checkout webhook can clear this very session before reconciliation reads it.
    // Released only when the provider confirmed the expiry and no other session took its place.
    if (expiry.status === 'expired' && current && current.checkoutSessionId === null
      && ['open', 'past_due'].includes(current.status)) return 'released';
    // A payment that landed between the expiry and this read answers as paid, as the reconciled branch does.
    if (current && ['paid', 'partially_refunded', 'refunded'].includes(current.status)) return 'paid';
    // A bank debit that completed in that window leaves the invoice processing: it waits for the debit to settle.
    if (current?.status === 'processing') return 'processing';
    if (current?.checkoutSessionId !== sessionId) return 'changed';
    throw new Error('Checkout must be reconciled before collecting payment');
  }
  const current = await scope(gymId, async tx => (await tx.select().from(invoices).where(eq(invoices.id, invoiceId)))[0]);
  if (current && ['paid', 'partially_refunded', 'refunded'].includes(current.status)) return 'paid';
  if (current?.status === 'processing') return 'processing';
  if (current?.checkoutSessionId) return 'changed';
  return 'released';
}
