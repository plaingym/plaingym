// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { erasureCustomerRedactions, households, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createMembersService } from './members.js';
import { redactCustomerJob } from './members.routes.js';
import { guardRedaction, queueEarlierRedactions } from './erasure-redaction.js';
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

it('still erases a household whose stored customer ID is not a Stripe one, keeping no pending redaction for it', async () => {
  const home = await factory('households', gymB, { stripeCustomerId: 'not-a-customer' }), person = await factory('members', gymB, { householdId: home.id });
  await service.eraseMember({ gymId: gymB, actor: { kind: 'system' } }, person.id, { revision: 1 }, { jobs: new FakeJobs(clock), timezone: 'UTC' });
  const [erased] = await database.forGym(gymB, tx => tx.select().from(households).where(eq(households.id, home.id)));
  expect(erased).toMatchObject({ name: 'Anonymized household', stripeCustomerId: null });
  expect(await pending(gymB)).toEqual([]);
});
