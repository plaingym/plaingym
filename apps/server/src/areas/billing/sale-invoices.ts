// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, ne } from 'drizzle-orm';
import { invoices, payments, privateBookings, refunds, type Transaction } from '@plaingym/db';
import { chargedAmounts, recordedCheckouts, unrefundable } from './refused-checkout.js';
import { lockInvoice, type InvoiceRow } from './transitions/store.js';

/**
 * A sale (a class pack, a private lesson pack, a private lesson) names one invoice. When a lost dispute took its payment
 * back, staff can collect that money again on one-offs that name the sale's invoice (`invoices.collects_invoice_id`,
 * `collect-again.ts`). Those pay for the same sale, so what comes back for it is read from all of them, void ones aside.
 */
export const soldInvoiceId = (invoice: Pick<InvoiceRow, 'id' | 'collectsInvoiceId'>) => invoice.collectsInvoiceId ?? invoice.id;

const collecting = (tx: Transaction, invoiceIds: readonly string[]) => tx.select().from(invoices)
  .where(and(inArray(invoices.collectsInvoiceId, [...invoiceIds]), ne(invoices.status, 'void'))).orderBy(asc(invoices.number), asc(invoices.id));
/** The invoices that collect these invoices' reversed money again, oldest first, without void ones. */
export const collectingInvoices = async (tx: Transaction, invoiceIds: readonly string[]): Promise<InvoiceRow[]> =>
  invoiceIds.length ? collecting(tx, invoiceIds) : [];

/** The sale's own invoice, then those that collect its money again; empty when there is no such invoice. */
export async function saleInvoices(tx: Transaction, invoiceId: string): Promise<InvoiceRow[]> {
  const sold = await tx.select().from(invoices).where(eq(invoices.id, invoiceId));
  return sold.length ? [...sold, ...await collecting(tx, [invoiceId])] : [];
}
/** The same, locked: the sale's own invoice always comes first, which also keeps a new one from being made meanwhile. */
export async function lockSaleInvoices(tx: Transaction, invoiceId: string): Promise<[InvoiceRow, ...InvoiceRow[]]> {
  return [await lockInvoice(tx, invoiceId), ...await collecting(tx, [invoiceId]).for('update')];
}

/** The cancelled private lessons sold on this invoice (a sale's own, `soldInvoiceId`) whose payment comes back, so none of it is collected again. */
export async function returnedLessons(tx: Transaction, invoiceId: string): Promise<string[]> {
  const rows = await tx.select({ id: privateBookings.id }).from(privateBookings).where(and(eq(privateBookings.invoiceId, invoiceId),
    eq(privateBookings.status, 'cancelled'), eq(privateBookings.cancelReturned, true)));
  return rows.map(row => row.id);
}

/** Answers for payments of several invoices what `read` answers for those of one. */
export async function byInvoice<P, T>(tx: Transaction, invoiceIds: readonly string[], read: (tx: Transaction, invoiceId: string) => Promise<(payment: P) => T>) {
  const answers = new Map<string, (payment: P) => T>();
  for (const id of invoiceIds) answers.set(id, await read(tx, id));
  return (payment: P & { invoiceId: string }) => answers.get(payment.invoiceId)!(payment);
}

type SoldInvoice = Pick<InvoiceRow, 'id' | 'status' | 'amountCents' | 'reversedCents'>;
/**
 * Which of these sales' invoices stand refunded in full, so that a pack they paid for gives up its credits: by their status,
 * and once their money was collected again, when refunds have returned the sale's whole price and the gym holds nothing of
 * any of its payments. Only refunds count towards the price, never what a lost dispute took: that alone takes no credits back.
 * `packSaleRefundedInFull` (`packages/db`, the household's private lesson reads) has the same rule in SQL.
 */
export async function refundedInFull(tx: Transaction, sold: readonly SoldInvoice[]): Promise<Set<string>> {
  const made = await collectingInvoices(tx, sold.map(row => row.id)), refunded = new Set<string>();
  for (const invoice of sold) {
    const again = made.filter(row => row.collectsInvoiceId === invoice.id);
    if (again.length ? await allReturned(tx, invoice, again) : invoice.status === 'refunded') refunded.add(invoice.id);
  }
  return refunded;
}
async function allReturned(tx: Transaction, sold: SoldInvoice, again: readonly SoldInvoice[]) {
  const all = [sold, ...again], ids = all.map(row => row.id);
  const paid = await tx.select().from(payments).where(and(inArray(payments.invoiceId, ids), eq(payments.accepted, true)));
  const returned = (await tx.select({ amountCents: refunds.amountCents }).from(refunds)
    .where(and(inArray(refunds.paymentId, paid.map(row => row.id)), eq(refunds.status, 'succeeded')))).reduce((sum, row) => sum + row.amountCents, 0);
  const notCharged = await byInvoice(tx, ids, async (inner, id) => {
    const checkouts = await recordedCheckouts(inner, id);
    return (row: typeof payments.$inferSelect) => unrefundable(row, checkouts.get(row.paymentIntentId ?? '')).notChargedCents;
  });
  // The price as an invoice's own refunded status counts it: without what Stripe never took of a recorded Checkout.
  const price = paid.reduce((left, row) => left - notCharged(row), sold.amountCents);
  if (returned < price) return false;
  const charged = await byInvoice(tx, ids, chargedAmounts);
  return paid.reduce((sum, row) => sum + charged(row), 0) - all.reduce((sum, row) => sum + row.reversedCents, 0) - returned <= 0;
}
