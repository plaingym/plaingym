// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, invoiceDisputeRecords, invoices, payments, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { testModeDispute } from './alerts/disputes.query.js';
import { createDisputeRefundWriter } from './disputes-refunds.js';

const db = useTestDatabase(), factory = createFactories(db);

async function fixture() {
  const gymId = uuidv7(), clock = new TestClock('2028-03-01T17:00:00Z');
  await factory('gyms', gymId, { currency: 'CAD' });
  const home = await factory('households', gymId);
  const invoice = await factory('invoices', gymId, { householdId: home.id, status: 'paid', number: 1, currency: 'CAD' });
  const payment = (intent: string) => factory('payments', gymId, { invoiceId: invoice.id, currency: 'CAD', method: 'card',
    paymentIntentId: intent, chargeId: 'ch_' + intent });
  const card = await payment('pi_card');
  const writer = createDisputeRefundWriter({ scope: db.forGym, clock, transitions: { processorRefund: vi.fn() } });
  const dispute = (id: string, status: 'open' | 'won' | 'lost' | 'closed', on = card) =>
    writer.dispute(gymId, on, { id, chargeId: on.paymentIntentId!, amount: 1000, status });
  const records = () => db.forGym(gymId, tx => tx.select().from(invoiceDisputeRecords));
  const testMode = async () => (await db.forGym(gymId, tx => tx.select({ id: invoices.id }).from(invoices)
    .where(testModeDispute(tx, gymId)))).length === 1;
  const mark = (id: string) => db.forGym(gymId, tx => tx.update(payments).set({ reference: stripeTestPaymentReference })
    .where(eq(payments.id, id)));
  return { gymId, clock, invoice, card, payment, dispute, records, testMode, mark };
}

it('records a dispute and its payment beside its audit, once per dispute across status changes', async () => {
  const f = await fixture();
  expect(await f.dispute('dp_one', 'open')).toBe('recorded');
  expect(await f.dispute('dp_one', 'won')).toBe('recorded');
  expect(await f.records()).toMatchObject([{ invoiceId: f.invoice.id, disputeId: 'dp_one', paymentId: f.card.id, testClosedAt: null }]);
  const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.invoice.disputed')));
  expect(audits.map(audit => (audit.after as { paymentId: string }).paymentId)).toEqual([f.card.id, f.card.id]);
  // A live payment's dispute is a live one.
  expect(await f.testMode()).toBe(false);
});

it('records nothing for a second dispute on the invoice or a dispute on a payment marked as test', async () => {
  const f = await fixture();
  await f.dispute('dp_first', 'open');
  expect(await f.dispute('dp_second', 'open')).toBe('conflict');
  const marked = await f.payment('pi_marked');
  await f.mark(marked.id);
  expect(await f.dispute('dp_marked', 'open', { ...marked, reference: stripeTestPaymentReference })).toBe('unchanged');
  expect((await f.records()).map(record => record.disputeId)).toEqual(['dp_first']);
});

it('counts a dispute as test-mode when its recorded payment is marked, whatever the invoice\'s other payments', async () => {
  const f = await fixture();
  await f.dispute('dp_marked_later', 'open');
  await f.payment('pi_live_beside');
  expect(await f.testMode()).toBe(false);
  await f.mark(f.card.id);
  expect(await f.testMode()).toBe(true);
});

it('counts a dispute a switch closed as test-mode, and one recorded without its payment only when every payment is marked', async () => {
  const f = await fixture();
  await db.forGym(f.gymId, async tx => {
    await tx.update(invoices).set({ disputeId: 'dp_old', disputeStatus: 'open' }).where(eq(invoices.id, f.invoice.id));
    // As the upgrade copies a dispute recorded before its payment was kept.
    await tx.insert(invoiceDisputeRecords).values({ gymId: f.gymId, invoiceId: f.invoice.id, disputeId: 'dp_old' });
  });
  const other = await f.payment('pi_other');
  await f.mark(f.card.id);
  expect(await f.testMode()).toBe(false);
  await f.mark(other.id);
  expect(await f.testMode()).toBe(true);
  await db.forGym(f.gymId, tx => tx.update(payments).set({ reference: null }));
  expect(await f.testMode()).toBe(false);
  await db.forGym(f.gymId, tx => tx.update(invoiceDisputeRecords).set({ testClosedAt: f.clock.now() }));
  expect(await f.testMode()).toBe(true);
});

it('keeps each gym\'s records to itself', async () => {
  const f = await fixture(), other = await fixture();
  await f.dispute('dp_mine', 'open');
  expect(await other.records()).toEqual([]);
  await f.mark(f.card.id);
  expect(await other.testMode()).toBe(false);
});
