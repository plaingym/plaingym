// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Isolated parameterized owed lessons SQL under forGym, shared by the billing dashboard and the invoice list.
import { sql } from 'drizzle-orm';
import { auditEvents, invoices, members, payments, privateBookings, privateLessonTypes, refunds, type Transaction } from '@plaingym/db';
import { refundReleased, refundStatusSchema, stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { invoiceDisputes, isTerminalDispute, lostDispute, percentBase, takenByDispute, takenByDisputes, wholeDisputePercent } from '../dispute-records.js';
import { paidByHand, recordedByHandReference } from '../paid-by-hand.js';
import { chargedAmounts, recordedCheckouts, reviewEnd, stripeAmounts, unrefundable } from '../refused-checkout.js';
import { returnedLessons, saleInvoices, soldInvoiceId } from '../sale-invoices.js';
import { duplicateReservation } from '../transitions/store.js';

/**
 * The audit of a cancelled booking's payment left for staff to give back: its manual payments, and with
 * `stripeDisconnected: true` in `after` its card and bank-debit payments too, which the app then never refunds by itself.
 * `unansweredCents` is the part of those the app had asked Stripe to refund without getting an answer.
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
 * no money, nor one staff had recorded by hand, whose own payment counts: `paidByHand`). A payment Stripe took in another
 * currency is one from the cancellation on, since only Stripe can refund it (`processorPaymentsForStaff`, the same rule).
 * Each counts less what the bank repaid through its lost disputes (`lostToDispute`, the same rule) and what Stripe
 * never took of a payment staff recorded from a Checkout that didn't match (`stripeAmounts`, the same rules, also for what Stripe took beside the invoice). A lesson whose payments were all refunded
 * or repaid drops out. Its payments are also those of the invoices that collected a lost one again (`saleInvoices`, the same
 * rule), so a lesson has one row for each invoice that holds its money. One CTE of the billing aggregate.
 */
export function owedLessons(gymId: string) {
  const released = refundStatusSchema.options.filter(status => refundReleased({ status }));
  return sql`
    select b.id, p.invoice_id, p.currency, sum(greatest(0, c.cents - coalesce((select sum(r.amount_cents) from refunds r
      where r.gym_id = p.gym_id and r.payment_id = p.id and r.status not in (${list(released)})), 0)
      - greatest(0, coalesce((select sum(case when d.disputed_amount_cents is null
          or d.disputed_amount_cents::bigint * ${percentBase}::int >= (c.cents + c.excess) * ${wholeDisputePercent}::int
          then c.cents + c.excess else least(c.cents + c.excess, d.disputed_amount_cents) end) from invoice_dispute_records d
        join invoices i on i.gym_id = d.gym_id and i.id = d.invoice_id
        where d.gym_id = p.gym_id and d.invoice_id = p.invoice_id and d.payment_id = p.id
          and case when i.dispute_id = d.dispute_id then i.dispute_status else d.status end = ${lostDispute}), 0) - c.excess))) as amount
    from private_bookings b
    cross join lateral (select b.invoice_id as id union all select a.id from invoices a
      where a.gym_id = b.gym_id and a.collects_invoice_id = b.invoice_id and a.status <> 'void') s
    join payments p on p.gym_id = b.gym_id and p.invoice_id = s.id
    left join invoice_payment_intents v on v.gym_id = p.gym_id and v.invoice_id = p.invoice_id and v.payment_intent_id = p.payment_intent_id
      and v.review_reason = 'checkout_refused' and v.resolved_code = ${reviewEnd.recorded}
    cross join lateral (select (case when v.id is null then p.amount_cents
      when v.reported_currency = p.currency then least(p.amount_cents, v.reported_amount_cents)
      when v.refund_reported_at is null then p.amount_cents else 0 end)::int as cents,
      (case when v.reported_currency = p.currency then greatest(0, v.reported_amount_cents - p.amount_cents
        - coalesce((select sum((e ->> 'amountCents')::bigint) from jsonb_array_elements(v.excess_refunds) e), 0)) else 0 end)::bigint as excess) c
    where b.gym_id = ${gymId} and b.status = 'cancelled' and b.cancel_returned
      and ((v.reported_currency <> p.currency and p.reference is distinct from ${stripeTestPaymentReference})
        or exists (select 1 from audit_events a where a.gym_id = b.gym_id and a.action = ${privateRefundOwedAction}
          and a.target_type = 'private_booking' and a.target_id = b.id
          and (p.method in (${list(manualPaymentMethods)})
            or (a.after ->> 'stripeDisconnected' = 'true' and p.reference is distinct from ${stripeTestPaymentReference}
              and (p.accepted or p.reference is distinct from ${recordedByHandReference})))))
    group by b.id, p.invoice_id, p.currency`;
}
/**
 * The invoices that hold money of a cancelled private lesson still owed back (an `owedLessons` row with something left), as
 * the billing dashboard names them. Called within forGym, in a query on `invoices`.
 */
export const owedBackInvoiceCondition = (gymId: string) =>
  sql`${invoices.id} in (select o.invoice_id from (${owedLessons(gymId)}) o where o.amount > 0)`;

/**
 * What is still owed back on the manual payments of a lesson's invoice and of those that collected its lost payment again
 * (`saleInvoices`): each one less its refunds that weren't released.
 */
export const manualPaymentsOwed = async (tx: Transaction, invoiceId: string) => total(await manualHeld(tx, await saleIds(tx, invoiceId)));
/** The same for the card and bank-debit payments staff give back (`processorPaymentsForStaff`). */
export const processorPaymentsOwed = async (tx: Transaction, invoiceId: string, disconnected: boolean) =>
  total(await processorForStaff(tx, await saleIds(tx, invoiceId), disconnected));
const saleIds = async (tx: Transaction, invoiceId: string) => (await saleInvoices(tx, invoiceId)).map(row => row.id);
/** `read`'s payments of each of these invoices, one after the other. */
async function eachOf<T>(invoiceIds: readonly string[], read: (invoiceId: string) => Promise<T[]>) {
  const rows: T[] = [];
  for (const id of invoiceIds) rows.push(...await read(id));
  return rows;
}
const manualHeld = (tx: Transaction, invoiceIds: readonly string[]) =>
  eachOf(invoiceIds, id => paymentsHeld(tx, id, row => isManualPayment(row.method)));
const processorForStaff = (tx: Transaction, invoiceIds: readonly string[], disconnected: boolean) =>
  eachOf(invoiceIds, id => processorPaymentsForStaff(tx, id, disconnected));
type PaymentRow = typeof payments.$inferSelect;
const processorPayment = (row: PaymentRow) => !isManualPayment(row.method) && row.reference !== stripeTestPaymentReference && !paidByHand(row);
/**
 * The invoice's card and bank-debit payments, each with what it still holds of what Stripe took (`chargedAmounts`), less
 * what a lost dispute took of it. Without the test-mode ones, which moved no money, and without one a lost dispute took
 * whole, since the bank repaid its payer, or one Stripe already refunded in another currency. `stripeOnly`: Stripe took it
 * in another currency than the invoice's, so only Stripe can refund it (`unrefundable`).
 */
export async function processorPaymentsHeld(tx: Transaction, invoiceId: string) {
  const charged = await chargedAmounts(tx, invoiceId), lost = await lostToDispute(tx, invoiceId), settled = await recordedCheckouts(tx, invoiceId);
  return (await paymentsHeld(tx, invoiceId, row => processorPayment(row) && lost(row) < charged(row), row => charged(row) - lost(row)))
    .map(row => ({ ...row, stripeOnly: unrefundable(row.payment, settled.get(row.payment.paymentIntentId ?? '')).stripeOnly }));
}
/** Those of them staff give back when the lesson they paid is cancelled: all once a Stripe disconnect left them the refund,
 * and otherwise each one only Stripe can refund. */
const processorPaymentsForStaff = async (tx: Transaction, invoiceId: string, disconnected: boolean) =>
  (await processorPaymentsHeld(tx, invoiceId)).filter(row => disconnected || row.stripeOnly);
const lostDisputes = async (tx: Transaction, invoiceId: string) =>
  (await invoiceDisputes(tx, invoiceId)).filter(dispute => dispute.status === lostDispute);
/** A payment whose lost dispute repaid its payer, all or part of it, or null. */
export async function lostDisputePayment(tx: Transaction, invoiceId: string) {
  return (await lostDisputes(tx, invoiceId)).find(dispute => dispute.paymentId !== null)?.paymentId ?? null;
}
/**
 * How much of each of the invoice's payments the bank repaid through lost disputes, which nobody refunds again: the
 * whole payment, as far as Stripe took it (`stripeAmounts`), for a dispute recorded without its amount or for nearly all
 * of it, and what several took together otherwise. Without what they took of money the invoice never counted
 * (`takenByDisputes`).
 */
export async function lostToDispute(tx: Transaction, invoiceId: string) {
  const lost = await lostDisputes(tx, invoiceId);
  if (!lost.length) return () => 0;
  const amounts = await stripeAmounts(tx, invoiceId);
  return (payment: Pick<PaymentRow, 'id' | 'amountCents' | 'currency' | 'paymentIntentId'>) => {
    const own = lost.filter(dispute => dispute.paymentId === payment.id).map(dispute => dispute.amountCents), took = amounts(payment);
    return Math.min(took.chargedCents, takenByDisputes(took, own).reduce((sum, cents) => sum + cents, 0));
  };
}
/**
 * Whether staff must look at a dispute before they repay what these payments hold: one of them has an open dispute, or
 * the invoice has an open or lost one that doesn't say which payment it is about.
 */
async function disputeToCheck(tx: Transaction, invoiceId: string, held: Held) {
  return (await invoiceDisputes(tx, invoiceId)).some(dispute => {
    if (isTerminalDispute(dispute.status) && !(dispute.status === lostDispute && dispute.paymentId === null)) return false;
    return held.some(row => row.amountCents > 0 && (dispute.paymentId === null || dispute.paymentId === row.payment.id));
  });
}
type Held = Awaited<ReturnType<typeof paymentsHeld>>;
const total = (held: Held) => ({ amountCents: held.reduce((sum, row) => sum + row.amountCents, 0), currency: held[0]?.payment.currency ?? null });
/**
 * What each of these payments still holds of `returnable` (else of its amount) after its refunds that weren't released, and
 * whether one of those refunds is pending.
 */
async function paymentsHeld(tx: Transaction, invoiceId: string, counts: (row: PaymentRow) => boolean,
  returnable: (row: PaymentRow) => number = row => row.amountCents) {
  const rows = (await tx.select().from(payments).where(eq(payments.invoiceId, invoiceId)).orderBy(asc(payments.id))).filter(counts);
  if (!rows.length) return [];
  const kept = (await tx.select({ paymentId: refunds.paymentId, amountCents: refunds.amountCents, status: refunds.status }).from(refunds)
    .where(inArray(refunds.paymentId, rows.map(row => row.id)))).filter(refund => !refundReleased(refund));
  return rows.map(payment => {
    const own = kept.filter(refund => refund.paymentId === payment.id);
    return { payment, pending: own.some(refund => refund.status === 'pending'),
      amountCents: Math.max(0, returnable(payment) - own.reduce((sum, refund) => sum + refund.amountCents, 0)) };
  });
}
/**
 * This invoice's card and bank-debit payments of a cancelled private lesson whose refund is left to staff, by a Stripe
 * disconnect or because only Stripe can refund them, each with what it still holds: the part `owedLessons` counts for them.
 * The invoice is the lesson's own or one that collected its lost payment again; empty for any other.
 */
export async function processorPaymentsLeftToStaff(tx: Transaction, invoiceId: string) {
  const [invoice] = await tx.select({ id: invoices.id, collectsInvoiceId: invoices.collectsInvoiceId }).from(invoices).where(eq(invoices.id, invoiceId));
  if (!invoice) return [];
  const bookingIds = await returnedLessons(tx, soldInvoiceId(invoice));
  if (!bookingIds.length) return [];
  let disconnected = false;
  for (const id of bookingIds) disconnected ||= await processorRefundLeftToStaff(tx, id);
  return processorPaymentsForStaff(tx, invoiceId, disconnected);
}

/**
 * The invoice's card and bank-debit refunds Stripe never answered for: reserved, with no processor ID. A duplicate
 * payment's reservation is left out, since its own worker sends and settles it. The caller holds the invoice lock.
 */
export async function unansweredRefunds(tx: Transaction, invoiceId: string) {
  const rows = (await tx.select({ refund: refunds, payment: payments }).from(refunds).innerJoin(payments, eq(payments.id, refunds.paymentId))
    .where(and(eq(payments.invoiceId, invoiceId), eq(refunds.status, 'pending'), isNull(refunds.processorId))).orderBy(asc(refunds.id)))
    .filter(row => processorPayment(row.payment)).map(row => row.refund);
  const unanswered: typeof rows = [];
  for (const row of rows) if (!await duplicateReservation(tx, row)) unanswered.push(row);
  return unanswered;
}

/** The audit of a card and bank-debit refund left to staff because Stripe was disconnected, or undefined. */
async function leftToStaff(tx: Transaction, bookingId: string) {
  const rows = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(eq(auditEvents.action, privateRefundOwedAction),
    eq(auditEvents.targetType, 'private_booking'), eq(auditEvents.targetId, bookingId)));
  return rows.map(row => row.after as { stripeDisconnected?: unknown; unansweredCents?: unknown } | null)
    .find(after => after?.stripeDisconnected === true);
}
/** Whether the cancelled booking's card and bank-debit refund was left to staff because Stripe was disconnected. */
export const processorRefundLeftToStaff = async (tx: Transaction, bookingId: string) => Boolean(await leftToStaff(tx, bookingId));

/**
 * What Stripe still holds beyond these payments' recorded amounts (`stripeAmounts`), for each one still owed: its refunds
 * give this back first, so staff must refund it too before the lesson's own money returns. Without what lost disputes took
 * of it (`takenByDisputes`).
 */
async function excessHeld(tx: Transaction, invoiceId: string, held: Held) {
  const amounts = await stripeAmounts(tx, invoiceId), lost = await lostDisputes(tx, invoiceId);
  return held.filter(row => row.amountCents > 0).reduce((sum, { payment }) => {
    const { chargedCents, excessCents } = amounts(payment);
    const repaid = lost.filter(dispute => dispute.paymentId === payment.id)
      .reduce((cents, dispute) => cents + takenByDispute(chargedCents + excessCents, dispute.amountCents), 0);
    return sum + Math.max(0, excessCents - repaid);
  }, 0);
}
/** What one invoice still holds of a cancelled lesson's money: cash, check or other payments, and the card or bank part left to staff. */
export interface OwedPart { invoiceId: string; number: number | string; manualCents: number; processorCents: number; excessCents: number; disputed: boolean }
/**
 * A cancelled private lesson whose payment comes back, with what staff still owe back on its invoice and on those that
 * collected its lost payment again: `amountCents`, of which `processorCents` was paid by card or bank debit and is left to
 * them (`processorPaymentsForStaff`); `excessCents` is what they must refund in Stripe beside that (`excessHeld`). `parts`
 * has the same by invoice, for each one with money left, with `disputed` when staff must check a dispute of it first.
 * `otherCurrency` when Stripe took all of the card and bank part in another currency, `unanswered` when the app had asked
 * Stripe for some of it and got no answer. Undefined when it isn't such a booking. An erased student is named as nobody.
 */
export async function privateRefundOwed(tx: Transaction, bookingId: string) {
  const [row] = await tx.select({ startsAt: privateBookings.startsAt, invoiceId: invoices.id,
    firstName: members.firstName, lastName: members.lastName, erased: members.anonymizedAt, lessonType: privateLessonTypes.name })
    .from(privateBookings)
    .innerJoin(invoices, and(eq(invoices.gymId, privateBookings.gymId), eq(invoices.id, privateBookings.invoiceId)))
    .innerJoin(members, and(eq(members.gymId, privateBookings.gymId), eq(members.id, privateBookings.memberId)))
    .innerJoin(privateLessonTypes, and(eq(privateLessonTypes.gymId, privateBookings.gymId), eq(privateLessonTypes.id, privateBookings.lessonTypeId)))
    .where(and(eq(privateBookings.id, bookingId), eq(privateBookings.status, 'cancelled'), eq(privateBookings.cancelReturned, true)));
  if (!row) return undefined;
  const sale = await saleInvoices(tx, row.invoiceId), ids = sale.map(invoice => invoice.id);
  const byHand = await manualHeld(tx, ids), manual = total(byHand);
  const left = await leftToStaff(tx, bookingId), held = await processorForStaff(tx, ids, Boolean(left)), processor = total(held);
  const parts: OwedPart[] = [];
  for (const { id, number } of sale) {
    const on = <T extends Held[number]>(rows: readonly T[]) => rows.filter(({ payment }) => payment.invoiceId === id), cards = on(held);
    const part = { invoiceId: id, number: number ?? id, manualCents: total(on(byHand)).amountCents, processorCents: total(cards).amountCents };
    if (part.manualCents + part.processorCents > 0)
      parts.push({ ...part, excessCents: await excessHeld(tx, id, cards), disputed: await disputeToCheck(tx, id, cards) });
  }
  return { ...row, student: row.erased ? null : `${row.firstName} ${row.lastName}`.trim(), parts, processorCents: processor.amountCents,
    excessCents: parts.reduce((sum, part) => sum + part.excessCents, 0),
    otherCurrency: processor.amountCents > 0 && held.every(payment => payment.stripeOnly || payment.amountCents <= 0),
    unanswered: typeof left?.unansweredCents === 'number',
    amountCents: manual.amountCents + processor.amountCents, currency: manual.currency ?? processor.currency };
}
