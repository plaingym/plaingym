// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- Each test owns this isolated database's queue rows.
import { jobs } from '@plaingym/db';
import { PostgresJobs } from '../../../infra/jobs/index.js';
import { createMembershipService } from '../memberships.js';
import { useRunnerFixture } from '../runner/runner.fixture.test-helper.js';
import { createTransitionEffects, effectJob } from './effects.js';
import { readEffects } from './effects.test-helper.js';
import { createInvoiceTransitions } from './index.js';

const { db, fixture: runnerFixture, invoice } = useRunnerFixture();
beforeEach(async () => { await db.forSystem(tx => tx.delete(jobs)); });

/** A gym with an open invoice, and a scope whose next transactions can be made to fail after their work, as a lost commit
 * acknowledgement or a failed commit would. */
async function fixture() {
  const f = await runnerFixture({ timezone: 'UTC', now: '2028-03-01T09:00:00Z' });
  const bill = await invoice(f), queue = new PostgresJobs({ database: db, clock: f.clock });
  let calls = 0, failAt = 0;
  const scope: typeof db.forGym = (gymId, work) => db.forGym(gymId, async tx => {
    const value = await work(tx);
    if (++calls === failAt) throw new Error('Commit lost');
    return value;
  });
  /** Makes the `n`th transaction from now fail after its work, rolling it back. */
  const failNth = (n: number) => { failAt = calls + n; };
  const options = { ...f.serviceOptions, scope, jobs: queue, recovery: queue, transitions: f.transitions,
    memberships: createMembershipService(f.serviceOptions), payments: async () => f.provider,
    notifications: { receipt: vi.fn(async () => {}), dunning: vi.fn(async () => {}), staffNotice: vi.fn(async () => {}) },
    retry: vi.fn(async () => {}) };
  /** The queued effect jobs, each with the effect its payload names. */
  const effectJobs = async () => (await db.forSystem(tx => tx.select({ id: jobs.id, payload: jobs.payload }).from(jobs)
    .where(eq(jobs.name, effectJob)).orderBy(asc(jobs.id))))
    .map(job => ({ id: job.id, key: (job.payload as { value: { effectId: string } }).value.effectId }));
  const pay = (transitions = createInvoiceTransitions({ scope, clock: f.clock })) => transitions.manualPayment(
    { gymId: f.gymId, actor: { kind: 'system' } }, { invoiceId: bill.id, paymentId: uuidv7(), amountCents: bill.amountCents,
      currency: bill.currency, method: 'cash', paidAt: f.clock.now().toISOString() });
  return { ...f, bill, queue, failNth, effects: createTransitionEffects(options), effectJobs, pay };
}

it('records a transition\'s follow-ups with it: a transition that rolls back leaves none', async () => {
  const f = await fixture();
  f.failNth(1);
  await expect(f.pay()).rejects.toThrow('Commit lost');
  expect((await f.read()).payments).toEqual([]);
  expect(await readEffects(db.forGym, f.gymId)).toEqual([]);

  expect((await f.pay()).outcome).toBe('applied');
  const recorded = await readEffects(db.forGym, f.gymId);
  expect(recorded.map(effect => effect.work.kind).sort()).toEqual(['activate_memberships', 'receipt']);
  expect(recorded).toMatchObject(recorded.map(() => ({ createdAt: f.clock.now(), publishedAt: null, completedAt: null })));
});

it('enqueues nothing new when a publish is repeated after its acknowledgement was lost', async () => {
  const f = await fixture();
  expect((await f.pay()).outcome).toBe('applied');
  const recorded = await readEffects(db.forGym, f.gymId);
  // The first publish lists the effects and enqueues the first one's job, then loses the transaction marking it published.
  f.failNth(2);
  await expect(f.effects.publish(f.gymId)).rejects.toThrow('Commit lost');
  const queued = await f.effectJobs();
  expect(queued.map(job => job.key)).toEqual([recorded[0]!.id]);
  expect((await readEffects(db.forGym, f.gymId)).map(effect => effect.publishedAt)).toEqual([null, null]);

  f.clock.advance(60_000);
  expect(await f.effects.publish(f.gymId)).toBe(2);
  const jobsAfter = await f.effectJobs();
  // The lost publish's job is the one job its effect has: the effect ID is the job's idempotency key.
  expect(jobsAfter.filter(job => job.key === recorded[0]!.id)).toEqual(queued);
  expect(jobsAfter.map(job => job.key).sort()).toEqual(recorded.map(effect => effect.id).sort());
  expect((await readEffects(db.forGym, f.gymId)).map(effect => effect.publishedAt)).toEqual([f.clock.now(), f.clock.now()]);
  expect(await f.effects.publish(f.gymId)).toBe(0);
  expect(await f.effectJobs()).toEqual(jobsAfter);
});
