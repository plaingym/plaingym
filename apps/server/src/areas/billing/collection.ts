// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import { invoiceDisputeRecords, invoices, payments, refunds, type Transaction } from '@plaingym/db';
import { refundReleased, stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { takenByDisputes } from './dispute-records.js';
import { stripeAmounts } from './refused-checkout.js';

type InvoiceRow = typeof invoices.$inferSelect;

/**
 * The invoice a lost dispute first reversed (`original`), the one-offs staff made to collect that money again, oldest
 * first, and what is left to collect: everything reversed on all of them, since such a one-off can be disputed too, less
 * what those that aren't void ask for (`askedCents`). A paid one that staff refunded stays counted: they gave that money
 * back themselves. A reversed test payment moved no money, so a live gym never collects it, and a one-off made for it in
 * test mode takes nothing off what is left of the others.
 */
export async function collection(tx: Transaction, original: InvoiceRow) {
  const made = await tx.select().from(invoices).where(eq(invoices.collectsInvoiceId, original.id)).orderBy(asc(invoices.number));
  // The lost disputes of them all, in the order their reversals were recorded.
  const taken = await tx.select({ invoiceId: invoiceDisputeRecords.invoiceId, paymentId: invoiceDisputeRecords.paymentId,
    disputedAmountCents: invoiceDisputeRecords.disputedAmountCents, amountCents: invoiceDisputeRecords.reversedAmountCents,
    reference: payments.reference }).from(invoiceDisputeRecords).innerJoin(payments, eq(payments.id, invoiceDisputeRecords.paymentId))
    .where(and(inArray(invoiceDisputeRecords.invoiceId, [original.id, ...made.map(row => row.id)]), eq(payments.accepted, true),
      isNotNull(invoiceDisputeRecords.reversedAt)))
    .orderBy(asc(invoiceDisputeRecords.reversedAt), asc(invoiceDisputeRecords.id));
  const total = (test: boolean) => taken.filter(row => (row.reference === stripeTestPaymentReference) === test)
    .reduce((sum, row) => sum + (row.amountCents ?? 0), 0);
  const asked = made.filter(row => row.status !== 'void').reduce((sum, row) => sum + row.amountCents, 0);
  const reversed = total(false), askedCents = Math.max(0, asked - total(true));
  return { made, taken, reversed, askedCents, leftCents: Math.max(0, reversed - askedCents) };
}

/**
 * A collection invoice that asks for more than is still owed: of the `amountCents` it asks for, `owedCents` are, and
 * `overCents` are to be given up or back, which is less than the difference when some has already gone back.
 */
export interface OverAsking { number: number; state: 'unpaid' | 'processing' | 'paid'; amountCents: number; owedCents: number; overCents: number }

const states = ['unpaid', 'processing', 'paid'] as const;

/**
 * The collection invoices of `original` that ask for more than is still owed, as after a late refund lowered a reversal.
 * What staff refunded of one counts as given back, so refunding the difference settles it, and so does what Stripe never
 * took or already gave back of a payment staff recorded from a Checkout. The excess is put first on those that aren't paid,
 * newest first, since voiding one moves no money. Billing changes none of them itself.
 */
export async function overAsking(tx: Transaction, original: InvoiceRow): Promise<OverAsking[]> {
  const { made, taken, reversed, askedCents } = await collection(tx, original);
  const standing = made.filter(row => row.status !== 'void');
  if (!standing.length) return [];
  const paid = await tx.select().from(payments).where(and(inArray(payments.invoiceId, standing.map(row => row.id)), eq(payments.accepted, true)));
  const returned = (await tx.select({ paymentId: refunds.paymentId, amountCents: refunds.amountCents, status: refunds.status }).from(refunds)
    .where(inArray(refunds.paymentId, paid.map(row => row.id)))).filter(refund => !refundReleased(refund));
  const sum = (rows: readonly { amountCents: number | null }[]) => rows.reduce((total, row) => total + (row.amountCents ?? 0), 0);
  // Per collection invoice, what the gym doesn't hold of its payments: refunded, lost to a dispute, or never kept by Stripe
  // (`stripeAmounts`). All of that but what disputes took gave the excess back. So a refund of a payment that a dispute of
  // its own took didn't: it only lowered that reversal, so what it returned is owed no longer.
  const gone = new Map<string, number>();
  let excess = askedCents - reversed;
  for (const payment of paid) {
    const amounts = (await stripeAmounts(tx, payment.invoiceId))(payment);
    const disputed = sum(takenByDisputes(amounts, taken.filter(row => row.paymentId === payment.id).map(row => row.disputedAmountCents))
      .map(amountCents => ({ amountCents })));
    const held = Math.max(0, amounts.chargedCents - disputed - sum(returned.filter(row => row.paymentId === payment.id)));
    excess -= Math.max(0, payment.amountCents - disputed - held);
    gone.set(payment.invoiceId, (gone.get(payment.invoiceId) ?? 0) + payment.amountCents - held);
  }
  const ranked = standing.map(row => ({ row, state: row.status === 'open' || row.status === 'past_due' ? 'unpaid' as const
    : row.status === 'processing' ? 'processing' as const : 'paid' as const }))
    .sort((a, b) => states.indexOf(a.state) - states.indexOf(b.state) || b.row.number! - a.row.number!);
  const asking: OverAsking[] = [];
  for (const { row, state } of ranked) {
    // What the gym still holds of it, or it still asks for.
    const held = row.amountCents - (gone.get(row.id) ?? 0);
    const overCents = Math.min(excess, held);
    if (overCents <= 0) continue;
    excess -= overCents;
    asking.push({ number: row.number!, state, amountCents: row.amountCents, owedCents: held - overCents, overCents });
  }
  return asking;
}
