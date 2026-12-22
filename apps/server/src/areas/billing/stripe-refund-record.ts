// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { refunds, uuidv7, type forGym, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import type { EnsureCaughtUp } from '../../core/audit-catchup.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { processorPaymentsLeftToStaff } from './alerts/refund-owed.js';
import { paymentConflict } from './payments.errors.js';
import { loadInvoice, presentInvoice } from './payments.js';
import { applyRefund } from './transitions/refunds.js';
import { audit } from './transitions/store.js';

export const stripeRefundRecorded = 'billing.invoice.stripe_refund_recorded';

/** What staff can record as already refunded in Stripe on this invoice; undefined when nothing is left or a refund is pending. */
export async function stripeRefundLeft(tx: Transaction, invoiceId: string) {
  const left = await processorPaymentsLeftToStaff(tx, invoiceId);
  return left.some(row => row.pending) ? undefined : left.reduce((sum, row) => sum + row.amountCents, 0) || undefined;
}

/**
 * Records that staff already refunded, in the Stripe Dashboard, everything the card and bank-debit payments of a
 * cancelled private lesson still hold, when that refund was left to them: by a Stripe disconnect, or because Stripe took
 * the payment in another currency (`processorPaymentsLeftToStaff`). Nothing is sent to Stripe. Each
 * payment gets one succeeded refund with no processor ID, under the invoice lock; when Stripe reports the refund itself,
 * `applyProcessorRefund` matches it to that row instead of counting the money again.
 */
export function createStripeRefundRecord({ scope, clock, caughtUp }: { scope: typeof forGym; clock: Clock; caughtUp: EnsureCaughtUp }) {
  return async (context: MutationContext, invoiceId: string, input: c.RecordStripeRefundRequest) => {
    const request = c.recordStripeRefundRequestSchema.parse(input);
    // As for a refund made in the app: whether a payment is a duplicate may be only in audit rows.
    await caughtUp(context.gymId);
    return scope(context.gymId, async tx => {
      // In the order `lockRefundInvoice` takes them.
      const { collectsInvoiceId } = await loadInvoice(tx, invoiceId);
      if (collectsInvoiceId) await loadInvoice(tx, collectsInvoiceId, true);
      let invoice = await loadInvoice(tx, invoiceId, true);
      const payments = await processorPaymentsLeftToStaff(tx, invoice.id);
      if (payments.some(row => row.pending)) paymentConflict('pending_refund', 'Resolve the pending refund first');
      const left = payments.filter(row => row.amountCents > 0);
      if (!left.length) paymentConflict('stripe_refund_not_left', 'No card or bank payment on this invoice is left for staff to refund in Stripe');
      if (request.currency !== invoice.currency || request.amountCents !== left.reduce((sum, row) => sum + row.amountCents, 0))
        paymentConflict('stripe_refund_changed', 'The amount left to refund has changed; check the invoice again');
      const refundIds: string[] = [];
      for (const { payment, amountCents } of left) {
        const refundId = uuidv7();
        await applyRefund(tx, context, clock, invoice, { invoiceId: invoice.id, paymentId: payment.id, refundId, amountCents,
          currency: payment.currency, status: 'succeeded' }, {}, []);
        await tx.update(refunds).set({ reason: c.refundedInStripeReason, staffRequestedAt: clock.now() }).where(eq(refunds.id, refundId));
        refundIds.push(refundId);
        // The next payment's refund counts on the status this one left.
        invoice = await loadInvoice(tx, invoice.id);
      }
      await audit(tx, context, clock, stripeRefundRecorded, 'invoice', invoice.id, { ...request, refundIds });
      return presentInvoice(invoice);
    });
  };
}
