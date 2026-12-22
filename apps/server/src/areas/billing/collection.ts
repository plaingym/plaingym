// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import { invoiceDisputeRecords, invoices, payments, refunds, type Transaction } from '@plaingym/db';
import { refundReleased, stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { takenByDisputes } from './dispute-records.js';
import { stripeAmounts } from './refused-checkout.js';

type InvoiceRow = typeof invoices.$inferSelect;
const sum = (rows: readonly { amountCents: number | null }[]) => rows.reduce((total, row) => total + (row.amountCents ?? 0), 0);

/**
 * The invoice a lost dispute first reversed (`original`), the one-offs staff made to collect that money again, oldest
 * first, and what is left to collect: everything reversed on all of them, since such a one-off can be disputed too, less
 * what those that aren't void ask for (`askedCents`). A refund of a paid one takes off only what it gave back of an
 * overcharge (`refunds.overcharge_cents`), pending ones too: the rest was goodwill, so it stays counted, as does all of a
 * refund from before that was stored. A reversed test payment moved no money, so a live gym never collects it, and a
 * one-off made for it in test mode takes nothing off what is left of the others.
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
  const standing = made.filter(row => row.status !== 'void'), asked = sum(standing);
  const given = await tx.select({ amountCents: refunds.amountCents, overchargeCents: refunds.overchargeCents, status: refunds.status }).from(refunds)
    .innerJoin(payments, eq(payments.id, refunds.paymentId))
    .where(and(inArray(payments.invoiceId, standing.map(row => row.id)), eq(payments.accepted, true), isNotNull(refunds.overchargeCents)));
  const givenBack = given.filter(refund => !refundReleased(refund))
    .reduce((total, refund) => total + Math.min(refund.amountCents, refund.overchargeCents!), 0);
  const reversed = total(false), askedCents = Math.max(0, asked - givenBack - total(true));
  return { made, taken, reversed, askedCents, leftCents: Math.max(0, reversed - askedCents) };
}

/**
 * A collection invoice that asks for more than is still owed: of the `amountCents` it asks for, `owedCents` are, and
 * `overCents` are to be given up or back, which is less than the difference when some has already gone back.
 */
export interface OverAsking { number: number; state: 'unpaid' | 'processing' | 'paid'; amountCents: number; owedCents: number; overCents: number }

const states = ['unpaid', 'processing', 'paid'] as const;

/**
 * By how much the collection invoices of `original` that aren't void (`standing`) together ask for more than is still owed
 * (`excess`, less than nothing while something is left to collect), what the gym still holds of each of their payments
 * (`held`, by payment ID), and what it doesn't of each invoice's (`gone`, by invoice ID), of which `goodwill` is what
 * refunds returned beyond an overcharge. What gave the excess back counts no longer: that part of a refund (`collection`),
 * all of a refund from before its part was stored, and what Stripe never took or already gave back of a payment staff
 * recorded from a Checkout.
 */
async function asking(tx: Transaction, original: InvoiceRow) {
  const { made, taken, reversed, askedCents } = await collection(tx, original);
  const standing = made.filter(row => row.status !== 'void');
  const held = new Map<string, number>(), gone = new Map<string, number>(), goodwill = new Map<string, number>();
  let excess = askedCents - reversed;
  if (!standing.length) return { standing, excess, held, gone, goodwill };
  const paid = await tx.select().from(payments).where(and(inArray(payments.invoiceId, standing.map(row => row.id)), eq(payments.accepted, true)));
  const returned = (await tx.select({ paymentId: refunds.paymentId, amountCents: refunds.amountCents, status: refunds.status,
    overchargeCents: refunds.overchargeCents }).from(refunds).where(inArray(refunds.paymentId, paid.map(row => row.id))))
    .filter(refund => !refundReleased(refund));
  for (const payment of paid) {
    const amounts = (await stripeAmounts(tx, payment.invoiceId))(payment), own = returned.filter(row => row.paymentId === payment.id);
    const disputed = sum(takenByDisputes(amounts, taken.filter(row => row.paymentId === payment.id).map(row => row.disputedAmountCents))
      .map(amountCents => ({ amountCents })));
    const left = (refunded: typeof own) => Math.max(0, amounts.chargedCents - disputed - sum(refunded));
    // A refund of a payment that a dispute of its own took gave no excess back: it only lowered that reversal, so what it
    // returned is owed no longer.
    excess -= Math.max(0, payment.amountCents - disputed - left(own.filter(row => row.overchargeCents === null)));
    held.set(payment.id, left(own));
    gone.set(payment.invoiceId, (gone.get(payment.invoiceId) ?? 0) + payment.amountCents - left(own));
    goodwill.set(payment.invoiceId, own.reduce((total, row) => total + Math.max(0, row.amountCents - (row.overchargeCents ?? row.amountCents)),
      goodwill.get(payment.invoiceId) ?? 0));
  }
  return { standing, excess, held, gone, goodwill };
}

/**
 * How much of a payment of `invoice` a refund can give back as an overcharge: what the invoices collecting the same money
 * ask for beyond what is owed, as far as the gym holds this payment. Nothing for a payment that never settled its invoice,
 * and for an invoice that collects no lost money again. The caller of a write holds the original invoice's lock
 * (`lockRefundInvoice`), so no other refund of these invoices counts the same overcharge.
 */
export async function overchargedAmounts(tx: Transaction, invoice: InvoiceRow): Promise<(payment: { id: string }) => number> {
  if (!invoice.collectsInvoiceId) return () => 0;
  const [original] = await tx.select().from(invoices).where(eq(invoices.id, invoice.collectsInvoiceId));
  const { excess, held } = await asking(tx, original!);
  return payment => Math.max(0, Math.min(excess, held.get(payment.id) ?? 0));
}

/**
 * The collection invoices of `original` that ask for more than is still owed, as after a late refund lowered a reversal.
 * Refunding the difference as an overcharge settles it; a goodwill refund doesn't. The excess is put first on those that
 * aren't paid, newest first, since voiding one moves no money. Billing changes none of them itself.
 */
export async function overAsking(tx: Transaction, original: InvoiceRow): Promise<OverAsking[]> {
  const { standing, gone, goodwill, excess: total } = await asking(tx, original);
  let excess = total;
  const ranked = standing.map(row => ({ row, state: row.status === 'open' || row.status === 'past_due' ? 'unpaid' as const
    : row.status === 'processing' ? 'processing' as const : 'paid' as const }))
    .sort((a, b) => states.indexOf(a.state) - states.indexOf(b.state) || b.row.number! - a.row.number!);
  const over: OverAsking[] = [];
  for (const { row, state } of ranked) {
    // What the gym still holds of it, or it still asks for.
    const held = row.amountCents - (gone.get(row.id) ?? 0);
    const overCents = Math.min(excess, held);
    if (overCents <= 0) continue;
    excess -= overCents;
    // A goodwill refund lowered what the gym holds, not what is owed.
    over.push({ number: row.number!, state, amountCents: row.amountCents, owedCents: held - overCents + (goodwill.get(row.id) ?? 0), overCents });
  }
  return over;
}
