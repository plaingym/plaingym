// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, or } from 'drizzle-orm';
import { auditEvents, forGym, households, invoices, paymentMethods, payments, refunds, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { idSchema, stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { caughtUpFirst, type EnsureCaughtUp } from '../../core/audit-catchup.js';
import { notFound } from '../../core/interfaces/common.js';
import { logInfo, logWarn } from '../../core/log.js';
import type { JobRegistration } from '../../core/registry.js';
import { JobDeferred } from '../../infra/jobs/index.js';
import { ensureCaughtUp } from '../../core/ensure-caught-up.js';
import { lastStripeDisconnect, stripeDisconnected, untilStripeConnected } from '../settings/stripe-disconnected.js';
import { createDisputeRefundWriter } from './disputes-refunds.js';
import { stripeSwitchSnapshot, withProviderWrites } from './stripe-writes.js';
import type { TransitionNotifications } from './transitions/notifications.js';
import { snapshot } from './transitions/store.js';
import { isProviderOutage, PaymentMethodCustomerDeleted, type DetachOptions, type Payments } from '../../infra/payments/index.js';
import type { InvoiceTransitions } from '../../core/interfaces/invoice-transitions.js';
import { cardDetachedAction, detachJob, receiptJob, recordCardDetached, transientFailure } from './payments.mutations.js';
import { erasedCustomerOf } from '../members/erasure-redaction.query.js';
import { customerAdoptedAction, recordCustomerAdoption } from './customer-adoption.js';
import { refundRetryWindowMs, refundSettleSkewMs, settleLapsed } from './transitions/lapsed-refunds.js';

/**
 * A page of the refunds Stripe holds as pending that were made before the gym's latest Stripe disconnect, by ID, after
 * `after`. One Stripe can't find stays pending, so the caller reads every page: a full one mustn't hide the rest.
 */
async function refundsBeforeDisconnect(tx: Transaction, disconnectedAt: Date, after: string | undefined) {
  return tx.select({ refund: refunds, payment: payments }).from(refunds).innerJoin(payments, eq(payments.id, refunds.paymentId))
    .where(and(eq(refunds.status, 'pending'), isNotNull(refunds.processorId), lte(refunds.createdAt, disconnectedAt),
      inArray(payments.method, ['card', 'bank_debit']), or(isNull(payments.reference), ne(payments.reference, stripeTestPaymentReference)),
      after ? gt(refunds.id, after) : undefined))
    .orderBy(asc(refunds.id)).limit(refundPage);
}
const refundPage = 100;
/** Whether Stripe can't be reached, refuses the gym's key or its permissions, or the gym has no provider: no refund can be read. */
const stripeUnusable = (error: unknown) => {
  const { code, statusCode, type } = (error ?? {}) as { code?: unknown; statusCode?: unknown; type?: unknown };
  return isProviderOutage(error) || statusCode === 401 || statusCode === 403 || type === 'StripePermissionError'
    || (error instanceof AppError && code === 'unavailable');
};

export const lapsedRefundJob = 'billing.payments.settle_lapsed';
/** The ordinary per-gym job lane serializes this sweep with duplicate-refund workers. A staff retry still sending a row
 * is waited for (`settleLapsed`). No transaction holds a provider call. */
export function createLapsedRefundJobs(options: { scope?: typeof forGym; clock: Clock; transitions: InvoiceTransitions;
  payments(gymId: string): Promise<Payments> },
  caughtUp: EnsureCaughtUp = gymId => ensureCaughtUp(gymId, options.scope)): readonly JobRegistration[] {
  const scope = options.scope ?? forGym;
  const writer = createDisputeRefundWriter({ scope, clock: options.clock, transitions: options.transitions });
  return caughtUpFirst([{ id: lapsedRefundJob, cron: '43 * * * *', async handler(_payload, context) {
    const rows = await scope(context.gymId, tx => tx.select({ reservation: refunds, payment: payments }).from(refunds)
      .innerJoin(payments, eq(payments.id, refunds.paymentId)).where(and(eq(refunds.status, 'pending'), isNotNull(refunds.taggedAt),
        isNull(refunds.processorId), lte(refunds.createdAt, new Date(options.clock.now().getTime() - refundRetryWindowMs - refundSettleSkewMs)),
        inArray(payments.method, ['card', 'bank_debit']))).orderBy(asc(refunds.createdAt), asc(refunds.id)).limit(100));
    // Resolve the provider only when a payment needs Stripe; a gym without Stripe has nothing to settle, and a payment
    // marked as test is released without it.
    let provider: Promise<Payments> | undefined;
    const providerFor = () => provider ??= options.payments(context.gymId);
    // Each payment's refunds are listed once. A row that can't settle stays pending for staff. The oldest come first, so
    // it must not hold back the rows behind it, and the run still ends failed.
    const byPayment = new Map<string, { payment: typeof rows[number]['payment']; reservations: (typeof rows[number]['reservation'])[] }>();
    for (const { reservation, payment } of rows) {
      const group = byPayment.get(payment.id) ?? { payment, reservations: [] };
      group.reservations.push(reservation); byPayment.set(payment.id, group);
    }
    const failures: unknown[] = [];
    // Once Stripe can't be reached or refuses the key, every other call would fail too, after up to 20 seconds each while
    // the gym's other jobs wait. The next run tries again.
    let stripeFailed = false;
    const failed = (error: unknown) => { failures.push(error); stripeFailed ||= stripeUnusable(error); };
    const { disconnected, disconnectedAt, switched } = await scope(context.gymId, async tx => ({ disconnected: await stripeDisconnected(tx, context.gymId),
      disconnectedAt: await lastStripeDisconnect(tx, context.gymId), switched: await stripeSwitchSnapshot(tx, context.gymId) }));
    for (const { payment, reservations } of byPayment.values()) {
      // A disconnect with a refused key leaves refunds pending: they wait for the account to be connected again.
      if ((disconnected || stripeFailed) && payment.reference !== stripeTestPaymentReference) continue;
      await settleLapsed({ scope, clock: options.clock, transitions: options.transitions }, { gymId: context.gymId, actor: { kind: 'system' } },
        providerFor, payment, reservations).catch(failed);
    }
    // Stripe answered for these as pending before a disconnect, which removed the webhook that would have told how they
    // ended. Read each again, as its event would have.
    let after: string | undefined, more = !disconnected && disconnectedAt !== undefined;
    while (more && !stripeFailed) {
      const answered = await scope(context.gymId, tx => refundsBeforeDisconnect(tx, disconnectedAt!, after));
      for (const { refund, payment } of answered) {
        if (stripeFailed) break;
        try {
          const current = await providerFor(), read = await current.readPaymentObject({ kind: 'refund', id: refund.processorId! });
          if (read.status !== 'found' || read.value.kind !== 'refund') { logWarn('billing.refunds.unverified', { gymId: context.gymId, invoiceId: payment.invoiceId, refundId: refund.id }); continue; }
          const { object } = read.value;
          if (object.status !== 'pending') await withProviderWrites(current, context.gymId, switched, () => writer.refund(context.gymId, payment, object, current));
        } catch (error) { failed(error); }
      }
      after = answered.at(-1)?.refund.id;
      more = answered.length === refundPage;
    }
    if (failures.length) throw failures[0];
  } }], caughtUp);
}

interface DeliveryOptions {
  scope?: typeof forGym;
  notifications: TransitionNotifications;
  detachCard(gymId: string, processorId: string, options?: DetachOptions): Promise<void>;
  /** Adopts the household's stored Stripe customer for this gym (tags an untagged one); rejects one tagged for another gym or deleted. */
  adoptCustomer?(gymId: string, customerId: string): Promise<{ adopted: boolean }>;
}
let configured: DeliveryOptions | undefined;
export function configurePaymentDelivery(options: DeliveryOptions) { configured = options; }
export function createPaymentJobs(options?: DeliveryOptions,
  caughtUp: EnsureCaughtUp = gymId => ensureCaughtUp(gymId, options?.scope)): readonly JobRegistration[] {
  const read = () => { const value = options ?? configured; if (!value) throw new Error('Payment delivery is not configured'); return value; };
  return [
    { id: receiptJob, async handler(payload, ctx) {
      const { invoiceId } = payload as { invoiceId: string }; idSchema.parse(invoiceId);
      const options = read(), scope = options.scope ?? forGym;
      const notice = await scope(ctx.gymId, async tx => {
        const invoice = (await tx.select().from(invoices).where(eq(invoices.id, invoiceId)))[0] ?? notFound();
        if (!invoice.paidAt) throw new Error('Invoice has no receipt');
        const payment = (await tx.select().from(payments).where(eq(payments.invoiceId, invoiceId)))[0];
        // Each requested resend is its own job, so it sends again, and a retry of this job does not.
        return { gymId: ctx.gymId, generation: ctx.jobId, invoice: snapshot(invoice), ...(payment ? { payment } : {}) };
      });
      await options.notifications.receipt(notice, { emailOnly: true });
    } },
    ...caughtUpFirst([{ id: detachJob, async handler(payload, ctx) {
      const { paymentMethodId, redactBillingDetails, customerId } = payload as { paymentMethodId: string; redactBillingDetails?: boolean; customerId?: unknown };
      idSchema.parse(paymentMethodId);
      const options = read(), scope = options.scope ?? forGym;
      const { row, stripeCustomerId, anonymizedCustomerId, detached } = await scope(ctx.gymId, async tx => {
        const found = (await tx.select({ row: paymentMethods, stripeCustomerId: households.stripeCustomerId })
          .from(paymentMethods).innerJoin(households, eq(households.id, paymentMethods.householdId)).where(and(
            eq(paymentMethods.id, paymentMethodId), eq(paymentMethods.isDefault, false))))[0] ?? notFound();
        const done = await tx.select({ id: auditEvents.id }).from(auditEvents).where(and(
          eq(auditEvents.action, cardDetachedAction), eq(auditEvents.targetType, 'payment_method'),
          eq(auditEvents.targetId, paymentMethodId))).limit(1);
        const anonymizedCustomerId = found.stripeCustomerId === null ? await erasedCustomerOf(tx, ctx.gymId, found.row.householdId) : undefined;
        return { row: found.row, stripeCustomerId: found.stripeCustomerId, anonymizedCustomerId, detached: done.length > 0 };
      });
      // Only an erasure asks for the card's billing details to be cleared; a staff removal queues the job without the flag.
      if (!row.revokedAt) return;
      if (detached && redactBillingDetails !== true) return;
      const detach = () => untilStripeConnected(scope, ctx.gymId, () => redactBillingDetails === true
        ? options.detachCard(ctx.gymId, row.processorId, { redactBillingDetails: true }) : options.detachCard(ctx.gymId, row.processorId));
      // An erasure clears the household's customer link in the transaction that queues this job, so its payload carries
      // the customer ID it read from that household's row; a detach queued before the erasure falls back to the customer
      // the household's latest erasure cleared, kept until its redaction and while this job waits, runs or can be retried, only
      // when no unlink or later erasure of the household came after it. The stored link wins, then the payload's, then
      // the erasure's.
      const validCustomerId = (value: unknown) => typeof value === 'string' && /^cus_[A-Za-z0-9]+$/.test(value) ? value : null;
      const erasedCustomerId = validCustomerId(customerId);
      const adoptId = stripeCustomerId ?? erasedCustomerId ?? validCustomerId(anonymizedCustomerId);
      try { await detach(); }
      catch (first) {
        if (first instanceof JobDeferred) throw first;
        // The card's own customer was deleted at Stripe, so nothing can charge the card for it: the card counts as
        // detached. Its billing details at Stripe stay as they are; the deleted customer no longer reaches them.
        if (first instanceof PaymentMethodCustomerDeleted) {
          logInfo('billing.card.detach_customer_deleted', { gymId: ctx.gymId, paymentMethodId: row.id, redactBillingDetails: redactBillingDetails === true });
          await recordCardDetached(scope, { gymId: ctx.gymId, actor: { kind: 'system' } }, ctx.clock, row);
          return;
        }
        // A people CSV can save the household's method and mandate on its customer without tagging it. Adopt only the
        // customer the method's own household links (or linked until its erasure), then detach once more. Another gym's
        // or a deleted customer is refused by adoption, and the first refusal stands; a method on any other customer is
        // refused by the second detach. An outage or a key's missing permission is left to the job's retry.
        if (!options.adoptCustomer || !adoptId || transientFailure(first)) throw first;
        let result: { adopted: boolean };
        try { result = await options.adoptCustomer(ctx.gymId, adoptId); }
        catch { throw first; }
        if (result.adopted) await recordCustomerAdoption(scope, ctx.gymId, row.householdId, adoptId, tx => writeAudit(tx, {
          gymId: ctx.gymId, actorKind: 'system', action: customerAdoptedAction,
          targetType: 'household', targetId: row.householdId,
          after: { customerId: adoptId, paymentMethodId: row.id, source: 'detach' }, occurredAt: ctx.clock.now(),
        }));
        await detach();
      }
      await recordCardDetached(scope, { gymId: ctx.gymId, actor: { kind: 'system' } }, ctx.clock, row);
    } }], caughtUp),
  ];
}
export const jobs = createPaymentJobs();
