// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { auditEvents, households, members, paymentMethods } from '@plaingym/db';
import { FakeJobs } from '../../infra/jobs/index.js';
import { StripePayments } from '../../infra/payments/stripe.js';
import { StripeFixtures } from '../../infra/payments/stripe-fixtures.js';
import { detachJob } from '../billing/payments.mutations.js';
import { eligibility } from '../billing/runner/eligibility.js';
import { useRunnerFixture } from '../billing/runner/runner.fixture.test-helper.js';
import { billingEmailClearedAction, clearBillingEmailJob, type ClearBillingEmail } from './erasure-redaction.js';
import { createErasureJobs } from './members.routes.js';
import { createMembersService } from './members.js';

const { db, factory, fixture, invoice } = useRunnerFixture();
const billingEmailSecret = 'fixture-saved-method-erasure-secret';
const address = 'payer@example.invalid', replacement = 'work@example.invalid';

/**
 * A family that joined online: the parent and the child both have the parent's address, and so do the provider's
 * customer, a default debit account with its mandate and a card. Staff have since replaced the billing email.
 * The provider is the real `StripePayments` over `StripeFixtures`, which refuses a debit account without an email.
 */
async function family(options: { billingEmail?: string | null; parentEmail?: string; childEmail?: string } = {}) {
  const f = await fixture();
  const { billingEmail = replacement, parentEmail = address, childEmail = address } = options;
  await db.forGym(f.gymId, async tx => {
    await tx.update(households).set({ name: 'Dana Silva', email: billingEmail }).where(eq(households.id, f.home.id));
    await tx.update(members).set({ firstName: 'Dana', lastName: 'Silva', email: parentEmail }).where(eq(members.id, f.member.id));
    await tx.update(paymentMethods).set({ processorId: 'pm_pad', type: 'acss_debit', mandateId: 'mandate_saved', brand: null,
      bankName: 'STRIPE TEST BANK', last4: '6789', expiryMonth: null, expiryYear: null }).where(eq(paymentMethods.householdId, f.home.id));
  });
  const child = await factory('members', f.gymId, { householdId: f.home.id, firstName: 'Kit', lastName: 'Silva', email: childEmail });
  await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_card', isDefault: false });
  const transport = new StripeFixtures(f.gymId);
  transport.objects.set('cus_test', { id: 'cus_test', object: 'customer', name: 'Household', email: childEmail,
    metadata: { gym_id: f.gymId, household_id: f.home.id } });
  transport.objects.set('pm_pad', { id: 'pm_pad', object: 'payment_method', type: 'acss_debit', acss_debit: { last4: '6789' }, customer: 'cus_test',
    metadata: { gym_id: f.gymId }, billing_details: { email: childEmail, name: 'Dana Silva' } });
  transport.objects.set('pm_card', { id: 'pm_card', object: 'payment_method', type: 'card', customer: 'cus_test', metadata: { gym_id: f.gymId },
    card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 }, billing_details: { email: childEmail, name: 'Dana Silva' } });
  const stripe = new StripePayments(f.gymId, { transport, webhookSecret: 'fixture-secret' });
  const clear = vi.fn<ClearBillingEmail>((_gymId, customerId, clearOptions) => stripe.clearCustomerEmail(customerId, clearOptions));
  const service = createMembersService({ scope: db.forGym, clock: f.clock, billingEmailSecret });
  const jobs = new FakeJobs(f.clock);
  const job = createErasureJobs({ clearBillingEmail: clear, billingEmailSecret, jobs, scope: db.forGym }).find(entry => entry.id === clearBillingEmailJob)!;
  /** Erases a member and returns the clear the erasure queued, without running it. */
  const erase = async (memberId: string) => {
    const queue = new FakeJobs(f.clock);
    await service.eraseMember({ gymId: f.gymId, actor: { kind: 'system' } }, memberId, { revision: 1 }, { jobs: queue, timezone: f.context.timezone });
    return queue.jobs.find(entry => entry.name === clearBillingEmailJob)!.payload;
  };
  const run = (payload: unknown) => job.handler(payload, f.context);
  const provider = () => ({ customer: transport.objects.get('cus_test')!.email,
    pad: (transport.objects.get('pm_pad')!.billing_details as { email: string | null }).email,
    card: (transport.objects.get('pm_card')!.billing_details as { email: string | null }).email,
    attached: transport.objects.get('pm_pad')!.customer });
  const methodWrites = () => transport.requests.filter(request => request.method === 'POST' && request.path.startsWith('/v1/payment_methods/'));
  const state = () => db.forGym(f.gymId, async tx => ({
    methods: await tx.select().from(paymentMethods).orderBy(asc(paymentMethods.processorId)),
    cleared: await tx.select().from(auditEvents).where(and(eq(auditEvents.action, billingEmailClearedAction), eq(auditEvents.targetId, f.home.id))),
  }));
  const bill = await invoice(f);
  return { f, child, bill, erase, run, provider, methodWrites, state, jobs, transport };
}
type Family = Awaited<ReturnType<typeof family>>;

/** The customer lost the address; both saved methods keep it and nothing local changed, so the debit still runs. */
async function expectMethodsKept(home: Family, held: string, before: Awaited<ReturnType<Family['state']>>) {
  expect(home.provider()).toEqual({ customer: null, pad: held, card: held, attached: 'cus_test' });
  expect(home.methodWrites()).toEqual([]);
  expect((await home.state()).methods).toEqual(before.methods);
  expect(home.jobs.jobs).toEqual([]);
  const gym = await home.f.settings.get(home.f.gymId);
  expect(await db.forGym(home.f.gymId, tx => eligibility(tx, gym, home.f.clock, home.bill.id, 'automatic')))
    .toMatchObject({ status: 'eligible', payment: { methodId: 'pm_pad', mandateId: 'mandate_saved' } });
}

/** The address went from everywhere: the debit account, which must keep an email, holds the placeholder and is retired. */
async function expectClearedEverywhere(home: Family) {
  expect(home.provider()).toEqual({ customer: null, pad: 'erased-member@example.com', card: null, attached: 'cus_test' });
  const after = await home.state();
  const pad = after.methods.find(row => row.processorId === 'pm_pad')!;
  expect(pad).toMatchObject({ revokedAt: home.f.clock.now(), isDefault: false });
  expect(after.methods.find(row => row.processorId === 'pm_card')).toMatchObject({ revokedAt: null });
  expect(home.jobs.jobs.map(entry => [entry.name, entry.options.idempotencyKey])).toEqual([[detachJob, `detach:${pad.id}`]]);
}

it.each([
  ['the same address', address, address],
  ['one differing only in case and spaces', ' Payer@Example.INVALID ', address],
  ['one the erased child typed in another case', address, 'PAYER@example.invalid'],
])('leaves the parent\'s saved methods when a child is erased and the parent has %s', async (_case, parentEmail, childEmail) => {
  const home = await family({ parentEmail, childEmail });
  const before = await home.state();
  const payload = await home.erase(home.child.id);
  await home.run(payload);
  await expectMethodsKept(home, childEmail, before);
  expect((await home.state()).cleared).toHaveLength(1);
  // The job again: nothing changes and the provider isn't asked twice.
  const requests = home.transport.requests.length;
  await home.run(payload);
  expect(home.transport.requests).toHaveLength(requests);
  expect((await home.state()).cleared).toHaveLength(1);
  await expectMethodsKept(home, childEmail, before);
});

it('clears the address from everywhere when the last member who has it is erased next', async () => {
  const home = await family();
  await factory('members', home.f.gymId, { householdId: home.f.home.id, email: 'sibling@example.invalid' });
  const before = await home.state();
  await home.run(await home.erase(home.child.id));
  await expectMethodsKept(home, address, before);
  await home.run(await home.erase(home.f.member.id));
  await expectClearedEverywhere(home);
  expect((await home.state()).cleared).toHaveLength(2);
});

it('judges who still has the address when the clear runs, not when it was queued', async () => {
  const home = await family();
  await factory('members', home.f.gymId, { householdId: home.f.home.id, email: 'sibling@example.invalid' });
  const childsClear = await home.erase(home.child.id);
  await home.erase(home.f.member.id);
  await home.run(childsClear);
  await expectClearedEverywhere(home);
});

it('clears an address only a member of another household, or of another gym, has too', async () => {
  const home = await family({ childEmail: 'child@example.invalid' });
  const neighbour = await factory('households', home.f.gymId, { email: 'child@example.invalid' });
  await factory('members', home.f.gymId, { householdId: neighbour.id, email: 'child@example.invalid' });
  // Another gym's household with the same customer ID and a member at the address.
  const other = await family({ childEmail: 'child@example.invalid' });
  const otherBefore = await other.state();
  await home.run(await home.erase(home.child.id));
  await expectClearedEverywhere(home);
  expect(other.provider()).toEqual({ customer: 'child@example.invalid', pad: 'child@example.invalid', card: 'child@example.invalid', attached: 'cus_test' });
  expect((await other.state()).methods).toEqual(otherBefore.methods);
});

it.each([
  ['before anything else changes', undefined],
  ['and staff enter another before the clear runs', replacement],
])('clears an erased payer\'s own billing email from everywhere, though the child has it, %s', async (_case, entered) => {
  const home = await family({ billingEmail: address });
  const payload = await home.erase(home.f.member.id);
  if (entered) await db.forGym(home.f.gymId, tx => tx.update(households).set({ email: entered }).where(eq(households.id, home.f.home.id)));
  await home.run(payload);
  await expectClearedEverywhere(home);
});

it('leaves the parent\'s saved methods when the billing email was removed before the child was erased', async () => {
  const home = await family({ billingEmail: null });
  const before = await home.state();
  await home.run(await home.erase(home.child.id));
  await expectMethodsKept(home, address, before);
});

it('clears the address from everywhere for a clear that doesn\'t say the billing email was another', async () => {
  const home = await family();
  const { addressReplaced, ...payload } = await home.erase(home.child.id) as { addressReplaced?: boolean };
  expect(addressReplaced).toBe(true);
  await home.run(payload);
  await expectClearedEverywhere(home);
});
