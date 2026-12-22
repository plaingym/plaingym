// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import { households, invoicePaymentIntents, invoices, members, paymentAttempts, paymentMethods, unsavedPaymentMethods, uuidv7, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import type { MutationContext } from '../../../core/interfaces/common.js';
import { holdGymSettings, readGymSettings } from '../../settings/settings.js';
import { promoteDefaultCard } from '../payments.mutations.js';
import { abandonedAttempt, audit, canceledAttempt, type InvoiceRow } from './store.js';

export const retriesStopped = 'billing.invoice.retries_stopped';
export const invoiceProcessing = 'billing.invoice.processing';
export const invoiceLateProcessing = 'billing.invoice.late_processing';
export const unsavedBankRevoked = 'billing.payment_method.unsaved_revoked';

/**
 * The intents that moved the invoice to processing, oldest first. The invoice lock serializes this history, including
 * Checkout payments without a runner attempt.
 */
export async function processingIntents(tx: Transaction, invoiceId: string) {
  const rows = await tx.select({ paymentIntentId: invoicePaymentIntents.paymentIntentId }).from(invoicePaymentIntents)
    .where(and(eq(invoicePaymentIntents.invoiceId, invoiceId), eq(invoicePaymentIntents.kind, 'processing')))
    .orderBy(asc(invoicePaymentIntents.sequence));
  return rows.map(row => row.paymentIntentId);
}

/** Caller holds the invoice. Records how its Checkout debit ended, for a later release of a review hold to read. */
export async function recordDebitOutcome(tx: Transaction, invoiceId: string, paymentIntentId: string,
  outcome: Pick<typeof invoicePaymentIntents.$inferInsert, 'failureCode' | 'staffReleased'>) {
  await tx.update(invoicePaymentIntents).set(outcome).where(and(eq(invoicePaymentIntents.invoiceId, invoiceId),
    eq(invoicePaymentIntents.kind, 'processing'), eq(invoicePaymentIntents.paymentIntentId, paymentIntentId)));
}

/**
 * Caller holds the invoice. Whether its household's last member was erased after its latest debit started. This release
 * writes the times compared from the database's clock, read under the lock that orders the two writes: the household's for
 * a member's join and an erasure, the invoice's for an erasure of the last member and a debit's start. So no app process's
 * clock can turn their order around. A debit without a `started_at` was recorded by an earlier release, whose
 * `recorded_at` counts instead: the app's time, but read under the lock, while its `created_at` can be from before a wait
 * for it. For a debit in flight across the upgrade, migration `0096` sets a start when the app's clock ran ahead. One an
 * earlier release starts after a rollback is ordered only as well as the two clocks agree. A runner debit's `attemptId`
 * stands in for an intent row the audit catch-up hasn't added yet (a debit that began before the table existed): the
 * attempt's own processing time, also the app's.
 */
export async function erasedSinceDebit(tx: Transaction, invoice: InvoiceRow, attemptId?: string) {
  const people = await tx.select({ joinedAt: members.householdJoinedAt, erasedAt: members.anonymizedAt }).from(members)
    .where(eq(members.householdId, invoice.householdId));
  // The last member's erasure: everyone else was erased by then or joined the household later, added or moved there.
  const erasures = people.flatMap(({ erasedAt: at }) => at && people.every(other =>
    other.joinedAt >= at || other.erasedAt && other.erasedAt <= at) ? [at] : []);
  if (!erasures.length) return false;
  const [debit] = await tx.select({ startedAt: invoicePaymentIntents.startedAt, recordedAt: invoicePaymentIntents.recordedAt }).from(invoicePaymentIntents)
    .where(and(eq(invoicePaymentIntents.invoiceId, invoice.id), eq(invoicePaymentIntents.kind, 'processing')))
    .orderBy(desc(invoicePaymentIntents.sequence)).limit(1);
  const [attempt] = debit || !attemptId ? [] : await tx.select({ startedAt: paymentAttempts.processingAt }).from(paymentAttempts)
    .where(and(eq(paymentAttempts.id, attemptId), eq(paymentAttempts.invoiceId, invoice.id)));
  const startedAt = debit ? debit.startedAt ?? debit.recordedAt : attempt?.startedAt;
  return !!startedAt && erasures.some(at => at >= startedAt);
}

/**
 * Caller holds the invoice, just moved out of processing by its failed debit. Holds it for review when the household was
 * erased after the debit started (`erasedSinceDebit`): an erasure holds only the invoices unpaid at that moment, and
 * someone added to the household later must not be charged for this one. An erasure locks processing invoices too, so it
 * either committed first and is read here, or waits and then holds the invoice itself. Answers whether it held the
 * invoice: the caller then queues no failure notice, which would tell a person added since of the erased person's invoice.
 */
export async function holdErasedDebit(tx: Transaction, context: MutationContext, clock: Clock, invoice: InvoiceRow, attemptId?: string) {
  if (!await erasedSinceDebit(tx, invoice, attemptId)) return false;
  await tx.update(invoices).set({ needsReview: true }).where(eq(invoices.id, invoice.id));
  await audit(tx, context, clock, 'billing.invoice.held', 'invoice', invoice.id, { reason: 'household_anonymized' });
  return true;
}

/** Three failed debits that reached the bank; an abandoned, cancelled-before-confirm or method_unusable attempt never did. */
export async function bankAttemptsExhausted(tx: Transaction, invoice: InvoiceRow) {
  const failed = await tx.select({ declineCode: paymentAttempts.declineCode }).from(paymentAttempts).innerJoin(paymentMethods, and(
    eq(paymentMethods.gymId, paymentAttempts.gymId), eq(paymentMethods.processorId, paymentAttempts.savedPaymentMethod)))
    .where(and(eq(paymentAttempts.invoiceId, invoice.id), eq(paymentMethods.householdId, invoice.householdId),
      eq(paymentAttempts.status, 'failed'), inArray(paymentMethods.type, ['us_bank_account', 'acss_debit'])));
  return failed.filter(row => !abandonedAttempt(row) && !canceledAttempt(row) && row.declineCode !== 'method_unusable').length >= 3;
}

/** `anyType` revokes a saved card too: the processor no longer has the method for the customer, whatever its type. */
export async function revokeBankMethod(tx: Transaction, context: MutationContext, clock: Clock, invoice: InvoiceRow, processorId: string,
  anyType = false) {
  // Lock order: gym settings (key share; the caller already holds the gym row before the invoice, as a share lock for an
  // unusable method and as key share for the bank code payment_method_unusable, so this is a second take), invoice
  // (caller), household, as staff default changes, card removal and the Stripe key switch take the gym before
  // households, and the key switch's test-to-live clear takes the gym before invoices.
  await holdGymSettings(tx, context.gymId);
  await tx.select({ id: households.id }).from(households).where(eq(households.id, invoice.householdId)).for('update');
  const [removed] = await tx.update(paymentMethods).set({ revokedAt: clock.now(), isDefault: false }).where(and(
    eq(paymentMethods.householdId, invoice.householdId), eq(paymentMethods.processorId, processorId),
    ...(anyType ? [] : [inArray(paymentMethods.type, ['us_bank_account', 'acss_debit'])]), isNull(paymentMethods.revokedAt))).returning();
  if (!removed) {
    // A saved row may have already been revoked.
    const [saved] = await tx.select({ id: paymentMethods.id }).from(paymentMethods).where(and(
      eq(paymentMethods.householdId, invoice.householdId), eq(paymentMethods.processorId, processorId)));
    // A missing row has nothing to revoke, but the household's unsaved method record keeps a later webhook from saving
    // the method again; the audit beside its first revocation is history. With anyType the method's type is unknown;
    // the webhook's save reads the revocation only for a method that isn't a card.
    if (saved) return;
    const revocation = { revokedAt: clock.now(), revokedInvoiceId: invoice.id };
    const [revoked] = await tx.insert(unsavedPaymentMethods).values({ id: uuidv7(), gymId: context.gymId,
      householdId: invoice.householdId, processorId, ...revocation }).onConflictDoUpdate({
      target: [unsavedPaymentMethods.gymId, unsavedPaymentMethods.householdId, unsavedPaymentMethods.processorId],
      set: revocation, setWhere: isNull(unsavedPaymentMethods.revokedAt) }).returning({ id: unsavedPaymentMethods.id });
    if (revoked) await audit(tx, context, clock, unsavedBankRevoked, 'household', invoice.householdId,
      { invoiceId: invoice.id, paymentMethodId: processorId });
    return;
  }
  await audit(tx, context, clock, 'billing.payment_method.revoked', 'payment_method', removed.id, { invoiceId: invoice.id });
  const gym = await readGymSettings(tx, context.gymId);
  await promoteDefaultCard(tx, context, clock, invoice.householdId, gym.timezone);
}
