// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- One test changes its gym's language, as a settings save does.
import { gyms, invoices, payments, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { staffRoles, type StaffRole } from '@plaingym/shared';
import { stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { createApp } from '../../app.js';
import type { Principal } from '../../core/context.js';
import { authorize } from '../staff/auth.permissions.js';
import { collectedAgain } from './collect-again.js';
import { chargedMembership, type ChargedMembership } from './lost-dispute.test-helper.js';
import { createPaymentRoutes } from './payments.routes.js';
import { clearJobs, origin } from './scenarios/workflow-fixture.js';

const db = useTestDatabase();
beforeEach(() => clearJobs(db));
const usd = (amountCents: number) => ({ amountCents, currency: 'USD' as const });
const refused = (reason: string) => ({ code: 'conflict', details: { reason: [reason] } });
const collect = ({ f, bill }: ChargedMembership, amountCents = 10000, invoiceId = bill.id) => f.service.collectAgain(f.context, invoiceId, usd(amountCents));
/** Runs everything that may charge or chase by itself, every day for two weeks. */
async function twoWeeks({ f }: ChargedMembership) {
  for (let day = 0; day < 14; day++) {
    f.clock.advance(86_400_000);
    for (const job of ['billing.runner.daily', 'billing.runner.reconcile', 'billing.transitions.publish']) await f.runJob(job);
  }
}

describe('collecting a reversed payment again', () => {
  it('makes one new invoice and charges or sends nothing', async () => {
    const s = await chargedMembership(db), { f, bill } = s;
    await s.dispute('dp_one', 'lost');
    const before = await f.read(), sent = f.email.messages.length, requests = f.transport.requests.length;
    const made = await collect(s);
    expect(made).toMatchObject({ kind: 'one_off', status: 'open', number: bill.number! + 1, dueOn: '2028-03-01', ...usd(10000),
      householdId: f.home.id, paidAt: null });
    expect(await s.detail(made.id)).toMatchObject({ lineItems: [{ kind: 'charge', description: `Payment returned by the bank on invoice ${bill.number}`,
      ...usd(10000) }], collectAgain: { leftCents: 0, original: { id: bill.id, number: bill.number }, invoices: [{ id: made.id, status: 'open' }] } });
    const after = await f.read();
    expect(after.attempts).toEqual(before.attempts); expect(after.payments).toEqual(before.payments);
    expect(after.memberships).toEqual(before.memberships);
    expect(after.links).toEqual(before.links);
    await f.drain();
    expect(f.email.messages).toHaveLength(sent); expect(f.transport.requests).toHaveLength(requests);
    // The disputed invoice itself changes nothing, and nothing is left to collect for it.
    expect(await s.detail()).toMatchObject({ invoice: { status: 'paid', reversedCents: 10000 },
      collectAgain: { leftCents: 0, invoices: [{ id: made.id, number: made.number, status: 'open', amountCents: 10000 }] } });
    expect(after.audits.filter(row => row.action === collectedAgain)).toMatchObject([{ actorKind: 'user', actorUserId: f.user.id,
      targetType: 'invoice', targetId: bill.id, after: { invoiceId: made.id, ...usd(10000) } }]);
    for (const id of [bill.id, made.id]) await expect(collect(s, 10000, id)).rejects.toMatchObject(refused('nothing_to_collect'));
  });

  it.each(['card', 'pay link', 'cash'] as const)('is paid by %s once staff choose it, and the books show the money once', async way => {
    const s = await chargedMembership(db), { f, bill } = s;
    await s.dispute('dp_one', 'lost');
    const made = await collect(s);
    f.clock.advance(86_400_000);
    if (way === 'card') expect(await f.service.charge(f.context, made.id)).toMatchObject({ status: 'succeeded' });
    if (way === 'cash') await f.service.manualPayment(f.context, made.id, { method: 'cash', ...usd(10000), paidAt: f.clock.now().toISOString() });
    if (way === 'pay link') {
      const { session } = await f.payLink(made.id);
      f.transport.completeCheckout(session.id);
      await f.deliver('checkout.session.completed', session.id);
    }
    await f.drain();

    expect(await s.invoice(made.id)).toMatchObject({ status: 'paid', reversedCents: 0 });
    const { payments: paid } = await f.read();
    expect(paid.filter(row => row.invoiceId === made.id)).toMatchObject([{ method: way === 'cash' ? 'cash' : 'card', amountCents: 10000, accepted: true }]);
    // What was lost stays on the first invoice, and the new payment counts for what that invoice sold.
    expect(await s.takenBack()).toEqual(s.everywhere(10000));
    const [bucket] = await s.month();
    expect(bucket!.totals).toMatchObject({ payments: 20000, refunds: 0, reversals: 10000, net: 10000 });
    expect(bucket!.groups).toEqual([{ kind: 'plan', id: f.plan.id, name: f.plan.name, payments: 20000, refunds: 0, reversals: 10000, net: 10000 }]);
    expect(await s.lostInvoices()).toEqual([bill.id]);
    expect((await s.detail()).collectAgain).toMatchObject({ leftCents: 0, invoices: [{ status: 'paid' }] });
    await expect(collect(s)).rejects.toMatchObject(refused('nothing_to_collect'));
  });

  it('is never charged, retried or chased by itself, also after a charge staff made was declined', async () => {
    const s = await chargedMembership(db), { f } = s;
    await s.dispute('dp_one', 'lost');
    const made = await collect(s);
    await twoWeeks(s);
    expect((await f.read()).attempts.filter(row => row.invoiceId === made.id)).toEqual([]);
    expect(await s.invoice(made.id)).toMatchObject({ status: 'open' });

    await f.setCard('pm_0341');
    expect(await f.service.charge(f.context, made.id)).toMatchObject({ status: 'failed' });
    await f.drain();
    const declined = (await f.read()).attempts;
    expect(declined.filter(row => row.invoiceId === made.id)).toHaveLength(1);
    await f.setCard('pm_4242');
    await twoWeeks(s);
    const after = await f.read();
    expect(after.attempts.filter(row => row.invoiceId === made.id)).toEqual(declined.filter(row => row.invoiceId === made.id));
    expect((await s.effects()).filter(effect => (effect.work as { kind: string }).kind === 'retry')).toEqual([]);
    expect(after.memberships).toMatchObject([{ status: 'active' }]);
    // Staff can still choose to charge it.
    expect(await f.service.charge(f.context, made.id)).toMatchObject({ status: 'succeeded' });
  });

  it('asks for what was reversed only, and again for what is reversed later', async () => {
    const s = await chargedMembership(db), { f } = s;
    await s.dispute('dp_one', 'lost', 3000);
    await expect(collect(s)).rejects.toMatchObject(refused('collect_again_changed'));
    await expect(f.service.collectAgain(f.context, s.bill.id, { amountCents: 3000, currency: 'CAD' })).rejects.toMatchObject(refused('collect_again_changed'));
    const first = await collect(s, 3000);
    await s.dispute('dp_two', 'lost', 5000);
    expect((await s.detail()).collectAgain).toMatchObject({ leftCents: 5000 });
    const second = await collect(s, 5000, first.id);
    expect((await s.detail()).collectAgain).toEqual({ leftCents: 0, invoices: [first, second].map(row => ({ id: row.id, number: row.number!,
      status: 'open', amountCents: row.amountCents })) });
  });

  it('offers the money again once the new invoice is void', async () => {
    const s = await chargedMembership(db), { f, bill } = s;
    await s.dispute('dp_one', 'lost');
    const first = await collect(s);
    await f.service.voidInvoice(f.context, first.id, { reason: 'Collected another way' });
    expect((await s.detail()).collectAgain).toMatchObject({ leftCents: 10000, invoices: [{ id: first.id, status: 'void' }] });
    const second = await collect(s, 10000, first.id);
    expect((await f.read()).invoices.filter(row => row.collectsInvoiceId !== null).map(row => [row.id, row.collectsInvoiceId]).sort())
      .toEqual([[first.id, bill.id], [second.id, bill.id]].sort());
  });

  it('follows a second loss, of the payment that collected the first', async () => {
    const s = await chargedMembership(db), { f, bill } = s;
    await s.dispute('dp_one', 'lost');
    const first = await collect(s);
    await f.service.charge(f.context, first.id); await f.drain();
    const again = (await f.read()).payments.find(row => row.invoiceId === first.id)!;
    await s.dispute('dp_again', 'lost', 10000, again);
    expect(await s.invoice(first.id)).toMatchObject({ status: 'paid', disputeId: 'dp_again', disputeStatus: 'lost', reversedCents: 10000 });
    expect(await s.detail(first.id)).toMatchObject({ collectAgain: { leftCents: 10000, original: { id: bill.id } } });
    expect((await s.month())[0]!.totals).toMatchObject({ payments: 20000, reversals: 20000, net: 0 });
    expect((await s.lostInvoices()).sort()).toEqual([bill.id, first.id].sort());
    // Both invoices point at the one that was paid in the first place.
    const second = await collect(s, 10000, first.id);
    expect((await s.detail(second.id)).collectAgain).toMatchObject({ leftCents: 0, original: { id: bill.id }, invoices: [{ id: first.id }, { id: second.id }] });
  });

  describe('once the gym switched from test to live', () => {
    /** What the switch to a live key does to the payment made in test mode. */
    const goLive = ({ f, paid }: ChargedMembership) =>
      db.forGym(f.gymId, tx => tx.update(payments).set({ reference: stripeTestPaymentReference }).where(eq(payments.id, paid.id)));

    it('offers nothing for a test dispute lost before that, which moved no money', async () => {
      const s = await chargedMembership(db);
      await s.dispute('dp_test', 'lost');
      expect((await s.detail()).collectAgain).toMatchObject({ leftCents: 10000 });
      await goLive(s);
      expect((await s.detail()).collectAgain).toBeUndefined();
      await expect(collect(s)).rejects.toMatchObject(refused('nothing_to_collect'));
      expect((await s.f.read()).invoices).toHaveLength(1);
    });

    it('still offers a live loss of an invoice made for it in test mode', async () => {
      const s = await chargedMembership(db), { f } = s;
      await s.dispute('dp_test', 'lost');
      const made = await collect(s);
      await goLive(s);
      expect((await s.detail()).collectAgain).toMatchObject({ leftCents: 0, invoices: [{ id: made.id, status: 'open' }] });
      await expect(collect(s)).rejects.toMatchObject(refused('nothing_to_collect'));
      await f.service.charge(f.context, made.id); await f.drain();
      const live = (await f.read()).payments.find(row => row.invoiceId === made.id)!;
      await s.dispute('dp_live', 'lost', 10000, live);
      expect((await s.detail(made.id)).collectAgain).toMatchObject({ leftCents: 10000 });
      await collect(s, 10000, made.id);
      expect((await s.detail()).collectAgain).toMatchObject({ leftCents: 0 });
      await expect(collect(s)).rejects.toMatchObject(refused('nothing_to_collect'));
    });
  });

  it('makes one invoice when two staff ask at the same time', async () => {
    const s = await chargedMembership(db);
    await s.dispute('dp_one', 'lost');
    const results = await Promise.allSettled([collect(s), collect(s)]);
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: refused('nothing_to_collect') });
    expect((await s.f.read()).invoices.filter(row => row.collectsInvoiceId === s.bill.id)).toHaveLength(1);
  });

  it('names the payment in the gym’s language, as every line the app writes', async () => {
    const s = await chargedMembership(db), { f, bill } = s;
    await db.forGym(f.gymId, tx => tx.update(gyms).set({ language: 'pt-BR' }).where(eq(gyms.id, f.gymId)));
    await s.dispute('dp_one', 'lost');
    const made = await collect(s);
    expect((await s.detail(made.id)).lineItems).toMatchObject([{ description: `Pagamento devolvido pelo banco na fatura ${bill.number}` }]);
  });

  it('refuses an invoice with nothing reversed, also while a dispute is open', async () => {
    const s = await chargedMembership(db);
    await expect(collect(s)).rejects.toMatchObject(refused('nothing_to_collect'));
    await s.dispute('dp_one', 'needs_response');
    await expect(collect(s)).rejects.toMatchObject(refused('nothing_to_collect'));
    expect((await s.f.read()).invoices).toHaveLength(1);
  });
});

describe('collect-again route', () => {
  const staff = ({ f }: ChargedMembership, role: StaffRole): Principal => ({ kind: 'staff', gymId: f.gymId, userId: f.user.id, roles: [role] });
  const post = ({ f, bill }: ChargedMembership, principal: Principal, invoiceId = bill.id, body: unknown = usd(10000)) =>
    createApp({ clock: f.clock, origin, authorize, skipSetup: true, contributions: { routes: createPaymentRoutes(f.service) },
      resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: f.timezone, enabledModules: new Set() } }); await next(); },
      session: async (c, next) => { c.set('context', { ...c.get('context'), principal }); await next(); },
    }).request(`${origin}/api/billing/invoices/${invoiceId}/collect-again`,
      { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });
  const collecting = async ({ f, bill }: ChargedMembership) => (await db.forGym(f.gymId, tx => tx.select().from(invoices)
    .where(eq(invoices.collectsInvoiceId, bill.id)))).length;

  it.each(staffRoles)('lets only owners and admins collect again (%s)', async role => {
    const s = await chargedMembership(db);
    await s.dispute('dp_one', 'lost');
    const allowed = role === 'owner' || role === 'admin', response = await post(s, staff(s, role));
    expect(response.status, await response.clone().text()).toBe(allowed ? 201 : 403);
    if (allowed) expect(await response.json()).toMatchObject({ data: { kind: 'one_off', status: 'open', ...usd(10000) } });
    expect(await collecting(s)).toBe(allowed ? 1 : 0);
  });

  it('denies anonymous, kiosk, member and signed-link principals', async () => {
    const s = await chargedMembership(db), { f, bill } = s;
    await s.dispute('dp_one', 'lost');
    const principals: Principal[] = [{ kind: 'anonymous' }, { kind: 'kiosk', gymId: f.gymId, deviceId: uuidv7() },
      { kind: 'member', userId: f.user.id, scope: { gymId: f.gymId, householdId: f.home.id, role: 'payer' } },
      { kind: 'signed_link', gymId: f.gymId, linkId: uuidv7(), householdId: f.home.id, link: { purpose: 'pay_invoice', invoiceId: bill.id } }];
    for (const principal of principals) expect((await post(s, principal)).status).toBe(principal.kind === 'anonymous' ? 401 : 403);
    expect(await collecting(s)).toBe(0);
  });

  it('answers 404 for another gym’s invoice and an unknown one, and a refusal with its reason', async () => {
    const own = await chargedMembership(db), other = await chargedMembership(db);
    await other.dispute('dp_other', 'lost');
    for (const id of [other.bill.id, uuidv7()]) expect((await post(own, staff(own, 'owner'), id)).status).toBe(404);
    expect(await collecting(other)).toBe(0);
    const response = await post(own, staff(own, 'owner'));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { details: { reason: ['nothing_to_collect'] } } });
    expect((await post(own, staff(own, 'owner'), own.bill.id, usd(0))).status).toBe(400);
  });
});
