// SPDX-License-Identifier: AGPL-3.0-only
import { asc, eq } from 'drizzle-orm';
import { billingTransitionEffects, invoiceDisputeRecords, invoices, payments, type forGym } from '@plaingym/db';
import type { useTestDatabase } from '@plaingym/db/testing/database';
import { createBillingDashboardService } from '../dashboard/billing.js';
import { createRevenueReportService } from '../reports/revenue.js';
import { workflowFixture } from './scenarios/workflow-fixture.js';

type Payment = typeof payments.$inferSelect;
export type DisputeStatus = 'needs_response' | 'won' | 'lost';

/**
 * A membership invoice of $100 that the daily run charged on 1 March 2028, with the ways Stripe reports disputes and refunds
 * of its payment, and one read of the same money from each place that shows it.
 */
export async function chargedMembership(db: ReturnType<typeof useTestDatabase>, options: { card?: string } = {}) {
  const f = await workflowFixture(db, options);
  await f.runJob('billing.runner.daily');
  const first = await f.read(), bill = first.invoices[0]!, paid = first.payments[0]!;
  const scope: typeof forGym = db.forGym;
  /** Reports a dispute's current status, as its webhook does. */
  const dispute = async (id: string, status: DisputeStatus, amount = 10000, payment: Payment = paid) => {
    f.transport.objects.set(id, { id, object: 'dispute', charge: payment.chargeId, amount, currency: 'usd', status, metadata: {},
      created: f.transport.now });
    const event = await f.deliver(status === 'needs_response' ? 'charge.dispute.created' : 'charge.dispute.closed', id);
    await f.drain();
    return event;
  };
  /** Makes a refund in the Stripe Dashboard, or changes its status there, and reports it. */
  const returned = async (id: string, amount: number, status: 'pending' | 'succeeded' | 'failed' = 'succeeded', payment: Payment = paid) => {
    f.transport.objects.set(id, { id, object: 'refund', charge: payment.chargeId, amount, currency: 'usd', status, metadata: {}, created: f.transport.now });
    const event = await f.deliver(status === 'failed' ? 'refund.failed' : 'refund.updated', id); await f.drain();
    return event;
  };
  const invoice = async (id = bill.id) => (await f.read()).invoices.find(row => row.id === id)!;
  const detail = (id = bill.id) => f.service.getInvoice(f.gymId, id);
  const records = () => scope(f.gymId, tx => tx.select().from(invoiceDisputeRecords)
    .orderBy(asc(invoiceDisputeRecords.createdAt), asc(invoiceDisputeRecords.disputeId)));
  /** What each recorded dispute takes out of the books, by its ID; null for one that wasn't lost. */
  const reversed = async () => Object.fromEntries((await records()).map(row => [row.disputeId, row.reversedAmountCents] as const));
  const notices = () => f.email.messages.filter(message => message.subject.startsWith('Payment dispute lost for invoice '));
  const effects = () => scope(f.gymId, tx => tx.select().from(billingTransitionEffects).orderBy(asc(billingTransitionEffects.id)));
  const month = async (from = '2028-03', to = from) => (await createRevenueReportService(scope)
    .get({ gymId: f.gymId, timezone: f.timezone, clock: f.clock }, { from, to })).data.currencies[0]!.buckets;
  const tile = async () => (await createBillingDashboardService({ scope, settings: f.settings })
    .get({ gymId: f.gymId, roles: ['owner'], clock: f.clock })).data.widgets.find(widget => widget.id === 'lost_disputes');
  const lostInvoices = async () => (await f.service.listInvoices(f.gymId, { dispute: 'lost', limit: 100, offset: 0 })).data.map(row => row.id);
  /** The money lost disputes of the charged invoice took back, as each place shows it: they always say the same. */
  const takenBack = async () => {
    const { invoice, reversals } = await detail(), [bucket] = await month(), shown = await tile();
    return { invoice: invoice.reversedCents ?? 0, reversals: (reversals ?? []).reduce((sum, row) => sum + row.amountCents, 0),
      revenue: bucket!.totals.reversals, groups: bucket!.groups.reduce((sum, group) => sum + group.reversals, 0),
      dashboard: shown && 'money' in shown ? shown.money.amountCents : 0, listed: (await lostInvoices()).includes(bill.id) };
  };
  const everywhere = (amount: number) => ({ invoice: amount, reversals: amount, revenue: amount, groups: amount, dashboard: amount, listed: amount > 0 });
  /** Everything billing stores but its queue and event inbox, which a replay always changes. */
  const books = async () => {
    const state = await f.read();
    return { ...state, audits: state.audits.sort((a, b) => a.id < b.id ? -1 : 1), jobs: [], events: [], records: await records(),
      effects: await effects(), sent: f.email.messages.length };
  };
  const setInvoice = (change: Partial<typeof invoices.$inferInsert>) =>
    scope(f.gymId, tx => tx.update(invoices).set(change).where(eq(invoices.id, bill.id)));
  return { f, bill, paid, dispute, returned, invoice, detail, records, reversed, notices, effects, month, tile, lostInvoices, takenBack, everywhere,
    books, setInvoice };
}
export type ChargedMembership = Awaited<ReturnType<typeof chargedMembership>>;
