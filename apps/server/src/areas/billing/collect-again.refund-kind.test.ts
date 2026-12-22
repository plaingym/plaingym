// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { auditEvents, invoices, payments, refunds, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { refundedInStripeReason } from '@plaingym/shared/contracts';
import { overAsking } from './collection.js';
import { chargedMembership, type ChargedMembership } from './lost-dispute.test-helper.js';
import { clearJobs } from './scenarios/workflow-fixture.js';

const db = useTestDatabase();
beforeEach(() => clearJobs(db));
const usd = (amountCents: number) => ({ amountCents, currency: 'USD' as const });
const collect = async ({ f, bill }: ChargedMembership, amountCents: number) => f.service.collectAgain(f.context, bill.id, usd(amountCents));
const paymentOf = async ({ f }: ChargedMembership, invoiceId: string) => (await f.read()).payments.find(row => row.invoiceId === invoiceId)!;
const notices = ({ f }: ChargedMembership) =>
  f.email.messages.filter(message => message.subject.startsWith('Too much is being collected again for invoice ')).map(message => message.text);
/** What Collect again offers for the charged invoice, and by how much the notice says its collection invoices ask too much. */
const both = async (s: ChargedMembership) => ({ left: (await s.detail()).collectAgain!.leftCents,
  over: (await db.forGym(s.f.gymId, async tx => overAsking(tx, (await tx.select().from(invoices).where(eq(invoices.id, s.bill.id)))[0]!)))
    .reduce((sum, row) => sum + row.overCents, 0) });
/** How much of each refund of the payment gave an overcharge back, by amount and status. */
const kinds = (s: ChargedMembership, paymentId: string) => db.forGym(s.f.gymId, async tx => (await tx.select().from(refunds)
  .where(eq(refunds.paymentId, paymentId)).orderBy(asc(refunds.amountCents), asc(refunds.status), asc(refunds.overchargeCents))).map(row => [row.amountCents, row.overchargeCents, row.status]));
/** A lost payment of $100 collected again on an invoice the saved card paid. */
async function collected() {
  const s = await chargedMembership(db);
  await s.dispute('dp_one', 'lost');
  const made = await collect(s, 10000);
  await s.f.service.charge(s.f.context, made.id); await s.f.drain();
  return { s, made, payment: await paymentOf(s, made.id) };
}
/** The same, after a late refund of the first payment left the collection invoice asking for $30 too much. */
async function overcharged() {
  const at = await collected();
  await at.s.returned('re_late', 3000);
  expect(await both(at.s)).toEqual({ left: 0, over: 3000 });
  return at;
}
const refund = async ({ f }: ChargedMembership, paymentId: string, amountCents: number, overcharge?: boolean) => {
  const made = await f.service.refund(f.context, paymentId, { ...usd(amountCents), reason: null, ...(overcharge === undefined ? {} : { overcharge }) });
  await f.drain();
  return made;
};

describe('a refund that gave an overcharge back', () => {
  it('is collected again once the late refund it answered fails', async () => {
    const { s, payment } = await overcharged();
    await refund(s, payment.id, 3000, true);
    expect(await kinds(s, payment.id)).toEqual([[3000, 3000, 'succeeded']]);
    expect(await both(s)).toEqual({ left: 0, over: 0 });
    await s.returned('re_late', 3000, 'failed');
    expect(await both(s)).toEqual({ left: 3000, over: 0 });
    expect(await collect(s, 3000)).toMatchObject({ amountCents: 3000 });
    expect(await both(s)).toEqual({ left: 0, over: 0 });
  });

  it('leaves everything still owed to collect once the rest of that payment is lost too', async () => {
    const { s, payment } = await overcharged();
    await refund(s, payment.id, 3000, true);
    await s.dispute('dp_two', 'lost', 10000, payment);
    // $70 of the first payment is owed, and the gym holds nothing of the second.
    expect(await both(s)).toEqual({ left: 7000, over: 0 });
  });

  it('counts only up to the overcharge when it is larger', async () => {
    const { s, payment } = await overcharged();
    await refund(s, payment.id, 5000, true);
    expect(await kinds(s, payment.id)).toEqual([[5000, 3000, 'succeeded']]);
    expect(await both(s)).toEqual({ left: 0, over: 0 });
    await s.returned('re_late', 3000, 'failed');
    expect(await both(s)).toEqual({ left: 3000, over: 0 });
  });

  it('keeps its first answer when the request is sent again', async () => {
    const { s, payment } = await overcharged();
    vi.spyOn(s.f.provider, 'refund').mockRejectedValueOnce(new Error('The response was lost'));
    await expect(s.f.service.refund(s.f.context, payment.id, { ...usd(3000), reason: null, overcharge: false })).rejects.toThrow('The response was lost');
    expect(await kinds(s, payment.id)).toEqual([[3000, 0, 'pending']]);
    await refund(s, payment.id, 3000, true);
    expect(await kinds(s, payment.id)).toEqual([[3000, 0, 'succeeded']]);
    expect(await both(s)).toEqual({ left: 0, over: 3000 });
  });

  it('gives its amount up again when it fails', async () => {
    const { s, payment } = await overcharged();
    await s.returned('re_back', 3000, 'succeeded', payment);
    expect(await both(s)).toEqual({ left: 0, over: 0 });
    await s.returned('re_back', 3000, 'failed', payment);
    expect(await both(s)).toEqual({ left: 0, over: 3000 });
    await refund(s, payment.id, 3000, true);
    expect(await kinds(s, payment.id)).toEqual([[3000, 3000, 'failed'], [3000, 3000, 'succeeded']]);
    expect(await both(s)).toEqual({ left: 0, over: 0 });
  });

  it('is counted once when two invoices that collect the money are refunded at the same time', async () => {
    const { s, payment } = await collected();
    await s.dispute('dp_two', 'lost', 5000, payment);
    const second = await collect(s, 5000);
    await s.f.service.manualPayment(s.f.context, second.id, { method: 'cash', ...usd(5000), paidAt: s.f.clock.now().toISOString() });
    await s.returned('re_late', 3000);
    const cash = await paymentOf(s, second.id);
    await Promise.all([payment, cash].map(row => s.f.service.refund(s.f.context, row.id, { ...usd(3000), reason: null, overcharge: true })));
    const given = [...await kinds(s, payment.id), ...await kinds(s, cash.id)].map(row => row[1]);
    expect(given.sort()).toEqual([0, 3000]);
    expect(await both(s)).toEqual({ left: 0, over: 0 });
  });
});

describe('a goodwill refund', () => {
  it('before the rest of the payment was lost doesn’t hide that the next invoice asks for too much', async () => {
    const { s, made, payment } = await collected();
    await refund(s, payment.id, 2000);
    expect(await kinds(s, payment.id)).toEqual([[2000, 0, 'succeeded']]);
    await s.dispute('dp_two', 'lost', 8000, payment);
    expect(await both(s)).toEqual({ left: 8000, over: 0 });
    const again = await collect(s, 8000);
    await s.returned('re_late', 1000);
    expect(await both(s)).toEqual({ left: 0, over: 1000 });
    expect(notices(s)).toHaveLength(1);
    expect(notices(s)[0]).toContain(`Invoice ${again.number} asks for $80.00, of which $70.00 is still owed.`);
    expect(notices(s)[0]).not.toContain(`Invoice ${made.number} asks`);
  });

  it('leaves the overcharge to give back, and nothing more to collect', async () => {
    const { s, payment } = await overcharged();
    await refund(s, payment.id, 3000, false);
    expect(await kinds(s, payment.id)).toEqual([[3000, 0, 'succeeded']]);
    expect(await both(s)).toEqual({ left: 0, over: 3000 });
    await s.returned('re_late', 3000, 'failed');
    expect(await both(s)).toEqual({ left: 0, over: 0 });
  });

  it('takes nothing off what the notice says is owed', async () => {
    const { s, made, payment } = await collected();
    await refund(s, payment.id, 2000);
    await s.returned('re_late', 3000);
    expect(await both(s)).toEqual({ left: 0, over: 3000 });
    expect(notices(s)).toHaveLength(1);
    expect(notices(s)[0]).toContain(`Invoice ${made.number} asks for $100.00 and is paid, but only $70.00 of it is owed. Refund $30.00 of its payment.`);
  });

  it('stays goodwill when Stripe reports it after its reservation was released', async () => {
    const { s, payment } = await overcharged();
    vi.spyOn(s.f.provider, 'refund').mockRejectedValueOnce(new Error('The response was lost'));
    await expect(s.f.service.refund(s.f.context, payment.id, { ...usd(3000), reason: null, overcharge: false })).rejects.toThrow('The response was lost');
    const [sent] = await db.forGym(s.f.gymId, tx => tx.update(refunds).set({ status: 'failed', releasedMissing: false, resolvedAt: s.f.clock.now() })
      .where(eq(refunds.paymentId, payment.id)).returning());
    s.f.transport.objects.set('re_sent', { id: 're_sent', object: 'refund', charge: payment.chargeId, amount: 3000, currency: 'usd', status: 'succeeded',
      metadata: { reservation_id: sent!.id }, created: s.f.transport.now });
    await s.f.deliver('refund.updated', 're_sent'); await s.f.drain();
    expect(await kinds(s, payment.id)).toEqual([[3000, 0, 'failed'], [3000, 0, 'succeeded']]);
    expect(await both(s)).toEqual({ left: 0, over: 3000 });
  });

  it('is what a refund is without an overcharge, whatever the request says', async () => {
    const { s, payment } = await collected();
    await refund(s, payment.id, 2000, true);
    expect(await kinds(s, payment.id)).toEqual([[2000, 0, 'succeeded']]);
    expect(await both(s)).toEqual({ left: 0, over: 0 });
  });
});

describe('a refund made in Stripe', () => {
  it('gives the overcharge back first and is goodwill beyond it', async () => {
    const { s, payment } = await overcharged();
    await s.returned('re_back', 5000, 'pending', payment);
    await s.returned('re_back', 5000, 'succeeded', payment);
    await s.returned('re_more', 1000, 'succeeded', payment);
    expect(await kinds(s, payment.id)).toEqual([[1000, 0, 'succeeded'], [5000, 3000, 'succeeded']]);
    expect(await both(s)).toEqual({ left: 0, over: 0 });
    await s.returned('re_late', 3000, 'failed');
    expect(await both(s)).toEqual({ left: 3000, over: 0 });
  });

  it('that only takes the place of what a dispute took gives nothing back', async () => {
    const { s, payment } = await collected();
    await s.dispute('dp_two', 'lost', 10000, payment);
    await collect(s, 10000);
    await s.returned('re_late', 3000);
    await s.returned('re_back', 3000, 'succeeded', payment);
    expect(await kinds(s, payment.id)).toEqual([[3000, 0, 'succeeded']]);
    expect(await both(s)).toEqual({ left: 0, over: 6000 });
  });

  it('shares the amount with what is left of a larger refund staff recorded by hand', async () => {
    const { s, payment } = await overcharged();
    await db.forGym(s.f.gymId, tx => tx.insert(refunds).values({ id: uuidv7(), gymId: s.f.gymId, paymentId: payment.id, ...usd(5000),
      status: 'succeeded', reason: refundedInStripeReason, overchargeCents: 3000, resolvedAt: s.f.clock.now(), createdAt: s.f.clock.now() }));
    await s.returned('re_part', 2000, 'succeeded', payment);
    expect(await kinds(s, payment.id)).toEqual([[2000, 2000, 'succeeded'], [3000, 1000, 'succeeded']]);
    expect(await both(s)).toEqual({ left: 0, over: 0 });
    // A failure takes the goodwill back before the overcharge: what is left of the record still gave that back.
    await s.returned('re_failed', 1000, 'failed', payment);
    expect(await kinds(s, payment.id)).toEqual([[1000, 0, 'failed'], [2000, 1000, 'succeeded'], [2000, 2000, 'succeeded']]);
    expect(await both(s)).toEqual({ left: 0, over: 0 });
  });
});

it('keeps the earlier rules for a refund from before its answer was stored', async () => {
  const { s, payment } = await overcharged();
  await refund(s, payment.id, 3000, true);
  await db.forGym(s.f.gymId, tx => tx.update(refunds).set({ overchargeCents: null }).where(eq(refunds.paymentId, payment.id)));
  expect(await both(s)).toEqual({ left: 0, over: 0 });
  await s.returned('re_late', 3000, 'failed');
  expect(await both(s)).toEqual({ left: 0, over: 0 });
  // Beside one that has an answer, each counts by its own rule.
  await s.returned('re_again', 5000);
  expect(await both(s)).toEqual({ left: 0, over: 2000 });
  await refund(s, payment.id, 2000, true);
  expect(await both(s)).toEqual({ left: 0, over: 0 });
  await s.returned('re_again', 5000, 'failed');
  expect(await both(s)).toEqual({ left: 2000, over: 0 });
});

it('counts no more than the refund after an earlier release split it by its amount alone', async () => {
  const { s, payment } = await overcharged();
  await refund(s, payment.id, 3000, true);
  await db.forGym(s.f.gymId, tx => tx.update(refunds).set({ amountCents: 2000 }).where(eq(refunds.paymentId, payment.id)));
  expect(await both(s)).toEqual({ left: 0, over: 1000 });
});

it('says on the payment how much of it is an overcharge, only while there is one', async () => {
  const { s, made, payment } = await overcharged();
  const shown = async (invoiceId: string) => (await s.detail(invoiceId)).payments.map(row => row.overchargedCents);
  expect(await shown(made.id)).toEqual([3000]);
  expect(await shown(s.bill.id)).toEqual([undefined]);
  await refund(s, payment.id, 1000, true);
  expect(await shown(made.id)).toEqual([2000]);
  await refund(s, payment.id, 2000, true);
  expect(await shown(made.id)).toEqual([undefined]);
});

it('stores no answer for a refund of any other invoice', async () => {
  const s = await chargedMembership(db);
  await refund(s, s.paid.id, 1000, true);
  expect(await kinds(s, s.paid.id)).toEqual([[1000, null, 'succeeded']]);
  const [recorded] = await db.forGym(s.f.gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.action, 'billing.refund.recorded'),
    eq(auditEvents.targetType, 'refund'))));
  expect(recorded!.after).not.toHaveProperty('overchargeCents');
});

it('never reaches another gym', async () => {
  const one = await overcharged(), other = await overcharged();
  await expect(one.s.f.service.refund(one.s.f.context, other.payment.id, { ...usd(3000), reason: null, overcharge: true }))
    .rejects.toMatchObject({ code: 'not_found' });
  await refund(one.s, one.payment.id, 3000, true);
  expect(await both(one.s)).toEqual({ left: 0, over: 0 });
  expect(await kinds(other.s, other.payment.id)).toEqual([]);
  expect(await both(other.s)).toEqual({ left: 0, over: 3000 });
  expect(await db.forGym(one.s.f.gymId, tx => tx.select().from(payments).where(eq(payments.id, other.payment.id)))).toEqual([]);
});
