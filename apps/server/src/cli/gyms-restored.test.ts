// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The command's own database test reads the queued checks and their gyms.
import { auditEvents, gymRestores, gyms, jobs, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- Changes the schema as maintenance, and opens an app session as another process does.
import { openConnection } from '@plaingym/db/client';
import { AppError } from '@plaingym/shared';
import { TestClock } from '../core/clock.js';
import { runCommandLine } from '../core/runtime.js';
import { createGymJobPolicy } from '../core/tenancy-jobs.js';
import { encryptSecret } from '../core/secrets.js';
import { FakePayments } from '../infra/payments/index.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { createPaymentsResolver } from '../areas/setup/stripe-step.js';
import { createRestoreCheckLease } from '../areas/health/restore.billing-lease.js';
import { gymRestoreRecordId } from '../areas/health/restore.gyms.js';
import { createChargeRunner } from '../areas/billing/runner/index.js';
import { createRunnerJobs } from '../areas/billing/runner/runner.jobs.js';
import { createInvoiceTransitions } from '../areas/billing/transitions/index.js';
import { stripeAuditFactory } from '../areas/billing/stripe-state.test-helper.js';
import { createGymSettingsAccessor } from '../areas/settings/settings.js';
import { createGoLiveService } from '../areas/settings/go-live.js';
import { createGymStatusService } from '../areas/operator/status.js';
import { createRestoredSubcommand } from './gyms-restored.js';
import type * as BillingLease from '../areas/health/restore.billing-lease.js';

// Lets a test act around each look `--status` takes at a gym's lease.
const lease = vi.hoisted(() => ({ around: undefined as undefined | ((gymId: string, look: () => Promise<boolean>) => Promise<boolean>) }));
vi.mock('../areas/health/restore.billing-lease.js', async importOriginal => {
  const actual = await importOriginal<typeof BillingLease>();
  const restoreCheckHeld: typeof actual.restoreCheckHeld = (sql, gymId) => {
    const look = () => actual.restoreCheckHeld(sql, gymId);
    return lease.around ? lease.around(gymId, look) : look();
  };
  return { ...actual, restoreCheckHeld };
});

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2028-03-01T17:00:00Z');
// A database no pool of this process has opened, for the command's own count of app sessions.
const idle = useTestDatabase();
const moment = '2028-03-01T16:00:00.000Z', off = { billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false };
const on = { billingEnabled: true, memberEmailsEnabled: true, memberSmsEnabled: true };
const key = randomBytes(32), scope = db.forGym;

async function maintenance(action: (sql: ReturnType<typeof openConnection>['sql']) => Promise<unknown>, url = db.maintenanceUrl) {
  const connection = openConnection(url, 1);
  try { await action(connection.sql); } finally { await connection.close(); }
}
let gymA: string, gymB: string;
const gym = async (values: Partial<typeof gyms.$inferInsert> = {}) => {
  const gymId = uuidv7();
  await factory('gyms', gymId, { ...on, createdAt: new Date('2026-01-01T00:00:00Z'), ...values });
  return gymId;
};
beforeEach(async () => { clock.set('2028-03-01T17:00:00Z'); gymA = await gym(); gymB = await gym(); });
afterEach(() => maintenance(sql => sql`truncate gyms cascade`));

/** `counted` leaves out the test's own count of app sessions, which the command then takes itself. */
async function run(args: string[], { counted = false, ...options }: NonNullable<Parameters<typeof createRestoredSubcommand>[0]> & { counted?: boolean } = {}) {
  const stdout = vi.fn<(line: string) => void>(), stderr = vi.fn<(line: string) => void>();
  const code = await createRestoredSubcommand({ mode: 'multi', clock, databaseUrl: db.appUrl, drainMilliseconds: 0,
    ...(counted ? {} : { sessions: async () => 0 }), ...options }).run(args, { stdout, stderr });
  return { code, gyms: new Map(stdout.mock.calls.map(([line]) => JSON.parse(line) as Record<string, unknown>).map(line => [line.gymId as string, line])),
    errors: stderr.mock.calls.map(([line]) => line).join('\n') };
}
const confirm = (options?: Parameters<typeof run>[1]) => run([moment, '--confirm'], options);
/** What the command writes for a gym, read inside its own scope. */
const stored = (gymId: string) => scope(gymId, async tx => ({
  gym: (await tx.select().from(gyms).where(eq(gyms.id, gymId)))[0]!,
  audits: await tx.select().from(auditEvents).orderBy(asc(auditEvents.createdAt), asc(auditEvents.id)),
  restores: await tx.select().from(gymRestores),
  jobs: await tx.select().from(jobs),
}));
const everything = async () => Promise.all([gymA, gymB].map(stored));

/** The app over the same database: its queue with the restore check, and Go live. */
function app(payments: Parameters<typeof createChargeRunner>[0]['payments'] = async gymId => new FakePayments(gymId, clock)) {
  const settings = createGymSettingsAccessor({ scope, clock }), lease = createRestoreCheckLease(() => db.appUrl);
  const queue = new PostgresJobs({ database: db, clock, eligibleGym: createGymJobPolicy({ system: db.forSystem }) });
  const runner = createChargeRunner({ scope, clock, settings, jobs: queue, transitions: createInvoiceTransitions({ scope, clock }), payments });
  for (const job of createRunnerJobs(() => runner, settings, lease, async () => [])) queue.handle(job.id, job.handler);
  const goLive = createGoLiveService({ scope, clock, smtpConfigured: async () => true, restoreCheckLease: lease });
  return { queue, goLive, runner, check: async () => { while (await queue.runNext()) { /* Every due check. */ } },
    turnOn: async (gymId: string) => goLive.update({ gymId, actor: { kind: 'system' } }, { revision: (await goLive.checklist(gymId)).revision, ...on, memberSmsEnabled: false }) };
}
/** As the runtime resolves a gym's Stripe: `unavailable` for one with no settings, and another error for unreadable ones. */
const storedStripe = createPaymentsResolver({ key, clock, scope });
async function fromSettings(gymId: string) {
  const payments = await storedStripe(gymId);
  if (!payments) throw new AppError('unavailable', 'Stripe is not configured for this gym');
  return payments;
}

describe('gyms restored', () => {
  it('turns every gym off, records its restore and queues its check, each in its own rows only', async () => {
    await scope(gymA, tx => tx.update(gyms).set({ settings: { manualBackup: { kept: true }, setup: { completed: true } } }).where(eq(gyms.id, gymA)));
    const result = await confirm();
    expect(result.code).toBe(0);
    expect([...result.gyms.values()]).toEqual([gymA, gymB].map(gymId => ({ gymId, slug: expect.any(String), result: 'turned_off' })));
    for (const [gymId, other] of [[gymA, gymB], [gymB, gymA]] as const) {
      const after = await stored(gymId);
      expect(after.gym).toMatchObject({ ...off, revision: 2 });
      expect(after.restores).toEqual([expect.objectContaining({ id: gymRestoreRecordId(gymId, new Date(moment), 0), completedAt: clock.now() })]);
      const restoreId = after.restores[0]!.restoreAuditId;
      expect(after.audits.map(audit => audit.action).sort()).toEqual(['billing.runner.restore_requested', 'restore.completed']);
      expect(after.audits.find(audit => audit.action === 'restore.completed')).toMatchObject({ id: restoreId, actorKind: 'system', targetId: gymId, after: off });
      expect(after.jobs).toEqual([expect.objectContaining({ name: 'billing.runner.restore', status: 'pending',
        payload: expect.objectContaining({ value: { restoreId, snapshotAt: moment } }) })]);
      expect(JSON.stringify(after)).not.toContain(other);
    }
    // A multi-gym install takes no backups of its own, so nothing about them changes.
    expect((await stored(gymA)).gym.settings).toEqual({ manualBackup: { kept: true }, setup: { completed: true } });
  });

  it('takes the same moment in another time zone, and dates the check from the millisecond below it', async () => {
    expect((await run(['2028-03-01T08:00:00.000999-08:00', '--confirm'])).code).toBe(0);
    const again = await confirm();
    expect([...again.gyms.values()].map(line => line.result)).toEqual(['already_done', 'already_done']);
    expect((await stored(gymA)).jobs).toHaveLength(1);
  });

  it('without --confirm says what it would do and changes nothing', async () => {
    const before = await everything(), result = await run([moment]);
    expect(result.code).toBe(2);
    expect(result.gyms.get(gymA)).toMatchObject({ ...on, result: 'to_turn_off' });
    expect(result.errors).toContain('would be turned off in 2 of 2 gyms');
    expect(await everything()).toEqual(before);
  });

  it('names a gym that fails, covers the others, and finishes the rest when repeated', async () => {
    await maintenance(sql => sql`create function public.refuse_restore() returns trigger language plpgsql as 'begin raise exception ''refused''; end'`);
    // Fails at the last write, so everything before it in the gym's transaction must come back too.
    await maintenance(sql => sql.unsafe(`create trigger refuse_restore before insert on jobs for each row when (new.gym_id = '${gymA}') execute function public.refuse_restore()`));
    let interrupted;
    try { interrupted = await confirm(); } finally { await maintenance(sql => sql`drop function public.refuse_restore() cascade`); }
    expect(interrupted.code).toBe(1);
    expect(interrupted.errors).toContain(`Gym ${gymA}`);
    expect(interrupted.errors).not.toContain(gymB);
    expect(interrupted.errors).toContain("don't start the app");
    expect(interrupted.gyms.get(gymA)).toMatchObject({ result: 'failed', reason: 'P0001' });
    expect(await stored(gymA)).toMatchObject({ gym: on, audits: [], restores: [], jobs: [] });
    const covered = await stored(gymB);
    expect(covered.gym).toMatchObject(off);
    const status = await run(['--status']);
    expect(status.code).toBe(3);
    expect([...status.gyms.values()].map(line => line.check)).toEqual(['not_covered', 'waiting']);

    clock.advance(60_000);
    const repeated = await confirm();
    expect(repeated.code).toBe(0);
    expect([...repeated.gyms.values()].map(line => line.result)).toEqual(['turned_off', 'already_done']);
    expect((await stored(gymA)).gym).toMatchObject(off);
    expect(await stored(gymB)).toEqual(covered);
  });

  it('leaves what staff turned back on, and a gym created since, when repeated with the same moment', async () => {
    await confirm();
    const running = app();
    await running.check();
    expect(await running.turnOn(gymA)).toMatchObject({ billingEnabled: true, memberEmailsEnabled: true });
    clock.advance(60_000);
    const created = await gym({ createdAt: clock.now() });
    const before = [await everything(), await stored(created)];
    clock.advance(60_000);
    const repeated = await confirm();
    expect(repeated.code).toBe(3);
    expect(repeated.gyms.get(created)).toMatchObject({ result: 'created_since' });
    expect([await everything(), await stored(created)]).toEqual(before);
    expect((await run(['--status'])).gyms.get(created)).toMatchObject({ billingEnabled: true, check: 'not_restored' });
  });

  it('covers every gym again for another moment, and the newest restore is the one checked', async () => {
    await confirm();
    await app().check();
    await app().turnOn(gymA);
    clock.advance(60_000);
    const earlier = '2028-03-01T15:00:00.000Z';
    expect((await run([earlier, '--confirm'])).code).toBe(0);
    expect((await stored(gymA)).gym).toMatchObject(off);
    expect((await run(['--status'])).gyms.get(gymA)).toMatchObject({ restoredTo: earlier, check: 'waiting' });
    await expect(app().turnOn(gymA)).rejects.toMatchObject({ details: { billingEnabled: ['reconciliation_needed'] } });
    await app().check();
    expect(await app().turnOn(gymA)).toMatchObject({ billingEnabled: true });
  });

  it('covers every gym again when it goes back to an earlier run\'s moment, and a repeat of that changes nothing', async () => {
    const other = '2028-03-01T16:30:00.000Z';
    await confirm();
    await app().check();
    clock.advance(60_000);
    // Created between the two runs, so the first never covered it and the second did.
    const created = await gym({ createdAt: clock.now() }), all = [gymA, gymB, created];
    clock.advance(60_000);
    expect((await run([other, '--confirm'])).code).toBe(0);
    for (const gymId of all) await scope(gymId, tx => tx.update(gyms).set(on).where(eq(gyms.id, gymId)));
    clock.advance(60_000);
    const back = await confirm();
    expect(back.code).toBe(0);
    expect(all.map(gymId => back.gyms.get(gymId)!.result)).toEqual(['turned_off', 'turned_off', 'turned_off']);
    const after = await Promise.all(all.map(stored));
    for (const { gym: row, restores, jobs: queued } of after) {
      expect(row).toMatchObject(off);
      const newest = restores.reduce((latest, restore) => restore.completedAt > latest.completedAt ? restore : latest);
      expect(newest.completedAt).toEqual(clock.now());
      expect(queued.filter(job => job.status === 'pending').map(job => (job.payload as { value: unknown }).value))
        .toContainEqual({ restoreId: newest.restoreAuditId, snapshotAt: moment });
    }
    const status = await run(['--status']);
    expect(all.map(gymId => status.gyms.get(gymId))).toEqual(all.map(() => expect.objectContaining({ restoredTo: moment, check: 'waiting' })));
    clock.advance(60_000);
    const repeated = await confirm();
    expect(repeated.code).toBe(0);
    expect(all.map(gymId => repeated.gyms.get(gymId)!.result)).toEqual(['already_done', 'already_done', 'already_done']);
    expect(await Promise.all(all.map(stored))).toEqual(after);
  });

  it.each(['the second run', 'the run back'])('finishes going back to an earlier run\'s moment after %s was interrupted', async interrupted => {
    const other = '2028-03-01T16:30:00.000Z';
    /** Runs the command so that it reaches only the first gym. */
    const onlyFirst = async (at: string) => {
      await maintenance(sql => sql`create function public.refuse_restore() returns trigger language plpgsql as 'begin raise exception ''refused''; end'`);
      await maintenance(sql => sql.unsafe(`create trigger refuse_restore before insert on jobs for each row when (new.gym_id <> '${gymA}') execute function public.refuse_restore()`));
      try { expect((await run([at, '--confirm'])).code).toBe(1); } finally { await maintenance(sql => sql`drop function public.refuse_restore() cascade`); }
    };
    await confirm();
    clock.advance(60_000);
    const created = await gym({ createdAt: clock.now() });
    clock.advance(60_000);
    if (interrupted === 'the second run') await onlyFirst(other);
    else { expect((await run([other, '--confirm'])).code).toBe(0); clock.advance(60_000); await onlyFirst(moment); }
    expect((await run(['--status'])).gyms.get(created)).toMatchObject({ check: 'not_covered' });
    clock.advance(60_000);
    const back = await confirm();
    expect(back.code).toBe(0);
    expect(back.gyms.get(created)).toMatchObject({ result: 'turned_off' });
    const status = await run(['--status']);
    for (const gymId of [gymA, gymB, created]) expect(status.gyms.get(gymId)).toMatchObject({ ...off, restoredTo: moment, check: 'waiting' });
  });

  it('queues a check that runs when an earlier run\'s clock was ahead', async () => {
    clock.advance(5 * 60_000);
    expect((await run(['2028-03-01T16:30:00.000Z', '--confirm'])).code).toBe(0);
    clock.set('2028-03-01T17:01:00Z');
    expect((await confirm()).code).toBe(0);
    await app(fromSettings).check();
    const status = await run(['--status']);
    expect(status.code).toBe(0);
    for (const gymId of [gymA, gymB]) expect(status.gyms.get(gymId)).toMatchObject({ restoredTo: moment, check: 'no_stripe_key' });
    expect([...(await confirm()).gyms.values()].map(line => line.result)).toEqual(['already_done', 'already_done']);
  });

  // The database itself is lost again and restored from a backup taken after the first run, so it holds that run's records.
  it.each<[string, () => Promise<unknown>]>([
    ['billing on', async () => { await app().check(); await app().turnOn(gymA); await app().turnOn(gymB); }],
    ['its switches off and its check clear', () => app().check()],
    ['its switches off and its check already tried', () => scope(gymA, tx => tx.update(jobs).set({ attempts: 1 }))],
    ['its switches off and its check failed, then queued again', () => scope(gymA, tx => tx.update(jobs).set({ failureCount: 1 }))],
    // Its staff could have checked again and seen a clear report before the deferred check comes due.
    ['its switches off and its check put off while it was suspended', async () => {
      const status = createGymStatusService({ scope, clock, caughtUp: async () => [] });
      await status(gymA, 'suspend');
      await app().check();
      await status(gymA, 'resume');
    }],
  ])('does not report success for a moment used before a second loss, for a gym with %s', async (_name, backUp) => {
    await confirm();
    const coveredAt = clock.now().toISOString();
    await backUp();
    clock.advance(60_000);
    const before = await everything();
    for (const args of [[moment], [moment, '--confirm']]) {
      const again = await run(args);
      expect(again.code).toBe(args.length === 1 ? 2 : 3);
      expect(again.gyms.get(gymA)).toMatchObject({ result: 'already_done', coveredAt, waiting: false });
      expect(again.errors).toContain(`Gym ${gymA}`);
      expect(again.errors).toContain(coveredAt);
      expect(again.errors).toContain('another moment, slightly earlier');
      expect(again.errors).not.toContain('stay off in each gym');
    }
    expect(await everything()).toEqual(before);
    // As the message says, a slightly earlier moment covers every gym.
    expect((await run(['2028-03-01T15:59:59Z', '--confirm'])).code).toBe(0);
    for (const gymId of [gymA, gymB]) expect((await stored(gymId)).gym).toMatchObject(off);
  });

  it('does not report success for a gym created since a moment used before a second loss', async () => {
    await confirm();
    const coveredAt = clock.now().toISOString();
    clock.advance(60_000);
    const created = await gym({ createdAt: clock.now() });
    clock.advance(60_000);
    const again = await confirm();
    expect(again.code).toBe(3);
    // The checks of the gyms the run covered still wait, and will run from this moment.
    expect(again.gyms.get(gymA)).toMatchObject({ result: 'already_done', waiting: true });
    expect(again.gyms.get(created)).toMatchObject({ result: 'created_since', coveredAt, waiting: false });
    expect(again.errors).toContain(`Gym ${created}`);
    expect(again.errors).not.toContain(gymA);
  });

  it('covers a gym with no Stripe key and one whose key cannot be read, and tells them apart', async () => {
    await scope(gymB, tx => tx.update(gyms).set({ stripeConfig: encryptSecret(randomBytes(32), { secretClass: 'stripe_config', owner: gymB }, '{}') })
      .where(eq(gyms.id, gymB)));
    await stripeAuditFactory(scope)(gymB, { action: 'setup.stripe_configured', targetType: 'gym', targetId: gymB, after: { configured: true, mode: 'test' } });
    expect((await confirm()).code).toBe(0);
    for (const gymId of [gymA, gymB]) expect((await stored(gymId)).gym).toMatchObject(off);
    const waiting = await run(['--status']);
    expect(waiting.code).toBe(4);
    expect([...waiting.gyms.values()].map(line => line.check)).toEqual(['waiting', 'waiting']);
    const running = app(fromSettings);
    await running.check();
    const status = await run(['--status']);
    expect(status.code).toBe(3);
    expect(status.gyms.get(gymA)).toMatchObject({ ...off, status: 'active', restoredTo: moment, check: 'no_stripe_key' });
    expect(status.gyms.get(gymB)).toMatchObject({ ...off, check: 'needs_attention' });
    // Its key reads again and its check is clear.
    const readable = app();
    const { restoreId } = (await readable.goLive.checklist(gymB)).restoreReconciliation!;
    const provider = new FakePayments(gymB, clock);
    provider.keyMode = 'test';
    await createChargeRunner({ scope, clock, settings: createGymSettingsAccessor({ scope, clock }), jobs: readable.queue,
      transitions: createInvoiceTransitions({ scope, clock }), payments: async () => provider }).postRestore(gymB, new Date(moment), restoreId);
    const cleared = await run(['--status']);
    expect(cleared.code).toBe(0);
    expect(cleared.gyms.get(gymB)).toMatchObject({ check: 'clear' });
  });

  it('covers a suspended gym, so resuming it charges nobody, and a gym being deleted', async () => {
    const deleting = await gym({ status: 'deleting' });
    await scope(gymB, tx => tx.update(gyms).set({ status: 'suspended' }).where(eq(gyms.id, gymB)));
    expect((await confirm()).code).toBe(0);
    for (const [gymId, status] of [[gymB, 'suspended'], [deleting, 'deleting']] as const)
      expect((await stored(gymId)).gym).toMatchObject({ ...off, status });
    // Only the active gym's check runs. The others wait, the suspended one's until it is resumed, and neither counts as open.
    const running = app(fromSettings);
    await running.check();
    const waiting = await run(['--status']);
    expect(waiting.code).toBe(0);
    expect([gymA, gymB, deleting].map(gymId => waiting.gyms.get(gymId)!.check)).toEqual(['no_stripe_key', 'waiting', 'waiting']);
    await createGymStatusService({ scope, clock, caughtUp: async () => [] })(gymB, 'resume');
    expect((await run(['--status'])).code).toBe(4);
    clock.advance(2 * 3_600_000);
    await running.check();
    expect((await run(['--status'])).gyms.get(gymB)).toMatchObject({ ...off, status: 'active', check: 'no_stripe_key' });
  });

  it('answers 0 for gyms no restore reached', async () => {
    const status = await run(['--status']);
    expect(status.code).toBe(0);
    expect(status.gyms.get(gymA)).toMatchObject({ ...on, restoredTo: null, check: 'not_restored' });
  });
});

describe('gyms restored --status says waiting only while a check is queued or running', () => {
  const checks = async (args = ['--status']) => {
    const result = await run(args);
    return { code: result.code, checks: [gymA, gymB].map(gymId => result.gyms.get(gymId)!.check) };
  };
  const setJobs = (gymId: string, values: Partial<typeof jobs.$inferInsert>) => scope(gymId, tx => tx.update(jobs).set(values));
  const held = createRestoreCheckLease(() => db.appUrl);
  beforeEach(async () => { expect((await confirm()).code).toBe(0); });

  it.each(['pending', 'running'] as const)('while its job is %s', async status => {
    await setJobs(gymA, { status });
    expect(await checks()).toEqual({ code: 4, checks: ['waiting', 'waiting'] });
  });

  it('while the follow-up of a check that found another one busy is queued', async () => {
    const running = app(fromSettings);
    await held(gymA, () => running.check());
    const queued = (await stored(gymA)).jobs;
    expect(queued.map(job => job.status).sort()).toEqual(['pending', 'succeeded']);
    expect(await checks()).toEqual({ code: 4, checks: ['waiting', 'no_stripe_key'] });
  });

  it('while a staff rerun holds the lease, and not once it stopped without a report or a job', async () => {
    await app(fromSettings).check();
    expect(await checks()).toEqual({ code: 0, checks: ['no_stripe_key', 'no_stripe_key'] });
    let during: Awaited<ReturnType<typeof checks>> | undefined;
    const goLive = createGoLiveService({ scope, clock, smtpConfigured: async () => true, restoreCheckLease: held,
      restoreCheck: async () => { during = await checks(); throw new Error('stopped'); } });
    const list = await goLive.checklist(gymA);
    await expect(goLive.rerunReconciliation({ gymId: gymA, actor: { kind: 'system' } },
      { revision: list.revision, restoreId: list.restoreReconciliation!.restoreId })).rejects.toMatchObject({ code: 'unavailable' });
    expect(during).toEqual({ code: 4, checks: ['waiting', 'no_stripe_key'] });
    const before = await everything();
    expect(await checks()).toEqual({ code: 3, checks: ['needs_attention', 'no_stripe_key'] });
    expect(await everything()).toEqual(before);
  });

  it('not when a staff rerun starts and finishes while the command is looking', async () => {
    const running = app(fromSettings);
    await running.check();
    let entered!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; }), released = new Promise<void>(resolve => { finish = resolve; });
    const goLive = createGoLiveService({ scope, clock, smtpConfigured: async () => true, restoreCheckLease: held,
      restoreCheck: async (gymId, snapshotAt, restoreId) => {
        entered();
        await released;
        return (await running.runner.postRestore(gymId, snapshotAt, restoreId))!;
      } });
    const list = await goLive.checklist(gymA);
    let looks = 0, rerun: Promise<unknown> | undefined;
    // The rerun takes the lease after the first look and has written its report before the second.
    lease.around = async (gymId, look) => {
      if (gymId !== gymA) return look();
      if (++looks === 1) {
        const before = await look();
        rerun = goLive.rerunReconciliation({ gymId: gymA, actor: { kind: 'system' } },
          { revision: list.revision, restoreId: list.restoreReconciliation!.restoreId });
        await started;
        return before;
      }
      finish();
      await rerun;
      return look();
    };
    try { expect(await checks()).toEqual({ code: 0, checks: ['no_stripe_key', 'no_stripe_key'] }); }
    finally { lease.around = undefined; finish(); }
    expect(looks).toBe(2);
  });

  it('not after its job failed its last attempt, whatever another gym has queued or running', async () => {
    await setJobs(gymA, { status: 'failed' });
    expect(await checks()).toEqual({ code: 3, checks: ['needs_attention', 'waiting'] });
    await held(gymB, async () => expect(await checks()).toEqual({ code: 3, checks: ['needs_attention', 'waiting'] }));
  });

  it('not for a job of an earlier restore', async () => {
    clock.advance(60_000);
    expect((await run(['2028-03-01T15:00:00.000Z', '--confirm'])).code).toBe(0);
    const { restores } = await stored(gymA);
    const newest = restores.reduce((latest, restore) => restore.completedAt > latest.completedAt ? restore : latest);
    for (const job of (await stored(gymA)).jobs)
      if ((job.payload as { value: { restoreId: string } }).value.restoreId === newest.restoreAuditId)
        await scope(gymA, tx => tx.update(jobs).set({ status: 'failed' }).where(eq(jobs.id, job.id)));
    expect(await checks()).toEqual({ code: 3, checks: ['needs_attention', 'waiting'] });
  });
});

describe('gyms restored refuses, changing nothing,', () => {
  it.each<[string, string[], Parameters<typeof run>[1], number, string]>([
    ['on a single-gym install', [moment, '--confirm'], { mode: 'single' as const }, 1, 'TENANCY=multi'],
    ['--status on a single-gym install', ['--status'], { mode: 'single' as const }, 1, 'TENANCY=multi'],
    ['a moment in the future', ['2028-03-01T17:00:00.001Z', '--confirm'], {}, 1, 'in the future'],
    ['a moment without a time zone', ['2028-03-01T16:00:00', '--confirm'], {}, 1, 'time zone'],
    ['a date that does not exist', ['2028-02-30T16:00:00Z', '--confirm'], {}, 1, 'time zone'],
    ['while an app process uses the database', [moment, '--confirm'], { sessions: async () => 2 }, 1, 'stop every app process'],
    ['a preview while an app process uses the database', [moment], { sessions: async () => 2 }, 1, 'stop every app process'],
    ['no moment', [], {}, 2, 'Usage: gyms restored <moment> --confirm'],
    ['an unknown flag', [moment, '--yes'], {}, 2, 'Usage: '],
    ['a flag for the moment', ['--confirm'], {}, 2, 'Usage: '],
    ['--status with a moment', ['--status', moment], {}, 2, 'Usage: '],
  ])('%s', async (_name, args, options, code, message) => {
    const before = await everything(), result = await run(args, options);
    expect(result.code).toBe(code);
    expect(result.errors).toContain(message);
    expect(result.gyms.size).toBe(0);
    expect(await everything()).toEqual(before);
  });

  it.each([
    ['older', 'alter table gyms rename column member_sms_enabled to renamed', 'alter table gyms rename column renamed to member_sms_enabled', "older than this release's"],
    ['newer, by a column', 'alter table members add column later text', 'alter table members drop column later', "newer than this release's"],
    ['newer, by a table', 'create table later_things (id uuid)', 'drop table later_things', "newer than this release's"],
  ])('on a schema that is %s', async (_name, change, undo, message) => {
    const before = await everything();
    await maintenance(sql => sql.unsafe(change));
    let results;
    try { results = [await confirm(), await run([moment]), await run(['--status'])]; } finally { await maintenance(sql => sql.unsafe(undo)); }
    for (const result of results) expect(result).toMatchObject({ code: 1, errors: expect.stringContaining(message) });
    expect(await everything()).toEqual(before);
  });

  it('while another process has an app session, by its own count, but not for its own', async () => {
    const options = { databaseUrl: idle.appUrl, counted: true, drainMilliseconds: 5_000 };
    const other = openConnection(idle.appUrl, 1);
    await other.sql`select 1`;
    try { expect(await confirm({ ...options, drainMilliseconds: 0 })).toMatchObject({ code: 1, errors: expect.stringContaining('1 other app database sessions are open') }); }
    finally { await other.close(); }
    expect(await confirm(options)).toMatchObject({ code: 0 });
  });

  it('nothing of its own process, run as gym-app, whose start opens pools too', async () => {
    const gymId = uuidv7();
    await maintenance(sql => sql`insert into gyms (id, name, slug, billing_enabled, created_at) values (${gymId}, 'Gym', 'entry-gym', true, '2026-01-01')`, idle.maintenanceUrl);
    const env = { TENANCY: 'multi', DATABASE_URL: idle.appUrl, APP_ENCRYPTION_KEY: key.toString('hex'), AUTH_SECRET: 'x'.repeat(40),
      AUTH_PASSWORD_LOGIN: 'off', SMTP_HOST: 'smtp.example.invalid', SMTP_FROM: 'gym@example.invalid' };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const io = { stdout: vi.fn<(line: string) => void>(), stderr: vi.fn<(line: string) => void>() };
    const restoredTo = new Date(Date.now() - 60_000).toISOString();
    try {
      const code = await runCommandLine(['gyms', 'restored', restoredTo, '--confirm'], io, process.env);
      expect({ code, errors: io.stderr.mock.calls }).toEqual({ code: 0, errors: [[expect.stringContaining('stay off in each gym')]] });
    } finally { vi.unstubAllEnvs(); }
    expect(io.stdout.mock.calls.map(([line]) => JSON.parse(line) as unknown)).toEqual([{ gymId, slug: 'entry-gym', result: 'turned_off' }]);
  });

  it('to report success when an app process connected while it ran', async () => {
    const counts = [0, 1], result = await confirm({ sessions: async () => counts.shift() ?? 1 });
    expect(result.code).toBe(1);
    expect(result.errors).toContain('opened while this command ran');
    // Every gym is off all the same, and the repeat succeeds once the process is gone.
    expect((await confirm()).code).toBe(0);
  });
});
