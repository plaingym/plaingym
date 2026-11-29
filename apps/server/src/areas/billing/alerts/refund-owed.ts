// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
import { invoices, members, payments, privateBookings, privateLessonTypes, refunds, type Transaction } from '@plaingym/db';
import { refundReleased } from '@plaingym/shared/contracts';

/** Methods only the gym itself can give back: the payment service records their refunds but sends no money. */
export const manualPaymentMethods = ['cash', 'check', 'other'] as const;
export const isManualPayment = (method: string) => (manualPaymentMethods as readonly string[]).includes(method);
/** The staff roles that record payments (`payments.record`), so they can hand the money back and record the refund. */
export const refundOwedRoles = ['owner', 'admin', 'front_desk'] as const;
/** Job idempotency key and durable send-state key, both kept permanently: one alert per cancelled booking. */
export const privateRefundOwedKey = (bookingId: string) => `billing.alert.private_refund_owed:${bookingId}`;

/** What is still owed back on an invoice's manual payments: each one less its refunds that weren't released. */
export async function manualPaymentsOwed(tx: Transaction, invoiceId: string) {
  const rows = await tx.select().from(payments)
    .where(and(eq(payments.invoiceId, invoiceId), inArray(payments.method, [...manualPaymentMethods]))).orderBy(asc(payments.id));
  if (!rows.length) return { amountCents: 0, currency: null };
  const kept = await tx.select({ paymentId: refunds.paymentId, amountCents: refunds.amountCents, status: refunds.status }).from(refunds)
    .where(inArray(refunds.paymentId, rows.map(row => row.id)));
  const amountCents = rows.reduce((sum, row) => sum + Math.max(0, row.amountCents
    - kept.filter(refund => refund.paymentId === row.id && !refundReleased(refund)).reduce((total, refund) => total + refund.amountCents, 0)), 0);
  return { amountCents, currency: rows[0]!.currency };
}

/**
 * A cancelled private lesson whose payment comes back, with what is still owed back in person on its invoice, or
 * undefined when it isn't such a booking. An erased student is named as nobody.
 */
export async function privateRefundOwed(tx: Transaction, bookingId: string) {
  const [row] = await tx.select({ startsAt: privateBookings.startsAt, invoiceId: invoices.id, number: invoices.number,
    firstName: members.firstName, lastName: members.lastName, erased: members.anonymizedAt, lessonType: privateLessonTypes.name })
    .from(privateBookings)
    .innerJoin(invoices, and(eq(invoices.gymId, privateBookings.gymId), eq(invoices.id, privateBookings.invoiceId)))
    .innerJoin(members, and(eq(members.gymId, privateBookings.gymId), eq(members.id, privateBookings.memberId)))
    .innerJoin(privateLessonTypes, and(eq(privateLessonTypes.gymId, privateBookings.gymId), eq(privateLessonTypes.id, privateBookings.lessonTypeId)))
    .where(and(eq(privateBookings.id, bookingId), eq(privateBookings.status, 'cancelled'), eq(privateBookings.cancelReturned, true)));
  if (!row) return undefined;
  const owed = await manualPaymentsOwed(tx, row.invoiceId);
  return { ...row, student: row.erased ? null : `${row.firstName} ${row.lastName}`.trim(), ...owed };
}
