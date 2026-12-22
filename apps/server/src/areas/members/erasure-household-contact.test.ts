// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { announcementOptOuts, auditEvents, households, members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createLoginIdentityReader } from '../../infra/auth/login-identities.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakePayments } from '../../infra/payments/index.js';
import { createMembersService } from './members.js';
import { createErasureJobs } from './members.routes.js';
import { clearBillingEmailJob } from './erasure-redaction.js';
import { householdRecipient } from './household-recipient.js';

const database = useTestDatabase(), factory = createFactories(database), gymId = uuidv7(), otherGym = uuidv7();
const clock = new TestClock('2026-11-14T12:00:00Z'), context = { gymId, actor: { kind: 'system' as const } };
const billingEmailSecret = 'fixture-member-email-erasure-secret', address = 'payer@example.invalid';
const loginIdentities = createLoginIdentityReader(() => database.system.db);
const service = createMembersService({ scope: database.forGym, clock, billingEmailSecret, loginIdentities });
beforeAll(async () => { await factory('gyms', gymId); await factory('gyms', otherGym); });

interface Setup {
  name?: string; phone?: string | null; email?: string | null;
  /** The payer login: linked to the payer, to no member (as joining online creates it), or none. */
  login?: 'linked' | 'unlinked' | 'none';
  payer?: Record<string, unknown>; child?: Record<string, unknown>;
}
/** A payer login; joining online names it after the contact and links it to no member. */
const payerLogin = async (householdId: string, memberId: string | null, user: { name?: string; email?: string } = {}, gym = gymId) =>
  factory('householdUsers', gym, { householdId, userId: (await factory('authUser', gym, user)).id, memberId });
/** A family whose members all have the payer's address, in a household staff named after the family. */
async function family(setup: Setup = {}, gym = gymId) {
  const customerId = 'cus_' + uuidv7().replaceAll('-', ''), name = setup.name ?? 'Silva family', phone = setup.phone === undefined ? null : setup.phone;
  const home = await factory('households', gym, { name, phone, email: setup.email === undefined ? 'Payer@Example.invalid' : setup.email, stripeCustomerId: customerId });
  const payer = await factory('members', gym, { householdId: home.id, firstName: 'Dana', lastName: 'Silva', email: address, ...setup.payer });
  const child = await factory('members', gym, { householdId: home.id, firstName: 'Kit', lastName: 'Silva', email: address, dateOfBirth: '2016-05-01', ...setup.child });
  const login = setup.login ?? 'linked';
  if (login !== 'none') await payerLogin(home.id, login === 'linked' ? payer.id : null, { name: 'Dana Silva' }, gym);
  const payments = new FakePayments(gym, clock);
  payments.seedCustomer({ id: customerId, householdId: home.id, email: address, name, individualName: name, ...(phone ? { phone } : {}) });
  return { home, payer, child, customerId, payments };
}
const household = async (id: string, gym = gymId) => (await database.forGym(gym, tx => tx.select().from(households).where(eq(households.id, id))))[0]!;
const member = async (id: string, gym = gymId) => (await database.forGym(gym, tx => tx.select().from(members).where(eq(members.id, id))))[0]!;
const recipient = (id: string, gym = gymId) => database.forGym(gym, tx => householdRecipient(tx, gym, id));
const kept = (ids: string[], gym = gymId) => database.forGym(gym, tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.action, 'member.email_suppression_kept'), inArray(auditEvents.targetId, ids))));
const erase = async (id: string) => {
  const jobs = new FakeJobs(clock);
  await service.eraseMember(context, id, { revision: 1 }, { jobs, timezone: 'UTC' });
  return jobs.jobs.filter(job => job.name === clearBillingEmailJob).map(job => job.payload);
};
const run = (payload: unknown, payments: FakePayments) => createErasureJobs({ billingEmailSecret, jobs: new FakeJobs(clock), scope: database.forGym,
  clearBillingEmail: (_gym, customerId, options) => payments.clearCustomerEmail(customerId, options) }).find(job => job.id === clearBillingEmailJob)!
  .handler(payload, { gymId, jobId: 'clear-email', timezone: 'UTC', attempt: 1, clock });

describe('billing email of the household\'s payer', () => {
  it.each(['linked', 'unlinked'] as const)('goes with the member who holds the %s payer login, in a household staff named', async login => {
    const f = await family({ login });
    const [payload, ...more] = await erase(f.payer.id);
    expect(more).toEqual([]);
    expect(await household(f.home.id)).toMatchObject({ email: null, name: 'Silva family', stripeCustomerId: f.customerId });
    // The child's own record keeps the address.
    expect(await member(f.child.id)).toMatchObject({ email: address, anonymizedAt: null });
    await run(payload, f.payments);
    expect(f.payments.customer(f.customerId)).toMatchObject({ email: null, name: 'Silva family' });
  });
  it.each(['linked', 'unlinked'] as const)('stays when a child of the same family is erased (%s login)', async login => {
    const f = await family({ login });
    expect(await erase(f.child.id)).toEqual([]);
    expect((await household(f.home.id)).email).toBe('Payer@Example.invalid');
  });
  it('stays when neither the payer login nor the contact name is the erased member\'s', async () => {
    const f = await family({ login: 'none' });
    expect(await erase(f.payer.id)).toEqual([]);
    expect((await household(f.home.id)).email).toBe('Payer@Example.invalid');
    // Two adults at the address of an unlinked login: neither is known to be the payer.
    const adults = await family({ login: 'unlinked', child: { dateOfBirth: null } });
    expect(await erase(adults.payer.id)).toEqual([]);
    expect((await household(adults.home.id)).email).toBe('Payer@Example.invalid');
  });
  it.each([['18 years old', '2008-01-01'], ['without a birth date', null]] as const)(
    'stays when the one adult member is erased and the unlinked login is a parent\'s who is no member: %s', async (_who, dateOfBirth) => {
      const home = await factory('households', gymId, { name: 'Dana Silva', email: address, stripeCustomerId: 'cus_' + uuidv7() });
      const adult = await factory('members', gymId, { householdId: home.id, firstName: 'Robin', lastName: 'Silva', email: address, dateOfBirth });
      await factory('members', gymId, { householdId: home.id, firstName: 'Kit', lastName: 'Silva', email: address, dateOfBirth: '2016-05-01' });
      await payerLogin(home.id, null, { name: 'Dana Silva' });
      expect(await erase(adult.id)).toEqual([]);
      expect(await household(home.id)).toMatchObject({ email: address, name: 'Dana Silva' });
    });
  it('stays when an unlinked login names nobody, as one a payer invitation created', async () => {
    const f = await family({ login: 'none' }), email = `${uuidv7()}@example.invalid`;
    await payerLogin(f.home.id, null, { name: email, email });
    expect(await erase(f.payer.id)).toEqual([]);
    expect((await household(f.home.id)).email).toBe('Payer@Example.invalid');
  });
  it('stays when one of two payers is erased and the other\'s member has it too', async () => {
    const f = await family({ child: { firstName: 'Robin', dateOfBirth: null } });
    await payerLogin(f.home.id, f.child.id);
    expect(await erase(f.payer.id)).toEqual([]);
    expect((await household(f.home.id)).email).toBe('Payer@Example.invalid');
  });
  it('stays when another payer login signs in with it, though it is linked to nobody', async () => {
    const own = `${uuidv7()}@example.invalid`, f = await family({ email: own, payer: { email: own }, child: { email: own } });
    await payerLogin(f.home.id, null, { name: 'Alex Silva', email: own });
    expect(await erase(f.payer.id)).toEqual([]);
    expect((await household(f.home.id)).email).toBe(own);
  });
  it('goes when the other payer uses another address', async () => {
    const f = await family();
    const other = await factory('members', gymId, { householdId: f.home.id, firstName: 'Robin', lastName: 'Silva', email: 'robin@example.invalid' });
    await payerLogin(f.home.id, other.id);
    expect(await erase(f.payer.id)).toHaveLength(1);
    expect((await household(f.home.id)).email).toBeNull();
  });
  it('stays when a payer login was linked after the logins were read', async () => {
    const f = await family();
    const late = createMembersService({ scope: database.forGym, clock, billingEmailSecret, loginIdentities: async ids => {
      const identities = await loginIdentities(ids);
      await payerLogin(f.home.id, null);
      return identities;
    } });
    await late.eraseMember(context, f.payer.id, { revision: 1 }, { jobs: new FakeJobs(clock), timezone: 'UTC' });
    expect((await household(f.home.id)).email).toBe('Payer@Example.invalid');
  });
  it('never reads a payer login or changes a household beside its own, in the gym or another one', async () => {
    const f = await family({ login: 'none' }), sibling = await family(), foreign = await family({}, otherGym);
    expect(await erase(f.payer.id)).toEqual([]);
    const own = await family();
    expect((await erase(own.payer.id)).map(payload => (payload as { customerId: string }).customerId)).toEqual([own.customerId]);
    expect((await household(sibling.home.id)).email).toBe('Payer@Example.invalid');
    expect((await household(foreign.home.id, otherGym)).email).toBe('Payer@Example.invalid');
    await expect(service.eraseMember(context, foreign.payer.id, { revision: 1 }, { jobs: new FakeJobs(clock), timezone: 'UTC' })).rejects.toMatchObject({ code: 'not_found' });
  });
});

it.each(['payer', 'child'] as const)('clears an address staff replaced as the billing email from the provider, whoever else has it: %s', async who => {
  const f = await family({ email: 'office@example.invalid', login: 'none' });
  const [payload] = await erase(f[who].id);
  expect(payload).toBeDefined();
  expect((await household(f.home.id)).email).toBe('office@example.invalid');
  expect((await member(f[who === 'payer' ? 'child' : 'payer'].id)).email).toBe(address);
  await run(payload, f.payments);
  expect(f.payments.customer(f.customerId)!.email).toBeNull();
});

describe('contact name and phone at the provider', () => {
  it('go when the erasure cleared the household\'s own, named in the job by digests only', async () => {
    const f = await family({ name: 'Dana Silva', phone: '+15555550100', payer: { phone: '+15555550100' } });
    const [payload] = await erase(f.payer.id);
    expect(await household(f.home.id)).toMatchObject({ name: 'Anonymized household', phone: null, email: null });
    expect(JSON.stringify(payload)).not.toMatch(/Dana|Silva|5550100|example\.invalid/i);
    await run(payload, f.payments);
    expect(f.payments.customer(f.customerId)).toMatchObject({ email: null, name: null, phone: null, individualName: null });
  });
  it('clear a phone the provider holds as a national number when every number here is international', async () => {
    const usGym = uuidv7(), jobs = new FakeJobs(clock);
    await factory('gyms', usGym, { address: { country: 'US' } });
    const f = await family({ phone: '+12135550100', payer: { phone: '+12135550100' } }, usGym);
    const imported = new FakePayments(usGym, clock);
    imported.seedCustomer({ id: f.customerId, householdId: f.home.id, email: address, name: 'Silva family', phone: '(213) 555-0100' });
    await service.eraseMember({ ...context, gymId: usGym }, f.payer.id, { revision: 1 }, { jobs, timezone: 'UTC' });
    await createErasureJobs({ billingEmailSecret, jobs: new FakeJobs(clock), scope: database.forGym,
      clearBillingEmail: (_gym, customerId, options) => imported.clearCustomerEmail(customerId, options) }).find(job => job.id === clearBillingEmailJob)!
      .handler(jobs.jobs.find(job => job.name === clearBillingEmailJob)!.payload, { gymId: usGym, jobId: 'clear-email', timezone: 'UTC', attempt: 1, clock });
    expect(imported.customer(f.customerId)).toMatchObject({ name: 'Silva family', phone: null });
  });
  it('go without the email when the erased member has none', async () => {
    const f = await family({ name: 'Dana Silva', phone: '+15555550100', payer: { phone: '+15555550100', email: null } });
    const [payload] = await erase(f.payer.id);
    expect(payload).not.toHaveProperty('emailDigest');
    expect(payload).not.toHaveProperty('paymentMethodIds');
    await run(payload, f.payments);
    expect(f.payments.customer(f.customerId)).toMatchObject({ email: address, phone: null, individualName: null });
  });
  it('stay when the household keeps its own, or staff replaced them at the provider before the job ran', async () => {
    const stays = await family({ phone: '+15555550199', payer: { phone: '+15555550100' } });
    await run((await erase(stays.payer.id))[0], stays.payments);
    expect(stays.payments.customer(stays.customerId)).toMatchObject({ name: 'Silva family', phone: '+15555550199' });
    const replaced = await family({ name: 'Dana Silva', phone: '+15555550100', payer: { phone: '+15555550100' } });
    const [payload] = await erase(replaced.payer.id);
    const updated = new FakePayments(gymId, clock);
    updated.seedCustomer({ id: replaced.customerId, householdId: replaced.home.id, email: 'robin@example.invalid', name: 'Robin Silva', phone: '+15555550199' });
    await run(payload, updated);
    expect(updated.customer(replaced.customerId)).toMatchObject({ email: 'robin@example.invalid', name: 'Robin Silva', phone: '+15555550199' });
  });
});

describe('an opt-out only the leaving member had', () => {
  const remove = (id: string) => service.deleteMember(context, id, 1, { jobs: new FakeJobs(clock), timezone: 'UTC' });
  it.each([
    ['erasing', 'an opt-out', { emailOptOut: true }],
    ['erasing', 'an undeliverable address', { emailDeliverable: false }],
    ['deleting', 'an opt-out', { emailOptOut: true }],
    ['deleting', 'an undeliverable address', { emailDeliverable: false }],
  ] as const)('goes on holding the billing email back after %s them: %s', async (how, _what, flags) => {
    const f = await family({ child: flags });
    expect((await recipient(f.home.id))!.suppressed).toBe(true);
    if (how === 'erasing') await erase(f.child.id); else await remove(f.child.id);
    expect(await recipient(f.home.id)).toMatchObject({ email: 'Payer@Example.invalid', suppressed: true });
    // Only the flag the child had is copied, with its own audit; the record keeps the address.
    expect(await member(f.payer.id)).toMatchObject({ email: address, revision: 2, emailOptOut: false, emailDeliverable: true, ...flags });
    expect(await kept([f.payer.id])).toEqual([expect.objectContaining({ actorKind: 'system', targetType: 'member', after: flags })]);
  });
  it.each(['erasing', 'deleting'] as const)('changes nobody else after %s them: another address, household or gym, or one already held back', async how => {
    const f = await family({ child: { emailOptOut: true } }), sibling = await family(), foreign = await family({}, otherGym);
    const elsewhere = await factory('members', gymId, { householdId: f.home.id, email: 'other@example.invalid' });
    const held = await factory('members', gymId, { householdId: f.home.id, email: address, emailOptOut: true });
    if (how === 'erasing') await erase(f.child.id); else await remove(f.child.id);
    for (const id of [elsewhere.id, sibling.payer.id, sibling.child.id]) expect(await member(id)).toMatchObject({ revision: 1, emailOptOut: false, emailDeliverable: true });
    expect(await member(held.id)).toMatchObject({ revision: 1, emailOptOut: true, emailDeliverable: true });
    expect(await member(foreign.payer.id, otherGym)).toMatchObject({ revision: 1, emailOptOut: false });
    expect(await recipient(sibling.home.id)).toMatchObject({ suppressed: false });
    expect(await recipient(foreign.home.id, otherGym)).toMatchObject({ suppressed: false });
    expect(await kept([elsewhere.id, held.id, sibling.payer.id, sibling.child.id])).toEqual([]);
  });
  it.each(['erasing', 'deleting'] as const)('goes on holding announcements to the address back after %s them, for this household only', async how => {
    const f = await family(), sibling = await family(), foreign = await family({}, otherGym);
    const other = await factory('members', gymId, { householdId: f.home.id, email: address });
    const elsewhere = await factory('members', gymId, { householdId: f.home.id, email: 'other@example.invalid' });
    for (const id of [f.child.id, other.id]) await factory('announcementOptOuts', gymId, { memberId: id });
    if (how === 'erasing') await erase(f.child.id); else await remove(f.child.id);
    const optedOut = await database.forGym(gymId, tx => tx.select({ id: announcementOptOuts.memberId }).from(announcementOptOuts)
      .where(inArray(announcementOptOuts.memberId, [f.payer.id, other.id, elsewhere.id, sibling.payer.id, sibling.child.id])));
    expect(optedOut.map(row => row.id).sort()).toEqual([f.payer.id, other.id].sort());
    expect(await database.forGym(otherGym, tx => tx.select().from(announcementOptOuts))).toEqual([]);
    expect(await member(foreign.payer.id, otherGym)).toMatchObject({ revision: 1 });
    // Only announcements are held back: the member's own record is as it was, and the one who had opted out isn't audited again.
    expect(await member(f.payer.id)).toMatchObject({ revision: 1, emailOptOut: false, emailDeliverable: true });
    expect(await recipient(f.home.id)).toMatchObject({ suppressed: false });
    expect(await kept([f.payer.id, other.id, elsewhere.id, sibling.payer.id, sibling.child.id])).toEqual([
      expect.objectContaining({ actorKind: 'system', targetType: 'member', targetId: f.payer.id, after: { announcementOptOut: true } })]);
  });
  it.each(['erasing', 'deleting'] as const)('keeps both after %s a member with an email and an announcement opt-out', async how => {
    const f = await family({ child: { emailOptOut: true } });
    await factory('announcementOptOuts', gymId, { memberId: f.child.id });
    if (how === 'erasing') await erase(f.child.id); else await remove(f.child.id);
    expect(await member(f.payer.id)).toMatchObject({ revision: 2, emailOptOut: true });
    expect((await kept([f.payer.id])).map(row => row.after)).toEqual(expect.arrayContaining([{ emailOptOut: true }, { announcementOptOut: true }]));
    expect(await database.forGym(gymId, tx => tx.select().from(announcementOptOuts).where(eq(announcementOptOuts.memberId, f.payer.id)))).toHaveLength(1);
  });
  it.each(['erasing', 'deleting'] as const)('copies nothing after %s a member who had none', async how => {
    const f = await family();
    if (how === 'erasing') await erase(f.child.id); else await remove(f.child.id);
    expect(await member(f.payer.id)).toMatchObject({ revision: 1, emailOptOut: false, emailDeliverable: true });
    expect(await recipient(f.home.id)).toMatchObject({ suppressed: false });
    expect(await database.forGym(gymId, tx => tx.select().from(announcementOptOuts).where(eq(announcementOptOuts.memberId, f.payer.id)))).toEqual([]);
  });
});
