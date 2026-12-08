// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Isolated parameterized owed lessons SQL under forGym, shared by the billing dashboard and the invoice list.
import { sql } from 'drizzle-orm';
import { auditEvents, invoices, members, payments, privateBookings, privateLessonTypes, refunds, type Transaction } from '@plaingym/db';
import { refundReleased, refundStatusSchema, stripeTestPaymentReference } from '@plaingym/shared/contracts';

/**
 * The audit of a cancelled booking's payment left for staff to give back: its manual payments, and with
 * `stripeDisconnected: true` in `after` its card and bank-debit payments too, which the app then never refunds by itself.
 */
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
 * Cancelled private lessons staff owe money back for: each one the cancellation audited as owed back, with what its
 * invoice's cash, check and other payments still hold after the refunds recorded (a failed or canceled refund gave
 * nothing back), and its card and bank-debit payments too when Stripe was disconnected (not test-mode ones, which moved
 * no money). A lesson whose payments were all refunded drops out. One CTE of the billing aggregate.
 */
export function owedLessons(gymId: string) {
  const released = refundStatusSchema.options.filter(status => refundReleased({ status }));
  return sql`
    select b.id, b.invoice_id, p.currency, sum(greatest(0, p.amount_cents - coalesce((select sum(r.amount_cents) from refunds r
      where r.gym_id = p.gym_id and r.payment_id = p.id and r.status not in (${list(released)})), 0))) as amount
    from private_bookings b
    join payments p on p.gym_id = b.gym_id and p.invoice_id = b.invoice_id
    where b.gym_id = ${gymId} and b.status = 'cancelled' and b.cancel_returned
      and exists (select 1 from audit_events a where a.gym_id = b.gym_id and a.action = ${privateRefundOwedAction}
        and a.target_type = 'private_booking' and a.target_id = b.id
        and (p.method in (${list(manualPaymentMethods)})
          or (a.after ->> 'stripeDisconnected' = 'true' and p.reference is distinct from ${stripeTestPaymentReference})))
    group by b.id, b.invoice_id, p.currency`;
}
/**
 * The invoices with a cancelled private lesson still owed back (an `owedLessons` row with something left), as the
 * billing dashboard counts them. Called within forGym, in a query on `invoices`.
 */
export const owedBackInvoiceCondition = (gymId: string) =>
  sql`${invoices.id} in (select o.invoice_id from (${owedLessons(gymId)}) o where o.amount > 0)`;

/** What is still owed back on an invoice's manual payments: each one less its refunds that weren't released. */
export const manualPaymentsOwed = (tx: Transaction, invoiceId: string) => paymentsOwed(tx, invoiceId, row => isManualPayment(row.method));
/** The same for its card and bank-debit payments, without the test-mode ones, which moved no money. */
export const processorPaymentsOwed = (tx: Transaction, invoiceId: string) => paymentsOwed(tx, invoiceId, processorPayment);
type PaymentRow = typeof payments.$inferSelect;
const processorPayment = (row: PaymentRow) => !isManualPayment(row.method) && row.reference !== stripeTestPaymentReference;
async function paymentsOwed(tx: Transaction, invoiceId: string, counts: (row: PaymentRow) => boolean) {
  const held = await paymentsHeld(tx, invoiceId, counts);
  return { amountCents: held.reduce((sum, row) => sum + row.amountCents, 0), currency: held[0]?.payment.currency ?? null };
}
/** What each of these payments still holds after its refunds that weren't released, and whether one of those is pending. */
async function paymentsHeld(tx: Transaction, invoiceId: string, counts: (row: PaymentRow) => boolean) {
  const rows = (await tx.select().from(payments).where(eq(payments.invoiceId, invoiceId)).orderBy(asc(payments.id))).filter(counts);
  if (!rows.length) return [];
  const kept = (await tx.select({ paymentId: refunds.paymentId, amountCents: refunds.amountCents, status: refunds.status }).from(refunds)
    .where(inArray(refunds.paymentId, rows.map(row => row.id)))).filter(refund => !refundReleased(refund));
  return rows.map(payment => {
    const own = kept.filter(refund => refund.paymentId === payment.id);
    return { payment, pending: own.some(refund => refund.status === 'pending'),
      amountCents: Math.max(0, payment.amountCents - own.reduce((total, refund) => total + refund.amountCents, 0)) };
  });
}
/**
 * The card and bank-debit payments of a cancelled private lesson whose refund a Stripe disconnect left to staff, each
 * with what it still holds: the part `owedLessons` counts for them. Empty for any other invoice.
 */
export async function processorPaymentsLeftToStaff(tx: Transaction, invoiceId: string) {
  const bookings = await tx.select({ id: privateBookings.id }).from(privateBookings).where(and(eq(privateBookings.invoiceId, invoiceId),
    eq(privateBookings.status, 'cancelled'), eq(privateBookings.cancelReturned, true)));
  for (const booking of bookings)
    if (await processorRefundLeftToStaff(tx, booking.id)) return paymentsHeld(tx, invoiceId, processorPayment);
  return [];
}

/** Whether the cancelled booking's card and bank-debit refund was left to staff because Stripe was disconnected. */
export async function processorRefundLeftToStaff(tx: Transaction, bookingId: string) {
  const rows = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(eq(auditEvents.action, privateRefundOwedAction),
    eq(auditEvents.targetType, 'private_booking'), eq(auditEvents.targetId, bookingId)));
  return rows.some(row => (row.after as { stripeDisconnected?: unknown } | null)?.stripeDisconnected === true);
}

/**
 * A cancelled private lesson whose payment comes back, with what staff still owe back on its invoice (`amountCents`, of
 * which `processorCents` was paid by card or bank debit and left to them by a Stripe disconnect), or undefined when it
 * isn't such a booking. An erased student is named as nobody.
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
  const manual = await manualPaymentsOwed(tx, row.invoiceId);
  const processor = await processorRefundLeftToStaff(tx, bookingId) ? await processorPaymentsOwed(tx, row.invoiceId) : null;
  return { ...row, student: row.erased ? null : `${row.firstName} ${row.lastName}`.trim(), processorCents: processor?.amountCents ?? 0,
    amountCents: manual.amountCents + (processor?.amountCents ?? 0), currency: manual.currency ?? processor?.currency ?? null };
}
