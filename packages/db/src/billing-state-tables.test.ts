// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from './id.js';
import {
  classPackSales, gymRestores, invoicePaymentIntents, invoices, members, paymentAttempts, refunds, signedLinkSessions, stripeEventRecovery,
  unsavedPaymentMethods,
} from './schema/index.js';
import { useTestDatabase } from './testing/database.js';
import { createFactories } from './testing/factories.js';

const db = useTestDatabase(), factory = createFactories(db), gymA = uuidv7(), gymB = uuidv7();
const rejected = (code: string) => ({ cause: { code } });
beforeAll(async () => { await factory('gyms', gymA); await factory('gyms', gymB); });

describe('billing state tables', () => {
  it.each([
    ['invoicePaymentIntents', invoicePaymentIntents], ['unsavedPaymentMethods', unsavedPaymentMethods],
    ['stripeEventRecovery', stripeEventRecovery], ['signedLinkSessions', signedLinkSessions], ['gymRestores', gymRestores],
  ] as const)('keeps gym B\'s %s rows out of gym A\'s reads and writes', async (name, table) => {
    const row = await factory(name, gymB), where = eq(table.id, row.id);
    expect(await db.forGym(gymB, tx => tx.select().from(table).where(where))).toHaveLength(1);
    expect(await db.forGym(gymA, tx => tx.select().from(table).where(where))).toEqual([]);
    expect(await db.forGym(gymA, tx => tx.select().from(table))).toEqual([]);
    expect(await db.app.db.select().from(table).where(where)).toEqual([]);
    expect(await db.forSystem(tx => tx.select().from(table).where(where))).toEqual([]);
    expect(await db.forGym(gymA, tx => tx.update(table).set({ createdAt: new Date(0) }).where(where).returning())).toEqual([]);
    expect(await db.forGym(gymA, tx => tx.delete(table).where(where).returning())).toEqual([]);
    // A copy of gym B's row with a fresh ID still names gym B: gym A's transaction may not insert it.
    const copy = { ...row, id: uuidv7() };
    await expect(db.forGym(gymA, tx => tx.insert(table).values(copy))).rejects.toMatchObject(rejected('42501'));
    await expect(db.app.db.insert(table).values(copy)).rejects.toMatchObject(rejected('42501'));
    const [kept] = await db.forGym(gymB, tx => tx.select().from(table).where(where));
    expect(kept).toEqual(row);
  });

  it('refuses a row in gym A that names a parent in gym B', async () => {
    const invoice = await factory('invoices', gymB), link = await factory('signedLinks', gymB);
    const audit = await factory('auditEvents', gymB);
    const ownHousehold = await factory('households', gymA);
    const cases = [
      () => factory('invoicePaymentIntents', gymA, { invoiceId: invoice.id }),
      () => factory('unsavedPaymentMethods', gymA, { householdId: invoice.householdId }),
      () => factory('unsavedPaymentMethods', gymA, { householdId: ownHousehold.id, revokedAt: new Date(), revokedInvoiceId: invoice.id }),
      () => factory('signedLinkSessions', gymA, { linkId: link.id }),
      () => factory('gymRestores', gymA, { restoreAuditId: audit.id }),
    ];
    for (const create of cases) await expect(create()).rejects.toMatchObject(rejected('23503'));
  });

  it('ties a revoked unsaved method to an invoice of its own household', async () => {
    const invoice = await factory('invoices', gymA), other = await factory('households', gymA);
    await expect(factory('unsavedPaymentMethods', gymA, { householdId: other.id, revokedAt: new Date(), revokedInvoiceId: invoice.id }))
      .rejects.toMatchObject(rejected('23503'));
    const revoked = await factory('unsavedPaymentMethods', gymA, { householdId: invoice.householdId, revokedAt: new Date(),
      revokedInvoiceId: invoice.id });
    expect(revoked.revokedInvoiceId).toBe(invoice.id);
    await expect(factory('unsavedPaymentMethods', gymA, { householdId: invoice.householdId, processorId: revoked.processorId }))
      .rejects.toMatchObject(rejected('23505'));
    await expect(factory('unsavedPaymentMethods', gymA, { revokedInvoiceId: invoice.id, householdId: invoice.householdId }))
      .rejects.toMatchObject(rejected('23514'));
    await expect(factory('unsavedPaymentMethods', gymA, { collectionCompletedAt: new Date() })).rejects.toMatchObject(rejected('23514'));
    await expect(factory('unsavedPaymentMethods', gymA, { collectionOutcome: 'abandoned' })).rejects.toMatchObject(rejected('23514'));
    await expect(factory('unsavedPaymentMethods', gymA, { collectionCompletedAt: new Date(), collectionOutcome: 'unlinked' }))
      .resolves.toMatchObject({ collectionOutcome: 'unlinked' });
  });

  it('keeps one payment intent row per invoice and intent for processing, per switch for late and per reason for review', async () => {
    const invoice = await factory('invoices', gymA), paymentIntentId = 'pi_' + uuidv7();
    const intent = (values: Partial<typeof invoicePaymentIntents.$inferInsert>) =>
      factory('invoicePaymentIntents', gymA, { invoiceId: invoice.id, paymentIntentId, ...values });
    await intent({ kind: 'processing', sequence: 1 });
    await expect(intent({ kind: 'processing', sequence: 2 })).rejects.toMatchObject(rejected('23505'));
    await intent({ kind: 'late', sequence: null, stripeTestSwitchId: null });
    await expect(intent({ kind: 'late', sequence: null, stripeTestSwitchId: null })).rejects.toMatchObject(rejected('23505'));
    await intent({ kind: 'late', sequence: null, stripeTestSwitchId: 'switch-1' });
    await intent({ kind: 'late', sequence: null, stripeTestSwitchId: 'switch-2' });
    await expect(intent({ kind: 'late', sequence: null, stripeTestSwitchId: 'switch-1' })).rejects.toMatchObject(rejected('23505'));
    await intent({ kind: 'review', sequence: null, reviewReason: 'pending' });
    await intent({ kind: 'review', sequence: null, reviewReason: 'customer_mismatch' });
    await expect(intent({ kind: 'review', sequence: null, reviewReason: 'pending' })).rejects.toMatchObject(rejected('23505'));
    for (const [name, values] of [['review', { kind: 'review', sequence: null, reviewReason: null }],
      ['review', { kind: 'late', sequence: null, reviewReason: 'pending' }],
      ['review_reason', { kind: 'review', sequence: null, reviewReason: 'unknown' }],
      ['sequence', { kind: 'processing', sequence: 0 }], ['resolved', { kind: 'processing', resolvedCode: 'card_declined' }]] as const)
      await expect(factory('invoicePaymentIntents', gymA, { invoiceId: invoice.id, ...values })).rejects.toMatchObject(
        { cause: { code: '23514', constraint_name: 'invoice_payment_intents_' + name + '_check' } });
    // Another invoice may hold the same intent.
    await expect(factory('invoicePaymentIntents', gymA, { paymentIntentId, kind: 'processing' })).resolves.toMatchObject({ paymentIntentId });
  });

  it('numbers exactly the processing payment intents, and lets two of an invoice share a number', async () => {
    const invoice = await factory('invoices', gymA);
    const intent = (values: Partial<typeof invoicePaymentIntents.$inferInsert>) => factory('invoicePaymentIntents', gymA, { invoiceId: invoice.id, ...values });
    const refused = { cause: { code: '23514', constraint_name: 'invoice_payment_intents_processing_check' } };
    await expect(intent({ kind: 'processing', sequence: null })).rejects.toMatchObject(refused);
    await expect(intent({ kind: 'late', sequence: 1 })).rejects.toMatchObject(refused);
    await expect(intent({ kind: 'review', reviewReason: 'pending', sequence: 1 })).rejects.toMatchObject(refused);
    await intent({ kind: 'processing', sequence: 1 });
    // As while the audit catch-up renumbers an invoice's rows.
    const repeated = await intent({ kind: 'processing', sequence: 1 });
    await expect(db.forGym(gymA, tx => tx.update(invoicePaymentIntents).set({ sequence: null }).where(eq(invoicePaymentIntents.id, repeated.id))))
      .rejects.toMatchObject(refused);
    await intent({ kind: 'late', sequence: null });
    await intent({ kind: 'late', sequence: null, resolvedAt: new Date(), resolvedCode: 'canceled' });
    await intent({ kind: 'review', sequence: null, reviewReason: 'attempt_resolved' });
  });

  it('keeps a debit\'s failure code and staff release on a processing intent of its own gym', async () => {
    const invoice = await factory('invoices', gymA);
    const intent = (values: Partial<typeof invoicePaymentIntents.$inferInsert>) => factory('invoicePaymentIntents', gymA, { invoiceId: invoice.id, ...values });
    const refused = (name: string) => ({ cause: { code: '23514', constraint_name: 'invoice_payment_intents_' + name + '_check' } });
    const debit = await intent({ kind: 'processing', sequence: 1 });
    // Nothing named the start, as for an earlier release's row.
    expect(debit).toMatchObject({ failureCode: null, staffReleased: false, startedAt: null });
    for (const failureCode of ['declined', 'canceled', 'provider_error', 'insufficient_funds', 'payment_method_unusable'] as const)
      await expect(intent({ kind: 'processing', sequence: 2, failureCode, staffReleased: true })).resolves.toMatchObject({ failureCode, staffReleased: true });
    await expect(intent({ kind: 'processing', sequence: 2, failureCode: 'unknown' as 'declined' })).rejects.toMatchObject(refused('failure_code'));
    for (const kind of [{ kind: 'late', sequence: null }, { kind: 'review', sequence: null, reviewReason: 'pending' }] as const)
      for (const outcome of [{ failureCode: 'declined' }, { staffReleased: true }] as const)
        await expect(intent({ ...kind, ...outcome })).rejects.toMatchObject(refused('outcome'));
    const write = (gymId: string) => db.forGym(gymId, tx => tx.update(invoicePaymentIntents).set({ failureCode: 'declined', staffReleased: true })
      .where(eq(invoicePaymentIntents.id, debit.id)).returning({ failureCode: invoicePaymentIntents.failureCode, staffReleased: invoicePaymentIntents.staffReleased }));
    expect(await write(gymB)).toEqual([]);
    expect(await db.forGym(gymA, tx => tx.select().from(invoicePaymentIntents).where(eq(invoicePaymentIntents.id, debit.id)))).toEqual([debit]);
    expect(await write(gymA)).toEqual([{ failureCode: 'declined', staffReleased: true }]);
  });

  it('keeps one refused Checkout per payment in a gym, with its session, its mismatch and what Stripe reports', async () => {
    const invoice = await factory('invoices', gymA), other = await factory('invoices', gymA), paymentIntentId = 'pi_' + uuidv7();
    const review = { kind: 'review', sequence: null, reviewReason: 'checkout_refused', paymentIntentId } as const;
    // More than an integer column holds: Stripe reports a small-valued currency's amounts in the same minor units.
    const found = { checkoutSessionId: 'cs_1', mismatch: 'currency', reportedAmountCents: 3_000_000_000, reportedCurrency: 'COP' } as const;
    const intent = (values: Partial<typeof invoicePaymentIntents.$inferInsert>) => factory('invoicePaymentIntents', gymA, { invoiceId: invoice.id, ...review, ...values });
    const refused = (name: string) => ({ cause: { code: '23514', constraint_name: 'invoice_payment_intents_' + name + '_check' } });
    for (const missing of Object.keys(found)) await expect(intent({ ...found, [missing]: null })).rejects.toMatchObject(refused('refused'));
    await expect(intent({ ...found, mismatch: 'unknown' as 'amount' })).rejects.toMatchObject(refused('mismatch'));
    await expect(intent({ ...found, reviewReason: 'pending' })).rejects.toMatchObject(refused('refused'));
    await expect(intent({ reviewReason: 'pending', refundReportedAt: new Date() })).rejects.toMatchObject(refused('refund_reported'));
    const dispute = { disputeId: 'dp_1', disputeStatus: 'open' };
    for (const missing of Object.keys(dispute)) await expect(intent({ ...found, ...dispute, [missing]: null })).rejects.toMatchObject(refused('dispute'));
    await expect(intent({ reviewReason: 'pending', ...dispute })).rejects.toMatchObject(refused('dispute'));
    const others = [{ id: 'dp_2', status: 'lost' }];
    await expect(intent({ ...found, ...dispute, otherDisputes: others[0] as unknown as typeof others })).rejects.toMatchObject(refused('other_disputes'));
    await expect(intent({ ...found, paymentIntentId: 'pi_' + uuidv7(), ...dispute, otherDisputes: others })).resolves.toMatchObject({ ...dispute, otherDisputes: others });
    const excess = [{ id: 're_1', amountCents: 500 }];
    await expect(intent({ ...found, excessRefunds: excess[0] as unknown as typeof excess })).rejects.toMatchObject(refused('excess_refunds'));
    await expect(intent({ ...found, paymentIntentId: 'pi_' + uuidv7(), excessRefunds: excess })).resolves.toMatchObject({ excessRefunds: excess });
    await expect(intent(found)).resolves.toMatchObject({ ...found, refundReportedAt: null, disputeId: null, disputeStatus: null, otherDisputes: null,
      excessRefunds: null, resolvedAt: null });
    // Settled or not, on this invoice or another: the payment is never reviewed twice. Another gym has its own.
    await expect(intent({ ...found, invoiceId: other.id })).rejects.toMatchObject(rejected('23505'));
    await expect(factory('invoicePaymentIntents', gymB, { ...review, ...found })).resolves.toMatchObject({ paymentIntentId });
  });

  it('stamps a member\'s household join with the database\'s own time, in its own gym only', async () => {
    const createdAt = new Date('2025-01-01T00:00:00Z'), home = await factory('households', gymA);
    const first = await factory('members', gymA, { householdId: home.id, createdAt }), second = await factory('members', gymA, { householdId: home.id, createdAt });
    expect(first.householdJoinedAt.getTime()).toBeGreaterThan(createdAt.getTime());
    expect(second.householdJoinedAt.getTime()).toBeGreaterThanOrEqual(first.householdJoinedAt.getTime());
    expect(await db.forGym(gymB, tx => tx.select({ at: members.householdJoinedAt }).from(members).where(eq(members.id, first.id)))).toEqual([]);
    expect(await db.forGym(gymB, tx => tx.update(members).set({ householdJoinedAt: createdAt }).where(eq(members.id, first.id)).returning())).toEqual([]);
    expect(await db.forGym(gymA, tx => tx.select({ at: members.householdJoinedAt }).from(members).where(eq(members.id, first.id))))
      .toEqual([{ at: first.householdJoinedAt }]);
  });

  it('keeps a skip\'s mandate and setup only with its time', async () => {
    const refused = { cause: { code: '23514', constraint_name: 'unsaved_payment_methods_skipped_check' } }, skippedAt = new Date();
    for (const values of [{ skipMandateId: 'mandate_1' }, { skipSetupId: 'seti_1' }, { skipMandateId: 'mandate_1', skipSetupId: 'seti_1' },
      { skipSetupId: 'seti_1', revokedAt: skippedAt }])
      await expect(factory('unsavedPaymentMethods', gymA, values)).rejects.toMatchObject(refused);
    for (const values of [{}, { skippedAt }, { skippedAt, skipMandateId: 'mandate_1' }, { skippedAt, skipSetupId: 'seti_1' },
      { skippedAt, skipMandateId: 'mandate_1', skipSetupId: 'seti_1' }, { revokedAt: skippedAt },
      { collectionCompletedAt: skippedAt, collectionOutcome: 'completed' }])
      await expect(factory('unsavedPaymentMethods', gymA, values)).resolves.toMatchObject(values);
  });

  it('keeps an invoice\'s retry days a list of positive whole numbers, or empty', async () => {
    const invoice = await factory('invoices', gymA);
    const save = (days: unknown) => db.forGym(gymA, tx => tx.update(invoices).set({ dunningRetryDays: days as number[] | null })
      .where(eq(invoices.id, invoice.id)).returning({ days: invoices.dunningRetryDays }));
    for (const days of [{ days: 3 }, 3, '3', [0], [-1], [1.5], [3, 0], ['3'], [null], [true], [[3]], [[]], [{ day: 3 }]])
      await expect(save(days), JSON.stringify(days)).rejects.toMatchObject(
        { cause: { code: '23514', constraint_name: 'invoices_dunning_retry_days_check' } });
    for (const days of [null, [], [3, 7], [1], [1, 4, 14, 28]]) expect(await save(days)).toEqual([{ days }]);
  });

  it('keeps one row per session, event and restore audit row', async () => {
    const session = await factory('signedLinkSessions', gymA);
    await expect(factory('signedLinkSessions', gymA, { sessionId: session.sessionId })).rejects.toMatchObject(rejected('23505'));
    await expect(factory('signedLinkSessions', gymA, { kind: 'payment' })).rejects.toMatchObject(rejected('23514'));
    const recovery = await factory('stripeEventRecovery', gymA);
    expect(recovery).toMatchObject({ resets: 0, lastResetAt: null, lastResetStamp: null, exhaustedAt: null, lastDispatchStamp: null });
    await expect(factory('stripeEventRecovery', gymA, { eventId: recovery.eventId })).rejects.toMatchObject(rejected('23505'));
    await expect(factory('stripeEventRecovery', gymA, { resets: -1 })).rejects.toMatchObject(rejected('23514'));
    // Gym B may track an event of the same ID in its own row.
    await expect(factory('stripeEventRecovery', gymB, { eventId: recovery.eventId })).resolves.toMatchObject({ eventId: recovery.eventId });
    const restore = await factory('gymRestores', gymA);
    await expect(factory('gymRestores', gymA, { restoreAuditId: restore.restoreAuditId })).rejects.toMatchObject(rejected('23505'));
  });

  it('reads existing billing rows with every new field null or at its default, and checks the new fields', async () => {
    const sale = await factory('classPackSales', gymA);
    const attempt = await factory('paymentAttempts', gymA, { invoiceId: sale.invoiceId });
    const payment = await factory('payments', gymA, { invoiceId: sale.invoiceId });
    const refund = await factory('refunds', gymA, { paymentId: payment.id });
    const read = await db.forGym(gymA, async tx => ({
      invoice: (await tx.select().from(invoices).where(eq(invoices.id, sale.invoiceId)))[0],
      attempt: (await tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, attempt.id)))[0],
      refund: (await tx.select().from(refunds).where(eq(refunds.id, refund.id)))[0],
      sale: (await tx.select().from(classPackSales).where(eq(classPackSales.id, sale.id)))[0],
    }));
    expect(read.invoice).toMatchObject({ dunningStartedAt: null, dunningRetryDays: null, retriesStoppedAt: null, firstRefundedAt: null });
    expect(read.attempt).toMatchObject({ reservedMode: null, reservedJobId: null });
    expect(read.refund).toMatchObject({ releasedMissing: null, missingFoundAt: null, missingFoundFailedAt: null,
      missingFailedBeforeFoundAt: null, releaseCorrectedAt: null, reversedAt: null, staffRequestedAt: null, duplicateReservedAt: null,
      legacyAppReservation: false, overchargeCents: null });
    expect(read.sale).toMatchObject({ creditsNotGrantedAt: null });

    const at = new Date('2026-02-01T00:00:00Z');
    const [invoice] = await db.forGym(gymA, tx => tx.update(invoices).set({ dunningStartedAt: at, dunningRetryDays: [3, 7, 14],
      retriesStoppedAt: at, firstRefundedAt: at }).where(eq(invoices.id, sale.invoiceId)).returning());
    expect(invoice).toMatchObject({ dunningRetryDays: [3, 7, 14], dunningStartedAt: at });
    await expect(db.forGym(gymA, tx => tx.update(invoices).set({ dunningRetryDays: { days: 3 } as unknown as number[] })
      .where(eq(invoices.id, sale.invoiceId)))).rejects.toMatchObject(rejected('23514'));
    const [updatedRefund] = await db.forGym(gymA, tx => tx.update(refunds).set({ releasedMissing: true, reversedAt: at,
      legacyAppReservation: true }).where(eq(refunds.id, refund.id)).returning());
    expect(updatedRefund).toMatchObject({ releasedMissing: true, reversedAt: at, legacyAppReservation: true });
    const change = (values: Partial<typeof refunds.$inferInsert>) => db.forGym(gymA, tx => tx.update(refunds).set(values).where(eq(refunds.id, refund.id)));
    await change({ overchargeCents: refund.amountCents });
    await expect(change({ overchargeCents: -1 })).rejects.toMatchObject(rejected('23514'));
    // An earlier release, back after a rollback, splits a refund by lowering its amount alone.
    await expect(change({ amountCents: refund.amountCents - 1 })).resolves.toBeDefined();
    const [updatedSale] = await db.forGym(gymA, tx => tx.update(classPackSales).set({ creditsNotGrantedAt: at })
      .where(eq(classPackSales.id, sale.id)).returning());
    expect(updatedSale).toMatchObject({ creditsNotGrantedAt: at });
  });

  it('ties an invoice that collects reversed money again to another invoice of its gym, as a one-off', async () => {
    const reversed = await factory('invoices', gymA, { reversedCents: 500 }), foreign = await factory('invoices', gymB);
    expect(await factory('invoices', gymA, { kind: 'one_off', collectsInvoiceId: reversed.id })).toMatchObject({ collectsInvoiceId: reversed.id, reversedCents: 0 });
    await expect(factory('invoices', gymA, { kind: 'one_off', collectsInvoiceId: foreign.id })).rejects.toMatchObject(rejected('23503'));
    await expect(factory('invoices', gymA, { kind: 'cycle', periodStartsOn: '2026-01-01', periodEndsOn: '2026-02-01', collectsInvoiceId: reversed.id }))
      .rejects.toMatchObject(rejected('23514'));
    const id = uuidv7();
    await expect(factory('invoices', gymA, { id, kind: 'one_off', collectsInvoiceId: id })).rejects.toMatchObject(rejected('23514'));
    await expect(factory('invoices', gymA, { reversedCents: -1 })).rejects.toMatchObject(rejected('23514'));
  });

  it('records an attempt\'s reservation when the attempt is inserted, and never changes it', async () => {
    const invoice = await factory('invoices', gymA), jobId = uuidv7();
    const retry = await factory('paymentAttempts', gymA, { invoiceId: invoice.id, reservedMode: 'retry', reservedJobId: jobId });
    expect(retry).toMatchObject({ reservedMode: 'retry', reservedJobId: jobId });
    await expect(factory('paymentAttempts', gymA, { attemptNumber: 2, status: 'failed', reservedMode: 'staff', reservedJobId: jobId }))
      .rejects.toMatchObject(rejected('23514'));
    await expect(factory('paymentAttempts', gymA, { attemptNumber: 2, status: 'failed', reservedMode: 'manual' }))
      .rejects.toMatchObject(rejected('23514'));
    for (const values of [{ reservedMode: 'staff' }, { reservedJobId: null }])
      await expect(db.forGym(gymA, tx => tx.update(paymentAttempts).set(values).where(eq(paymentAttempts.id, retry.id))))
        .rejects.toMatchObject(rejected('42501'));
  });
});
