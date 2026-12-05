// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Composition test reads the queued notice and effect jobs in real PostgreSQL.
import { classBookings, invoices, jobs, members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createBookingService, promoteWaitlist } from '../areas/bookings/bookings.js';
import { noticeJob } from '../areas/bookings/bookings.delivery.js';
import { createAccountService } from '../infra/auth/accounts.js';
import { authConfig } from '../infra/auth/config.js';
import type { JobHandler } from '../infra/jobs/index.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { clock } from './clock.js';
import { startRuntime, type Runtime } from './runtime.js';

const db = useTestDatabase(), factory = createFactories(db);
let runtime: Runtime | undefined, directory: string | undefined;
afterAll(async () => {
  await runtime?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const day = 86_400_000;
const date = (offset: number) => new Date(clock.now().getTime() + offset * day).toISOString().slice(0, 10);

it('queues a waitlist promotion\'s notice at once from each staff action and paid sale that lets the member book again', async () => {
  const handlers = new Map<string, JobHandler>(), handle = PostgresJobs.prototype.handle;
  vi.spyOn(PostgresJobs.prototype, 'handle').mockImplementation(function (this: PostgresJobs, name, handler, options) {
    handlers.set(name, handler); handle.call(this, name, handler, options);
  });
  // No worker and no recovery sweep runs: a notice job found below was queued by the action itself.
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  directory = await mkdtemp(join(tmpdir(), 'plaingym-promotion-notices-'));
  const env = { DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: 'cd'.repeat(32),
    AUTH_SECRET: 'runtime-promotion-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on', TENANCY: 'single',
    PUBLIC_ORIGIN: 'https://gym.example.test', NODE_ENV: 'production', UPLOADS_DIR: join(directory, 'uploads') };
  const gymId = uuidv7();
  await factory('gyms', gymId, { timezone: 'UTC', bookingWindowDays: 7, cancellationCutoffMinutes: 60, memberEmailsEnabled: true });
  const accounts = createAccountService(authConfig(env), () => db.system.db);
  const owner = await accounts.createPasswordUser(gymId, 'owner@example.test', 'Owner', 'promotion-owner-password', clock);
  await factory('staffRoles', gymId, { userId: owner.userId, role: 'owner' });

  runtime = await startRuntime(env);
  const app = runtime.app;
  const headers: Record<string, string> = { host: 'gym.example.test', origin: env.PUBLIC_ORIGIN, 'content-type': 'application/json' };
  const send = async (method: string, path: string, body: unknown) => {
    const response = await app.request(env.PUBLIC_ORIGIN + path, { method, headers, body: JSON.stringify(body) });
    expect(response.status, `${path}: ${await response.clone().text()}`).toBeLessThan(300);
    return response;
  };
  const signedIn = await send('POST', '/api/auth/sign-in/email', { email: 'owner@example.test', password: 'promotion-owner-password' });
  headers.cookie = signedIn.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');

  const bookings = createBookingService({ scope: db.forGym, clock });
  const staff = { gymId, actor: { kind: 'user' as const, userId: owner.userId } };
  type Member = { id: string; householdId: string };
  /**
   * A member's portal waitlist entry on a session of its own, whose one place another member holds until `free`, which
   * releases it while the entry's member can't book, so the session's own promotion skips the entry.
   */
  async function waitlisted(status: string, prepare: (member: Member) => Promise<void> = async () => {}) {
    const holder = await factory('members', gymId), member = await factory('members', gymId, { status });
    await prepare(member);
    const startsAt = new Date(clock.now().getTime() + 2 * day);
    const session = await factory('classSessions', gymId, { startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000), capacity: 1 });
    const program = await factory('programs', gymId);
    await factory('classSessionPrograms', gymId, { sessionId: session.id, programId: program.id });
    const { booking: held } = await bookings.book(staff, { sessionId: session.id, memberId: holder.id, allowWaitlist: true });
    const userId = (await factory('authUser', gymId)).id;
    await factory('householdUsers', gymId, { householdId: member.householdId, userId, memberId: member.id, scope: 'payer' });
    const portal = { gymId, householdId: member.householdId, userId };
    const { booking: entry } = await bookings.book({ gymId, actor: { kind: 'user', userId }, portal },
      { sessionId: session.id, memberId: member.id, allowWaitlist: true });
    expect(entry.status).toBe('waitlisted');
    const free = async () => {
      await bookings.cancel(staff, held.id);
      expect(await promoteWaitlist(gymId, session.id, { scope: db.forGym, clock })).toEqual([]);
    };
    return { member, entry, free };
  }
  const setStatus = (memberId: string, status: string) =>
    db.forGym(gymId, tx => tx.update(members).set({ status }).where(eq(members.id, memberId)));
  const revisionOf = async (memberId: string) =>
    (await db.forGym(gymId, tx => tx.select().from(members).where(eq(members.id, memberId))))[0]!.revision;
  /** A prospect whose pack bought the entry, and whose sale was then refunded in full: no usable credits remain. */
  async function emptiedPackHolder(number: number) {
    let invoiceId = '';
    const holder = await waitlisted('prospect', async member => {
      const pack = await factory('classPacks', gymId);
      const invoice = await factory('invoices', gymId, { householdId: member.householdId, status: 'paid', number });
      const sale = await factory('classPackSales', gymId, { invoiceId: invoice.id, householdId: member.householdId, memberId: member.id, packId: pack.id });
      await factory('classCreditEntries', gymId, { memberId: member.id, kind: 'grant', credits: 10, saleId: sale.id, adjustmentId: null, reason: null });
      invoiceId = invoice.id;
    });
    await db.forGym(gymId, tx => tx.update(invoices).set({ status: 'refunded' }).where(eq(invoices.id, invoiceId)));
    await holder.free();
    return holder;
  }

  // The queue stores a hash of each idempotency key, so a booking's notice jobs are found by their payload.
  const noticeJobs = async (bookingId: string) => (await db.forSystem(tx => tx.select().from(jobs)
    .where(and(eq(jobs.gymId, gymId), eq(jobs.name, noticeJob)))))
    .filter(job => (job.payload as { value: { bookingId: string } }).value.bookingId === bookingId);
  const expectQueuedBy = async (entryId: string, action: () => Promise<unknown>) => {
    expect(await noticeJobs(entryId)).toHaveLength(0);
    await action();
    const [row] = await db.forGym(gymId, tx => tx.select().from(classBookings).where(eq(classBookings.id, entryId)));
    expect(row!.status).toBe('booked');
    expect(await noticeJobs(entryId)).toHaveLength(1);
  };

  // A staff status change.
  const reactivated = await waitlisted('active');
  await setStatus(reactivated.member.id, 'frozen');
  await reactivated.free();
  await expectQueuedBy(reactivated.entry.id, async () => send('PATCH', `/api/members/${reactivated.member.id}`,
    { revision: await revisionOf(reactivated.member.id), status: 'active' }));

  // A resumed membership.
  const resumed = await waitlisted('active');
  const plan = await factory('plans', gymId);
  const membership = await factory('memberships', gymId, { householdId: resumed.member.householdId, memberId: resumed.member.id,
    planId: plan.id, status: 'frozen', startsOn: date(-60), nextDueOn: date(20), frozenAt: new Date(clock.now().getTime() - 5 * day) });
  await setStatus(resumed.member.id, 'frozen');
  await resumed.free();
  await expectQueuedBy(resumed.entry.id, () => send('POST', `/api/billing/memberships/${membership.id}/resume`, { revision: membership.revision }));

  // A staff credit adjustment.
  const adjusted = await emptiedPackHolder(901);
  await expectQueuedBy(adjusted.entry.id, () => send('POST', '/api/billing/credits/adjust',
    { memberId: adjusted.member.id, credits: 2, reason: 'Goodwill', adjustmentId: uuidv7() }));

  // A paid pack sale, whose credits the runtime's invoice effects grant from their job.
  const bought = await emptiedPackHolder(902);
  const freePack = await factory('classPacks', gymId, { credits: 10, amountCents: 0, expiryDays: 30 });
  await expectQueuedBy(bought.entry.id, async () => {
    await send('POST', `/api/billing/packs/${freePack.id}/sell`, { memberId: bought.member.id, dueOn: date(0) });
    const effects = await db.forSystem(tx => tx.select().from(jobs).where(and(eq(jobs.gymId, gymId), eq(jobs.name, 'billing.transitions.effect'))));
    expect(effects.length).toBeGreaterThan(0);
    const effect = handlers.get('billing.transitions.effect')!;
    // An effect that only sends mail fails on this install, which has no SMTP; the grant is checked below.
    for (const job of effects) await effect((job.payload as { value: unknown }).value,
      { gymId, timezone: 'UTC', clock, jobId: uuidv7(), attempt: 1 }).catch(() => {});
  });
}, 90_000);
