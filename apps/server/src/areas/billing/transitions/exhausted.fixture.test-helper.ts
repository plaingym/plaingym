// SPDX-License-Identifier: AGPL-3.0-only
import { vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- Isolated test queue rows simulate retention and inspect atomic recovery writes.
import { jobs } from '@plaingym/db';
import { PostgresJobs } from '../../../infra/jobs/index.js';
import { createMembershipService } from '../memberships.js';
import { useRunnerFixture } from '../runner/runner.fixture.test-helper.js';
import { createTransitionEffects, effectJob } from './effects.js';
import { readEffectEvents, seedEffect, seedEffectEvent, type EffectEvent } from './effects.test-helper.js';
import type { TransitionEffect } from './store.js';

export function useExhaustedFixture() {
  const { db, factory, fixture: runner, invoice } = useRunnerFixture();
  async function fixture() {
    const f = await runner({ timezone: 'UTC' }), bill = await invoice(f), user = await factory('authUser', f.gymId);
    const queue = new PostgresJobs({ database: db, clock: f.clock });
    const notifications = { receipt: vi.fn(async () => {}), dunning: vi.fn(async () => {}), staffNotice: vi.fn(async () => {}) };
    const options = { ...f.serviceOptions, jobs: queue, recovery: queue, transitions: f.transitions,
      memberships: createMembershipService(f.serviceOptions), payments: async () => f.provider, notifications, retry: vi.fn(async () => {}) };
    const effects = createTransitionEffects(options);
    queue.handle(effectJob, (payload, context) => effects.run((payload as { effectId: string }).effectId, context));
    const context = { gymId: f.gymId, actor: { kind: 'user' as const, userId: user.id } };
    /** Records one event for an effect at the fixture's current time. */
    const event = (name: EffectEvent, id: string, after: unknown = {}) => seedEffectEvent(db.forGym, f.gymId, id, name,
      { at: f.clock.now(), after });
    const create = async (kind: TransitionEffect['kind'] = 'receipt', extra: Partial<TransitionEffect> = {}, exhausted = true) => {
      const id = uuidv7(), work = { invoiceId: bill.id, kind, ...extra };
      await seedEffect(db.forGym, f.gymId, work, { id, at: f.clock.now(), publishedAt: f.clock.now() });
      const queued = await queue.enqueue(effectJob, { effectId: id }, { gymId: f.gymId, timezone: 'UTC', idempotencyKey: id, maxAttempts: 1 });
      // Represent a retained job that has used up all its queue attempts, without spending twelve attempts in every route test.
      await db.forGym(f.gymId, tx => tx.update(jobs).set({ status: 'failed', attempts: 1, runAt: f.clock.now() }).where(eq(jobs.id, queued.jobId)));
      // The open exhaustion is the effect row's state; its budget's resets aren't needed to list or retry it.
      if (exhausted) await event('recovery_exhausted', id);
      return id;
    };
    const rows = () => db.forGym(f.gymId, tx => tx.select().from(jobs).where(eq(jobs.name, effectJob)));
    const removeJobs = () => db.forGym(f.gymId, tx => tx.delete(jobs));
    /** One effect's history of an event. */
    const events = (name: EffectEvent, id: string) => readEffectEvents(db.forGym, f.gymId, name, id);
    const drain = async () => { for (let n = 0; n < 20; n++) if (!await queue.runNext()) return; throw new Error('Queue did not drain'); };
    return { ...f, jobContext: f.context, bill, user, queue, options, effects, context, event, create, rows, removeJobs, events, drain };
  }
  return { db, factory, fixture };
}
