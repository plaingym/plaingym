// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Isolated parameterized owed lessons SQL under forGym, shared by the billing dashboard and the invoice list.
import { sql } from 'drizzle-orm';
import { invoices, members, payments, privateBookings, privateLessonTypes, refunds, type Transaction } from '@plaingym/db';
import { refundReleased, refundStatusSchema } from '@plaingym/shared/contracts';

/** The audit of a cancelled booking's manual payment left for staff to hand back. */
export const privateRefundOwedAction = 'privates.booking.refund_owed';
/** Methods only the gym itself can give back: the payment service records their refunds but sends no money. */
export const manualPaymentMethods = ['cash', 'check', 'other'] as const;
export const isManualPayment = (method: string) => (manualPaymentMethods as readonly string[]).includes(method);
/** The staff roles that record payments (`payments.record`), so they can hand the money back and record the refund. */
export const refundOwedRoles = ['owner', 'admin', 'front_desk'] as const;
/** Job idempotency key and durable send-state key, both kept permanently: one alert per cancelled booking. */
export const privateRefundOwedKey = (bookingId: string) => `billing.alert.private_refund_owed:${bookingId}`;

const list = (values: readonly string[]) => sql.join(values.map(value => sql`${value}`), sql`, `);

/**
 * Cancelled private lessons the gym owes cash back for: each one the cancellation audited as owed back, with what its
 * invoice's cash, check and other payments still hold after the refunds staff recorded (a failed or canceled refund
 * gave nothing back). A lesson whose payments were all refunded drops out. One CTE of the billing aggregate.
 */
export function owedLessons(gymId: string) {
  const released = refundStatusSchema.options.filter(status => refundReleased({ status }));
  return sql`
    select b.id, b.invoice_id, p.currency, sum(greatest(0, p.amount_cents - coalesce((select sum(r.amount_cents) from refunds r
      where r.gym_id = p.gym_id and r.payment_id = p.id and r.status not in (${list(released)})), 0))) as amount
    from private_bookings b
    join payments p on p.gym_id = b.gym_id and p.invoice_id = b.invoice_id and p.method in (${list(manualPaymentMethods)})
    where b.gym_id = ${gymId} and b.status = 'cancelled' and b.cancel_returned
      and exists (select 1 from audit_events a where a.gym_id = b.gym_id and a.action = ${privateRefundOwedAction}
        and a.target_type = 'private_booking' and a.target_id = b.id)
    group by b.id, b.invoice_id, p.currency`;
}
/**
 * The invoices with a cancelled private lesson still owed back (an `owedLessons` row with something left), as the
 * billing dashboard's cash owed back counts them. Called within forGym, in a query on `invoices`.
 */
export const owedBackInvoiceCondition = (gymId: string) =>
  sql`${invoices.id} in (select o.invoice_id from (${owedLessons(gymId)}) o where o.amount > 0)`;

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
