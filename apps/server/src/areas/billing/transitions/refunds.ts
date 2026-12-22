// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import { classPackSales, invoicePaymentIntents, invoices, payments, refunds, uuidv7, type forGym, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { idSchema, moneySchema, refundedInStripeReason, refundReleased } from '@plaingym/shared/contracts';
import { conflict, notFound, type MutationContext } from '../../../core/interfaces/common.js';
import { logWarn } from '../../../core/log.js';
import { refundLostToDispute, type RefundTransition, type ProcessorRefundTransition, type InvoiceTransitionResult }
  from '../../../core/interfaces/invoice-transitions.js';
import type { Refund } from '../../../infra/payments/index.js';
import { holdGymSettings } from '../../settings/settings.js';
import { lostToDispute } from '../alerts/refund-owed.js';
import { overchargedAmounts } from '../collection.js';
import { chargedAmounts, excessCents, excessRefunds, failedRefunds, recordedCheckouts, refusedPayment, reviewEnd, reviewState, unrefundable,
  type RefusedCheckout } from '../refused-checkout.js';
import { collectingInvoices, soldInvoiceId } from '../sale-invoices.js';
import { settleReversals } from './disputes.js';
import { findEffect } from './effect-rows.js';
import { pastRefundWindow, sameRefund } from './lapsed-refunds.js';
import { checkoutRefusedRefunded } from './refused-checkout.js';
import { accepted, audit, duplicateReservation, effect, lockInvoice, missingFailedBeforeFound, missingFound, missingFoundFailed,
  result, snapshot, type InvoiceRow, type TransitionEffect } from './store.js';

export type RefundWarning = {
  event: 'billing.refunds.missing_found' | 'billing.refunds.missing_found_failed';
  fields: { gymId: string; invoiceId: string; refundId: string };
};
type RefundRow = typeof refunds.$inferSelect;
/** A refund staff ask for. `overcharge`: whether they say it gives back an overcharge (true) or is goodwill (false), for a new
 * refund of an invoice that collects lost money again. Without it, as for one made in Stripe, it gives the overcharge back
 * first. How much that was is worked out here, and only once: a repeated request keeps the first answer. */
export interface StaffRefund extends RefundTransition { readonly overcharge?: boolean }

/** Locks the invoice a refund is of, after the one whose lost money it collects again, if any: refunds of all the invoices
 * that collect the same money then follow each other, and count an overcharge once. */
export async function lockRefundInvoice(tx: Transaction, invoiceId: string): Promise<InvoiceRow> {
  const [named] = await tx.select({ collectsInvoiceId: invoices.collectsInvoiceId }).from(invoices).where(eq(invoices.id, invoiceId));
  if (named?.collectsInvoiceId) await lockInvoice(tx, named.collectsInvoiceId);
  return lockInvoice(tx, invoiceId);
}

/** Splits what a refund gave back of an overcharge between a part of `amountCents` and the rest of it: the part's goes first. */
const splitOvercharge = (row: RefundRow, amountCents: number) => {
  if (row.overchargeCents === null) return { part: null, rest: null };
  const all = Math.min(row.overchargeCents, row.amountCents), part = Math.min(all, amountCents);
  return { part, rest: all - part };
};

/** The caller holds the invoice's locks (`lockRefundInvoice`); every reservation, audit and effect commits with the refund.
 * `verified` marks a report or pending read the processor returned for the row's own processor ID, which only the processor refund path
 * passes. `tookBack` marks a failure that took money back out of other rows, so the invoice status is recomputed.
 * `handedOver` releases a reservation the processor never answered for as missing, without a notice of its own: the
 * caller tells staff that the money is theirs to give back. */
export async function applyRefund(tx: Transaction, context: MutationContext, clock: Clock, invoice: InvoiceRow,
  request: StaffRefund, { appCreated, missing, verified, tookBack, handedOver }: { appCreated?: boolean; missing?: boolean;
    verified?: boolean; tookBack?: boolean; handedOver?: boolean }, warnings: RefundWarning[]): Promise<InvoiceTransitionResult> {
  idSchema.parse(request.refundId); moneySchema.parse({ amountCents: request.amountCents, currency: request.currency });
  if (invoice.status === 'processing') conflict('Payment is processing');
  if (request.amountCents <= 0 || !['pending', 'succeeded', 'failed', 'canceled'].includes(request.status)) conflict('Invalid refund');
  if (request.status === 'canceled' && request.processorId === undefined) conflict('Only a processor refund can be canceled');
  const payment = (await tx.select().from(payments).where(eq(payments.id, request.paymentId)))[0] ?? notFound();
  if (payment.invoiceId !== invoice.id) notFound();
  if (request.currency !== payment.currency) conflict('Refund currency does not match');
  const previous = (await tx.select().from(refunds).where(eq(refunds.id, request.refundId)))[0];
  if (previous && (previous.paymentId !== request.paymentId || previous.amountCents !== request.amountCents
    || previous.currency !== request.currency || (previous.processorId !== null && previous.processorId !== request.processorId)))
    conflict('Refund ID reused with different parameters');
  // Only a failure can reverse a succeeded processor refund; a cancellation never does.
  const reversed = previous?.status === 'succeeded' && request.status === 'failed'
    && previous.processorId !== null && previous.processorId === request.processorId;
  // A success for a refund released as missing contradicts that release. Staff reconcile it by hand: the row and the
  // invoice stay as they are, and the first such report is recorded once with a staff notice. A success read before a
  // verified failure that has already committed is stale: it records nothing.
  if (previous?.status === 'failed' && previous.processorId !== null && previous.processorId === request.processorId
    && request.status === 'succeeded') {
    if (previous.missingFoundAt !== null || previous.missingFailedBeforeFoundAt !== null
      || !await releasedAsMissing(tx, context, clock, invoice.id, previous, request.status))
      return result('ignored', invoice);
    await tx.update(refunds).set({ missingFoundAt: clock.now() }).where(eq(refunds.id, previous.id));
    await audit(tx, context, clock, missingFound, 'refund', previous.id,
      { processorId: previous.processorId, amountCents: previous.amountCents, currency: previous.currency });
    await effect(tx, context, clock, { kind: 'staff_notice', notice: 'refund_found', invoiceId: invoice.id,
      paymentId: payment.id, refundId: previous.id });
    warnings.push({ event: 'billing.refunds.missing_found',
      fields: { gymId: context.gymId, invoiceId: invoice.id, refundId: previous.id } });
    return result('ignored', invoice);
  }
  // A failure after that success makes the found notice obsolete. The row and the invoice still stay as they are: the
  // first such report is recorded once with a follow-up for staff who may already have acted on the found notice.
  if (previous?.status === 'failed' && previous.processorId !== null && previous.processorId === request.processorId
    && request.status === 'failed' && previous.missingFoundAt !== null) {
    if (previous.missingFoundFailedAt !== null) return result('ignored', invoice);
    await tx.update(refunds).set({ missingFoundFailedAt: clock.now() }).where(eq(refunds.id, previous.id));
    await audit(tx, context, clock, missingFoundFailed, 'refund', previous.id,
      { processorId: previous.processorId, amountCents: previous.amountCents, currency: previous.currency });
    await effect(tx, context, clock, { kind: 'staff_notice', notice: 'refund_found_failed', invoiceId: invoice.id,
      paymentId: payment.id, refundId: previous.id });
    warnings.push({ event: 'billing.refunds.missing_found_failed',
      fields: { gymId: context.gymId, invoiceId: invoice.id, refundId: previous.id } });
    return result('ignored', invoice);
  }
  // A verified failure before any success confirms the release. The first one is recorded once, so a success the
  // processor returned earlier but that commits later can't tell staff the refund was found. The row, the invoice and
  // the release's own missing notice stay as they are, and staff get no new notice.
  if (verified && previous?.status === 'failed' && previous.processorId !== null && previous.processorId === request.processorId
    && request.status === 'failed') {
    if (previous.missingFailedBeforeFoundAt !== null) return result('ignored', invoice);
    if (await releasedAsMissing(tx, context, clock, invoice.id, previous, request.status)) {
      await tx.update(refunds).set({ missingFailedBeforeFoundAt: clock.now() }).where(eq(refunds.id, previous.id));
      await audit(tx, context, clock, missingFailedBeforeFound, 'refund', previous.id,
        { processorId: previous.processorId, amountCents: previous.amountCents, currency: previous.currency });
    }
    return result('ignored', invoice);
  }
  if (previous && !reversed && (previous.status === request.status && (previous.processorId !== null || request.processorId === undefined)
    || previous.status !== 'pending')) return result('ignored', invoice);
  if (request.processorId !== undefined) {
    const other = (await tx.select().from(refunds).where(eq(refunds.processorId, request.processorId)))[0];
    if (other && other.id !== request.refundId) conflict('Processor refund already recorded');
  }
  const existing = await tx.select().from(refunds).where(eq(refunds.paymentId, payment.id));
  const reserved = existing.filter(row => row.id !== request.refundId && !refundReleased(row))
    .reduce((sum, row) => sum + row.amountCents, 0);
  if (!refundReleased(request) && reserved + request.amountCents > payment.amountCents) conflict('Refund exceeds payment');
  // A new reservation of ours can't pass what a lost dispute left of what Stripe took. One the processor reports, and a
  // retry of a reservation made before the dispute was lost, are already made or are settled as they are.
  if (!previous && request.status === 'pending' && request.processorId === undefined) {
    const lost = (await lostToDispute(tx, invoice.id))(payment);
    if (lost > 0 && reserved + request.amountCents + lost > (await chargedAmounts(tx, invoice.id))(payment)) refundLostToDispute();
  }
  const values = { status: request.status, processorId: request.processorId ?? null,
    resolvedAt: request.status === 'pending' ? null : clock.now() };
  const missingEffectId = missing && request.status === 'failed' ? uuidv7() : undefined;
  const failure = request.status === 'failed' ? { releasedMissing: missingEffectId !== undefined || handedOver === true } : {};
  // What a new refund gives back of an overcharge, by what is overcharged before it. One that failed gave nothing back.
  const overchargeCents = previous || !invoice.collectsInvoiceId || !payment.accepted || refundReleased(request) ? null
    : request.overcharge === false ? 0 : Math.min(request.amountCents, (await overchargedAmounts(tx, invoice))(payment));
  if (previous) await tx.update(refunds).set({ ...values, ...failure, ...(reversed ? { reversedAt: clock.now() } : {}) })
    .where(eq(refunds.id, request.refundId));
  else {
    const tagged = request.tagged && request.status === 'pending';
    const inserted = await tx.insert(refunds).values({ ...values, ...failure, overchargeCents, id: request.refundId, gymId: context.gymId,
      paymentId: request.paymentId, amountCents: request.amountCents, currency: request.currency, createdAt: clock.now(),
      taggedAt: tagged ? clock.now() : null,
      legacyAppReservation: !tagged && request.status === 'pending' && values.processorId === null })
      .onConflictDoNothing().returning();
    if (!inserted.length) conflict('Refund identity already recorded');
  }
  const recordedRefund = { paymentId: payment.id, amountCents: request.amountCents, currency: request.currency, ...values, ...failure,
    ...(missingEffectId === undefined ? {} : { missingEffectId }), ...(overchargeCents === null ? {} : { overchargeCents }) };
  if (!reversed) await audit(tx, context, clock, 'billing.refund.recorded', 'refund', request.refundId, recordedRefund);
  else await audit(tx, context, clock, 'billing.refund.reversed', 'refund', request.refundId, recordedRefund,
    { status: 'succeeded', resolvedAt: previous?.resolvedAt ?? null });
  // A lost dispute reverses only what the payment's refunds leave, whichever Stripe reports first.
  await settleReversals(tx, context, clock, invoice.id, payment.id);
  // A local reservation or its provenance fields identify an app-created refund. External pending rows also have
  // a previous row when canceled, so their existence alone must never trigger this notice. A pending row the processor
  // reported missing is released with its own notice and no other.
  if (missingEffectId !== undefined)
    await effect(tx, context, clock, { kind: 'staff_notice', notice: 'refund_missing', invoiceId: invoice.id,
      paymentId: payment.id, refundId: request.refundId }, missingEffectId);
  else if (request.status === 'canceled' && (appCreated || previous && await createdInApp(tx, previous)))
    await effect(tx, context, clock, { kind: 'staff_notice', notice: 'refund_canceled', invoiceId: invoice.id,
      paymentId: payment.id, refundId: request.refundId });
  else if (request.status === 'failed' && values.processorId !== null)
    await effect(tx, context, clock, { kind: 'staff_notice', notice: 'refund_failed', invoiceId: invoice.id,
      paymentId: payment.id, refundId: request.refundId });
  else if (request.status === 'failed' && previous && await duplicateReservation(tx, previous))
    await effect(tx, context, clock, { kind: 'staff_notice', notice: 'duplicate_released', invoiceId: invoice.id,
      paymentId: payment.id, refundId: request.refundId });
  else if (request.status === 'failed' && !handedOver && previous && context.actor.kind === 'system' && pastRefundWindow(previous, clock))
    await effect(tx, context, clock, { kind: 'staff_notice', notice: 'refund_released', invoiceId: invoice.id,
      paymentId: payment.id, refundId: request.refundId });
  const lowered = reversed || tookBack;
  if (!(request.status === 'succeeded' || lowered && ['partially_refunded', 'refunded'].includes(invoice.status))
    || !await accepted(tx, payment.id)) return result('applied', invoice);
  return result('applied', await refundedStatus(tx, context, clock, invoice, Boolean(lowered)));
}

/** Sets the invoice's status from its succeeded refunds. The caller holds its lock; `lowered` marks refunds that gave money
 * back to the gym. An invoice is refunded in full once they return what there was to give back: its amount, less what
 * Stripe never took of a payment staff recorded from a Checkout that took less (`unrefundable`). */
async function refundedStatus(tx: Transaction, context: MutationContext, clock: Clock, invoice: InvoiceRow, lowered: boolean): Promise<InvoiceRow> {
  const paid = await tx.select().from(payments).where(and(eq(payments.invoiceId, invoice.id), eq(payments.accepted, true)));
  const returned = total(await tx.select({ amountCents: refunds.amountCents }).from(refunds)
    .where(and(inArray(refunds.paymentId, paid.map(payment => payment.id)), eq(refunds.status, 'succeeded'))));
  const checkouts = await recordedCheckouts(tx, invoice.id);
  const full = paid.reduce((left, payment) => left - unrefundable(payment, checkouts.get(payment.paymentIntentId ?? '')).notChargedCents, invoice.amountCents);
  const next = { ...invoice, status: returned === 0 ? 'paid' : returned >= full ? 'refunded' : 'partially_refunded' };
  if (next.status !== invoice.status) {
    // The earliest refund time bounds the credit reversal lookup, so a later refund from a slower clock moves it back. It
    // is read before the reversal effect's own time below.
    const at = clock.now(), first = !lowered && (invoice.firstRefundedAt === null || at < invoice.firstRefundedAt);
    await tx.update(invoices).set({ status: next.status, ...(first ? { firstRefundedAt: at } : {}) }).where(eq(invoices.id, invoice.id));
    await audit(tx, context, clock, lowered ? 'billing.invoice.refund_reversed' : 'billing.invoice.refunded', 'invoice',
      invoice.id, snapshot(next), snapshot(invoice));
  }
  // A class pack's credits. Once its lost payment was collected again, a refund of any of its invoices can be the one that
  // leaves the gym nothing of the sale. Another of them may be refunded right now, so the effect decides, after both.
  const soldId = soldInvoiceId(invoice), again = soldId !== invoice.id || (await collectingInvoices(tx, [soldId])).length > 0;
  if ((again || next.status === 'refunded' && next.status !== invoice.status)
    && (await tx.select({ id: classPackSales.id }).from(classPackSales).where(eq(classPackSales.invoiceId, soldId)).limit(1)).length)
    await effect(tx, context, clock, { kind: 'reverse_credits', invoiceId: invoice.id, ...(again ? { collectedAgain: true } : {}) });
  return next;
}

/** Select the refund row and make room for an external refund under the invoice lock. */
export async function applyProcessorRefund(tx: Transaction, context: MutationContext, clock: Clock, invoice: InvoiceRow,
  input: ProcessorRefundTransition, warnings: RefundWarning[]): Promise<InvoiceTransitionResult> {
  const value = input.processorRefund;
  const request: RefundTransition = { invoiceId: input.invoiceId, paymentId: input.paymentId, refundId: input.refundId,
    processorId: value.id, amountCents: value.amount, currency: value.currency.toUpperCase(), status: value.status };
  const payment = (await tx.select().from(payments).where(eq(payments.id, request.paymentId)))[0] ?? notFound();
  if (payment.invoiceId !== invoice.id) notFound();
  if (value.metadata.gymId !== context.gymId || value.currency.toUpperCase() !== payment.currency
    || ![payment.paymentIntentId, payment.chargeId].includes(value.chargeId)) notFound();
  const rows = await tx.select().from(refunds).where(eq(refunds.paymentId, payment.id));
  // A pending read taken for this report can show another refund failed after a concurrent write released that row as
  // missing. That read is as verified as the refund's own report, so it gets the same treatment before this report's
  // own write, on every path below. Rows it doesn't match exactly are left alone.
  for (const row of rows) {
    const current = input.pendingRefunds.find(refund => refund.id === row.processorId);
    if (row.status === 'failed' && row.processorId !== null && row.processorId !== value.id && current?.status === 'failed'
      && sameRefund(current, row, payment, context.gymId))
      await applyRefund(tx, context, clock, invoice, { invoiceId: invoice.id, paymentId: payment.id, refundId: row.id,
        processorId: row.processorId, amountCents: row.amountCents, currency: row.currency, status: 'failed' }, { verified: true }, warnings);
  }
  if (value.reservationId === undefined) {
    const review = (await recordedCheckouts(tx, invoice.id)).get(payment.paymentIntentId ?? '');
    if (review && excessCents(payment, review) > 0) return applyOverpaidRefund(tx, context, clock, invoice, payment, review, input, request, warnings);
  }
  const sent = rows.find(row => row.taggedAt !== null && row.id === value.reservationId
    && row.amountCents === value.amount && row.currency === request.currency), appCreated = sent !== undefined;
  const recorded = rows.find(row => row.processorId === value.id);
  if (recorded) return applyRefund(tx, context, clock, invoice, { ...request, refundId: recorded.id }, { appCreated, verified: true }, warnings);
  const reservations = rows.filter(row => row.processorId === null && row.status === 'pending');
  const own = reservations.find(row => row.taggedAt !== null && row.id === value.reservationId && row.amountCents === value.amount);
  if (own) return applyRefund(tx, context, clock, invoice, { ...request, refundId: own.id }, {}, warnings);
  const untagged = reservations.filter(row => row.taggedAt === null);
  if (value.reservationId === undefined && untagged.length) {
    if (untagged.length !== 1 || untagged[0]!.amountCents !== value.amount || untagged[0]!.currency !== request.currency)
      throw new Error('Refund reservation is ambiguous');
    return applyRefund(tx, context, clock, invoice, { ...request, refundId: untagged[0]!.id }, {}, warnings);
  }
  const byHand = rows.filter(recordedByHand);
  // Staff made a record after the writer read the rows: the processor's list, if any, may lack the refund it stands for,
  // so a failure could take back money that refund returned. The next run lists again. What is left of a split record
  // keeps its ID, so another report's write never looks like a new record.
  if (byHand.some(row => !input.listedForRecords?.includes(row.id))) conflict('Refunds must be listed after a refund is recorded by hand');
  if (byHand.length && !besideRecord(rows, payment.amountCents, input)) {
    // Staff already recorded this money as refunded in Stripe. A pending refund changes nothing until it ends.
    if (value.status === 'pending') return result('ignored', invoice);
    // A refund the app itself sent is never the one staff made in Stripe, so its failure says nothing about theirs.
    const { matched, tookBack = false } = value.status === 'succeeded' || value.reservationId === undefined
      ? await matchByHand(tx, context, clock, byHand, request, uncoveredByOthers(rows, payment.amountCents, input)) : {};
    // Stripe canceled a refund staff recorded as made: it ends like a failed one, so the money is owed again.
    if (matched || tookBack) return applyRefund(tx, context, clock, invoice,
      { ...request, refundId: matched ?? request.refundId, status: value.status === 'succeeded' ? 'succeeded' : 'failed' }, { tookBack }, warnings);
  }
  if (!refundReleased(value)) await makeRoom(tx, context, clock, invoice, payment, rows, input, request, warnings);
  // One the app sent whose reservation was released meanwhile keeps that reservation's answer about an overcharge.
  const answer = sent?.overchargeCents == null ? {} : { overcharge: sent.overchargeCents > 0 };
  return applyRefund(tx, context, clock, invoice, { ...request, ...answer }, { appCreated }, warnings);
}

const newestFirst = (a: RefundRow, b: RefundRow) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id);

/** Releases what `request`, a processor refund with no row of its own, needs of the payment's pending `rows`, or refuses it. */
async function makeRoom(tx: Transaction, context: MutationContext, clock: Clock, invoice: InvoiceRow, payment: typeof payments.$inferSelect,
  rows: readonly RefundRow[], input: ProcessorRefundTransition, request: RefundTransition, warnings: RefundWarning[]) {
  // Unread processor rows keep their reservations, including rows linked after the processor reads.
  // Release confirmed missing rows newest first. If the external refund still needs room, an unread row forces a retry.
  const unread: string[] = [], missing: RefundRow[] = [];
  for (const row of rows.filter(row => row.processorId !== null && row.status === 'pending')) {
    const current = input.pendingRefunds.find(refund => refund.id === row.processorId);
    if (!current && input.missingRefunds?.includes(row.processorId!)) {
      missing.push(row);
      continue;
    }
    if (!current || !sameRefund(current, row, payment, context.gymId)) {
      unread.push(row.id);
      continue;
    }
    if (refundReleased(current)) await applyRefund(tx, context, clock, invoice, { ...request,
      refundId: row.id, processorId: current.id, amountCents: current.amount, currency: row.currency, status: current.status }, {}, warnings);
  }
  const held = await tx.select().from(refunds).where(eq(refunds.paymentId, payment.id));
  let excess = total(held.filter(row => !refundReleased(row))) + request.amountCents - payment.amountCents;
  for (const row of missing.sort(newestFirst)) {
    if (excess <= 0) break;
    await applyRefund(tx, context, clock, invoice, { invoiceId: invoice.id, paymentId: payment.id, refundId: row.id,
      processorId: row.processorId!, amountCents: row.amountCents, currency: row.currency, status: 'failed' }, { missing: true }, warnings);
    excess -= row.amountCents;
  }
  if (excess > 0 && unread.length) {
    // An unverified row (an unread, unknown or mismatched read) blocks until the processor confirms it.
    for (const refundId of unread) logWarn('billing.refunds.unverified', { gymId: context.gymId, invoiceId: invoice.id, refundId });
    conflict('Pending refund must be reconciled before recording an external refund');
  }
  const outrun = rows.filter(row => row.processorId === null && row.status === 'pending').sort(newestFirst);
  if (excess > total(outrun)) conflict('Refund exceeds payment');
  for (const row of outrun) {
    if (excess <= 0) break;
    await applyRefund(tx, context, clock, invoice, { invoiceId: invoice.id, paymentId: payment.id, refundId: row.id,
      amountCents: row.amountCents, currency: row.currency, status: 'failed' }, {}, warnings);
    excess -= row.amountCents;
  }
}

/**
 * A refund made in Stripe of a payment staff recorded from a Checkout that took more than its invoice (`excessCents`). What
 * Stripe gives back is that excess first, and only the rest a refund of the invoice. So the rows of these refunds always add
 * up to what Stripe's whole list of them (`input.pendingRefunds`, with the report itself) returns beyond the excess, whatever
 * order they were reported in and whichever failed since: a refund is recorded for the part the others leave, or not at
 * all, and a failed one also ends what another's row no longer returns. The payment's review keeps the list itself
 * (`excess_refunds`), since a lost dispute takes only what these refunds left of the excess before it takes the invoice's.
 *
 * Two kinds count in full, since staff named the invoice: a refund the app sent, which never comes here, and one staff
 * recorded by hand. A Stripe refund of the same amount is the one such a record stands for, if it returns more than the excess
 * alone. A failed refund without a row takes the rest of them back, as far as the others don't cover it. A pending refund
 * counts once it succeeds.
 */
async function applyOverpaidRefund(tx: Transaction, context: MutationContext, clock: Clock, invoice: InvoiceRow,
  payment: typeof payments.$inferSelect, review: RefusedCheckout, input: ProcessorRefundTransition, request: RefundTransition,
  warnings: RefundWarning[]): Promise<InvoiceTransitionResult> {
  const value = input.processorRefund, excess = excessCents(payment, review);
  if (value.status === 'pending') return result('ignored', invoice);
  const listed = new Map([...input.pendingRefunds, value].map(refund => [refund.id, refund]));
  const made = [...listed.values()].filter(refund => refund.reservationId === undefined);
  const load = () => tx.select().from(refunds).where(eq(refunds.paymentId, payment.id)).orderBy(asc(refunds.createdAt), asc(refunds.id));
  const before = await load(), own = before.find(row => row.processorId === value.id);
  // A failed refund never succeeds again and a recorded one never leaves Stripe's list: such a list was read before
  // another report of this payment was recorded, or before staff recorded a refund by hand. The next run reads it again. So
  // was one without a refund the review keeps, or with it still pending.
  if (before.some(row => recordedByHand(row) && !input.listedForRecords?.includes(row.id) || row.processorId !== null
    && (row.status === 'succeeded' && !listed.has(row.processorId) || row.status === 'failed' && !row.releasedMissing
      && listed.get(row.processorId)?.status === 'succeeded'))
    || review.excessRefunds?.some(({ id }) => (listed.get(id)?.status ?? 'pending') === 'pending')) conflict('Refunds must be listed again');
  const locked = () => lockInvoice(tx, invoice.id);
  const failed = (row: RefundRow) => ({ invoiceId: invoice.id, paymentId: payment.id, refundId: row.id, processorId: row.processorId!,
    amountCents: row.amountCents, currency: row.currency, status: 'failed' as const });

  // 1. What Stripe has taken back since it was counted, and this report's own failure when nothing holds it yet.
  for (const row of before) {
    const read = row.status === 'succeeded' && row.processorId !== null ? listed.get(row.processorId) : undefined;
    if (read && read.reservationId === undefined && refundReleased(read)) await applyRefund(tx, context, clock, await locked(), failed(row), { verified: true }, warnings);
  }
  const firstFailure = refundReleased(value) && (!own || own.status === 'succeeded' || own.status === 'canceled' && own.reversedAt !== null && value.status === 'failed');
  if (firstFailure && !own) await applyRefund(tx, context, clock, await locked(), request, {}, warnings);
  else if (firstFailure && own!.status === 'canceled') {
    // Its row had already ended, for a refund before it that failed (below).
    const now = { status: 'failed', resolvedAt: clock.now(), releasedMissing: false };
    await tx.update(refunds).set(now).where(eq(refunds.id, own!.id));
    await audit(tx, context, clock, 'billing.refund.recorded', 'refund', own!.id, { ...failed(own!), ...now }, { status: own!.status });
    await effect(tx, context, clock, { kind: 'staff_notice', notice: 'refund_failed', invoiceId: invoice.id, paymentId: payment.id, refundId: own!.id });
  }

  // 2. The refunds staff recorded by hand. One that returns no more than the excess isn't theirs, whatever its amount: it
  // counts with the others below, which cover the record as far as they return the invoice's money.
  const rows = await load();
  for (const refund of made) if (refund.status === 'succeeded' && refund.amount > excess && !rows.some(row => row.processorId === refund.id)) {
    const same = rows.find(row => recordedByHand(row) && row.amountCents === refund.amount);
    if (!same) continue;
    await tx.update(refunds).set({ processorId: refund.id }).where(eq(refunds.id, same.id));
    await auditMatched(tx, context, clock, refund.id, same);
    same.processorId = refund.id;
  }
  const byStaff = new Set(rows.filter(row => row.reason === refundedInStripeReason).map(row => row.processorId)), byHand = rows.filter(recordedByHand);

  // 3. What the other rows count against what Stripe returned beyond the excess. The review keeps these refunds before the
  // writes below settle the payment's reversals.
  const giving = excessRefunds(made, byStaff), returned = total(giving ?? []);
  if (JSON.stringify(giving) !== JSON.stringify(review.excessRefunds?.map(({ id, amountCents }) => ({ id, amountCents })) ?? null)) {
    await tx.update(invoicePaymentIntents).set({ excessRefunds: giving }).where(eq(invoicePaymentIntents.id, review.id));
    await audit(tx, context, clock, checkoutRefusedRefunded, 'invoice', invoice.id, { paymentIntentId: review.paymentIntentId, refundedCents: returned });
  }
  const counted = rows.filter(row => row.status === 'succeeded' && row.processorId !== null && !byStaff.has(row.processorId)
    && listed.get(row.processorId)?.reservationId === undefined);
  const uncounted = Math.max(0, returned - excess) - total(counted), over = Math.max(0, -uncounted);
  await endRefunds(tx, context, clock, counted.sort(newestFirst), over, 'canceled', value.id);
  if (firstFailure) {
    const own = before.find(row => row.processorId === value.id && row.status === 'succeeded')?.amountCents ?? 0;
    await endRefunds(tx, context, clock, byHand, Math.min(total(byHand) - Math.max(0, uncounted), value.amount - own - over), 'failed', value.id);
  }
  const share = Math.min(value.amount, uncounted - total(byHand));
  if (value.status === 'succeeded' && share > 0 && !rows.some(row => row.processorId === value.id)) {
    const part = { ...request, amountCents: share };
    await makeRoom(tx, context, clock, await locked(), payment, rows, input, part, warnings);
    return applyRefund(tx, context, clock, await locked(), part, {}, warnings);
  }
  await settleReversals(tx, context, clock, invoice.id, payment.id);
  const current = await locked();
  return result(firstFailure || over > 0 ? 'applied' : 'ignored',
    ['partially_refunded', 'refunded'].includes(current.status) ? await refundedStatus(tx, context, clock, current, true) : current);
}

/**
 * All of a reviewed payment's `refunds` as Stripe lists them, read after what `before` and `listedForRecords` say: the
 * review's mark, and the refunds staff had recorded by hand (`recordedByHand`).
 */
export interface CheckoutRefundReport { paymentIntentId: string; refunds: readonly Refund[]; before: Date | null; listedForRecords: readonly string[] }
export interface CheckoutRefundTransitions {
  /** Keeps a refund Stripe reports of a reviewed payment on its review (`reviewRefund`). */
  refundRefusedCheckout(context: MutationContext, request: CheckoutRefundReport): ReturnType<typeof reviewRefund>;
}
/**
 * A refund Stripe reports of a reviewed payment: marks one waiting for staff, and answers how its review stands, or null
 * without one. `stripe_only` is a payment staff recorded from another currency: its refunds don't map to the invoice's
 * amounts, so none is recorded, and it is marked only while Stripe's succeeded refunds return all it took. The mark says
 * whether a lost dispute took anything, so its reversal is settled again with it. A changed mark means another report read
 * Stripe after this one, so its mark stays.
 *
 * What staff recorded by hand for such a payment stands for those refunds together. So the first report that one of them
 * failed ends it, unless the others, pending ones too, still return all Stripe took: the money is owed again, and staff get
 * the failed refund's notice. The review keeps every failure (`failedRefunds`), so its replay never ends a later record.
 */
export async function reviewRefund(scope: typeof forGym, clock: Clock, context: MutationContext,
  { paymentIntentId, refunds: listed, before, listedForRecords }: CheckoutRefundReport): Promise<'open' | 'recorded' | 'stripe_only' | 'released' | null> {
  return scope(context.gymId, async tx => {
    const known = await refusedPayment(tx, paymentIntentId);
    if (!known) return null;
    await holdGymSettings(tx, context.gymId);
    const invoice = await lockInvoice(tx, known.invoiceId), row = (await refusedPayment(tx, paymentIntentId))!, state = reviewState(row);
    if (state === null) return null;
    if (state === 'settled' && row.resolvedCode !== reviewEnd.recorded) return 'released';
    if (state === 'settled' && row.reportedCurrency === invoice.currency) return 'recorded';
    const review = (change: Partial<typeof invoicePaymentIntents.$inferInsert>) =>
      tx.update(invoicePaymentIntents).set(change).where(eq(invoicePaymentIntents.id, row.id));
    // A failure is final, so a list that still has it as made was read before another report's.
    const failedBefore = new Set(state === 'open' ? [] : row.excessRefunds?.map(({ id }) => id));
    const standing = listed.filter(refund => !refundReleased(refund) && !failedBefore.has(refund.id));
    const returned = (made: readonly Refund[]) => made.reduce((sum, refund) => sum + refund.amount, 0), refundedCents = returned(standing.filter(hasSucceeded));
    if (state === 'open') {
      // Any report: staff who read Stripe before it must read again before they record the payment.
      await review({ refundReportedAt: clock.now() });
      if (!row.refundReportedAt) await audit(tx, context, clock, checkoutRefusedRefunded, 'invoice', invoice.id, { paymentIntentId, refundedCents });
      return 'open';
    }
    const failed = listed.filter(refund => refundReleased(refund) && !failedBefore.has(refund.id));
    const refunded = refundedCents >= row.reportedAmountCents;
    const marked = refunded !== !!row.refundReportedAt && (row.refundReportedAt?.getTime() ?? null) === (before?.getTime() ?? null);
    if (!failed.length && !marked) return 'stripe_only';
    const [payment] = await tx.select().from(payments).where(eq(payments.paymentIntentId, paymentIntentId));
    const byHand = payment && failed.length && returned(standing) < row.reportedAmountCents
      ? (await tx.select().from(refunds).where(eq(refunds.paymentId, payment.id)).orderBy(asc(refunds.createdAt), asc(refunds.id))).filter(recordedByHand) : [];
    // Recorded since the list was read, which may then lack the refund it stands for: the next run lists again.
    if (byHand.some(record => !listedForRecords.includes(record.id))) conflict('Refunds must be listed again');
    await review({ ...(marked ? { refundReportedAt: refunded ? clock.now() : null } : {}),
      ...(failed.length ? { excessRefunds: failedRefunds(row.excessRefunds, failed) } : {}) });
    await audit(tx, context, clock, checkoutRefusedRefunded, 'invoice', invoice.id, { paymentIntentId, refundedCents, refunded,
      ...(failed.length ? { failedRefundIds: failed.map(({ id }) => id) } : {}) });
    if (!payment) return 'stripe_only';
    if (byHand.length) await endRefunds(tx, context, clock, byHand, total(byHand), 'failed', failed[0]!.id);
    await settleReversals(tx, context, clock, invoice.id, payment.id);
    for (const record of byHand) await effect(tx, context, clock, { kind: 'staff_notice', notice: 'refund_failed', invoiceId: invoice.id,
      paymentId: payment.id, refundId: record.id });
    if (byHand.length && ['partially_refunded', 'refunded'].includes(invoice.status) && await accepted(tx, payment.id))
      await refundedStatus(tx, context, clock, invoice, true);
    return 'stripe_only';
  });
}

/** A refund staff recorded as already made in Stripe that no Stripe refund has been matched to yet. */
export const recordedByHand = (row: typeof refunds.$inferSelect) =>
  row.status === 'succeeded' && row.processorId === null && row.reason === refundedInStripeReason;

const total = (rows: readonly { amountCents: number }[]) => rows.reduce((sum, row) => sum + row.amountCents, 0);

/** The payment's other Stripe refunds, succeeded or pending, that have no row of their own. An app refund names its
 * reservation: it is never the one staff made. */
const uncounted = (rows: readonly (typeof refunds.$inferSelect)[], { processorRefund: value, pendingRefunds }: ProcessorRefundTransition) =>
  pendingRefunds.filter(other => other.id !== value.id && other.reservationId === undefined && !refundReleased(other)
    && !rows.some(row => row.processorId === other.id)).map(({ amount, status }) => ({ amountCents: amount, status }));

const hasSucceeded = ({ status }: { status: string }) => status === 'succeeded';

/**
 * Whether a Stripe refund is other money than staff recorded by hand, such as a retry of a part that failed: the
 * payment's other Stripe refunds that have no row of their own, succeeded or pending, already cover every record.
 * `pendingRefunds` carries those for such a payment. Neither times nor amounts alone can tell, since staff may record
 * before making the refund and reports come in any order. One that may still send money must also fit beside what is
 * recorded as made, and beside a pending refund the processor confirms. Other pending rows and unsent app refunds are
 * settled as for any other Stripe refund.
 */
function besideRecord(rows: readonly (typeof refunds.$inferSelect)[], paymentCents: number,
  input: ProcessorRefundTransition): boolean {
  const { processorRefund: value, pendingRefunds } = input;
  const records = rows.filter(recordedByHand), largest = Math.max(...records.map(row => row.amountCents));
  const others = uncounted(rows, input);
  // A failure takes nothing from records that refunds which succeeded, of any size, cover.
  if (refundReleased(value) && total(others.filter(hasSucceeded)) >= total(records)) return true;
  // Otherwise one larger than every record covers none here: it replaces them once it succeeds.
  if (total(others.filter(other => other.amountCents <= largest)) < total(records)) return false;
  const held = rows.filter(row => row.status === 'succeeded' || row.status === 'pending'
    && pendingRefunds.some(read => read.id === row.processorId && !refundReleased(read)));
  return refundReleased(value) || value.amount <= paymentCents - total(held);
}

/**
 * How much of the records a Stripe refund larger than each of them may end: the part the payment's other Stripe refunds
 * with no row of their own don't cover. For a failure, pending ones cover too. For a success only succeeded ones do: a
 * pending one's own report could then add nothing beside what is left of the records. A success also ends what it needs
 * to fit in the payment, beside every pending row the processor didn't report ended or missing.
 */
function uncoveredByOthers(rows: readonly (typeof refunds.$inferSelect)[], paymentCents: number, input: ProcessorRefundTransition): number {
  const { processorRefund: value, pendingRefunds, missingRefunds } = input;
  const records = total(rows.filter(recordedByHand)), others = uncounted(rows, input);
  if (refundReleased(value)) return records - total(others);
  const held = rows.filter(row => row.status === 'succeeded' || row.status === 'pending' && row.processorId !== null
    && !missingRefunds?.includes(row.processorId) && !pendingRefunds.some(read => read.id === row.processorId && refundReleased(read)));
  return Math.max(records - total(others.filter(hasSucceeded)), total(held) + value.amount - paymentCents);
}

/**
 * Gives a reported Stripe refund the money staff recorded by hand, so it is counted once: the record of the same amount
 * takes the Stripe ID, or a larger one is split, the matched part keeping its time. Returns the matched row. Staff may
 * have made one refund in several parts, so the rest waits for the next report. One larger than every record matches no
 * row and is recorded like any other Stripe refund: a success first replaces, and a failure takes back (`tookBack`),
 * `uncoveredCents` of the records (`uncoveredByOthers`), at most its own amount.
 */
async function matchByHand(tx: Transaction, context: MutationContext, clock: Clock, byHand: readonly (typeof refunds.$inferSelect)[],
  request: RefundTransition, uncoveredCents: number): Promise<{ matched?: string; tookBack?: boolean }> {
  const processorId = request.processorId!, matchedAudit = (id: string, fromRefundId?: string) =>
    auditMatched(tx, context, clock, processorId, { ...request, id }, fromRefundId);
  const same = byHand.find(row => row.amountCents === request.amountCents);
  if (same) {
    await tx.update(refunds).set({ processorId }).where(eq(refunds.id, same.id));
    await matchedAudit(same.id);
    return { matched: same.id };
  }
  const larger = byHand.find(row => row.amountCents > request.amountCents);
  if (larger) {
    // The money that stays returned gave the overcharge back first: the matched part, or what a failed one leaves.
    const leftCents = larger.amountCents - request.amountCents, made = request.status === 'succeeded';
    const { part, rest } = splitOvercharge(larger, made ? request.amountCents : leftCents);
    await tx.update(refunds).set({ amountCents: leftCents, overchargeCents: made ? rest : part }).where(eq(refunds.id, larger.id));
    await tx.insert(refunds).values({ ...larger, id: request.refundId, amountCents: request.amountCents, overchargeCents: made ? part : rest, processorId });
    await matchedAudit(request.refundId, larger.id);
    return { matched: request.refundId };
  }
  const replaced = request.status === 'succeeded', amountCents = Math.min(request.amountCents, uncoveredCents);
  await endRefunds(tx, context, clock, byHand, amountCents, replaced ? 'canceled' : 'failed', processorId);
  return { tookBack: !replaced && amountCents > 0 };
}
const auditMatched = (tx: Transaction, context: MutationContext, clock: Clock, processorId: string,
  row: { id: string; amountCents: number; currency: string }, fromRefundId?: string) => audit(tx, context, clock, 'billing.refund.matched', 'refund',
  row.id, { processorId, amountCents: row.amountCents, currency: row.currency, ...(fromRefundId ? { fromRefundId } : {}) });

/**
 * Ends `amountCents` of these succeeded refunds in their order, splitting the last one when it holds more; the ended part
 * has no Stripe ID. `canceled`: the Stripe refund `by` replaced it, or its failure left it counting nothing; `failed`: that
 * refund's money came back. Each part ends as a reversal, dated now, so the revenue of the month it was recorded in stays
 * as it was. A replacing refund is dated now too, so the two cancel out.
 */
async function endRefunds(tx: Transaction, context: MutationContext, clock: Clock, rows: readonly RefundRow[], amountCents: number,
  status: 'canceled' | 'failed', by: string) {
  let left = amountCents;
  for (const row of rows) {
    if (left <= 0) break;
    const taken = Math.min(row.amountCents, left), part = taken < row.amountCents, id = part ? uuidv7() : row.id, now = clock.now();
    const ended = { status, resolvedAt: now, releasedMissing: false }, processorId = part ? null : row.processorId;
    if (part) {
      // What is left gave the overcharge back first, so the ended part takes goodwill back before it.
      const overcharge = splitOvercharge(row, row.amountCents - taken);
      await tx.update(refunds).set({ amountCents: row.amountCents - taken, overchargeCents: overcharge.part }).where(eq(refunds.id, row.id));
      await tx.insert(refunds).values({ ...row, ...ended, id, processorId, amountCents: taken, overchargeCents: overcharge.rest, reversedAt: now });
    } else await tx.update(refunds).set({ ...ended, reversedAt: now }).where(eq(refunds.id, id));
    if (status === 'canceled') await audit(tx, context, clock, 'billing.refund.replaced', 'refund', id,
      { processorId: by, amountCents: taken, ...(part ? { fromRefundId: row.id } : {}) });
    await audit(tx, context, clock, 'billing.refund.reversed', 'refund', id, { paymentId: row.paymentId, amountCents: taken, currency: row.currency,
      processorId, ...ended, takenBackBy: by, ...(part ? { fromRefundId: row.id } : {}) },
    { status: 'succeeded', resolvedAt: row.resolvedAt });
    left -= taken;
  }
}

const refundProvenance = 'billing.refund.provenance';

/** Whether the refund's failure released it because the processor couldn't find the refund, as its `released_missing` field
 * records. `null` for an older failure nothing has recorded yet. */
export async function knownRefundRelease(tx: Transaction, gymId: string, row: Pick<typeof refunds.$inferSelect, 'id'>):
Promise<boolean | null> {
  const [refund] = await tx.select({ releasedMissing: refunds.releasedMissing }).from(refunds)
    .where(and(eq(refunds.gymId, gymId), eq(refunds.id, row.id)));
  return refund?.releasedMissing ?? null;
}

/** Older failures record a release only in their `refund_missing` staff notice effect: search the invoice's effects for
 * it. A writer records the answer as provenance once, so later reads don't search again. */
export async function refundEffectSearch(tx: Transaction, gymId: string, invoiceId: string,
  row: Pick<typeof refunds.$inferSelect, 'id' | 'paymentId'>): Promise<boolean> {
  const work: TransitionEffect = { kind: 'staff_notice', notice: 'refund_missing', invoiceId, paymentId: row.paymentId, refundId: row.id };
  return Boolean(await findEffect(tx, gymId, work));
}

/** Record the provenance of the invoice's failed refunds with these processor IDs that have none yet, in a transaction of
 * its own, so a processor refund report that then fails keeps it and the restore check reads it on later passes. A report
 * passes the IDs `provenanceNeeded` returned and itself, for the status it reports: its own for its own refund, and failed
 * for another one, which `provenanceNeeded` names only when the pending read shows it failed. The caller holds the invoice
 * lock, which every provenance writer takes and then rereads under, so a refund gets at most one provenance audit. */
export async function recordRefundProvenance(tx: Transaction, context: MutationContext, clock: Clock, invoiceId: string,
  processorIds: readonly string[], report?: ProcessorRefundTransition) {
  if (!processorIds.length) return;
  const failed = await tx.select({ refund: refunds }).from(refunds).innerJoin(payments, eq(payments.id, refunds.paymentId))
    .where(and(eq(payments.invoiceId, invoiceId), eq(refunds.status, 'failed'), inArray(refunds.processorId, [...processorIds])));
  for (const { refund } of failed) await releasedAsMissing(tx, context, clock, invoiceId, refund,
    report && (refund.processorId === report.processorRefund.id ? report.processorRefund.status : 'failed'));
}

/** The processor IDs of the failed refunds a processor refund report would ask `releasedAsMissing` about that have no
 * recorded release yet, read under the invoice lock without writing. A report for another payment, gym, currency or charge,
 * or on a processing invoice, asks about none, since `applyProcessorRefund` rejects it first. Otherwise the report asks
 * about its own failed row when it reports that row succeeded or failed with the same amount and currency, and about
 * another failed row its pending read for that ID shows failed with the same refund. A row already recorded as found or as
 * failed before found is never asked about, as `applyRefund` returns before `releasedAsMissing` for it. */
export async function provenanceNeeded(tx: Transaction, context: MutationContext, invoice: InvoiceRow,
  input: ProcessorRefundTransition): Promise<string[]> {
  const value = input.processorRefund;
  if (invoice.status === 'processing') return [];
  const [payment] = await tx.select().from(payments).where(eq(payments.id, input.paymentId));
  if (!payment || payment.invoiceId !== invoice.id || value.metadata.gymId !== context.gymId
    || value.currency.toUpperCase() !== payment.currency || ![payment.paymentIntentId, payment.chargeId].includes(value.chargeId))
    return [];
  const failed = await tx.select().from(refunds)
    .where(and(eq(refunds.paymentId, payment.id), eq(refunds.status, 'failed'), isNotNull(refunds.processorId)));
  const asked = failed.filter(row => {
    if (row.processorId === value.id)
      return (value.status === 'succeeded' || value.status === 'failed') && row.amountCents === value.amount
        && row.currency === payment.currency;
    const current = input.pendingRefunds.find(refund => refund.id === row.processorId);
    return current?.status === 'failed' && sameRefund(current, row, payment, context.gymId);
  });
  return asked.filter(row => row.missingFoundAt === null && row.missingFailedBeforeFoundAt === null && row.releasedMissing === null)
    .map(row => row.processorId!);
}

/** Whether the row's failure released it because the processor couldn't find the refund: as recorded, or for an older
 * failure with no record, from a one-time effect search whose answer is recorded as provenance, with the status a report
 * gave (the restore check has none). The audit catch-up reads that status when the answer was wrong. The caller read the
 * row under the invoice lock. */
async function releasedAsMissing(tx: Transaction, context: MutationContext, clock: Clock, invoiceId: string,
  row: typeof refunds.$inferSelect, reportedStatus?: RefundTransition['status']): Promise<boolean> {
  if (row.releasedMissing !== null) return row.releasedMissing;
  const releasedMissing = await refundEffectSearch(tx, row.gymId, invoiceId, row);
  await tx.update(refunds).set({ releasedMissing }).where(eq(refunds.id, row.id));
  await audit(tx, context, clock, refundProvenance, 'refund', row.id, { releasedMissing, ...(reportedStatus ? { reportedStatus } : {}) });
  return releasedMissing;
}

/** Untagged app reservations may already have been linked to a pending processor refund: `legacyAppReservation` tells them
 * from external refunds first observed pending with a processor ID. */
async function createdInApp(tx: Transaction, row: typeof refunds.$inferSelect): Promise<boolean> {
  return row.processorId === null || row.taggedAt !== null || row.staffRequestedAt !== null || row.legacyAppReservation
    || await duplicateReservation(tx, row);
}
