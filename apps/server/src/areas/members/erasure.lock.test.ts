// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- Reads backend PIDs to see the erasure wait for the catch-up's lock.
import { and, eq, sql } from 'drizzle-orm';
import { auditEvents, invoices, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { CatchupAuditRow } from '../../core/audit-catchup.js';
import { TestClock } from '../../core/clock.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { paymentIntentsCatchup } from '../billing/transitions/intents.catchup.js';
import { createMembersService } from './members.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-12-01T12:00:00Z');
/** Without plain index scans PostgreSQL reads a table's rows in their stored order, as it may choose to at any size. */
const storedOrder: typeof database.forGym = (gymId, fn) => database.forGym(gymId, async tx => {
  // eslint-disable-next-line database/system-tables -- A planner setting for this transaction only.
  await tx.execute(sql`set local enable_indexscan = off`);
  return fn(tx);
});
const service = createMembersService({ scope: storedOrder, clock, pinSecret: async () => new Uint8Array(32).fill(7) });

it('locks a household’s invoices in the catch-up’s order, so neither is aborted as a deadlock', async () => {
  const gymId = uuidv7();
  await factory('gyms', gymId);
  const home = await factory('households', gymId), person = await factory('members', gymId, { householdId: home.id });
  // Stored in the reverse of their ID order, so an update that sets no order reaches the higher ID first.
  const [low, high] = [uuidv7(), uuidv7()].sort() as [string, string];
  await factory('invoices', gymId, { id: high, householdId: home.id, status: 'open', number: 2 });
  await factory('invoices', gymId, { id: low, householdId: home.id, status: 'past_due', number: 1 });
  const page: CatchupAuditRow[] = [low, high].map(invoiceId => ({ id: uuidv7(), action: 'billing.invoice.processing', targetType: 'invoice',
    targetId: invoiceId, before: null, after: null, occurredAt: clock.now() }));

  // The step is between its two invoice locks when the erasure arrives.
  const locked = Promise.withResolvers<number>(), goOn = Promise.withResolvers<void>();
  const step = database.forGym(gymId, async tx => {
    // eslint-disable-next-line database/system-tables -- The step's backend PID, for the lock-wait probe.
    const { pid } = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!;
    await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, low)).for('update');
    locked.resolve(pid);
    await goOn.promise;
    await paymentIntentsCatchup.apply(tx, gymId, page);
  });
  const pid = await locked.promise;
  const erasing = service.eraseMember({ gymId, actor: { kind: 'system' } }, person.id, { revision: 1 }, { jobs: new FakeJobs(clock), timezone: 'UTC' });
  const settled = Promise.allSettled([step, erasing]);
  try {
    await expect.poll(async () => {
      // eslint-disable-next-line database/system-tables -- The lock-wait probe.
      const [waiting] = await database.system.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`);
      return waiting!.n;
    }, { timeout: 5000, interval: 10 }).toBeGreaterThan(0);
  } finally { goOn.resolve(); }
  expect((await settled).map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);

  const after = await database.forGym(gymId, async tx => ({
    invoices: await tx.select({ id: invoices.id, needsReview: invoices.needsReview }).from(invoices).orderBy(invoices.id),
    held: await tx.select({ id: auditEvents.targetId }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, 'billing.invoice.held'))),
  }));
  expect(after.invoices).toEqual([{ id: low, needsReview: true }, { id: high, needsReview: true }]);
  expect(after.held.map(audit => audit.id).sort()).toEqual([low, high]);
});
