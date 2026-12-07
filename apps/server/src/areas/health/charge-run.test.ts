// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Switches the billing flag as the pauses outside the go-live switch do.
import { gyms, invoices, uuidv7, writeAudit } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createApp } from '../../core/app.js';
import { TestClock } from '../../core/clock.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakePayments } from '../../infra/payments/index.js';
import { createChargeRunner } from '../billing/runner/index.js';
import { reportChargeFailures } from '../billing/runner/failures.js';
import { createRunnerJobs } from '../billing/runner/runner.jobs.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { createGoLiveService } from '../settings/go-live.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { authorize } from '../staff/auth.permissions.js';
import { createHealthService } from './status.js';
import { createStatusRoutes } from './status.routes.js';
import { createChargeRunHealthProvider, monitorChargeRunner } from './charge-run.js';
import { setLogSink } from '../../core/log.js';

const db = useTestDatabase(), factory = createFactories(db);
const pending = "The first daily charge run hasn't happened yet.", overdue = 'The daily charge run is overdue: none has been recorded.';
const nextPending = "The next daily charge run hasn't happened yet.";
async function fixture(enabled = true, createdAt = new Date('2026-01-01T00:00:00Z'), timezone = 'UTC') {
  const gymId = uuidv7(); await factory('gyms', gymId, { billingEnabled: enabled, createdAt, timezone });
  const clock = new TestClock('2026-10-26T12:00:00Z');
  const settings = createGymSettingsAccessor({ scope: db.forGym, clock });
  const options = { scope: db.forGym, clock, settings, jobs: new FakeJobs(clock) };
  const runner = createChargeRunner({ ...options, transitions: createInvoiceTransitions(options), payments: async () => new FakePayments(gymId, clock) });
  const provider = createChargeRunHealthProvider(options);
  const read = () => provider.read({ gymId, roles: ['owner'], clock });
  return { gymId, clock, options, runner, provider, read };
}
describe('durable daily charge-run health', () => {
  /** Saves the switches through the real go-live service, which writes the audit the tile reads. */
  async function switches(f: Awaited<ReturnType<typeof fixture>>, changes: { billingEnabled?: boolean; memberEmailsEnabled?: boolean }) {
    const service = createGoLiveService({ scope: db.forGym, clock: f.clock, smtpConfigured: async () => true });
    const { revision } = await service.checklist(f.gymId);
    await service.update({ gymId: f.gymId, actor: { kind: 'system' } }, { revision, ...changes });
  }
  it.each([[1, 'healthy', pending], [25, 'healthy', pending], [26, 'warning', overdue], [27, 'warning', overdue]] as const)(
    'reads billing on for %i hours with no run as %s', async (hours, status, message) => {
      // The gym is much older than its billing, which was turned on today.
      const f = await fixture(false), other = await fixture();
      await switches(f, { billingEnabled: true });
      f.clock.advance(hours * 3_600_000);
      expect(await f.read()).toMatchObject({ status, message, details: { result: 'never_run' } });
      // Another gym's switch says nothing about this one.
      expect(await other.read()).toMatchObject({ status: 'warning', message: overdue });
    });
  it.each([[1, 'healthy', pending], [27, 'warning', overdue]] as const)(
    'counts from the gym\'s creation, %i hours ago, when no switch was recorded', async (hours, status, message) => {
      const f = await fixture(true, new Date(Date.parse('2026-10-26T12:00:00Z') - hours * 3_600_000));
      expect(await f.read()).toMatchObject({ status, message, details: { result: 'never_run' } });
    });
  it('counts from the latest time billing was turned on, not from other switch saves', async () => {
    const f = await fixture(false);
    await switches(f, { billingEnabled: true });
    f.clock.advance(27 * 3_600_000);
    await switches(f, { memberEmailsEnabled: true });
    expect(await f.read()).toMatchObject({ status: 'warning', message: overdue });
    await switches(f, { billingEnabled: false });
    expect(await f.read()).toMatchObject({ status: 'not_configured' });
    await switches(f, { billingEnabled: true });
    expect(await f.read()).toMatchObject({ status: 'healthy', message: pending });
  });
  const stalled = 'The daily charge run is overdue or has stopped reporting.';
  const succeed = { generatedPeriods: 0, attempted: 0, errors: [], stopped: false };
  /** A gym whose billing is turned on, records one run, then is off for three days and turned on again. */
  async function resumed(run: 'succeeded' | 'failed') {
    const f = await fixture(false);
    await switches(f, { billingEnabled: true });
    f.clock.advance(3_600_000);
    await monitorChargeRunner({ ...f.runner, async daily() { if (run === 'failed') throw new Error('stopped'); return succeed; } }, f.options)
      .daily(f.gymId).catch(() => undefined);
    await switches(f, { billingEnabled: false });
    f.clock.advance(72 * 3_600_000);
    await switches(f, { billingEnabled: true });
    return f;
  }
  it.each(['succeeded', 'failed'] as const)('gives the next run 26 hours after billing is turned on again, whatever the %s run before the pause', async (run) => {
    const f = await resumed(run);
    // The gym has run before, so it is the next run that is waited for, not the first.
    expect(await f.read()).toMatchObject({ status: 'healthy', message: nextPending, details: { result: run } });
    f.clock.advance(25 * 3_600_000);
    expect(await f.read()).toMatchObject({ status: 'healthy', message: nextPending });
    f.clock.advance(3_600_000);
    expect(await f.read()).toMatchObject({ status: 'warning', message: stalled, details: { result: run } });
  });
  /** A Tokyo gym (09:00 there is 00:00 UTC) that records one run at 13:00 UTC, with billing on. */
  async function tokyo(run: 'succeeded' | 'failed') {
    const f = await fixture(false, undefined, 'Asia/Tokyo');
    await switches(f, { billingEnabled: true });
    f.clock.advance(3_600_000);
    await monitorChargeRunner({ ...f.runner, async daily() { if (run === 'failed') throw new Error('stopped'); return succeed; } }, f.options)
      .daily(f.gymId).catch(() => undefined);
    return f;
  }
  async function pause(f: Awaited<ReturnType<typeof fixture>>, hours: number) {
    await switches(f, { billingEnabled: false });
    f.clock.advance(hours * 3_600_000);
    await switches(f, { billingEnabled: true });
  }
  it('keeps a failed run after a pause in which no daily run was due', async () => {
    const f = await tokyo('failed');
    await pause(f, 10);
    expect(await f.read()).toMatchObject({ status: 'error', details: { result: 'failed' } });
  });
  it('gives the next run its time after a short pause that skipped a daily run', async () => {
    const f = await tokyo('failed');
    // 13:00 to 01:00 UTC covers 09:00 in the gym.
    await pause(f, 12);
    expect(await f.read()).toMatchObject({ status: 'healthy', message: nextPending, details: { result: 'failed' } });
    // A later pause that skips nothing doesn't bring the old failure back.
    f.clock.advance(3_600_000);
    await pause(f, 1);
    expect(await f.read()).toMatchObject({ status: 'healthy', message: nextPending });
  });
  it('keeps the overdue warning after a skipped run through a later pause that skipped none', async () => {
    const f = await tokyo('failed');
    await pause(f, 12);
    f.clock.advance(30 * 3_600_000);
    expect(await f.read()).toMatchObject({ status: 'warning', message: stalled });
    await pause(f, 1);
    expect(await f.read()).toMatchObject({ status: 'warning', message: stalled });
  });
  it('keeps an overdue run after a pause in which no daily run was due', async () => {
    const f = await tokyo('succeeded');
    f.clock.advance(48 * 3_600_000);
    await pause(f, 1);
    expect(await f.read()).toMatchObject({ status: 'warning', message: stalled, details: { result: 'succeeded' } });
  });
  it.each([
    ['settings.go_live.billing_paused_for_stripe', 'error', undefined],
    // A restored database can't say which runs happened since its snapshot.
    ['restore.completed', 'healthy', nextPending],
  ] as const)('reads a short pause recorded as %s', async (action, status, message) => {
    const f = await tokyo('failed');
    const record = (name: string, billingEnabled: boolean) => db.forGym(f.gymId, async tx => {
      await tx.update(gyms).set({ billingEnabled }).where(eq(gyms.id, f.gymId));
      await writeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: name, targetType: 'gym', targetId: f.gymId,
        ...(name === 'restore.completed' ? {} : { before: { billingEnabled: !billingEnabled } }), after: { billingEnabled }, occurredAt: f.clock.now() });
    });
    f.clock.advance(3_600_000);
    await record(action, false);
    f.clock.advance(3_600_000);
    await record('settings.go_live.updated', true);
    expect(await f.read()).toMatchObject({ status, ...(message ? { message } : {}), details: { result: 'failed' } });
  });
  it('reports a run that fails after billing is turned on again, and then its age', async () => {
    const f = await resumed('succeeded');
    f.clock.advance(3_600_000);
    await monitorChargeRunner({ ...f.runner, async daily() { throw new Error('stopped'); } }, f.options).daily(f.gymId).catch(() => undefined);
    expect(await f.read()).toMatchObject({ status: 'error', details: { result: 'failed' } });
    f.clock.advance(27 * 3_600_000);
    expect(await f.read()).toMatchObject({ status: 'error', details: { result: 'failed' } });
  });
  it('reports a run still going when billing is turned on again if it then fails', async () => {
    const f = await fixture(false);
    await switches(f, { billingEnabled: true });
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const running = monitorChargeRunner({ ...f.runner, async daily() { await wait; throw new Error('stopped'); } }, f.options).daily(f.gymId);
    await expect.poll(async () => (await f.read()).details).toMatchObject({ result: 'running' });
    await switches(f, { billingEnabled: false });
    f.clock.advance(1000);
    await switches(f, { billingEnabled: true });
    f.clock.advance(1000);
    release(); await expect(running).rejects.toThrow('stopped');
    expect(await f.read()).toMatchObject({ status: 'error', details: { result: 'failed' } });
  });
  it('shows open charge failures as an error after billing is turned on again', async () => {
    const f = await resumed('failed'), home = await factory('households', f.gymId);
    const invoice = await factory('invoices', f.gymId, { householdId: home.id, status: 'open', number: 7 });
    await db.forGym(f.gymId, tx => reportChargeFailures(tx, { gymId: f.gymId, actor: { kind: 'system' } },
      f.clock, uuidv7(), '2026-10-26', [{ invoiceId: invoice.id, cause: 'unexpected' }]));
    expect(await f.read()).toMatchObject({ status: 'error', message: expect.stringContaining('#7'), details: { result: 'failed' } });
  });
  it('shows open charge failures as an error during the first day', async () => {
    const f = await fixture(true, new Date('2026-10-26T11:00:00Z')), home = await factory('households', f.gymId);
    const invoice = await factory('invoices', f.gymId, { householdId: home.id, status: 'open', number: 7 });
    await db.forGym(f.gymId, tx => reportChargeFailures(tx, { gymId: f.gymId, actor: { kind: 'system' } },
      f.clock, uuidv7(), '2026-10-26', [{ invoiceId: invoice.id, cause: 'unexpected' }]));
    expect(await f.read()).toMatchObject({ status: 'error', details: { result: 'never_run' } });
  });
  it('preserves the runner error and logs a failed failure-record write', async () => {
    const f = await fixture(), runnerError = new Error('original processor failure'), auditError = new Error('private database failure');
    let records = 0;
    const scope: typeof db.forGym = (gymId, fn) => {
      if (++records === 2) return Promise.reject(auditError);
      return db.forGym(gymId, fn);
    };
    const logs: string[] = [], previous = setLogSink(line => logs.push(line));
    try {
      const runner = monitorChargeRunner({ ...f.runner, async daily() { throw runnerError; } }, { ...f.options, scope });
      await expect(runner.daily(f.gymId)).rejects.toBe(runnerError);
      expect(records).toBe(2);
      expect(logs.map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({
        event: 'billing.runner.failure_record_failed', gymId: f.gymId, error: expect.objectContaining({ name: 'Error' }),
      }));
      expect(logs.join()).not.toContain(auditError.message);
      expect(await f.read()).toMatchObject({ details: { result: 'running' } });
    } finally { setLogSink(previous); }
  });
  it('runs the actual scheduled runner, records completion, survives reconstruction, and isolates gyms', async () => {
    const a = await fixture(), b = await fixture();
    expect(await a.read()).toMatchObject({ status: 'warning', details: { result: 'never_run' } });
    const monitored = monitorChargeRunner(a.runner, a.options);
    await createRunnerJobs(() => monitored, a.options.settings).find(job => job.id === 'billing.runner.daily')!.handler({},
      { gymId: a.gymId, jobId: uuidv7(), timezone: 'UTC', attempt: 1, clock: a.clock });
    expect(await createChargeRunHealthProvider(a.options).read({ gymId: a.gymId, roles: ['owner'], clock: a.clock }))
      .toMatchObject({ status: 'healthy', details: { result: 'succeeded', invoicesProcessed: 0, failures: 0 } });
    expect(await b.read()).toMatchObject({ details: { result: 'never_run' } });
    a.clock.advance(27 * 3_600_000);
    expect(await a.read()).toHaveProperty('status', 'warning');
  });
  it('reports running and stalled work, and redacts thrown errors', async () => {
    const f = await fixture();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const runner = monitorChargeRunner({ ...f.runner, async daily() { await wait; throw new Error('private processor error'); } }, f.options);
    const running = runner.daily(f.gymId);
    // The persisted start is observable before the underlying work completes.
    await expect.poll(async () => (await f.read()).details).toMatchObject({ result: 'running' });
    f.clock.advance(3 * 3_600_000);
    expect(await f.read()).toMatchObject({ status: 'warning', message: 'The daily charge run is overdue or has stopped reporting.' });
    release(); await expect(running).rejects.toThrow('private processor error');
    expect(await f.read()).toMatchObject({ status: 'error', details: { result: 'failed', failures: 1 } });
    expect(JSON.stringify(await f.read())).not.toContain('private processor');
  });
  it('records partial collection errors and respects paused billing', async () => {
    const f = await fixture(), paused = await fixture(false);
    await monitorChargeRunner({ ...f.runner, async daily() { return { generatedPeriods: 3, attempted: 2, errors: [{ invoiceId: uuidv7(), cause: 'unexpected' as const, message: 'private' }], stopped: false }; } }, f.options).daily(f.gymId);
    expect(await f.read()).toMatchObject({ status: 'error', details: { invoicesProcessed: 2, failures: 1 } });
    await monitorChargeRunner(paused.runner, paused.options).daily(paused.gymId);
    expect(await paused.read()).toMatchObject({ status: 'not_configured', details: { result: 'never_run' } });
  });
  it('words a charge failure report with and without invoice numbers', async () => {
    const f = await fixture(), home = await factory('households', f.gymId);
    const invoice = (status: string, number?: number) => factory('invoices', f.gymId, { householdId: home.id, status, ...(number ? { number } : {}) });
    const report = (ids: readonly string[]) => db.forGym(f.gymId, tx => reportChargeFailures(tx, { gymId: f.gymId, actor: { kind: 'system' } },
      f.clock, uuidv7(), '2026-10-26', ids.map(invoiceId => ({ invoiceId, cause: 'unexpected' as const }))));
    // A report keeps the numbers its invoices had when it was written: none, for invoices numbered afterwards.
    const unnumbered = [await invoice('draft'), await invoice('draft')];
    await report(unnumbered.map(row => row.id));
    await db.forGym(f.gymId, tx => Promise.all(unnumbered.map((row, index) =>
      tx.update(invoices).set({ status: 'open', number: 10 + index }).where(eq(invoices.id, row.id)))));
    expect(await f.read()).toMatchObject({ status: 'error',
      message: 'Invoices with failed charges in a stopped charge run: 2. They stay listed until each invoice is collected or closed, or staff dismiss them.' });
    await report([(await invoice('open', 41)).id]);
    expect(await f.read()).toMatchObject({ status: 'error',
      message: 'Invoices with failed charges in a stopped charge run: 3 (#41). They stay listed until each invoice is collected or closed, or staff dismiss them.' });
  });

  it('does not let an older concurrent run completion hide the newer run', async () => {
    const f = await fixture();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const slow = monitorChargeRunner({ ...f.runner, async daily() { await wait; return { generatedPeriods: 0, attempted: 0, errors: [], stopped: false }; } }, f.options);
    const older = slow.daily(f.gymId);
    await expect.poll(async () => (await f.read()).details).toMatchObject({ result: 'running' });
    f.clock.advance(1000);
    await monitorChargeRunner({ ...f.runner, async daily() { throw new Error('newer run failed'); } }, f.options).daily(f.gymId).catch(() => undefined);
    release(); await older;
    expect(await f.read()).toMatchObject({ status: 'error', details: { result: 'failed' } });
  });
  it('serves the provider through the real health route with allow/deny permissions', async () => {
    const f = await fixture(), user = await factory('authUser', f.gymId);
    await monitorChargeRunner(f.runner, f.options).daily(f.gymId);
    const service = createHealthService([f.provider]);
    for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const) {
      const app = createApp({ clock: f.clock, authorize, skipSetup: true,
        resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
        session: async (c, next) => { c.set('context', { ...c.get('context'), principal: { kind: 'staff', gymId: f.gymId, userId: user.id, roles: [role] } }); await next(); },
        contributions: { routes: createStatusRoutes(() => service) },
      });
      const response = await app.request('/api/health');
      expect(response.status).toBe(['owner', 'admin'].includes(role) ? 200 : 403);
      if (response.status === 200) expect(await response.json()).toMatchObject({ data: { tiles: expect.arrayContaining([
        expect.objectContaining({ id: 'last_charge_run', status: 'healthy' }),
      ]) } });
    }
  });
});
