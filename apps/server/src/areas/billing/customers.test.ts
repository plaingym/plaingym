// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line database/system-tables -- One test reads backend PIDs to see a link wait on the gym row lock.
import { eq, sql } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- One test holds the gym row the way a settings save does.
import { auditEvents, gyms, households, householdStripeCustomers, stripeCustomerCreations, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { runInTransaction } from '@plaingym/shared/transaction';
import { TestClock } from '../../core/clock.js';
import { CustomerCreationInProgress, CustomerDeleted, FakePayments } from '../../infra/payments/index.js';
import { createCustomersService, customerUnlinkedAction, CustomerUnavailable, recordCustomerUnlinks } from './customers.js';
import { stripeTestClearedAction } from './stripe-writes.js';
import { writeStripeAudit } from './stripe-state.test-helper.js';

const db = useTestDatabase(), factory = createFactories(db);
async function fixture() {
  const gymId = uuidv7(), clock = new TestClock('2026-10-26T12:00:00Z');
  await factory('gyms', gymId);
  const household = await factory('households', gymId, { name: 'New Family', email: 'payer@example.invalid' });
  const provider = new FakePayments(gymId, clock), paymentsFor = vi.fn(async () => provider);
  const options = { scope: db.forGym, clock, paymentsFor };
  const service = createCustomersService(options);
  const read = () => db.forGym(gymId, async tx => ({
    household: (await tx.select().from(households).where(eq(households.id, household.id)))[0]!,
    audits: await tx.select().from(auditEvents),
    links: await tx.select().from(householdStripeCustomers),
  }));
  return { gymId, clock, household, provider, paymentsFor, options, service, read };
}
const actions = ({ audits }: { audits: { action: string }[] }) => audits.map(a => a.action).sort();

describe('household Stripe customer reservations with PostgreSQL', () => {
  it('links and audits once without putting payer details into the audit log', async () => {
    const f = await fixture(), create = vi.spyOn(f.provider, 'createCustomer');
    const id = await f.service.ensureCustomer(f.gymId, f.household.id);
    expect(create).toHaveBeenCalledExactlyOnceWith({ email: f.household.email, name: f.household.name,
      householdId: f.household.id, idempotencyKey: `household:${f.household.id}:customer` });
    const saved = await f.read();
    expect(saved.household).toMatchObject({ stripeCustomerId: id, revision: f.household.revision });
    expect(saved.audits.map(a => a.action).sort()).toEqual(['billing.customer.creation_reserved', 'billing.customer.linked']);
    expect(saved.audits.every(a => a.occurredAt.getTime() === f.clock.now().getTime())).toBe(true);
    // The link row a test-to-live switch reads, written with the audit.
    expect(saved.links).toMatchObject([{ householdId: f.household.id, customerId: id, linkSource: 'created', linkedAt: f.clock.now(), adoptedAt: null }]);
    expect(JSON.stringify(saved.audits)).not.toContain(f.household.email!);
    expect(JSON.stringify(saved.audits)).not.toContain(f.household.name);
    f.clock.advance(48 * 60 * 60 * 1000);
    expect(await f.service.ensureCustomer(f.gymId, f.household.id)).toBe(id);
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('preserves imported IDs even with no email or configured provider', async () => {
    const f = await fixture();
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_imported', email: null }).where(eq(households.id, f.household.id)));
    f.paymentsFor.mockRejectedValue(new Error('Stripe not configured'));
    expect(await f.service.ensureCustomer(f.gymId, f.household.id)).toBe('cus_imported');
    expect(f.paymentsFor).not.toHaveBeenCalled();
    expect((await f.read()).links).toEqual([]);
    expect((await f.read()).audits).toHaveLength(0);
  });
  it('shares one reservation and one provider customer across independent concurrent openers', async () => {
    const f = await fixture(), original = f.provider.createCustomer.bind(f.provider);
    let release!: () => void;
    const both = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    vi.spyOn(f.provider, 'createCustomer').mockImplementation(async request => {
      if (++calls === 2) release();
      await both;
      return original(request);
    });
    const ids = await Promise.all([f.service, createCustomersService(f.options)].map(s => s.ensureCustomer(f.gymId, f.household.id)));
    expect(ids[0]).toBe(ids[1]);
    expect(await f.provider.findCustomerByEmail(f.household.email!)).toHaveLength(1);
    // The second opener replays the first one's reservation, which renews its lease.
    expect(actions(await f.read())).toEqual(['billing.customer.creation_reserved', 'billing.customer.creation_retried', 'billing.customer.linked']);
  });
  it('recovers a lost creation response on restart inside the reserved window', async () => {
    const f = await fixture(); f.provider.loseNextResponse('createCustomer');
    await expect(f.service.ensureCustomer(f.gymId, f.household.id)).rejects.toThrow('response lost');
    expect((await f.read()).household.stripeCustomerId).toBeNull();
    f.clock.advance(22 * 60 * 60 * 1000);
    const id = await createCustomersService(f.options).ensureCustomer(f.gymId, f.household.id);
    expect(await f.provider.findCustomerByEmail(f.household.email!)).toEqual([{ id, email: f.household.email, householdId: f.household.id }]);
  });
  it.each([23, 25])('refuses an unresolved response at %s hours without another provider call', async hours => {
    const f = await fixture(), create = vi.spyOn(f.provider, 'createCustomer');
    f.provider.loseNextResponse('createCustomer');
    await expect(f.service.ensureCustomer(f.gymId, f.household.id)).rejects.toThrow();
    f.clock.advance(hours * 60 * 60 * 1000);
    await expect(createCustomersService(f.options).ensureCustomer(f.gymId, f.household.id)).rejects.toMatchObject({ code: 'unavailable' });
    expect(create).toHaveBeenCalledTimes(1);
    expect(await f.provider.findCustomerByEmail(f.household.email!)).toHaveLength(1);
    expect((await f.read()).household.stripeCustomerId).toBeNull();
  });
  it('recovers a database failure after creation without duplicating the customer', async () => {
    const f = await fixture(); let calls = 0;
    const service = createCustomersService({ ...f.options, scope: (gymId, fn) => {
      if (++calls === 3) throw new Error('Connection lost before save');
      return db.forGym(gymId, fn);
    } });
    await expect(service.ensureCustomer(f.gymId, f.household.id)).rejects.toThrow('before save');
    const id = await createCustomersService(f.options).ensureCustomer(f.gymId, f.household.id);
    expect(await f.provider.findCustomerByEmail(f.household.email!)).toEqual([{ id, email: f.household.email, householdId: f.household.id }]);
    expect(actions(await f.read())).toEqual(['billing.customer.creation_reserved', 'billing.customer.creation_retried', 'billing.customer.linked']);
  });
  it('starts the reservation after a delayed provider resolver, not before it', async () => {
    const f = await fixture(), create = vi.spyOn(f.provider, 'createCustomer');
    f.paymentsFor.mockImplementation(async () => { f.clock.advance(25 * 60 * 60 * 1000); return f.provider; });
    await expect(f.service.ensureCustomer(f.gymId, f.household.id)).resolves.toMatch(/^cus_/);
    expect(create).toHaveBeenCalledTimes(1);
    expect((await f.read()).audits.find(a => a.action === 'billing.customer.creation_reserved')!.occurredAt).toEqual(f.clock.now());
  });
  it('still refuses an existing reservation that expires during provider resolution', async () => {
    const f = await fixture(), create = vi.spyOn(f.provider, 'createCustomer');
    f.provider.loseNextResponse('createCustomer');
    await expect(f.service.ensureCustomer(f.gymId, f.household.id)).rejects.toThrow();
    f.paymentsFor.mockImplementation(async () => { f.clock.advance(25 * 60 * 60 * 1000); return f.provider; });
    await expect(f.service.ensureCustomer(f.gymId, f.household.id)).rejects.toMatchObject({ code: 'unavailable', reason: 'creation_expired' });
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('recovers after provider configuration fails for more than a day without an abandoned reservation', async () => {
    const f = await fixture(), cause = new Error('Stripe configuration unavailable');
    f.paymentsFor.mockRejectedValueOnce(cause);
    await expect(f.service.ensureCustomer(f.gymId, f.household.id)).rejects.toMatchObject({ code: 'unavailable', reason: 'stripe_not_configured', cause });
    expect((await f.read()).audits).toHaveLength(0);
    f.clock.advance(25 * 60 * 60 * 1000);
    await expect(f.service.ensureCustomer(f.gymId, f.household.id)).resolves.toMatch(/^cus_/);
    expect((await f.read()).audits.filter(a => a.action === 'billing.customer.creation_reserved')).toHaveLength(1);
    expect(await f.provider.findCustomerByEmail(f.household.email!)).toHaveLength(1);
  });
  it.each([{ name: '' }, { name: '  \t ' }, { email: null }])('does not reserve missing details: %j', async changes => {
    const f = await fixture();
    await db.forGym(f.gymId, tx => tx.update(households).set(changes).where(eq(households.id, f.household.id)));
    await expect(f.service.ensureCustomer(f.gymId, f.household.id)).rejects.toMatchObject({ code: 'unavailable', reason: 'missing_details' });
    expect(f.paymentsFor).not.toHaveBeenCalled();
    expect((await f.read()).audits).toHaveLength(0);
  });
  it.each(['linked', 'invalid'] as const)('rechecks household details after provider resolution: %s', async change => {
    const f = await fixture(), create = vi.spyOn(f.provider, 'createCustomer');
    f.paymentsFor.mockImplementation(async () => {
      await db.forGym(f.gymId, tx => tx.update(households).set(change === 'linked' ? { stripeCustomerId: 'cus_imported' } : { name: ' ' }).where(eq(households.id, f.household.id)));
      return f.provider;
    });
    const result = f.service.ensureCustomer(f.gymId, f.household.id);
    if (change === 'linked') await expect(result).resolves.toBe('cus_imported');
    else await expect(result).rejects.toBeInstanceOf(CustomerUnavailable);
    expect(create).not.toHaveBeenCalled();
    expect((await f.read()).audits).toHaveLength(0);
  });
  it('retries a real in-flight fake conflict so both openers receive the same customer', async () => {
    const f = await fixture(), original = f.provider.createCustomer.bind(f.provider);
    let release!: () => void;
    f.provider.holdNextCustomerCreation(new Promise<void>(resolve => { release = resolve; }));
    const conflicts: unknown[] = [];
    vi.spyOn(f.provider, 'createCustomer').mockImplementation(async request => {
      try { return await original(request); }
      catch (error) { conflicts.push(error); release(); throw error; }
    });
    const ids = await Promise.all([f.service, createCustomersService(f.options)].map(service => service.ensureCustomer(f.gymId, f.household.id)));
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toBeInstanceOf(CustomerCreationInProgress);
    expect(ids[0]).toBe(ids[1]);
    expect(await f.provider.findCustomerByEmail(f.household.email!)).toHaveLength(1);
    expect(actions(await f.read())).toEqual(['billing.customer.creation_reserved', 'billing.customer.creation_retried', 'billing.customer.linked']);
  });
  it('bounds conflict retries to three short backoffs and never retries other provider errors', async () => {
    const f = await fixture(), conflict = new CustomerCreationInProgress();
    const create = vi.spyOn(f.provider, 'createCustomer').mockRejectedValue(conflict);
    const sleep = vi.fn(async (ms: number) => { f.clock.advance(ms); });
    const service = createCustomersService({ ...f.options, sleep });
    await expect(service.ensureCustomer(f.gymId, f.household.id)).rejects.toBe(conflict);
    expect(create).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls).toEqual([[100], [250], [500]]);
    const error = Object.assign(new Error('Invalid request'), { statusCode: 400, type: 'StripeInvalidRequestError' });
    create.mockClear().mockRejectedValue(error); sleep.mockClear();
    await expect(service.ensureCustomer(f.gymId, f.household.id)).rejects.toBe(error);
    expect(create).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(actions(await f.read())).toEqual(['billing.customer.creation_reserved', 'billing.customer.creation_retried']);
  });
  it('does not retry past the reservation boundary or after a slow conflict response', async () => {
    for (const nearExpiry of [true, false]) {
      const f = await fixture(); f.provider.loseNextResponse('createCustomer');
      await expect(f.service.ensureCustomer(f.gymId, f.household.id)).rejects.toThrow();
      if (nearExpiry) f.clock.advance(23 * 60 * 60 * 1000 - 50);
      const conflict = new CustomerCreationInProgress(), create = vi.spyOn(f.provider, 'createCustomer').mockImplementation(async () => {
        if (!nearExpiry) f.clock.advance(3000);
        throw conflict;
      });
      const sleep = vi.fn(async () => {}), service = createCustomersService({ ...f.options, sleep });
      if (nearExpiry) await expect(service.ensureCustomer(f.gymId, f.household.id)).rejects.toMatchObject({ reason: 'creation_expired' });
      else await expect(service.ensureCustomer(f.gymId, f.household.id)).rejects.toBe(conflict);
      expect(create).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    }
  });
  it.each(['name', 'email'] as const)('refuses changed %s after an uncertain call', async field => {
    const f = await fixture(), create = vi.spyOn(f.provider, 'createCustomer');
    f.provider.loseNextResponse('createCustomer');
    await expect(f.service.ensureCustomer(f.gymId, f.household.id)).rejects.toThrow();
    await db.forGym(f.gymId, tx => tx.update(households).set({ [field]: field === 'email' ? 'other@example.invalid' : 'Other Family' }).where(eq(households.id, f.household.id)));
    await expect(f.service.ensureCustomer(f.gymId, f.household.id)).rejects.toMatchObject({ code: 'unavailable' });
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('keeps an ID linked by an import while creation was in flight', async () => {
    const f = await fixture(), original = f.provider.createCustomer.bind(f.provider);
    vi.spyOn(f.provider, 'createCustomer').mockImplementation(async request => {
      const customer = await original(request);
      await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_imported' }).where(eq(households.id, f.household.id)));
      return customer;
    });
    expect(await f.service.ensureCustomer(f.gymId, f.household.id)).toBe('cus_imported');
    expect((await f.read()).household.stripeCustomerId).toBe('cus_imported');
  });
  it('does not create or link a customer through another gym', async () => {
    const f = await fixture(), gymB = uuidv7(); await factory('gyms', gymB);
    await expect(f.service.ensureCustomer(gymB, f.household.id)).rejects.toMatchObject({ code: 'not_found' });
    expect(f.paymentsFor).not.toHaveBeenCalled();
    expect((await f.read()).household.stripeCustomerId).toBeNull();
  });
  it('creates a new customer, under a new key, once the old customer ID was cleared, however old its reservation', async () => {
    const f = await fixture(), create = vi.spyOn(f.provider, 'createCustomer');
    const first = await f.service.ensureCustomer(f.gymId, f.household.id);
    f.clock.advance(48 * 60 * 60 * 1000);
    // A switch from test to live clears the ID and audits it; the day-old reservation was for the old customer.
    const unlink = await db.forGym(f.gymId, async tx => {
      await tx.update(households).set({ stripeCustomerId: null }).where(eq(households.id, f.household.id));
      const [audit] = await tx.insert(auditEvents).values({ gymId: f.gymId, actorKind: 'system', action: customerUnlinkedAction, targetType: 'household',
        targetId: f.household.id, before: { customerId: first }, after: { customerId: null }, occurredAt: f.clock.now() }).returning();
      await recordCustomerUnlinks(tx, f.gymId, [{ householdId: f.household.id, generationId: audit!.id }]);
      return audit!;
    });
    const second = await f.service.ensureCustomer(f.gymId, f.household.id);
    expect(second).not.toBe(first);
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ idempotencyKey: `household:${f.household.id}:customer:after:${unlink.id}` }));
    expect((await f.read()).audits.filter(a => a.action === 'billing.customer.creation_reserved')).toHaveLength(2);
    // The new reservation is the one that counts from now on: a later call reuses the linked customer.
    expect(await f.service.ensureCustomer(f.gymId, f.household.id)).toBe(second);
    expect(create).toHaveBeenCalledTimes(2);
  });
  it('replaces a stored customer the account can’t read, and tags a readable imported one', async () => {
    const f = await fixture();
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_unreadable' }).where(eq(households.id, f.household.id)));
    const missing = Object.assign(new Error('No such customer'), { code: 'resource_missing', statusCode: 404 });
    const adopt = vi.spyOn(f.provider, 'adoptCustomer').mockRejectedValueOnce(missing);
    const replaced = await f.service.readableCustomer(f.gymId, f.household.id, 'cus_unreadable', f.provider);
    expect(replaced).not.toBe('cus_unreadable');
    const saved = await f.read();
    expect(saved.household.stripeCustomerId).toBe(replaced);
    expect(saved.audits.find(a => a.action === customerUnlinkedAction)).toMatchObject({ targetId: f.household.id, before: { customerId: 'cus_unreadable' }, after: { customerId: null, reason: 'unreadable' } });
    // The service's own customer is read too (one read, nothing written, since it is tagged), and kept.
    adopt.mockClear();
    expect(await f.service.readableCustomer(f.gymId, f.household.id, replaced, f.provider)).toBe(replaced);
    expect(adopt).toHaveBeenCalledTimes(1);
    // Deleted in the Stripe dashboard: replaced before Checkout with a live key, rather than failing every Checkout at Stripe.
    adopt.mockRejectedValueOnce(new CustomerDeleted());
    const renewed = await f.service.readableCustomer(f.gymId, f.household.id, replaced, f.provider);
    expect(renewed).not.toBe(replaced);
    expect((await f.read()).household.stripeCustomerId).toBe(renewed);
    expect((await f.read()).audits.filter(a => a.action === customerUnlinkedAction).at(-1))
      .toMatchObject({ before: { customerId: replaced }, after: { customerId: null, reason: 'deleted' } });
    // A readable imported customer is adopted (tagged for the gym) and kept; any other failure is raised, never replaced.
    f.provider.seedCustomer({ id: 'cus_imported', email: 'payer@example.invalid' });
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_imported' }).where(eq(households.id, f.household.id)));
    expect(await f.service.readableCustomer(f.gymId, f.household.id, 'cus_imported', f.provider)).toBe('cus_imported');
    expect(adopt).toHaveBeenLastCalledWith('cus_imported');
    adopt.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { code: 'rate_limit', statusCode: 429 }));
    await expect(f.service.readableCustomer(f.gymId, f.household.id, 'cus_imported', f.provider)).rejects.toThrow('rate limited');
    expect((await f.read()).household.stripeCustomerId).toBe('cus_imported');
  });
  it('keeps a stored customer a test key can’t read, refusing the Checkout, since it may be a live one', async () => {
    const f = await fixture(), create = vi.spyOn(f.provider, 'createCustomer');
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_ImportedLive' }).where(eq(households.id, f.household.id)));
    f.provider.keyMode = 'test';
    vi.spyOn(f.provider, 'adoptCustomer').mockRejectedValueOnce(Object.assign(new Error('No such customer'), { code: 'resource_missing', statusCode: 404 }));
    await expect(f.service.readableCustomer(f.gymId, f.household.id, 'cus_ImportedLive', f.provider))
      .rejects.toMatchObject({ reason: 'customer_unreadable' });
    const saved = await f.read();
    expect(saved.household.stripeCustomerId).toBe('cus_ImportedLive');
    expect(saved.audits.filter(a => a.action === customerUnlinkedAction)).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });
  it('replaces a stored customer the provider reports deleted with a live key, and keeps it with a test key', async () => {
    const f = await fixture();
    f.provider.seedCustomer({ id: 'cus_deleted', email: 'payer@example.invalid', deleted: true });
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_deleted' }).where(eq(households.id, f.household.id)));
    f.provider.keyMode = 'test';
    await expect(f.service.readableCustomer(f.gymId, f.household.id, 'cus_deleted', f.provider)).rejects.toMatchObject({ reason: 'customer_unreadable' });
    expect((await f.read()).household.stripeCustomerId).toBe('cus_deleted');
    f.provider.keyMode = 'live';
    const replaced = await f.service.readableCustomer(f.gymId, f.household.id, 'cus_deleted', f.provider);
    expect(replaced).not.toBe('cus_deleted');
    const saved = await f.read();
    expect(saved.household.stripeCustomerId).toBe(replaced);
    expect(saved.audits.find(a => a.action === customerUnlinkedAction)).toMatchObject({ before: { customerId: 'cus_deleted' }, after: { customerId: null, reason: 'deleted' } });
  });
  it('never links a customer created in flight while a switch unlinked the household, and creates one in the new generation', async () => {
    const f = await fixture(), create = f.provider.createCustomer.bind(f.provider);
    let unlink: string | undefined;
    const spy = vi.spyOn(f.provider, 'createCustomer').mockImplementationOnce(async request => {
      const made = await create(request);
      // The switch commits while Stripe answers: it writes a new generation for the household.
      unlink = await db.forGym(f.gymId, async tx => {
        const [audit] = await tx.insert(auditEvents).values({ gymId: f.gymId, actorKind: 'system', action: customerUnlinkedAction,
          targetType: 'household', targetId: f.household.id, before: { customerId: null }, after: { customerId: null }, occurredAt: f.clock.now() }).returning();
        await recordCustomerUnlinks(tx, f.gymId, [{ householdId: f.household.id, generationId: audit!.id }]);
        return audit!.id;
      });
      return made;
    });
    const linked = await f.service.ensureCustomer(f.gymId, f.household.id);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ idempotencyKey: `household:${f.household.id}:customer:after:${unlink}` }));
    const saved = await f.read();
    expect(saved.household.stripeCustomerId).toBe(linked);
    expect(saved.audits.filter(a => a.action === 'billing.customer.linked')).toMatchObject([{ after: { customerId: linked } }]);
    expect(saved.audits.filter(a => a.action === 'billing.customer.creation_reserved').map(a => (a.after as { unlinked?: string }).unlinked))
      .toEqual(expect.arrayContaining([undefined, unlink]));
  });
  it('abandons a creation that a switch committed during without clearing (reserved after it looked), and creates one in the new generation', async () => {
    const f = await fixture(), create = f.provider.createCustomer.bind(f.provider);
    let first: string | undefined;
    const spy = vi.spyOn(f.provider, 'createCustomer').mockImplementationOnce(async request => {
      const made = await create(request);
      first = made.id;
      // The switch commits while Stripe answers; it never saw this household, so it wrote no unlink for it.
      await db.forGym(f.gymId, tx => writeStripeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: stripeTestClearedAction,
        targetType: 'gym', targetId: f.gymId, before: null, after: {}, occurredAt: f.clock.now() }));
      return made;
    });
    const linked = await f.service.ensureCustomer(f.gymId, f.household.id);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(linked).not.toBe(first);
    const saved = await f.read(), abandoned = saved.audits.find(a => a.action === customerUnlinkedAction);
    expect(abandoned).toMatchObject({ targetId: f.household.id, after: { customerId: null, reason: 'stripe_test_cleared' } });
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ idempotencyKey: `household:${f.household.id}:customer:after:${abandoned!.id}` }));
    expect(saved.household.stripeCustomerId).toBe(linked);
    expect(saved.audits.filter(a => a.action === 'billing.customer.linked')).toMatchObject([{ after: { customerId: linked } }]);
    // The abandoned customer was never linked; only the new generation's is.
    expect(saved.links).toMatchObject([{ customerId: linked, linkSource: 'created' }]);
  });
  it('records stripe_mode_changed when a mode-changing Payments save commits during creation without clearing test data', async () => {
    const f = await fixture(), create = f.provider.createCustomer.bind(f.provider);
    let first: string | undefined;
    const spy = vi.spyOn(f.provider, 'createCustomer').mockImplementationOnce(async request => {
      const made = await create(request);
      first = made.id;
      await db.forGym(f.gymId, tx => writeStripeAudit(tx, { gymId: f.gymId, actorKind: 'system',
        action: 'integrations.stripe_saved', targetType: 'gym', targetId: f.gymId,
        before: { mode: 'test', endpointId: 'we_old' },
        after: { mode: 'live', endpointId: 'we_new', endpointReused: false, testDataCleared: false },
        occurredAt: f.clock.now() }));
      return made;
    });
    const linked = await f.service.ensureCustomer(f.gymId, f.household.id);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(linked).not.toBe(first);
    const saved = await f.read(), abandoned = saved.audits.find(a => a.action === customerUnlinkedAction);
    expect(abandoned).toMatchObject({ targetId: f.household.id, after: { customerId: null, reason: 'stripe_mode_changed' } });
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ idempotencyKey: `household:${f.household.id}:customer:after:${abandoned!.id}` }));
    expect(saved.household.stripeCustomerId).toBe(linked);
  });
  it('records stripe_removed when the setup step skips a stored key during creation', async () => {
    const f = await fixture(), create = f.provider.createCustomer.bind(f.provider);
    let first: string | undefined;
    const spy = vi.spyOn(f.provider, 'createCustomer').mockImplementationOnce(async request => {
      const made = await create(request);
      first = made.id;
      // The audit the setup step's skip writes when it removes a stored key.
      await db.forGym(f.gymId, tx => writeStripeAudit(tx, { gymId: f.gymId, actorKind: 'system',
        action: 'setup.stripe_configured', targetType: 'gym', targetId: f.gymId, before: { mode: 'test' },
        after: { configured: false, mode: null, endpointId: null, endpointReused: false }, occurredAt: f.clock.now() }));
      return made;
    });
    const linked = await f.service.ensureCustomer(f.gymId, f.household.id);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(linked).not.toBe(first);
    const saved = await f.read(), abandoned = saved.audits.find(a => a.action === customerUnlinkedAction);
    expect(abandoned).toMatchObject({ targetId: f.household.id, after: { customerId: null, reason: 'stripe_removed' } });
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ idempotencyKey: `household:${f.household.id}:customer:after:${abandoned!.id}` }));
  });
  it('still records stripe_test_cleared when a clearing save commits both audits in one transaction', async () => {
    const f = await fixture(), create = f.provider.createCustomer.bind(f.provider);
    let first: string | undefined;
    const spy = vi.spyOn(f.provider, 'createCustomer').mockImplementationOnce(async request => {
      const made = await create(request);
      first = made.id;
      await db.forGym(f.gymId, async tx => {
        await writeStripeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: stripeTestClearedAction,
          targetType: 'gym', targetId: f.gymId, before: null, after: {}, occurredAt: f.clock.now() });
        await writeStripeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: 'integrations.stripe_saved',
          targetType: 'gym', targetId: f.gymId,
          before: { mode: 'test', endpointId: 'we_old' },
          after: { mode: 'live', endpointId: 'we_new', endpointReused: false, testDataCleared: true },
          occurredAt: f.clock.now() });
      });
      return made;
    });
    const linked = await f.service.ensureCustomer(f.gymId, f.household.id);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(linked).not.toBe(first);
    const saved = await f.read(), abandoned = saved.audits.find(a => a.action === customerUnlinkedAction);
    expect(abandoned).toMatchObject({ targetId: f.household.id, after: { customerId: null, reason: 'stripe_test_cleared' } });
  });
  it('waits for a switch that holds the gym row when the creation comes to link, then abandons it', async () => {
    const f = await fixture(), create = f.provider.createCustomer.bind(f.provider);
    const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
    let switching: Promise<void> | undefined, first: string | undefined;
    const spy = vi.spyOn(f.provider, 'createCustomer').mockImplementationOnce(async request => {
      const made = await create(request);
      first = made.id;
      // The switch's save locks the gym row first and writes its audit before it commits.
      switching = db.forGym(f.gymId, async tx => {
        // eslint-disable-next-line database/system-tables -- The holder's backend PID, for the lock-wait probe.
        const { pid } = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!;
        await tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, f.gymId)).for('update');
        await writeStripeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: stripeTestClearedAction,
          targetType: 'gym', targetId: f.gymId, before: null, after: {}, occurredAt: f.clock.now() });
        locked.resolve(pid); await release.promise;
      });
      await locked.promise;
      return made;
    });
    const ensuring = f.service.ensureCustomer(f.gymId, f.household.id);
    let finished = false;
    void ensuring.then(() => { finished = true; }, () => { finished = true; });
    try {
      const pid = await locked.promise;
      let sawWait = false;
      // From the system connection: the switch and the waiting link hold both of the gym pool's connections.
      for (let tries = 0; tries < 5_000 && !sawWait && !finished; tries++)
        // eslint-disable-next-line database/system-tables -- The lock-wait probe.
        sawWait = (await db.system.db.execute<{ n: number }>(
          sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`))[0]!.n > 0;
      expect(sawWait).toBe(true);
      expect(finished).toBe(false);
    } finally { release.resolve(); await switching; }
    const linked = await ensuring;
    expect(spy).toHaveBeenCalledTimes(2);
    expect(linked).not.toBe(first);
    const saved = await f.read();
    expect(saved.household.stripeCustomerId).toBe(linked);
    expect(saved.audits.filter(a => a.action === customerUnlinkedAction)).toMatchObject([{ after: { reason: 'stripe_test_cleared' } }]);
  });
  it('requires an email and rejects provider calls inside a transaction', async () => {
    const f = await fixture();
    await db.forGym(f.gymId, tx => tx.update(households).set({ email: null }).where(eq(households.id, f.household.id)));
    await expect(f.service.ensureCustomer(f.gymId, f.household.id)).rejects.toMatchObject({ code: 'unavailable' });
    expect(f.paymentsFor).not.toHaveBeenCalled();
    await runInTransaction(async () => {
      await expect(f.provider.createCustomer({ email: 'payer@example.invalid', name: 'Family', householdId: f.household.id, idempotencyKey: 'test' })).rejects.toThrow('transaction');
    });
  });
});

describe('the household customer creation row', () => {
  it('records each reservation, retry and unlink beside its audit, under the audit ID', async () => {
    const f = await fixture();
    const row = async () => (await db.forGym(f.gymId, tx => tx.select().from(stripeCustomerCreations)
      .where(eq(stripeCustomerCreations.householdId, f.household.id))))[0];
    // The newest audit of an action: each step below runs a minute after the last.
    const audit = async (action: string) => (await f.read()).audits.filter(a => a.action === action)
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime()).at(-1)!;
    expect(await row()).toBeUndefined();
    // A call that fails leaves the reservation as the household's first attempt.
    vi.spyOn(f.provider, 'createCustomer').mockRejectedValueOnce(new Error('Stripe is down'));
    await expect(f.service.ensureCustomer(f.gymId, f.household.id)).rejects.toThrow('Stripe is down');
    const reserved = await audit('billing.customer.creation_reserved');
    expect(await row()).toMatchObject({ gymId: f.gymId, generationId: null, reservationId: reserved.id,
      requestHash: (reserved.after as { requestHash: string }).requestHash, reservedAt: reserved.occurredAt, attemptId: reserved.id,
      attemptAt: reserved.occurredAt, lastReservedAt: reserved.occurredAt });
    // The replay is the new attempt; the reservation stays.
    f.clock.advance(60_000);
    const first = await f.service.ensureCustomer(f.gymId, f.household.id), retried = await audit('billing.customer.creation_retried');
    expect(await row()).toMatchObject({ reservationId: reserved.id, attemptId: retried.id, attemptAt: retried.occurredAt });
    // An unreadable customer is unlinked: its audit starts the next generation, whose reservation replaces the old one.
    f.clock.advance(60_000);
    vi.spyOn(f.provider, 'adoptCustomer').mockRejectedValueOnce(Object.assign(new Error('No such customer'), { code: 'resource_missing', statusCode: 404 }));
    expect(await f.service.readableCustomer(f.gymId, f.household.id, first, f.provider)).not.toBe(first);
    const unlinked = await audit(customerUnlinkedAction), renewed = await audit('billing.customer.creation_reserved');
    expect(renewed.after).toMatchObject({ unlinked: unlinked.id });
    expect(await row()).toMatchObject({ generationId: unlinked.id, reservationId: renewed.id, attemptId: renewed.id,
      releasedAttemptId: null, heldReservationId: null, lastReservedAt: renewed.occurredAt });
  });
});
