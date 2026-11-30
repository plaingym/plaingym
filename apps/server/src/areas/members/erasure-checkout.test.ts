// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditEvents, invoices, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakePayments } from '../../infra/payments/index.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createPaymentService } from '../billing/payments.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { createMembersService, releaseErasedCheckoutJob } from './members.js';
import { createErasureJobs } from './members.routes.js';

const db = useTestDatabase(), factory = createFactories(db), origin = 'https://gym.example.test';

async function fixture(members = 1) {
  const gymId = uuidv7(), clock = new TestClock('2026-10-25T12:00:00Z');
  await factory('gyms', gymId, { currency: 'USD', billingEnabled: true });
  const user = await factory('authUser', gymId), home = await factory('households', gymId, { stripeCustomerId: 'cus_fixture' });
  const provider = new FakePayments(gymId, clock); provider.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid' });
  const settings = createGymSettingsAccessor({ scope: db.forGym });
  const context = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  const service = createPaymentService({ scope: db.forGym, clock, settings, jobs: new FakeJobs(clock), detachCard: vi.fn(async () => undefined),
    paymentsFor: async () => provider, transitions: createInvoiceTransitions({ scope: db.forGym, clock }) });
  const people = [];
  for (let index = 0; index < members; index++) people.push(await factory('members', gymId, { householdId: home.id }));
  const invoice = await service.createOneOff(context, { source: 'custom', householdId: home.id, dueOn: '2026-10-25', description: 'Drop-in', amountCents: 2500, currency: 'USD' });
  return { gymId, clock, user, home, provider, settings, context, service, member: people[0]!, invoice };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A pay link the member opened and closed: the invoice stores its open session and a reservation 23 hours ahead. */
async function stored(f: Fixture) {
  const session = await f.provider.createCheckout({ mode: 'payment', customerId: 'cus_fixture', amount: 2500, currency: 'usd', invoiceId: f.invoice.id,
    successUrl: origin + '/success', cancelUrl: origin + '/cancel', saveForOffSession: true, idempotencyKey: f.invoice.id + ':checkout' });
  const checkoutExpiresAt = new Date(f.clock.now().getTime() + 23 * 3600_000);
  await db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutSessionId: session.id, checkoutExpiresAt }).where(eq(invoices.id, f.invoice.id)));
  return session;
}
async function erase(f: Fixture) {
  const queue = new FakeJobs(f.clock);
  await createMembersService({ scope: db.forGym, clock: f.clock }).eraseMember({ gymId: f.gymId, actor: { kind: 'system' } }, f.member.id,
    { revision: 1 }, { jobs: queue, timezone: 'UTC' });
  return queue.jobs.filter(job => job.name === releaseErasedCheckoutJob);
}
function handler(jobs: ReturnType<typeof createErasureJobs>) {
  return jobs.find(job => job.id === releaseErasedCheckoutJob)!.handler;
}
function run(f: Fixture, payload: unknown) {
  const jobs = createErasureJobs({ releaseCheckout: (gymId, invoiceId, sessionId) =>
    f.service.releaseStoredCheckout({ gymId, actor: { kind: 'system' } }, invoiceId, sessionId) });
  return handler(jobs)(payload, { jobId: 'release', gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock });
}
const sessionStatus = async (f: Fixture, id: string) => f.provider.readPaymentObject({ kind: 'checkout', id });
const invoiceRow = async (f: Fixture) =>
  (await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, f.invoice.id))))[0]!;

describe('the Checkout a last-member erasure leaves on a held invoice', () => {
  it('expires the Checkout a held invoice of an erased household still stores', async () => {
    const f = await fixture(), session = await stored(f);
    const queued = await erase(f);
    expect(queued).toHaveLength(1);
    const [erasure] = await db.forGym(f.gymId, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, 'household.anonymized'), eq(auditEvents.targetId, f.home.id))));
    expect(queued[0]!.payload).toEqual({ invoiceId: f.invoice.id, sessionId: session.id });
    expect(queued[0]!.options).toMatchObject({ idempotencyKey: `release-checkout:${erasure!.id}:${f.invoice.id}`, maxAttempts: 12 });
    expect(await sessionStatus(f, session.id)).toMatchObject({ value: { object: { status: 'open' } } });

    const expire = vi.spyOn(f.provider, 'expireCheckout');
    await run(f, queued[0]!.payload);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(expire).toHaveBeenCalledWith(session.id);
    expect(await sessionStatus(f, session.id)).toMatchObject({ value: { object: { status: 'expired' } } });
    const after = await invoiceRow(f);
    expect(after).toMatchObject({ status: 'open', needsReview: true, checkoutSessionId: null });

    await run(f, queued[0]!.payload);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(await invoiceRow(f)).toEqual(after);
  });

  it('queues no release for an invoice that stores no Checkout, or while another member remains', async () => {
    expect(await erase(await fixture())).toEqual([]);
    const f = await fixture(2), session = await stored(f);
    expect(await erase(f)).toEqual([]);
    expect(await sessionStatus(f, session.id)).toMatchObject({ value: { object: { status: 'open' } } });
  });

  it('releases only the session the invoice still stores, and only while it can be paid', async () => {
    const f = await fixture(), session = await stored(f);
    const expire = vi.spyOn(f.provider, 'expireCheckout');
    expect(await f.service.releaseStoredCheckout(f.context, f.invoice.id, 'cs_other')).toBe('none');
    expect(expire).not.toHaveBeenCalled();
    expect(await sessionStatus(f, session.id)).toMatchObject({ value: { object: { status: 'open' } } });

    f.provider.completeCheckout(session.id);
    expect(await f.service.releaseStoredCheckout(f.context, f.invoice.id, session.id)).toBe('paid');
    expect((await invoiceRow(f)).status).toBe('paid');
    expect(await f.service.releaseStoredCheckout(f.context, f.invoice.id, session.id)).toBe('none');
  });

  it('refuses a malformed payload and an unconfigured release', async () => {
    const f = await fixture(), ctx = { jobId: 'release', gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock };
    await expect(handler(createErasureJobs({}))({ invoiceId: f.invoice.id, sessionId: 'cs_x' }, ctx)).rejects.toThrow('not configured');
    const spy = vi.fn(async () => undefined), configured = handler(createErasureJobs({ releaseCheckout: spy }));
    for (const payload of [{ invoiceId: 'x', sessionId: 'cs_x' }, { invoiceId: f.invoice.id }, {}])
      await expect(configured(payload, ctx)).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });
});
