// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { auditEvents, households, members, paymentMethods } from '@plaingym/db';
import { FakeJobs } from '../../infra/jobs/index.js';
import { StripePayments } from '../../infra/payments/stripe.js';
import { StripeFixtures } from '../../infra/payments/stripe-fixtures.js';
import { createLoginIdentityReader } from '../../infra/auth/login-identities.js';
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
async function family(options: { billingEmail?: string | null; parentEmail?: string; childEmail?: string;
  contact?: string; childName?: string; payerLogin?: boolean } = {}) {
  const f = await fixture();
  const { billingEmail = replacement, parentEmail = address, childEmail = address, contact = 'Dana Silva', childName = 'Kit' } = options;
  await db.forGym(f.gymId, async tx => {
    await tx.update(households).set({ name: contact, email: billingEmail }).where(eq(households.id, f.home.id));
    await tx.update(members).set({ firstName: 'Dana', lastName: 'Silva', email: parentEmail }).where(eq(members.id, f.member.id));
    await tx.update(paymentMethods).set({ processorId: 'pm_pad', type: 'acss_debit', mandateId: 'mandate_saved', brand: null,
      bankName: 'STRIPE TEST BANK', last4: '6789', expiryMonth: null, expiryYear: null }).where(eq(paymentMethods.householdId, f.home.id));
  });
  const child = await factory('members', f.gymId, { householdId: f.home.id, firstName: childName, lastName: 'Silva', email: childEmail });
  // The parent's payer login, which makes the address theirs whatever the contact name says.
  if (options.payerLogin) await factory('householdUsers', f.gymId, { householdId: f.home.id, memberId: f.member.id,
    userId: (await factory('authUser', f.gymId, { name: 'Dana Silva' })).id });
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
  const service = createMembersService({ scope: db.forGym, clock: f.clock, billingEmailSecret,
    loginIdentities: createLoginIdentityReader(() => db.system.db) });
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

/** A payer login of the household: linked to `memberId`, or to no member, as joining online can leave the contact's. */
async function payerLogin(home: Family, memberId: string | null, user: { name?: string; email?: string } = {}) {
  await factory('householdUsers', home.f.gymId, { householdId: home.f.home.id, memberId,
    userId: (await factory('authUser', home.f.gymId, user)).id });
}
const born = (home: Family, memberId: string, dateOfBirth: string) =>
  db.forGym(home.f.gymId, tx => tx.update(members).set({ dateOfBirth }).where(eq(members.id, memberId)));

it.each<[string, Parameters<typeof family>[0], ((home: Family) => Promise<unknown>)?]>([
  ['the contact name is theirs', {}],
  ['they hold the payer login, staff having renamed the contact', { contact: 'Silva family', payerLogin: true }],
  ['their login is linked to no member, the child being a minor', {}, async home => {
    await born(home, home.child.id, '2018-05-01');
    await payerLogin(home, null, { name: 'Dana Silva' });
  }],
  ['they are an adult and another payer signs in with another address', {}, async home => {
    await born(home, home.f.member.id, '1985-02-01');
    const lee = await factory('members', home.f.gymId, { householdId: home.f.home.id, firstName: 'Lee', email: 'lee@example.invalid' });
    await payerLogin(home, lee.id);
  }],
])('clears an erased parent\'s own replaced address from their card and bank account, though the child has it: %s', async (_case, options, arrange) => {
  const home = await family(options);
  await arrange?.(home);
  // Another gym's family with the same names, address and customer ID.
  const other = await family(options), otherBefore = await other.state();
  const payload = await home.erase(home.f.member.id);
  expect(payload).toMatchObject({ addressReplaced: true, erasedOwnAddress: true });
  await home.run(payload);
  await expectClearedEverywhere(home);
  // The job again: the same result, and the provider isn't asked twice.
  const requests = home.transport.requests.length, after = await home.state();
  await home.run(payload);
  expect(home.transport.requests).toHaveLength(requests);
  expect(await home.state()).toEqual(after);
  expect(home.jobs.jobs).toHaveLength(1);
  expect(other.provider()).toEqual({ customer: address, pad: address, card: address, attached: 'cus_test' });
  expect(other.transport.requests).toEqual([]);
  expect(await other.state()).toEqual(otherBefore);
});

it.each([
  ['a parent who holds the payer login remains', { payerLogin: true }],
  ['the child has the parent\'s name', { childName: 'Dana' }],
])('leaves the parent\'s saved methods when a child is erased and %s', async (_case, options) => {
  const home = await family(options);
  const before = await home.state();
  const payload = await home.erase(home.child.id);
  expect(payload).toMatchObject({ addressReplaced: true });
  expect(payload).not.toHaveProperty('erasedOwnAddress');
  await home.run(payload);
  await expectMethodsKept(home, address, before);
});

it.each([
  ['there is no payer login', '2018-05-01', address, false],
  ['the parent\'s payer login is linked to no member', '2018-05-01', address, true],
  // Its own address: a sign-in address is one account's across every gym in the file's database.
  ['neither child\'s birth date is known and the parent signs in with the address', null, 'contact@example.invalid', true],
])('leaves a parent\'s saved methods, the parent being no member, when the child with the parent\'s name is erased and %s', async (_case, dateOfBirth, own, signsIn) => {
  const home = await family({ childName: 'Dana', parentEmail: own, childEmail: own });
  // Both members are children; the contact who joined them online is no member.
  await db.forGym(home.f.gymId, tx => tx.update(members).set({ firstName: 'Kit', dateOfBirth: dateOfBirth && '2020-01-01' })
    .where(eq(members.id, home.f.member.id)));
  if (dateOfBirth) await born(home, home.child.id, dateOfBirth);
  if (signsIn) await payerLogin(home, null, { name: 'Dana Silva', email: own });
  const before = await home.state();
  const payload = await home.erase(home.child.id);
  expect(payload).toMatchObject({ addressReplaced: true });
  expect(payload).not.toHaveProperty('erasedOwnAddress');
  await home.run(payload);
  await expectMethodsKept(home, own, before);
});

it('leaves a remaining co-payer\'s saved methods when the parent the household is named after is erased', async () => {
  const home = await family({ payerLogin: true });
  const lee = await factory('members', home.f.gymId, { householdId: home.f.home.id, firstName: 'Lee', email: address });
  await payerLogin(home, lee.id);
  const before = await home.state();
  const payload = await home.erase(home.f.member.id);
  expect(payload).toMatchObject({ addressReplaced: true });
  expect(payload).not.toHaveProperty('erasedOwnAddress');
  await home.run(payload);
  await expectMethodsKept(home, address, before);
});

it('runs a clear queued without saying whose the address is as before, keeping it for the child who has it', async () => {
  const home = await family();
  const before = await home.state();
  const { erasedOwnAddress, ...payload } = await home.erase(home.f.member.id) as { erasedOwnAddress?: boolean };
  expect(erasedOwnAddress).toBe(true);
  await home.run(payload);
  expect(home.provider()).toEqual({ customer: null, pad: address, card: address, attached: 'cus_test' });
  expect(home.methodWrites()).toEqual([]);
  expect((await home.state()).methods).toEqual(before.methods);
  expect((await home.state()).cleared).toHaveLength(1);
});

it('clears the address from everywhere for a clear that doesn\'t say the billing email was another', async () => {
  const home = await family();
  const { addressReplaced, ...payload } = await home.erase(home.child.id) as { addressReplaced?: boolean };
  expect(addressReplaced).toBe(true);
  await home.run(payload);
  await expectClearedEverywhere(home);
});
