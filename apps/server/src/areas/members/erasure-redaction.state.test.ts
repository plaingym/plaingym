// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { erasureCustomerRedactions, households, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createMembersService } from './members.js';
import { redactCustomerJob } from './members.routes.js';
import { guardRedaction, queueEarlierRedactions, redactEarlierBatch, redactedReadLimit } from './erasure-redaction.js';
import { createPaymentJobs } from '../billing/payments.jobs.js';
import { detachJob } from '../billing/payments.mutations.js';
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
  clock.advance(60_000);
  // The retry meets the outage again, and the erasure's own redaction job finishes.
  while (await jobs.runNext());
  expect(jobs.jobs.map(job => [job.name, job.status])).toEqual([[detachJob, 'queued'], [redactCustomerJob, 'completed']]);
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

it('is not held by a card detach that failed for good, or by another gym’s job under the same key', async () => {
  const gymId = uuidv7(), jobs = new FakeJobs(clock);
  await factory('gyms', gymId);
  const { home, card } = await awaitingDetach(gymId, new FakeJobs(clock));
  await redacted(gymId, 1, home.id);
  // Another gym's job under the same key still waits; this gym's own runs out of attempts.
  await jobs.enqueue(detachJob, { paymentMethodId: card.id }, { gymId: gymA, timezone: 'UTC', idempotencyKey: `detach:${card.id}`,
    runAt: new Date(clock.now().getTime() + 60_000) });
  await jobs.enqueue(detachJob, { paymentMethodId: card.id }, { gymId, timezone: 'UTC', idempotencyKey: `detach:${card.id}`, maxAttempts: 1 });
  jobs.handle(detachJob, async () => { throw new Error('refused'); });
  expect(await jobs.runNext()).toBe(true);
  expect(jobs.jobs.map(job => job.status)).toEqual(['queued', 'failed']);
  await sweep(gymId, jobs);
  expect(await keptIds(gymId)).toEqual([]);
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

it('still erases a household whose stored customer ID is not a Stripe one, keeping no pending redaction for it', async () => {
  const home = await factory('households', gymB, { stripeCustomerId: 'not-a-customer' }), person = await factory('members', gymB, { householdId: home.id });
  await service.eraseMember({ gymId: gymB, actor: { kind: 'system' } }, person.id, { revision: 1 }, { jobs: new FakeJobs(clock), timezone: 'UTC' });
  const [erased] = await database.forGym(gymB, tx => tx.select().from(households).where(eq(households.id, home.id)));
  expect(erased).toMatchObject({ name: 'Anonymized household', stripeCustomerId: null });
  expect(await pending(gymB)).toEqual([]);
});
