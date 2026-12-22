// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { invoices, payments } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- One test holds an invoice's row lock on its own connection.
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { createDisputeRefundWriter } from './disputes-refunds.js';
import { chargedMembership, type ChargedMembership } from './lost-dispute.test-helper.js';
import { clearJobs } from './scenarios/workflow-fixture.js';

const db = useTestDatabase();
beforeEach(() => clearJobs(db));
const usd = (amountCents: number) => ({ amountCents, currency: 'USD' as const });
const collect = ({ f, bill }: ChargedMembership, amountCents = 10000) => f.service.collectAgain(f.context, bill.id, usd(amountCents));
const tooMuch = ({ f }: ChargedMembership) =>
  f.email.messages.filter(message => message.subject.startsWith('Too much is being collected again for invoice '));
/** A loss of the whole payment, and the invoice staff made to collect it again. */
async function lostAndCollected() {
  const s = await chargedMembership(db);
  await s.dispute('dp_one', 'lost');
  return { s, made: await collect(s) };
}
const payCash = ({ f }: ChargedMembership, invoiceId: string, amountCents = 10000) =>
  f.service.manualPayment(f.context, invoiceId, { method: 'cash', ...usd(amountCents), paidAt: f.clock.now().toISOString() });
const paymentOf = async ({ f }: ChargedMembership, invoiceId: string) => (await f.read()).payments.find(row => row.invoiceId === invoiceId)!;
/** Records a refund made in Stripe, or its failure, without running the queue. */
const unsent = async ({ f, paid }: ChargedMembership, id: string, amount: number, status: 'succeeded' | 'failed' = 'succeeded') => {
  f.transport.objects.set(id, { id, object: 'refund', charge: paid.chargeId, amount, currency: 'usd', status, metadata: {}, created: f.transport.now });
  const read = await f.provider.readPaymentObject({ kind: 'refund', id });
  if (read.status !== 'found' || read.value.kind !== 'refund') throw new Error('The refund was not found');
  const writer = createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: f.billing.transitions });
  expect(await writer.refund(f.gymId, paid, read.value.object, f.provider)).toBe(true);
};
const queued = async (s: ChargedMembership) => (await s.effects())
  .filter(row => (row.work as { notice?: string }).notice === 'collection_too_high').map(row => row.completedAt !== null);

describe('a refund that leaves nothing to tell of a collection invoice', () => {
  it('reported before the loss', async () => {
    const s = await chargedMembership(db);
    await s.returned('re_early', 3000);
    await s.dispute('dp_one', 'lost');
    await collect(s, 7000);
    await s.f.drain();
    expect(await queued(s)).toEqual([]);
    expect(tooMuch(s)).toEqual([]);
  });

  it('reported between the loss and the collection', async () => {
    const s = await chargedMembership(db);
    await s.dispute('dp_one', 'lost');
    await s.returned('re_between', 3000);
    await collect(s, 7000);
    await s.f.drain();
    expect(await queued(s)).toEqual([]);
    expect(tooMuch(s)).toEqual([]);
  });

  it('reported after the collection invoice was voided', async () => {
    const { s, made } = await lostAndCollected();
    await s.f.billing.transitions.voidInvoice(s.f.context, { invoiceId: made.id, reason: 'made by mistake' });
    await s.returned('re_late', 3000);
    expect(await queued(s)).toEqual([]);
    expect(tooMuch(s)).toEqual([]);
  });
});

describe('a late refund that leaves a collection invoice too high', () => {
  it('tells staff once to void an unpaid one, and changes no money', async () => {
    const { s, made } = await lostAndCollected();
    const day = (await s.records())[0]!.reversedAt;
    const event = await s.returned('re_late', 3000);
    expect(tooMuch(s)).toMatchObject([{ to: 'owner@example.invalid',
      subject: `Too much is being collected again for invoice ${s.bill.number}` }]);
    expect(tooMuch(s)[0]!.text).toContain(`Invoice ${made.number} asks for $100.00, of which $70.00 is still owed. It isn't paid, so void it.`);
    expect(tooMuch(s)[0]!.text).toContain(`Collect again on invoice ${s.bill.number}`);
    // The reversal and every figure are what they were without the notice, and the invoice is left alone.
    expect(await s.takenBack()).toEqual(s.everywhere(7000));
    expect((await s.records())[0]!.reversedAt).toEqual(day);
    expect(await s.invoice(made.id)).toMatchObject({ status: 'open', amountCents: 10000 });
    expect(s.notices()).toHaveLength(1);

    // The same report again, by replay or as a new event.
    const before = await s.books();
    await s.f.inbox.replay(s.f.gymId, event); await s.f.drain();
    await s.returned('re_late', 3000);
    await s.f.runJob('billing.transitions.publish');
    expect(await s.books()).toEqual(before);
    expect(await queued(s)).toEqual([true]);
    expect(tooMuch(s)).toHaveLength(1);
  });

  it('once for a refund reported pending and then succeeded', async () => {
    const { s } = await lostAndCollected();
    await s.returned('re_late', 3000, 'pending');
    await s.returned('re_late', 3000);
    expect(await queued(s)).toEqual([true]);
    expect(tooMuch(s)).toHaveLength(1);
  });

  it('says nothing is owed once a refund returned the whole payment', async () => {
    const { s, made } = await lostAndCollected();
    await s.returned('re_late', 10000);
    expect(tooMuch(s)[0]!.text).toContain(`Invoice ${made.number} asks for $100.00, of which $0.00 is still owed.`);
  });

  it('tells staff to refund the difference of a paid one, and counts what they already refunded of it', async () => {
    const { s, made } = await lostAndCollected();
    await payCash(s, made.id); await s.f.drain();
    await s.returned('re_late', 3000);
    expect(tooMuch(s)).toHaveLength(1);
    expect(tooMuch(s)[0]!.text).toContain(`Invoice ${made.number} asks for $100.00 and is paid, but only $70.00 of it is owed. Refund $30.00 of its payment.`);
    expect(await s.invoice(made.id)).toMatchObject({ status: 'paid' });

    await s.f.service.refund(s.f.context, (await paymentOf(s, made.id)).id, { ...usd(3000), reason: null }); await s.f.drain();
    await s.returned('re_more', 2000);
    expect(tooMuch(s)).toHaveLength(2);
    expect(tooMuch(s)[1]!.text).toContain('only $50.00 of it is owed. Refund $20.00 of its payment.');
  });

  it('words one whose payment is still processing', async () => {
    const { s, made } = await lostAndCollected();
    await db.forGym(s.f.gymId, tx => tx.update(invoices).set({ status: 'processing' }).where(eq(invoices.id, made.id)));
    await s.returned('re_late', 3000);
    expect(tooMuch(s)[0]!.text).toContain(`Invoice ${made.number} asks for $100.00, of which $70.00 is still owed. Its payment is still processing.`);
  });

  it('says nothing for a refund that fails again before the notice goes out, and tells of the next one', async () => {
    const { s } = await lostAndCollected();
    await unsent(s, 're_late', 3000); await unsent(s, 're_late', 3000, 'failed');
    await s.f.drain();
    expect(await s.takenBack()).toEqual(s.everywhere(10000));
    expect(await queued(s)).toEqual([true]);
    expect(tooMuch(s)).toEqual([]);

    await s.returned('re_next', 4000);
    expect(tooMuch(s)).toHaveLength(1);
    // A failure after the notice only puts the reversal back; the next refund is a new lowering with its own notice.
    await s.returned('re_next', 4000, 'failed');
    expect(tooMuch(s)).toHaveLength(1);
    await s.returned('re_last', 2500);
    expect(tooMuch(s)).toHaveLength(2);
    expect(tooMuch(s)[1]!.text).toContain('of which $75.00 is still owed');
  });

  it('names the unpaid one when an earlier collection was paid and then lost too', async () => {
    const { s, made } = await lostAndCollected();
    await s.f.service.charge(s.f.context, made.id); await s.f.drain();
    const second = await paymentOf(s, made.id);
    await s.dispute('dp_two', 'lost', 10000, second);
    const again = await collect(s);
    await s.returned('re_late', 3000);
    expect(tooMuch(s)).toHaveLength(1);
    expect(tooMuch(s)[0]!.text).toContain(`Invoice ${again.number} asks for $100.00, of which $70.00 is still owed.`);
    expect(tooMuch(s)[0]!.text).not.toContain(`Invoice ${made.number} asks`);
  });

  it('for a refund of a collection invoice’s own lost payment, naming the sale’s invoice to collect from', async () => {
    const { s, made } = await lostAndCollected();
    await s.f.service.charge(s.f.context, made.id); await s.f.drain();
    const second = await paymentOf(s, made.id);
    await s.dispute('dp_two', 'lost', 10000, second);
    const again = await collect(s);
    await s.returned('re_late', 3000, 'succeeded', second);
    expect(tooMuch(s)).toMatchObject([{ subject: `Too much is being collected again for invoice ${s.bill.number}` }]);
    expect(tooMuch(s)[0]!.text).toContain(`Invoice ${again.number} asks for $100.00, of which $70.00 is still owed.`);
  });

  /** Pays the invoice through a pay link whose Checkout took `took`, which staff then record for it. */
  async function recordCheckout({ f }: ChargedMembership, invoiceId: string, took: { amount: number; currency: string }) {
    const { session } = await f.payLink(invoiceId), intent = Object.assign(f.transport.completeCheckout(session.id), took), id = String(intent.id);
    await f.deliver('checkout.session.completed', session.id); await f.drain();
    await f.service.settleCheckout(f.context, invoiceId, { confirm: { paymentIntentId: id, action: 'record' } }); await f.drain();
    return id;
  }

  it('asks for no refund of one whose payment in another currency Stripe already refunded', async () => {
    const { s, made } = await lostAndCollected(), { f } = s;
    const intentId = await recordCheckout(s, made.id, { amount: 9200, currency: 'eur' });
    expect(await s.invoice(made.id)).toMatchObject({ status: 'paid' });
    f.transport.objects.set('re_euros', { id: 're_euros', object: 'refund', payment_intent: intentId, amount: 9200, currency: 'eur',
      status: 'succeeded', metadata: {}, created: f.transport.now });
    await f.deliver('refund.updated', 're_euros'); await f.drain();
    await s.returned('re_late', 3000);
    expect(await queued(s)).toEqual([]);
    expect(tooMuch(s)).toEqual([]);
  });

  it('asks for no more than Stripe took beyond what is owed', async () => {
    const { s, made } = await lostAndCollected();
    await recordCheckout(s, made.id, { amount: 9000, currency: 'usd' });
    await s.returned('re_late', 3000);
    expect(tooMuch(s)).toHaveLength(1);
    expect(tooMuch(s)[0]!.text).toContain(`Invoice ${made.number} asks for $100.00 and is paid, but only $70.00 of it is owed. Refund $20.00 of its payment.`);
  });

  it('is waited for when it is of a collection invoice’s lost payment and staff collect again meanwhile', async () => {
    const { s, made } = await lostAndCollected();
    await s.f.service.charge(s.f.context, made.id); await s.f.drain();
    await s.dispute('dp_two', 'lost', 10000, await paymentOf(s, made.id));
    const holder = openConnection(db.appUrl, 1);
    let collecting: Promise<unknown> | undefined;
    try {
      // The refund's transaction holds the collection invoice it is of, and lowers its reversal.
      await holder.sql.begin(async tx => {
        await tx`select set_config('app.gym_id', ${s.f.gymId}, true)`;
        await tx`select id from invoices where id = ${made.id} for update`;
        await tx`update invoice_dispute_records set reversed_amount_cents = 7000 where dispute_id = 'dp_two'`;
        collecting = collect(s).then(() => null, (error: unknown) => error);
        await expect.poll(async () => (await tx`select 1 from pg_locks where not granted and locktype = 'transactionid'
          and transactionid = pg_current_xact_id()::xid`).length, { timeout: 10_000 }).toBeGreaterThan(0);
      });
      expect(await collecting).toMatchObject({ code: 'conflict', details: { reason: ['collect_again_changed'] } });
    } finally {
      await Promise.allSettled([collecting]);
      await holder.close();
    }
  });

  it('says nothing of a test payment’s once the gym switched to live before the notice went out', async () => {
    const { s } = await lostAndCollected();
    await unsent(s, 're_late', 3000);
    await db.forGym(s.f.gymId, tx => tx.update(payments).set({ reference: stripeTestPaymentReference }).where(eq(payments.id, s.paid.id)));
    await s.f.drain();
    expect(await queued(s)).toEqual([true]);
    expect(tooMuch(s)).toEqual([]);
  });
});

it('tells only the gym whose payment was refunded', async () => {
  const one = await lostAndCollected(), other = await lostAndCollected();
  await one.s.returned('re_late', 3000);
  expect(tooMuch(one.s)).toHaveLength(1);
  expect(await queued(other.s)).toEqual([]);
  expect(tooMuch(other.s)).toEqual([]);
  expect(await other.s.takenBack()).toEqual(other.s.everywhere(10000));
});
