// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { asc, eq, inArray } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Fail and inspect the durable erasure jobs the tile and its confirmation settle, and store or clear the gym's Stripe settings.
import { auditEvents, erasureBillingEmailClears, erasureCustomerRedactions, gyms, households, jobs as jobRows, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, errorResponse, staffRoles, type StaffRole } from '@plaingym/shared';
import { confirmErasedCustomerResponseSchema, healthContracts, healthTileSchema } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { TestClock } from '../../core/clock.js';
import { createServerRegistry } from '../../core/registry.js';
import { JobDeferred } from '../../infra/jobs/index.js';
import { PostgresJobs } from '../../infra/jobs/postgres.js';
import { CustomerDeleted, FakePayments } from '../../infra/payments/index.js';
import { createCustomersService, recordCustomerUnlinks } from '../billing/customers.js';
import { recordStripeSave } from '../billing/stripe-writes.js';
import { authorize } from '../staff/auth.permissions.js';
import { createMembersService } from '../members/members.js';
import { createErasureJobs } from '../members/members.routes.js';
import { billingEmailMaxResets, billingEmailResetDelayMs, clearBillingEmailJob, endErasedCustomerLinks, givenUpRetryDelayMs, guardRedaction, queueEarlierRedactions, redactCustomerJob } from '../members/erasure-redaction.js';
import { billingEmailRetriedAction, billingEmailSkippedAction, customerConfirmedAction, customerRedactionRetriedAction } from '../members/erasure-redaction.query.js';
import { recordStripeDisconnect } from '../settings/stripe-disconnected.js';
import { createHealthService } from './status.js';
import { createStatusProviders } from './status.providers.js';
import { createStatusRoutes } from './status.routes.js';

const database = useTestDatabase(), factory = createFactories(database);
const billingEmailSecret = 'fixture-member-email-erasure-secret', address = 'payer@example.invalid';

/** A gym with its own clock and queue, and what a test does in it. */
async function gym() {
  const gymId = uuidv7(), clock = new TestClock('2026-11-14T12:00:00Z');
  await factory('gyms', gymId);
  const userId = (await factory('authUser', gymId)).id as string, jobs = new PostgresJobs({ database, clock });
  const service = createMembersService({ scope: database.forGym, clock, billingEmailSecret });
  const providers = createStatusProviders({ env: {}, scope: database.forGym });
  const sweep = () => queueEarlierRedactions({ gymId, timezone: 'UTC', jobs, clock, scope: database.forGym });
  const confirm = (customerId: string, role: StaffRole = 'owner') => {
    const app = new OpenAPIHono<RequestEnvironment>();
    app.use('*', async (c, next) => { c.set('context', { gym: { gymId, timezone: 'UTC', enabledModules: new Set() },
      principal: { kind: 'staff', gymId, userId, roles: [role] }, clock, requestId: 'test' }); await next(); });
    app.onError((error, c) => c.json(errorResponse(error, 'test'), error instanceof AppError ? error.status : 500));
    createServerRegistry({ routes: createStatusRoutes(() => createHealthService(providers), undefined, database.forGym) }).mount(app, authorize, new Set());
    return app.request(healthContracts.confirmErasedCustomer.path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ customerId }) });
  };
  const tile = async () => {
    const read = healthTileSchema.parse(await providers.find(provider => provider.id === 'customer_redactions')!.read({ gymId, roles: ['owner'], clock }));
    if (read.id !== 'customer_redactions') throw new Error('Expected the erased customers tile');
    return read;
  };
  const audits = (...actions: string[]) => database.forGym(gymId, tx => tx.select().from(auditEvents).where(inArray(auditEvents.action, actions)));
  const job = async (name: string) => (await database.forGym(gymId, tx => tx.select().from(jobRows).where(eq(jobRows.name, name))))[0]!;
  const fail = (name: string) => database.forGym(gymId, tx => tx.update(jobRows).set({ status: 'failed', attempts: 12, runAt: clock.now() }).where(eq(jobRows.name, name)));
  /** Every automatic retry of the job used up. */
  const giveUp = async (name: string) => {
    for (let reset = 0; reset < billingEmailMaxResets; reset++) {
      await fail(name); clock.advance(billingEmailResetDelayMs * 2 ** reset); await sweep();
    }
    await fail(name); await sweep();
  };
  return { gymId, userId, clock, jobs, service, sweep, confirm, tile, audits, job, fail, giveUp };
}
type Gym = Awaited<ReturnType<typeof gym>>;
/** A household with a Stripe customer, one member of whom is erased; the other, if any, stays. */
async function erasure(g: Gym, stays = true) {
  const customerId = 'cus_' + uuidv7().replaceAll('-', '');
  const home = await factory('households', g.gymId, { name: 'Silva family', email: address, stripeCustomerId: customerId });
  const person = await factory('members', g.gymId, { householdId: home.id, email: address });
  const remaining = stays ? await factory('members', g.gymId, { householdId: home.id }) : null;
  await g.service.eraseMember({ gymId: g.gymId, actor: { kind: 'system' } }, person.id, { revision: 1 }, { jobs: g.jobs, timezone: 'UTC' });
  const payments = new FakePayments(g.gymId, g.clock);
  payments.seedCustomer({ id: customerId, householdId: home.id, email: address, name: 'Silva family' });
  return { home, remaining, customerId, payments };
}
/** The Billing email clear's stored job, run as the worker does. */
const runClear = async (g: Gym, payments: FakePayments) => {
  const row = await g.job(clearBillingEmailJob);
  await createErasureJobs({ billingEmailSecret, jobs: g.jobs, scope: database.forGym,
    clearBillingEmail: (_gym, customerId, options) => payments.clearCustomerEmail(customerId, options) }).find(job => job.id === clearBillingEmailJob)!
    .handler((row.payload as { value: unknown }).value, { gymId: g.gymId, jobId: row.id, timezone: 'UTC', attempt: 1, clock: g.clock });
  await database.forGym(g.gymId, tx => tx.update(jobRows).set({ status: 'succeeded' }).where(eq(jobRows.id, row.id)));
};

describe('a given-up clear of a household\'s customer', () => {
  it('shows on Health with the household to check, is retried weekly, and leaves once a run clears it', async () => {
    const g = await gym(), other = await gym(), f = await erasure(g);
    expect(await g.tile()).toMatchObject({ status: 'healthy', details: { abandoned: 0, customers: [] } });
    await g.giveUp(clearBillingEmailJob);
    const shown = { customerId: f.customerId, household: { id: f.home.id, name: 'Silva family', memberId: f.remaining!.id } };
    expect(await g.tile()).toMatchObject({ status: 'error', details: { abandoned: 1, customers: [shown] }, message: expect.stringContaining(f.customerId) });
    expect(await other.tile()).toMatchObject({ status: 'healthy', details: { abandoned: 0, customers: [] } });
    // Twice, a week apart: the second failure waits a week of its own.
    for (let week = 1; week <= 2; week++) {
      g.clock.advance(givenUpRetryDelayMs - 1);
      expect(await g.sweep()).toBe(0);
      g.clock.advance(1);
      expect(await other.sweep()).toBe(0);
      expect(await g.sweep()).toBe(1);
      expect(await g.job(clearBillingEmailJob)).toMatchObject({ status: 'pending', attempts: 0 });
      expect(await g.audits(billingEmailRetriedAction)).toHaveLength(week);
      expect(await g.tile()).toMatchObject({ status: 'error', details: { abandoned: 1 } });
      if (week === 1) await g.fail(clearBillingEmailJob);
    }
    await runClear(g, f.payments);
    expect(f.payments.customer(f.customerId)!.email).toBeNull();
    expect(await g.tile()).toMatchObject({ status: 'healthy', details: { abandoned: 0, customers: [] } });
    g.clock.advance(2 * givenUpRetryDelayMs);
    expect(await g.sweep()).toBe(0);
  });
  it('shows a clear whose job is gone, which only a confirmation can settle', async () => {
    const g = await gym(), f = await erasure(g);
    await database.forGym(g.gymId, tx => tx.delete(jobRows).where(eq(jobRows.name, clearBillingEmailJob)));
    await g.sweep();
    expect((await g.tile()).details).toMatchObject({ abandoned: 1, customers: [{ customerId: f.customerId }] });
    g.clock.advance(givenUpRetryDelayMs);
    expect(await g.sweep()).toBe(0);
    expect((await g.confirm(f.customerId)).status).toBe(200);
    expect(await g.tile()).toMatchObject({ status: 'healthy', details: { abandoned: 0 } });
  });
  it('lists a household once for several erasures, settles them together, and drops one that has no customer now', async () => {
    const g = await gym(), f = await erasure(g);
    await factory('members', g.gymId, { householdId: f.home.id });
    await database.forGym(g.gymId, tx => tx.update(households).set({ email: 'second@example.invalid' }).where(eq(households.id, f.home.id)));
    const second = await factory('members', g.gymId, { householdId: f.home.id, email: 'second@example.invalid' });
    await g.service.eraseMember({ gymId: g.gymId, actor: { kind: 'system' } }, second.id, { revision: 1 }, { jobs: g.jobs, timezone: 'UTC' });
    await g.giveUp(clearBillingEmailJob);
    expect((await g.tile()).details).toMatchObject({ abandoned: 1, customers: [{ customerId: f.customerId }] });
    const link = (stripeCustomerId: string | null) => database.forGym(g.gymId, tx => tx.update(households).set({ stripeCustomerId }).where(eq(households.id, f.home.id)));
    await link(null);
    expect((await g.tile()).details).toMatchObject({ abandoned: 0 });
    expect((await g.confirm(f.customerId)).status).toBe(404);
    await link(f.customerId);
    expect((await g.confirm(f.customerId)).status).toBe(200);
    expect(await g.audits(customerConfirmedAction)).toHaveLength(2);
    expect((await g.tile()).details).toMatchObject({ abandoned: 0 });
  });
  it('drops a household whose customer was replaced, and never shows or settles the new one for it', async () => {
    const g = await gym(), f = await erasure(g);
    await g.giveUp(clearBillingEmailJob);
    // The account can't read the old customer: a Checkout unlinks it and links a new one.
    const fake = new FakePayments(g.gymId, g.clock);
    const payments = new Proxy(fake, { get: (target, key) => {
      if (key === 'adoptCustomer') return async () => { throw new CustomerDeleted(); };
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : key === 'keyMode' ? 'live' : value;
    } });
    await database.forGym(g.gymId, tx => tx.update(households).set({ email: 'office@example.invalid' }).where(eq(households.id, f.home.id)));
    const fresh = await createCustomersService({ scope: database.forGym, clock: g.clock, paymentsFor: async () => payments })
      .readableCustomer(g.gymId, f.home.id, f.customerId, payments);
    expect(fresh).not.toBe(f.customerId);
    expect(await g.tile()).toMatchObject({ status: 'healthy', details: { abandoned: 0, customers: [] } });
    expect((await g.confirm(fresh)).status).toBe(404);
    expect((await g.confirm(f.customerId)).status).toBe(404);
    // The weekly retry then runs the clear, which skips the replaced customer and settles it.
    g.clock.advance(givenUpRetryDelayMs);
    expect(await g.sweep()).toBe(1);
    await runClear(g, f.payments);
    expect(await database.forGym(g.gymId, tx => tx.select().from(erasureBillingEmailClears)))
      .toEqual([expect.objectContaining({ clearedAt: null, skippedAt: g.clock.now() })]);
    // A later erasure in the household is about the new customer, and shows it.
    await database.forGym(g.gymId, tx => tx.delete(jobRows).where(eq(jobRows.name, clearBillingEmailJob)));
    const next = await factory('members', g.gymId, { householdId: f.home.id, email: 'next@example.invalid' });
    await g.service.eraseMember({ gymId: g.gymId, actor: { kind: 'system' } }, next.id, { revision: 1 }, { jobs: g.jobs, timezone: 'UTC' });
    await g.giveUp(clearBillingEmailJob);
    expect((await g.tile()).details).toMatchObject({ abandoned: 1, customers: [{ customerId: fresh }] });
  });
});

/** Stores what a saved Stripe key or the owner's disconnect leaves behind. */
const connect = (g: Gym, connected: boolean) => database.forGym(g.gymId, async tx => {
  await tx.update(gyms).set({ stripeConfig: connected ? 'stored' : null }).where(eq(gyms.id, g.gymId));
  const audit = { id: uuidv7(), occurredAt: g.clock.now() };
  await recordStripeSave(tx, g.gymId, { auditId: audit.id, before: connected ? null : 'live', after: connected ? 'live' : null });
  if (!connected) await recordStripeDisconnect(tx, g.gymId, audit);
});
/** Starts a customer generation for the household, as every unlink does, and leaves it with no customer. */
const unlink = (g: Gym, householdId: string) => database.forGym(g.gymId, async tx => {
  await tx.update(households).set({ stripeCustomerId: null }).where(eq(households.id, householdId));
  await endErasedCustomerLinks(tx, g.gymId, [householdId], g.clock.now());
  await recordCustomerUnlinks(tx, g.gymId, [{ householdId, generationId: uuidv7() }]);
});
const link = (g: Gym, householdId: string, stripeCustomerId: string) =>
  database.forGym(g.gymId, tx => tx.update(households).set({ stripeCustomerId }).where(eq(households.id, householdId)));
const storedClears = (g: Gym) => database.forGym(g.gymId, tx => tx.select().from(erasureBillingEmailClears).orderBy(asc(erasureBillingEmailClears.id)));
const none = { status: 'healthy', details: { abandoned: 0, customers: [] } };

describe('an erasure while Stripe is disconnected', () => {
  /** A gym that disconnected Stripe, then erased a household's last member and one member of another household. */
  async function disconnected() {
    const g = await gym();
    await connect(g, true);
    await connect(g, false);
    const erased = await erasure(g, false), kept = await erasure(g);
    const calls: string[] = [];
    /** Runs both erasure jobs as the worker does; the provider is there only while a key is stored. */
    const run = async () => {
      const provider = async (customerId: string) => {
        const [row] = await database.forGym(g.gymId, tx => tx.select({ key: gyms.stripeConfig }).from(gyms).where(eq(gyms.id, g.gymId)));
        if (!row?.key) throw new AppError('unavailable', 'Payments are not configured');
        calls.push(customerId);
        return customerId === erased.customerId ? erased.payments : kept.payments;
      };
      const handlers = createErasureJobs({ billingEmailSecret, jobs: g.jobs, scope: database.forGym,
        redactCustomer: guardRedaction(async (_gym, customerId) => (await provider(customerId)).redactCustomer(customerId), { clock: g.clock, scope: database.forGym }),
        clearBillingEmail: async (_gym, customerId, options) => (await provider(customerId)).clearCustomerEmail(customerId, options) });
      const outcomes: string[] = [];
      for (const name of [redactCustomerJob, clearBillingEmailJob]) {
        const row = await g.job(name);
        try {
          await handlers.find(job => job.id === name)!.handler((row.payload as { value: unknown }).value,
            { gymId: g.gymId, jobId: row.id, timezone: 'UTC', attempt: 1, clock: g.clock });
          await database.forGym(g.gymId, tx => tx.update(jobRows).set({ status: 'succeeded' }).where(eq(jobRows.id, row.id)));
          outcomes.push('done');
        } catch (error) { if (!(error instanceof JobDeferred)) throw error; outcomes.push('waits'); }
      }
      return outcomes;
    };
    return { g, erased, kept, calls, run };
  }
  it('shows both as waiting for Stripe, only in their gym, and connecting the account finishes them', async () => {
    const { g, erased, kept, calls, run } = await disconnected(), other = await gym();
    await connect(other, true);
    await connect(other, false);
    expect(await run()).toEqual(['waits', 'waits']);
    const tile = await g.tile();
    expect(tile).toMatchObject({ status: 'warning', details: { abandoned: 0, waiting: 2, customers: [
      { customerId: erased.customerId, household: null, waiting: true },
      { customerId: kept.customerId, household: { id: kept.home.id, name: 'Silva family', memberId: kept.remaining!.id }, waiting: true }] } });
    for (const customerId of [erased.customerId, kept.customerId]) expect(tile.message).toContain(customerId);
    expect(tile.message).toContain('Stripe is disconnected');
    expect(await other.tile()).toMatchObject(none);
    for (const customerId of [erased.customerId, kept.customerId]) expect((await other.confirm(customerId)).status).toBe(404);
    await connect(g, true);
    expect(await g.tile()).toMatchObject(none);
    expect(await run()).toEqual(['done', 'done']);
    expect(calls).toEqual([erased.customerId, kept.customerId]);
    expect(kept.payments.customer(kept.customerId)!.email).toBeNull();
    // Nothing is left to wait for at the next disconnect.
    await connect(g, false);
    expect(await g.tile()).toMatchObject(none);
  });
  it('settles both once staff confirm them, and their waiting jobs end without calling Stripe when a key comes back', async () => {
    const { g, erased, kept, calls, run } = await disconnected();
    expect((await g.confirm(erased.customerId)).status).toBe(200);
    expect((await g.tile()).details).toMatchObject({ waiting: 1, customers: [{ customerId: kept.customerId }] });
    expect((await g.confirm(kept.customerId)).status).toBe(200);
    expect(await g.tile()).toMatchObject(none);
    expect(await g.audits(customerConfirmedAction)).toHaveLength(2);
    expect((await g.confirm(erased.customerId)).status).toBe(404);
    await connect(g, true);
    expect(await run()).toEqual(['done', 'done']);
    expect(calls).toEqual([]);
    g.clock.advance(2 * givenUpRetryDelayMs);
    expect(await g.sweep()).toBe(0);
  });
  it('tells one given up before from one that waits, and leaves out a customer another household uses now', async () => {
    const { g, erased, kept } = await disconnected();
    await g.giveUp(clearBillingEmailJob);
    const tile = await g.tile();
    expect(tile).toMatchObject({ status: 'error', details: { abandoned: 1, waiting: 1 } });
    expect(tile.details!.customers).toEqual([{ customerId: kept.customerId, household: expect.objectContaining({ id: kept.home.id }) },
      { customerId: erased.customerId, household: null, waiting: true }]);
    await factory('households', g.gymId, { stripeCustomerId: erased.customerId });
    expect((await g.tile()).details).toMatchObject({ abandoned: 1, customers: [{ customerId: kept.customerId }] });
    expect((await g.confirm(erased.customerId)).status).toBe(404);
  });
  it('leaves the tile of a gym that never connected Stripe as it was', async () => {
    const g = await gym(), f = await erasure(g, false);
    await erasure(g);
    expect(await g.tile()).toMatchObject(none);
    expect((await g.confirm(f.customerId)).status).toBe(404);
  });
});

describe('the customer a clear was queued for', () => {
  it('is listed again once an import links it back after an unlink', async () => {
    const g = await gym(), f = await erasure(g);
    await g.giveUp(clearBillingEmailJob);
    await unlink(g, f.home.id);
    expect(await g.tile()).toMatchObject(none);
    await link(g, f.home.id, f.customerId);
    expect((await g.tile()).details).toMatchObject({ abandoned: 1, customers: [{ customerId: f.customerId, household: { id: f.home.id } }] });
    expect(await storedClears(g)).toEqual([expect.objectContaining({ stripeCustomerId: f.customerId })]);
    expect((await g.confirm(f.customerId)).status).toBe(200);
    expect(await g.tile()).toMatchObject(none);
  });
  it('is never taken for the customer the household gets after its last member is erased, and is dropped once redacted', async () => {
    const g = await gym(), f = await erasure(g), other = await gym(), theirs = await erasure(other);
    await g.giveUp(clearBillingEmailJob);
    // The payments of another gym, and of another household, keep their own.
    const third = await erasure(g);
    await g.service.eraseMember({ gymId: g.gymId, actor: { kind: 'system' } }, f.remaining!.id, { revision: 1 }, { jobs: g.jobs, timezone: 'UTC' });
    const fresh = 'cus_' + uuidv7().replaceAll('-', '');
    await factory('members', g.gymId, { householdId: f.home.id });
    await link(g, f.home.id, fresh);
    expect(await g.tile()).toMatchObject(none);
    expect((await g.confirm(fresh)).status).toBe(404);
    // Its redaction removes what the clear would have: the daily check drops the ID from both, and settles the clear.
    await guardRedaction(async () => undefined, { clock: g.clock, scope: database.forGym })(g.gymId, f.customerId);
    await database.forGym(g.gymId, tx => tx.update(jobRows).set({ status: 'succeeded' }).where(eq(jobRows.name, redactCustomerJob)));
    await g.sweep();
    expect(await database.forGym(g.gymId, tx => tx.select().from(erasureCustomerRedactions))).toEqual([expect.objectContaining({ stripeCustomerId: null })]);
    const [dropped, untouched] = await storedClears(g);
    expect(dropped).toMatchObject({ householdId: f.home.id, stripeCustomerId: null, skippedAt: g.clock.now() });
    expect(untouched).toMatchObject({ householdId: third.home.id, stripeCustomerId: third.customerId, skippedAt: null });
    expect(await storedClears(other)).toEqual([expect.objectContaining({ stripeCustomerId: theirs.customerId, skippedAt: null })]);
    expect(await g.audits(billingEmailSkippedAction)).toEqual([expect.objectContaining({ actorKind: 'system', targetId: f.home.id })]);
    expect(await g.tile()).toMatchObject(none);
  });
  it('stays with a clear queued after the customer was redacted, by a household that reused it', async () => {
    const g = await gym(), first = await erasure(g, false);
    await guardRedaction(async () => undefined, { clock: g.clock, scope: database.forGym })(g.gymId, first.customerId);
    // Before the daily check drops the ID, another household gets the customer, with its own details, and its payer is erased.
    g.clock.advance(60_000);
    const home = await factory('households', g.gymId, { name: 'Souza family', email: address, stripeCustomerId: first.customerId });
    const payer = await factory('members', g.gymId, { householdId: home.id, email: address });
    await factory('members', g.gymId, { householdId: home.id });
    await g.service.eraseMember({ gymId: g.gymId, actor: { kind: 'system' } }, payer.id, { revision: 1 }, { jobs: g.jobs, timezone: 'UTC' });
    const payments = new FakePayments(g.gymId, g.clock);
    payments.seedCustomer({ id: first.customerId, householdId: home.id, email: address, name: 'Souza family' });
    // The check runs while the customer is unlinked: the earlier redaction didn't remove the later details.
    await database.forGym(g.gymId, tx => tx.update(jobRows).set({ status: 'succeeded' }).where(eq(jobRows.name, redactCustomerJob)));
    await unlink(g, home.id);
    await g.sweep();
    expect(await database.forGym(g.gymId, tx => tx.select().from(erasureCustomerRedactions))).toEqual([expect.objectContaining({ stripeCustomerId: null })]);
    expect(await storedClears(g)).toEqual([expect.objectContaining({ stripeCustomerId: first.customerId, skippedAt: null })]);
    await link(g, home.id, first.customerId);
    await runClear(g, payments);
    expect(payments.customer(first.customerId)!.email).toBeNull();
    expect(await storedClears(g)).toEqual([expect.objectContaining({ clearedAt: g.clock.now(), skippedAt: null })]);
  });
  it('is unknown for a clear from before it was stored, which shows the household\'s customer until an unlink', async () => {
    const g = await gym(), f = await erasure(g);
    await database.forGym(g.gymId, tx => tx.update(erasureBillingEmailClears).set({ stripeCustomerId: null }));
    await g.giveUp(clearBillingEmailJob);
    expect((await g.tile()).details).toMatchObject({ abandoned: 1, customers: [{ customerId: f.customerId }] });
    await unlink(g, f.home.id);
    await link(g, f.home.id, f.customerId);
    expect(await g.tile()).toMatchObject(none);
  });
});

describe('confirming a customer staff cleaned in Stripe', () => {
  /** What leaves an erased household's customer at Stripe: no key was ever saved, or Stripe was disconnected after the redaction gave up. */
  async function leftBehind(g: Gym, why: 'never a key' | 'disconnected after giving up') {
    const f = await erasure(g, false);
    // The erasure's own job is gone; the daily check queues its own, which fails without a key.
    await database.forGym(g.gymId, tx => tx.delete(jobRows).where(eq(jobRows.name, redactCustomerJob)));
    expect(await g.sweep()).toBe(1);
    await g.giveUp(redactCustomerJob);
    if (why === 'disconnected after giving up') await factory('stripeDisconnects', g.gymId, { disconnectedAt: g.clock.now() });
    return f;
  }
  it.each(['never a key', 'disconnected after giving up'] as const)('settles an erased household\'s customer for good: %s', async why => {
    const g = await gym(), f = await leftBehind(g, why);
    expect((await g.tile()).details).toEqual({ abandoned: 1, customers: [{ customerId: f.customerId, household: null }] });
    const response = await g.confirm(f.customerId);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(confirmErasedCustomerResponseSchema.parse(await response.json())).toEqual({ data: { confirmed: true } });
    expect(await g.tile()).toMatchObject({ status: 'healthy', details: { abandoned: 0, customers: [] } });
    expect(await g.audits(customerConfirmedAction)).toEqual([expect.objectContaining({ actorKind: 'user', actorUserId: g.userId, targetType: 'gym',
      targetId: g.gymId, after: { stripeCustomerId: f.customerId } })]);
    // Nothing is owed any more: no later check tries it again, and a second confirmation finds nothing.
    g.clock.advance(2 * givenUpRetryDelayMs);
    expect(await g.sweep()).toBe(0);
    expect(await g.audits(customerRedactionRetriedAction)).toEqual([]);
    expect((await g.confirm(f.customerId)).status).toBe(404);
    expect(await g.audits(customerConfirmedAction)).toHaveLength(1);
  });
  it('settles a household\'s clear with an audit naming the household, and never retries it', async () => {
    const g = await gym(), f = await erasure(g);
    await g.giveUp(clearBillingEmailJob);
    expect((await g.confirm(f.customerId, 'admin')).status).toBe(200);
    const [audit, ...more] = await g.audits(customerConfirmedAction);
    expect(more).toEqual([]);
    expect(audit).toMatchObject({ actorKind: 'user', actorUserId: g.userId, targetType: 'household', targetId: f.home.id,
      after: { stripeCustomerId: f.customerId, erasure: expect.stringMatching(/^[0-9a-f-]{36}$/) } });
    expect(await database.forGym(g.gymId, tx => tx.select().from(erasureBillingEmailClears)))
      .toEqual([expect.objectContaining({ householdId: f.home.id, clearedAt: g.clock.now() })]);
    g.clock.advance(2 * givenUpRetryDelayMs);
    expect(await g.sweep()).toBe(0);
    expect(await g.job(clearBillingEmailJob)).toMatchObject({ status: 'failed' });
    // The household and its customer are untouched.
    expect((await database.forGym(g.gymId, tx => tx.select().from(households).where(eq(households.id, f.home.id))))[0]).toMatchObject({ stripeCustomerId: f.customerId });
  });
  it.each(staffRoles)('is for owners and admins only: %s', async role => {
    const g = await gym(), f = await erasure(g);
    await g.giveUp(clearBillingEmailJob);
    const allowed = role === 'owner' || role === 'admin';
    expect((await g.confirm(f.customerId, role)).status).toBe(allowed ? 200 : 403);
    expect((await g.tile()).details).toMatchObject({ abandoned: allowed ? 0 : 1 });
    expect(await g.audits(customerConfirmedAction)).toHaveLength(allowed ? 1 : 0);
  });
  it('answers 404 for another gym\'s customer, an unknown one and one Health does not list, and 400 for no customer ID', async () => {
    const g = await gym(), other = await gym(), f = await erasure(g), waiting = await erasure(other);
    await g.giveUp(clearBillingEmailJob);
    expect((await other.confirm(f.customerId)).status).toBe(404);
    expect((await g.confirm('cus_unknown')).status).toBe(404);
    // Its clear is still being tried, so nothing was given up to confirm.
    expect((await other.confirm(waiting.customerId)).status).toBe(404);
    expect((await g.confirm('../cus_bad')).status).toBe(400);
    expect((await g.tile()).details).toMatchObject({ abandoned: 1 });
    expect([...await g.audits(customerConfirmedAction), ...await other.audits(customerConfirmedAction)]).toEqual([]);
    for (const gymId of [g.gymId, other.gymId]) expect((await database.forGym(gymId, tx => tx.select().from(erasureBillingEmailClears)))
      .map(clear => clear.clearedAt)).toEqual([null]);
  });
});
