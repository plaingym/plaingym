// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../core/clock.js';
import { FakePayments } from '../infra/payments/index.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { createRestoreCheckLease } from '../areas/health/restore.billing-lease.js';
import { createChargeRunner } from '../areas/billing/runner/index.js';
import { createRunnerJobs } from '../areas/billing/runner/runner.jobs.js';
import { createInvoiceTransitions } from '../areas/billing/transitions/index.js';
import { stripeAuditFactory } from '../areas/billing/stripe-state.test-helper.js';
import { createGymSettingsAccessor } from '../areas/settings/settings.js';
import { createGoLiveService } from '../areas/settings/go-live.js';
import { createRestoredSubcommand } from './gyms-restored.js';

type Database = ReturnType<typeof useTestDatabase>;
// The install before it was lost, and the same install restored to `moment` twice: once started as it is, once after the command.
const lost = useTestDatabase(), started = useTestDatabase(), covered = useTestDatabase();
const moment = '2028-03-01T16:00:00.000Z';
const clock = new TestClock('2028-03-01T17:00:00Z');
/** Two gyms, each with a saved card and a membership due today, with the same IDs in every database. */
const gyms = [1, 2].map(n => ({ gymId: uuidv7(), householdId: uuidv7(), memberId: uuidv7(), planId: uuidv7(), membershipId: uuidv7(),
  customer: `cus_gym_${n}`, method: `pm_gym_${n}` }));
async function seed(database: Database) {
  const factory = createFactories(database);
  for (const gym of gyms) {
    const { gymId } = gym;
    await factory('gyms', gymId, { slug: gym.customer.replaceAll('_', '-'), currency: 'CAD', timezone: 'UTC', stripeConfig: 'stored-elsewhere',
      billingEnabled: true, memberEmailsEnabled: true, memberSmsEnabled: true, createdAt: new Date('2026-01-01T00:00:00Z') });
    await stripeAuditFactory(database.forGym)(gymId, { action: 'setup.stripe_configured', targetType: 'gym', targetId: gymId,
      after: { configured: true, mode: 'test' } });
    await factory('households', gymId, { id: gym.householdId, billingDay: 1, stripeCustomerId: gym.customer });
    await factory('members', gymId, { id: gym.memberId, householdId: gym.householdId });
    await factory('plans', gymId, { id: gym.planId });
    await factory('memberships', gymId, { id: gym.membershipId, householdId: gym.householdId, memberId: gym.memberId, planId: gym.planId,
      status: 'active', startsOn: '2028-01-01', nextDueOn: '2028-03-01' });
    await factory('paymentMethods', gymId, { householdId: gym.householdId, processorId: gym.method, isDefault: true });
  }
}
/** Stripe, which no database restore turns back. */
const stripe = new Map(gyms.map(gym => {
  const provider = new FakePayments(gym.gymId, clock);
  provider.keyMode = 'test';
  provider.seedCustomer({ id: gym.customer, email: 'payer@example.invalid' });
  return [gym.gymId, provider];
}));
/** The app's daily collection, restore check and Go live over one of the databases. */
function app(database: Database) {
  const scope = database.forGym, settings = createGymSettingsAccessor({ scope, clock }), jobs = new PostgresJobs({ database, clock });
  const runner = createChargeRunner({ scope, clock, settings, jobs, transitions: createInvoiceTransitions({ scope, clock }),
    payments: async gymId => stripe.get(gymId)! });
  const lease = createRestoreCheckLease(() => database.appUrl);
  for (const job of createRunnerJobs(() => runner, settings, lease, async () => [])) jobs.handle(job.id, job.handler);
  return { jobs, collect: (gymId: string) => runner.daily(gymId),
    goLive: createGoLiveService({ scope, clock, smtpConfigured: async () => true, restoreCheckLease: lease }) };
}

it('charges a member again after a restore to before their payment, and not once gyms restored has run', async () => {
  for (const database of [lost, started, covered]) await seed(database);
  const confirmed = new Map(gyms.map(({ gymId }) => [gymId, vi.spyOn(stripe.get(gymId)!, 'confirmCharge')]));
  // The first gym's member pays after the moment both databases are restored to.
  const [paid, unpaid] = gyms as [typeof gyms[number], typeof gyms[number]];
  await app(lost).collect(paid.gymId);
  expect(confirmed.get(paid.gymId)).toHaveBeenCalledTimes(1);
  const [paymentIntentId] = confirmed.get(paid.gymId)!.mock.calls[0]!;

  // With the command, neither gym charges, and the check names the payment the database has forgotten.
  const out = { stdout: vi.fn(), stderr: vi.fn() };
  const command = createRestoredSubcommand({ mode: 'multi', clock, databaseUrl: covered.appUrl, sessions: async () => 0 });
  expect(await command.run([moment, '--confirm'], out)).toBe(0);
  const restored = app(covered);
  for (const { gymId } of gyms) await restored.collect(gymId);
  expect(confirmed.get(paid.gymId)).toHaveBeenCalledTimes(1);
  expect(confirmed.get(unpaid.gymId)).not.toHaveBeenCalled();
  while (await restored.jobs.runNext()) { /* Each gym's check. */ }
  const report = async (gymId: string) => (await covered.forGym(gymId, tx => tx.select({ after: auditEvents.after }).from(auditEvents)
    .where(eq(auditEvents.action, 'billing.runner.restore_checked'))))[0]!.after as { unresolved: number; issues: { id: string }[] };
  expect((await report(paid.gymId)).issues.map(issue => issue.id)).toEqual([paymentIntentId]);
  expect(await report(unpaid.gymId)).toMatchObject({ unresolved: 0, snapshotAt: moment });
  const status = { stdout: vi.fn(), stderr: vi.fn() };
  expect(await command.run(['--status'], status)).toBe(3);
  expect(status.stdout.mock.calls.map(([line]) => JSON.parse(line as string) as unknown)).toEqual([
    expect.objectContaining({ gymId: paid.gymId, billingEnabled: false, check: 'needs_attention' }),
    expect.objectContaining({ gymId: unpaid.gymId, billingEnabled: false, check: 'clear' })]);

  // Go live keeps its rule: the gym with a payment to settle can't turn billing on, the other can and then charges once.
  const enable = async (gymId: string) => restored.goLive.update({ gymId, actor: { kind: 'system' } },
    { revision: (await restored.goLive.checklist(gymId)).revision, billingEnabled: true });
  await expect(enable(paid.gymId)).rejects.toMatchObject({ details: { billingEnabled: ['reconciliation_needed'] } });
  expect(await enable(unpaid.gymId)).toMatchObject({ billingEnabled: true });
  await restored.collect(unpaid.gymId);
  expect(confirmed.get(unpaid.gymId)).toHaveBeenCalledTimes(1);

  // Without it, the restored app charges the same member for the same period again.
  await app(started).collect(paid.gymId);
  expect(confirmed.get(paid.gymId)).toHaveBeenCalledTimes(2);
  const charges = await Promise.all(confirmed.get(paid.gymId)!.mock.results.map(result => result.value as Promise<{ status: string }>));
  expect(charges.map(charge => charge.status)).toEqual(['succeeded', 'succeeded']);
});
