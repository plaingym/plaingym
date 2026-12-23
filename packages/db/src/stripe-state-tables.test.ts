// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from './id.js';
import { disputeReversalEntries, expiredCheckoutSessions, gymStripeStates, householdStripeCustomers, invoiceDisputeRecords, paymentMethodImports,
  stripeCustomerCreations, stripeDisconnects } from './schema/stripe-state.js';
import { assertCatalog } from './security/catalog.js';
import { useTestDatabase } from './testing/database.js';
import { createFactories } from './testing/factories.js';

const database = useTestDatabase(), factory = createFactories(database);
const gymA = uuidv7(), gymB = uuidv7();
const denied = { cause: { code: '42501' } }, missingParent = { cause: { code: '23503' } };
const duplicate = { cause: { code: '23505' } }, check = { cause: { code: '23514' } };
const date = new Date('2026-01-15T12:00:00Z');
beforeAll(async () => { await factory('gyms', gymA); await factory('gyms', gymB); });

const tables = [
  ['gymStripeStates', gymStripeStates], ['householdStripeCustomers', householdStripeCustomers],
  ['stripeCustomerCreations', stripeCustomerCreations], ['invoiceDisputeRecords', invoiceDisputeRecords],
  ['paymentMethodImports', paymentMethodImports], ['stripeDisconnects', stripeDisconnects],
  ['expiredCheckoutSessions', expiredCheckoutSessions], ['disputeReversalEntries', disputeReversalEntries],
] as const;

describe('Stripe state storage boundaries', () => {
  it('passes the live forced-RLS and composite-reference catalog check', async () => {
    expect(await assertCatalog(database.app.sql)).toEqual({ tableCount: 116, tenantTableCount: 104 });
  });

  it.each(tables)('keeps %s rows to their own gym', async (name, table) => {
    const gym = uuidv7(); await factory('gyms', gym);
    const row = await factory(name, gym), byId = eq(table.id, row.id);
    expect(await database.forGym(gym, tx => tx.select().from(table).where(byId))).toHaveLength(1);
    expect(await database.forGym(gymA, tx => tx.select().from(table).where(byId))).toEqual([]);
    expect(await database.app.db.select().from(table).where(byId)).toEqual([]);
    expect(await database.forSystem(tx => tx.select().from(table).where(byId))).toEqual([]);
    expect(await database.forGym(gymA, tx => tx.update(table).set({ createdAt: new Date(0) }).where(byId).returning())).toEqual([]);
    expect(await database.forGym(gymA, tx => tx.delete(table).where(byId).returning())).toEqual([]);
    await expect(database.forGym(gymA, tx => tx.insert(table).values({ ...row, id: uuidv7() }))).rejects.toMatchObject(denied);
    expect(await database.forGym(gym, tx => tx.select().from(table).where(byId))).toEqual([row]);
    // A gym can't hand its own row over to another gym either.
    const own = await factory(name, gymA);
    await expect(database.forGym(gymA, tx => tx.update(table).set({ gymId: gym }).where(eq(table.id, own.id))))
      .rejects.toMatchObject(denied);
  });

  it('refuses a gym\'s row that names another gym\'s household, invoice, payment or payment method', async () => {
    const household = await factory('households', gymB), invoice = await factory('invoices', gymB, { householdId: household.id });
    const payment = await factory('payments', gymB, { invoiceId: invoice.id });
    const method = await factory('paymentMethods', gymB, { householdId: household.id });
    const ownInvoice = await factory('invoices', gymA), dispute = await factory('invoiceDisputeRecords', gymB, { invoiceId: invoice.id });
    const attempts = [
      () => database.forGym(gymA, tx => tx.insert(householdStripeCustomers).values({ gymId: gymA, householdId: household.id, customerId: 'cus_other' })),
      () => database.forGym(gymA, tx => tx.insert(stripeCustomerCreations).values({ gymId: gymA, householdId: household.id })),
      () => database.forGym(gymA, tx => tx.insert(invoiceDisputeRecords).values({ gymId: gymA, invoiceId: invoice.id, disputeId: 'dp_other' })),
      () => database.forGym(gymA, tx => tx.insert(invoiceDisputeRecords).values({ gymId: gymA, invoiceId: ownInvoice.id, disputeId: 'dp_other',
        paymentId: payment.id })),
      () => database.forGym(gymA, tx => tx.insert(disputeReversalEntries).values({ gymId: gymA, disputeRecordId: dispute.id, amountCents: 5,
        occurredAt: date })),
      () => database.forGym(gymA, tx => tx.insert(paymentMethodImports).values({ gymId: gymA, paymentMethodId: method.id, importedAt: date })),
    ];
    for (const attempt of attempts) await expect(attempt()).rejects.toMatchObject(missingParent);
    // Naming the other gym outright is refused by row-level security before any reference is checked.
    await expect(database.forGym(gymA, tx => tx.insert(stripeCustomerCreations).values({ gymId: gymB, householdId: household.id })))
      .rejects.toMatchObject(denied);
  });
});

describe('Stripe state keys and values', () => {
  it('keep one state row per gym with known modes and snapshot reasons', async () => {
    const gym = uuidv7(); await factory('gyms', gym);
    expect(await factory('gymStripeStates', gym, { savedMode: 'live', lastSavedMode: 'live', switchSnapshotId: uuidv7(),
      switchSnapshotReason: 'stripe_mode_changed', testSwitchId: uuidv7(), testSwitchedAt: date })).toMatchObject({ savedMode: 'live' });
    await expect(factory('gymStripeStates', gym)).rejects.toMatchObject(duplicate);
    const other = uuidv7(); await factory('gyms', other);
    await expect(factory('gymStripeStates', other, { savedMode: 'sandbox' })).rejects.toMatchObject(check);
    await expect(factory('gymStripeStates', other, { lastSavedMode: 'sandbox' })).rejects.toMatchObject(check);
    await expect(factory('gymStripeStates', other, { switchSnapshotReason: 'stripe_paused' })).rejects.toMatchObject(check);
    expect(await factory('gymStripeStates', other)).toMatchObject({ savedMode: null, lastSavedMode: null, switchSnapshotId: null });
  });

  it('keep what a disconnect left unread, with a known mode or none', async () => {
    const left = { accountReference: '/v1/payment_intents/pi_1', mode: 'live' as const, lastEventAt: date, unreadSince: date };
    expect(await factory('stripeDisconnects', gymA, left)).toMatchObject(left);
    expect(await factory('stripeDisconnects', gymA)).toMatchObject({ accountReference: null, mode: null, lastEventAt: null, unreadSince: null });
    await expect(factory('stripeDisconnects', gymA, { mode: 'sandbox' })).rejects.toMatchObject(check);
  });

  it('record an expired session once per gym', async () => {
    const { sessionId } = await factory('expiredCheckoutSessions', gymA);
    await expect(factory('expiredCheckoutSessions', gymA, { sessionId })).rejects.toMatchObject(duplicate);
    expect(await factory('expiredCheckoutSessions', gymB, { sessionId })).toMatchObject({ sessionId });
  });

  it('link a household to each customer once, from a known source', async () => {
    const household = await factory('households', gymA);
    const link = { householdId: household.id, customerId: 'cus_' + uuidv7() };
    await factory('householdStripeCustomers', gymA, { ...link, linkedAt: date, linkSource: 'created' });
    await expect(factory('householdStripeCustomers', gymA, link)).rejects.toMatchObject(duplicate);
    await factory('householdStripeCustomers', gymA, { householdId: household.id, linkSource: 'matched', adoptedAt: date });
    await expect(factory('householdStripeCustomers', gymA, { householdId: household.id, linkSource: 'guessed' })).rejects.toMatchObject(check);
    await expect(factory('householdStripeCustomers', gymA, { householdId: household.id, customerId: null as unknown as string }))
      .rejects.toMatchObject({ cause: { code: '23502' } });
  });

  it('keep one customer creation per household, one dispute record per invoice and dispute, one import per payment method', async () => {
    const household = await factory('households', gymA);
    await factory('stripeCustomerCreations', gymA, { householdId: household.id, generationId: uuidv7(), reservationId: uuidv7(),
      requestHash: 'a'.repeat(64), reservedAt: date, attemptId: uuidv7(), attemptAt: date, releasedAttemptId: uuidv7(),
      ambiguousAt: date, ambiguousReservationId: uuidv7(), heldReservationId: uuidv7(), lastReservedAt: date });
    await expect(factory('stripeCustomerCreations', gymA, { householdId: household.id })).rejects.toMatchObject(duplicate);

    const dispute = await factory('invoiceDisputeRecords', gymA, { testClosedAt: date });
    await expect(factory('invoiceDisputeRecords', gymA, { invoiceId: dispute.invoiceId, disputeId: dispute.disputeId }))
      .rejects.toMatchObject(duplicate);
    const payment = await factory('payments', gymA, { invoiceId: dispute.invoiceId });
    expect(await factory('invoiceDisputeRecords', gymA, { invoiceId: dispute.invoiceId, paymentId: payment.id }))
      .toMatchObject({ paymentId: payment.id, testClosedAt: null, disputedAmountCents: null, ownerAlertedAt: null });
    expect(await factory('invoiceDisputeRecords', gymA, { disputedAmountCents: 3000 })).toMatchObject({ disputedAmountCents: 3000 });
    await expect(factory('invoiceDisputeRecords', gymA, { disputedAmountCents: 0 })).rejects.toMatchObject(check);
    // A reversal has its amount, which refunds can leave at 0, its day and its payment, or none of them.
    expect(await factory('invoiceDisputeRecords', gymA, { invoiceId: dispute.invoiceId, paymentId: payment.id, reversedAmountCents: 0, reversedAt: date }))
      .toMatchObject({ reversedAmountCents: 0, reversedAt: date });
    for (const reversal of [{ paymentId: payment.id, reversedAmountCents: 5 }, { paymentId: payment.id, reversedAt: date },
      { paymentId: payment.id, reversedAmountCents: -1, reversedAt: date }, { reversedAmountCents: 5, reversedAt: date }])
      await expect(factory('invoiceDisputeRecords', gymA, { invoiceId: dispute.invoiceId, ...reversal })).rejects.toMatchObject(check);

    // An entry changes the reversal, up or down, and goes with its dispute.
    const entry = await factory('disputeReversalEntries', gymA, { amountCents: -5 });
    expect(entry).toMatchObject({ amountCents: -5, occurredAt: date });
    await database.forGym(gymA, tx => tx.delete(invoiceDisputeRecords).where(eq(invoiceDisputeRecords.id, entry.disputeRecordId)));
    expect(await database.forGym(gymA, tx => tx.select().from(disputeReversalEntries).where(eq(disputeReversalEntries.id, entry.id)))).toEqual([]);

    const imported = await factory('paymentMethodImports', gymA);
    await expect(factory('paymentMethodImports', gymA, { paymentMethodId: imported.paymentMethodId })).rejects.toMatchObject(duplicate);
    await expect(factory('paymentMethodImports', gymA, { importedAt: null as unknown as Date })).rejects.toMatchObject({ cause: { code: '23502' } });
  });
});
