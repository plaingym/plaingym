// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Run and end the erasure's own durable redaction job.
import { auditEvents, erasureCustomerRedactions, jobs as jobRows, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { RequestEnvironment } from '../../core/context.js';
import { TestClock } from '../../core/clock.js';
import { errorHandler } from '../../core/errors.js';
import { createServerRegistry } from '../../core/registry.js';
import { PostgresJobs } from '../../infra/jobs/index.js';
import { FakePayments } from '../../infra/payments/index.js';
import { authorize } from '../staff/auth.permissions.js';
import { createMembersService } from './members.js';
import { createErasureJobs, createMembersRoutes } from './members.routes.js';
import { customerRedactedAction, guardRedaction, queueEarlierRedactions, redactCustomerJob } from './erasure-redaction.js';

const database = useTestDatabase(), factory = createFactories(database), scope = database.forGym;
const day = 24 * 60 * 60_000;

/** A household's last member erased through the route, whose immediate attempt redacts the customer behind the runtime's guard. */
async function erasedThroughRoute() {
  const gymId = uuidv7(), clock = new TestClock('2026-11-14T12:00:00Z'), customerId = 'cus_' + uuidv7().replaceAll('-', '');
  await factory('gyms', gymId);
  const userId = (await factory('authUser', gymId)).id as string, jobs = new PostgresJobs({ database, clock });
  const home = await factory('households', gymId, { stripeCustomerId: customerId });
  const person = await factory('members', gymId, { householdId: home.id });
  const payments = new FakePayments(gymId, clock);
  payments.seedCustomer({ id: customerId, householdId: home.id, email: 'payer@example.invalid', name: 'Payer' });
  const redact = vi.fn((_gymId: string, id: string) => payments.redactCustomer(id));
  const redactCustomer = guardRedaction(redact, { clock, scope });
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => { c.set('context', { gym: { gymId, timezone: 'UTC', enabledModules: new Set() },
    principal: { kind: 'staff', gymId, userId, roles: ['owner'] }, clock, requestId: 'test' }); await next(); });
  app.onError(errorHandler);
  createServerRegistry({ routes: createMembersRoutes(createMembersService({ scope, clock }), undefined, { jobs, redactCustomer, clock, scope }) })
    .mount(app, authorize, new Set());
  expect((await app.request(`/api/members/${person.id}/anonymize`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: 1 }) })).status).toBe(200);
  const redactions = () => scope(gymId, tx => tx.select().from(jobRows).where(eq(jobRows.name, redactCustomerJob)));
  const [own, ...more] = await redactions();
  expect(more).toEqual([]);
  const end = (status: 'succeeded' | 'failed') => scope(gymId, tx => tx.update(jobRows).set({ status, attempts: 12 }).where(eq(jobRows.id, own!.id)));
  /** The erasure's own job, run as the worker does. */
  const runOwn = async () => {
    await createErasureJobs({ redactCustomer, jobs, scope }).find(job => job.id === redactCustomerJob)!
      .handler((own!.payload as { value: unknown }).value, { gymId, jobId: own!.id, timezone: 'UTC', attempt: 1, clock });
    await end('succeeded');
  };
  return { clock, customerId, payments, redact, redactions, end, runOwn,
    sweep: () => queueEarlierRedactions({ gymId, timezone: 'UTC', jobs, clock, scope }),
    stored: async () => (await scope(gymId, tx => tx.select().from(erasureCustomerRedactions)))[0]!,
    audits: () => scope(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, customerRedactedAction))) };
}

it('redacts again a minute after the immediate attempt, so a card saved in between keeps no details', async () => {
  const f = await erasedThroughRoute();
  expect(f.redact).toHaveBeenCalledTimes(1);
  expect(f.payments.customer(f.customerId)).toMatchObject({ name: 'Erased member', email: null });
  // The payer's card setup page was still open.
  f.payments.recordPaymentMethod({ id: 'pm_late', customerId: f.customerId, brand: 'visa', last4: '4242', expiresMonth: 12, expiresYear: 2030 });
  f.payments.setBillingDetails('pm_late', { name: 'Payer', email: 'payer@example.invalid' });
  // Still owed until the job has run, and the daily check queues nothing beside it.
  expect(await f.stored()).toMatchObject({ stripeCustomerId: f.customerId, redactedAt: null });
  expect(await f.audits()).toEqual([]);
  expect(await f.sweep()).toBe(0);
  f.clock.advance(60_000);
  await f.runOwn();
  expect(f.redact).toHaveBeenCalledTimes(2);
  expect(f.payments.billingDetails('pm_late')).toBeUndefined();
  expect(await f.stored()).toMatchObject({ redactedAt: f.clock.now() });
  expect(await f.audits()).toHaveLength(1);
  // Then nothing is owed: a replay of the job ends without a call, and no later check queues the erasure.
  await f.runOwn();
  expect(f.redact).toHaveBeenCalledTimes(2);
  f.clock.advance(8 * day);
  expect(await f.sweep()).toBe(0);
  expect(await f.redactions()).toHaveLength(1);
});

it('is queued again by the daily check when the job after the immediate attempt fails for good', async () => {
  const f = await erasedThroughRoute();
  await f.end('failed');
  f.clock.advance(day);
  expect(await f.sweep()).toBe(1);
  expect(await f.redactions()).toHaveLength(2);
});
