// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { erasureCustomerRedactions, households, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createMembersService, removeErasedLoginsJob } from './members.js';
import { redactCustomerJob } from './members.routes.js';
import { endErasedCustomerLinks, guardRedaction, queueEarlierRedactions, redactEarlierBatch, redactedReadLimit } from './erasure-redaction.js';
import { createPaymentService } from '../billing/payments.js';
import { createPaymentJobs } from '../billing/payments.jobs.js';
import { detachJob, recordErasureDetach } from '../billing/payments.mutations.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { TestClock } from '../../core/clock.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-12-01T12:00:00Z');
const gymA = uuidv7(), gymB = uuidv7(), secret = new Uint8Array(32).fill(7);
const service = createMembersService({ scope: database.forGym, clock, pinSecret: async () => secret });
beforeAll(async () => { await factory('gyms', gymA); await factory('gyms', gymB); });

const pending = (gymId: string) => database.forGym(gymId, tx => tx.select().from(erasureCustomerRedactions));

it('keeps an erased customer until its redaction, then drops it once no redaction job for it waits, in its own gym only', async () => {
  const customerId = `cus_kept${uuidv7().replaceAll('-', '')}`, jobs = new FakeJobs(clock);
  const home = await factory('households', gymA, { stripeCustomerId: customerId }), person = await factory('members', gymA, { householdId: home.id });
  await service.eraseMember({ gymId: gymA, actor: { kind: 'system' } }, person.id, { revision: 1 }, { jobs, timezone: 'UTC' });
  const [erasure, ...others] = await pending(gymA);
  expect(others).toEqual([]);
  expect(erasure).toMatchObject({ householdId: home.id, stripeCustomerId: customerId, redactedAt: null, linkEndedAt: null });
  expect(jobs.jobs.map(job => job.options.idempotencyKey)).toContain(`redact:${erasure!.id}`);
  // Another gym sees none of it, and its sweep changes nothing of this gym's.
  expect(await pending(gymB)).toEqual([]);
  expect(await queueEarlierRedactions({ gymId: gymB, timezone: 'UTC', jobs: new FakeJobs(clock), clock, scope: database.forGym })).toBe(0);
  // The redaction succeeds; the erasure's own job still waits, so the customer ID stays for the sweep's job checks.
  await guardRedaction(async () => undefined, { clock, scope: database.forGym })(gymA, customerId);
  const redactedAt = clock.now();
  expect(await queueEarlierRedactions({ gymId: gymA, timezone: 'UTC', jobs, clock, scope: database.forGym })).toBe(0);
  expect(await pending(gymA)).toEqual([expect.objectContaining({ id: erasure!.id, stripeCustomerId: customerId, redactedAt })]);
  // Once that job has finished (it runs a minute after the erasure), the next sweep drops the customer ID and queues nothing.
  clock.advance(60_000);
  jobs.handle(redactCustomerJob, async () => undefined);
  expect(await jobs.runNext()).toBe(true);
  expect(await queueEarlierRedactions({ gymId: gymA, timezone: 'UTC', jobs, clock, scope: database.forGym })).toBe(0);
  expect(await pending(gymA)).toEqual([expect.objectContaining({ id: erasure!.id, stripeCustomerId: null, redactedAt })]);
  // A household linking the customer again and erased again is a new pending redaction.
  await database.forGym(gymA, tx => tx.update(households).set({ stripeCustomerId: customerId }).where(eq(households.id, home.id)));
  const again = await factory('members', gymA, { householdId: home.id });
  await service.eraseMember({ gymId: gymA, actor: { kind: 'system' } }, again.id, { revision: 1 }, { jobs, timezone: 'UTC' });
  const rows = await pending(gymA);
  expect(rows).toHaveLength(2);
  expect(rows.find(row => row.id !== erasure!.id)).toMatchObject({ stripeCustomerId: customerId, redactedAt: null, linkEndedAt: null });
  // The later erasure ended the first one's link.
  expect(rows.find(row => row.id === erasure!.id)!.linkEndedAt).toEqual(clock.now());
});

const sweep = (gymId: string, jobs: FakeJobs) => queueEarlierRedactions({ gymId, timezone: 'UTC', jobs, clock, scope: database.forGym });
const keptIds = async (gymId: string) => (await pending(gymId)).filter(row => row.stripeCustomerId !== null).map(row => row.id);
/** Redacted erasures that still keep their customer ID, oldest first, a second apart; each of a household of its own unless one is named. */
async function redacted(gymId: string, count: number, householdId?: string) {
  const start = Date.parse('2026-11-01T00:00:00Z');
  const rows = Array.from({ length: count }, (_, index) => ({ id: uuidv7(), gymId, householdId: householdId ?? uuidv7(),
    stripeCustomerId: `cus_${uuidv7().replaceAll('-', '')}`, redactedAt: clock.now(), createdAt: new Date(start + index * 1000) }));
  await database.forGym(gymId, tx => tx.insert(erasureCustomerRedactions).values(rows));
  return rows.map(row => row.id);
}
/** A household whose revoked card's detach waits in `jobs`, under the key every detach of the card takes. */
async function awaitingDetach(gymId: string, jobs: FakeJobs, values: { stripeCustomerId?: string } = {}) {
  const home = await factory('households', gymId, values);
  const card = await factory('paymentMethods', gymId, { householdId: home.id, processorId: `pm_${uuidv7().replaceAll('-', '')}`,
    isDefault: false, revokedAt: clock.now() });
  await jobs.enqueue(detachJob, { paymentMethodId: card.id }, { gymId, timezone: 'UTC', idempotencyKey: `detach:${card.id}`, maxAttempts: 12 });
  return { home, card };
}

it('keeps the customer ID while a card detach queued before the erasure still retries, so its next attempt detaches the card', async () => {
  const gymId = uuidv7(), customerId = `cus_csv${uuidv7().replaceAll('-', '')}`, jobs = new FakeJobs(clock);
  await factory('gyms', gymId);
  const { home, card } = await awaitingDetach(gymId, jobs, { stripeCustomerId: customerId });
  // A people CSV saved the card on a customer without this gym's tag: Stripe refuses the detach until it is adopted.
  let outage = true, tagged = false;
  const detached: string[] = [], adopted: string[] = [];
  const detach = createPaymentJobs({ scope: database.forGym, notifications: {} as never,
    detachCard: async (_gymId, processorId) => {
      if (outage) throw Object.assign(new Error('unavailable'), { statusCode: 503 });
      if (!tagged) throw new Error('The customer is not tagged for this gym');
      detached.push(processorId);
    },
    adoptCustomer: async (_gymId, id) => { adopted.push(id); tagged = true; return { adopted: true }; },
  }).find(job => job.id === detachJob)!;
  jobs.handle(detachJob, detach.handler);
  expect(await jobs.runNext()).toBe(true);
  const person = await factory('members', gymId, { householdId: home.id });
  await service.eraseMember({ gymId, actor: { kind: 'system' } }, person.id, { revision: 1 }, { jobs, timezone: 'UTC' });
  await guardRedaction(async () => undefined, { clock, scope: database.forGym })(gymId, customerId);
  jobs.handle(redactCustomerJob, async () => undefined);
  jobs.handle(removeErasedLoginsJob, async () => undefined);
  clock.advance(60_000);
  // The retry meets the outage again, and the erasure's own redaction job finishes.
  while (await jobs.runNext());
  expect(jobs.jobs.map(job => [job.name, job.status])).toEqual([[detachJob, 'queued'], [redactCustomerJob, 'completed'], [removeErasedLoginsJob, 'completed']]);
  await sweep(gymId, jobs);
  expect(await pending(gymId)).toEqual([expect.objectContaining({ stripeCustomerId: customerId })]);
  outage = false;
  clock.advance(60_000);
  expect(await jobs.runNext()).toBe(true);
  expect(adopted).toEqual([customerId]);
  expect(detached).toEqual([card.processorId]);
  expect(jobs.jobs[0]!.status).toBe('completed');
  await sweep(gymId, jobs);
  expect(await pending(gymId)).toEqual([expect.objectContaining({ stripeCustomerId: null })]);
});

it('keeps the customer ID after a card detach failed for good, so staff’s retry detaches the card, then drops it', async () => {
  const gymId = uuidv7(), customerId = `cus_csv${uuidv7().replaceAll('-', '')}`, jobs = new FakeJobs(clock);
  await factory('gyms', gymId);
  const user = await factory('authUser', gymId), context = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  const home = await factory('households', gymId, { stripeCustomerId: customerId }), person = await factory('members', gymId, { householdId: home.id });
  const card = await factory('paymentMethods', gymId, { householdId: home.id, processorId: `pm_${uuidv7().replaceAll('-', '')}`, isDefault: false });
  // A people CSV saved the card on a customer without this gym's tag, which can't be adopted at first.
  let adoptable = false, tagged = false;
  const detached: string[] = [], adopted: string[] = [];
  const detachCard = async (_gymId: string, processorId: string) => {
    if (!tagged) throw new Error('The customer is not tagged for this gym');
    detached.push(processorId);
  };
  const adoptCustomer = async (_gymId: string, id: string) => {
    if (!adoptable) throw new Error('refused');
    adopted.push(id); tagged = true;
    return { adopted: true };
  };
  jobs.handle(detachJob, createPaymentJobs({ scope: database.forGym, notifications: {} as never, detachCard, adoptCustomer })
    .find(job => job.id === detachJob)!.handler);
  jobs.handle(redactCustomerJob, async () => undefined);
  jobs.handle(removeErasedLoginsJob, async () => undefined);
  const payments = createPaymentService({ scope: database.forGym, clock, settings: createGymSettingsAccessor({ scope: database.forGym }),
    jobs, recovery: jobs, detachCard });
  // Staff remove the card, the household is erased and redacted, and the removal runs out of attempts.
  expect((await payments.revokeCard(context, home.id, card.id)).removal).toBe('pending');
  await service.eraseMember({ gymId, actor: { kind: 'system' } }, person.id, { revision: 1 }, { jobs, timezone: 'UTC' });
  await guardRedaction(async () => undefined, { clock, scope: database.forGym })(gymId, customerId);
  for (let hours = 0; hours < 1000 && jobs.jobs.some(job => job.status === 'queued'); hours++) {
    while (await jobs.runNext());
    clock.advance(60 * 60_000);
  }
  expect(jobs.jobs.map(job => [job.name, job.status])).toEqual([[detachJob, 'failed'], [redactCustomerJob, 'completed'], [removeErasedLoginsJob, 'completed']]);
  await sweep(gymId, jobs);
  expect(await pending(gymId)).toEqual([expect.objectContaining({ stripeCustomerId: customerId })]);

  adoptable = true;
  expect((await payments.revokeCard(context, home.id, card.id)).removal).toBe('pending');
  expect(await jobs.runNext()).toBe(true);
  expect(adopted).toEqual([customerId]);
  expect(detached).toEqual([card.processorId]);
  expect(jobs.jobs.map(job => job.status)).toEqual(['completed', 'completed', 'completed']);
  await sweep(gymId, jobs);
  expect(await pending(gymId)).toEqual([expect.objectContaining({ stripeCustomerId: null })]);
});

/** A redacted erasure whose household's card detach ran out of attempts in `jobs`. */
async function failedDetach() {
  const gymId = uuidv7(), jobs = new FakeJobs(clock);
  await factory('gyms', gymId);
  const { home, card } = await awaitingDetach(gymId, new FakeJobs(clock));
  const [id] = await redacted(gymId, 1, home.id);
  await jobs.enqueue(detachJob, { paymentMethodId: card.id }, { gymId, timezone: 'UTC', idempotencyKey: `detach:${card.id}`, maxAttempts: 1 });
  jobs.handle(detachJob, async () => { throw new Error('refused'); });
  expect(await jobs.runNext()).toBe(true);
  expect(jobs.jobs.map(job => job.status)).toEqual(['failed']);
  return { gymId, jobs, home, card, id: id! };
}

it('is held by a failed card detach only until the card is recorded as detached', async () => {
  const f = await failedDetach();
  await sweep(f.gymId, f.jobs);
  expect(await keptIds(f.gymId)).toEqual([f.id]);
  await recordErasureDetach(f.gymId, f.card, clock, database.forGym);
  await sweep(f.gymId, f.jobs);
  expect(await keptIds(f.gymId)).toEqual([]);
});

it('is held by a failed card detach staff retry while the check reads the queue', async () => {
  const f = await failedDetach(), key = `detach:${f.card.id}`, readFailed = f.jobs.failedJobs.bind(f.jobs);
  // The retry lands after the check asked for waiting jobs and before it asks for failed ones.
  let retried = false;
  f.jobs.failedJobs = async (...args) => {
    if (!retried && args[0] === detachJob) {
      const [job] = await readFailed(detachJob, [key], { gymId: f.gymId });
      retried = await f.jobs.retryFailed(job!.jobId, { gymId: f.gymId, runAt: clock.now() });
    }
    return readFailed(...args);
  };
  await sweep(f.gymId, f.jobs);
  expect(retried).toBe(true);
  expect(f.jobs.jobs.map(job => job.status)).toEqual(['queued']);
  expect(await keptIds(f.gymId)).toEqual([f.id]);
});

it('is not held by a card detach the queue no longer keeps, or by another gym’s jobs under the same key', async () => {
  const f = await failedDetach(), jobs = new FakeJobs(clock), key = { gymId: gymA, timezone: 'UTC', idempotencyKey: `detach:${f.card.id}` };
  await jobs.enqueue(detachJob, { paymentMethodId: f.card.id }, { ...key, maxAttempts: 1 });
  jobs.handle(detachJob, async () => { throw new Error('refused'); });
  expect(await jobs.runNext()).toBe(true);
  expect(jobs.jobs.map(job => job.status)).toEqual(['failed']);
  await sweep(f.gymId, jobs);
  expect(await keptIds(f.gymId)).toEqual([]);
});

it.each(['waiting', 'failed'])('is not held by a %s card detach once the household’s customer link moved on', async state => {
  const f = await failedDetach();
  if (state === 'waiting') {
    const [job] = await f.jobs.failedJobs(detachJob, [`detach:${f.card.id}`], { gymId: f.gymId });
    expect(await f.jobs.retryFailed(job!.jobId, { gymId: f.gymId, runAt: clock.now() })).toBe(true);
  }
  await sweep(f.gymId, f.jobs);
  expect(await keptIds(f.gymId)).toEqual([f.id]);
  await database.forGym(f.gymId, tx => endErasedCustomerLinks(tx, f.gymId, [f.home.id], clock.now()));
  await sweep(f.gymId, f.jobs);
  expect(await keptIds(f.gymId)).toEqual([]);
});

it('drops a newer erasure’s customer ID in the run that keeps a full page of older ones', async () => {
  const gymId = uuidv7(), jobs = new FakeJobs(clock);
  await factory('gyms', gymId);
  const { home } = await awaitingDetach(gymId, jobs);
  const held = await redacted(gymId, redactEarlierBatch, home.id);
  const newer = uuidv7();
  await database.forGym(gymId, tx => tx.insert(erasureCustomerRedactions).values({ id: newer, gymId, householdId: uuidv7(),
    stripeCustomerId: 'cus_newer', redactedAt: clock.now(), createdAt: clock.now() }));
  await sweep(gymId, jobs);
  expect((await keptIds(gymId)).sort()).toEqual([...held].sort());
});

it('reads at most 1,000 redacted erasures a run', async () => {
  const gymId = uuidv7();
  await factory('gyms', gymId);
  const ids = await redacted(gymId, redactedReadLimit + 1);
  await sweep(gymId, new FakeJobs(clock));
  expect(await keptIds(gymId)).toEqual([ids.at(-1)]);
  await sweep(gymId, new FakeJobs(clock));
  expect(await keptIds(gymId)).toEqual([]);
});

/** A full page of erasures, each waiting for its own redaction job, and what one run of the daily check costs. */
async function waitingPage(count: number) {
  const gymId = uuidv7(), jobs = new FakeJobs(clock);
  await factory('gyms', gymId);
  const ids = Array.from({ length: count }, () => uuidv7());
  await database.forGym(gymId, tx => tx.insert(erasureCustomerRedactions).values(ids.map(id => ({ id, gymId, householdId: uuidv7(),
    stripeCustomerId: `cus_${id.replaceAll('-', '')}` }))));
  for (const id of ids) await jobs.enqueue(redactCustomerJob, {}, { gymId, timezone: 'UTC', idempotencyKey: `redact:${id}` });
  const statements = new Set<PropertyKey>(['select', 'insert', 'update', 'delete', 'execute']);
  const cost = { transactions: 0, statements: 0, queueReads: 0 };
  const scope: typeof database.forGym = (gym, fn) => {
    cost.transactions++;
    return database.forGym(gym, tx => fn(new Proxy(tx, { get(target, name) {
      if (statements.has(name)) cost.statements++;
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) as unknown : value;
    } })));
  };
  for (const name of ['unfinishedJobs', 'existingJobs', 'failedJobs'] as const) {
    const read = jobs[name].bind(jobs) as (...args: unknown[]) => unknown;
    Object.assign(jobs, { [name]: (...args: unknown[]) => { cost.queueReads++; return read(...args); } });
  }
  expect(await queueEarlierRedactions({ gymId, timezone: 'UTC', jobs, clock, scope, batch: count })).toBe(0);
  expect(jobs.jobs).toHaveLength(count);
  return cost;
}

it('reads a full page of waiting erasures with as many statements as a page of one', async () => {
  const one = await waitingPage(1);
  expect(one.statements).toBeGreaterThan(0);
  expect(one.queueReads).toBeGreaterThan(0);
  expect(await waitingPage(redactEarlierBatch)).toEqual(one);
});

it('queues one of a customer’s erasures on the same page and leaves the other to that job', async () => {
  const gymId = uuidv7(), jobs = new FakeJobs(clock), ids = [uuidv7(), uuidv7()];
  await factory('gyms', gymId);
  await database.forGym(gymId, tx => tx.insert(erasureCustomerRedactions).values(ids.map((id, index) => ({ id, gymId, householdId: uuidv7(),
    stripeCustomerId: 'cus_shared', createdAt: new Date(clock.now().getTime() + index * 1000) }))));
  expect(await sweep(gymId, jobs)).toBe(1);
  expect(jobs.jobs.map(job => job.options.idempotencyKey)).toEqual([`redact-earlier:${ids[0]!}`]);
  expect(await sweep(gymId, jobs)).toBe(0);
});

it('still erases a household whose stored customer ID is not a Stripe one, keeping no pending redaction for it', async () => {
  const home = await factory('households', gymB, { stripeCustomerId: 'not-a-customer' }), person = await factory('members', gymB, { householdId: home.id });
  await service.eraseMember({ gymId: gymB, actor: { kind: 'system' } }, person.id, { revision: 1 }, { jobs: new FakeJobs(clock), timezone: 'UTC' });
  const [erased] = await database.forGym(gymB, tx => tx.select().from(households).where(eq(households.id, home.id)));
  expect(erased).toMatchObject({ name: 'Anonymized household', stripeCustomerId: null });
  expect(await pending(gymB)).toEqual([]);
});
