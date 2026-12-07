// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditEvents, classSessions, staffProfiles, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { StaffRole } from '@plaingym/shared';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { TestClock } from '../../core/clock.js';
import { setLogSink } from '../../core/log.js';
import { createServerRegistry } from '../../core/registry.js';
import { createEmailDeliveries, DeliveryError, FakeEmail } from '../../infra/email/index.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { coverNoticeJob, coverNoticeKey, coverNoticeKinds, createCoverNotice, createCoverNoticeJobs, type CoverNotice, type CoverNoticeKind } from './cover.notices.js';
import { createScheduleService } from './schedule.js';

const database = useTestDatabase(), factory = createFactories(database);
const gymId = uuidv7(), otherGymId = uuidv7(), origin = 'https://gym.example.test';
const startsAt = new Date('2026-03-02T18:00:00Z'), endsAt = new Date('2026-03-02T19:00:00Z');
type Name = 'owner' | 'admin' | 'coachA' | 'coachB' | 'coachC';
interface Person { userId: string | null; profileId: string | null; email: string | null; role: StaffRole | null; gymId: string }
const people = {} as Record<Name, Person>;
const others: Person[] = [];
let program: string;
async function person(gym: string, role: StaffRole | null, name: string | null, email: string | null): Promise<Person> {
  const user = email ? await factory('authUser', gym, { email }) : null;
  if (user && role) await factory('staffRoles', gym, { userId: user.id, role });
  const profile = name ? await factory('staffProfiles', gym, { userId: user?.id ?? null, displayName: name }) : null;
  return { userId: user?.id ?? null, profileId: profile?.id ?? null, email, role, gymId: gym };
}
beforeAll(async () => {
  await factory('gyms', gymId, { timezone: 'America/New_York' });
  await factory('gyms', otherGymId, { timezone: 'UTC' });
  program = (await factory('programs', gymId)).id;
  people.owner = await person(gymId, 'owner', 'Olive Owner', 'owner@example.test');
  people.admin = await person(gymId, 'admin', null, 'admin@example.test');
  people.coachA = await person(gymId, 'coach', 'Coach A', 'coach.a@example.test');
  people.coachB = await person(gymId, 'coach', 'Coach B', 'coach.b@example.test');
  people.coachC = await person(gymId, null, 'Coach C', null);
  // Another gym's staff, never named or mailed by this gym's notice.
  others.push(await person(otherGymId, 'coach', 'Other Coach', 'other.coach@example.test'));
});
const everyone = () => [...Object.values(people), ...others];
/** Login emails as the account service reads them, one gym at a time, outside any transaction. */
const accounts = {
  async staffLogins(gym: string, roles: readonly StaffRole[]) {
    assertNoTransaction('test.staffLogins');
    reads.push('staffLogins');
    if (nobody) return [];
    const rows = everyone().filter(row => row.gymId === gym && row.email && row.role && roles.includes(row.role))
      .map(row => ({ userId: row.userId!, email: row.email! }));
    // The admin's address appears twice, the second time in another case and padded, as a second role could list it.
    return gym === gymId ? [...rows, { userId: people.admin.userId!, email: ' Admin@Example.TEST ' }] : rows;
  },
  async userEmail(gym: string, userId: string) {
    assertNoTransaction('test.userEmail');
    reads.push('userEmail');
    if (nobody) return null;
    return everyone().find(row => row.gymId === gym && row.userId === userId)?.email ?? null;
  },
};
/** Every address read, by method. */
let reads: string[];
let clock: TestClock, worker: FakeJobs, email: FakeEmail, mailer: boolean, notice: CoverNotice, service: ReturnType<typeof createScheduleService>;
/** No login is left to send to. */
let nobody: boolean;
/** Runs before each of the notice's transactions, to break in between two of them. */
let between: (() => Promise<void>) | undefined;
const scope: typeof database.forGym = async (gym, work) => { await between?.(); return database.forGym(gym, work); };
beforeEach(() => {
  clock = new TestClock('2026-03-01T00:00:00Z'); worker = new FakeJobs(clock); email = new FakeEmail(); mailer = true; reads = [];
  nobody = false; between = undefined;
  notice = createCoverNotice({ jobs: worker, accounts, scope, clock,
    prepare: async () => mailer ? { email, origin, gymName: 'Harbor Gym' } : null });
  createServerRegistry({ jobs: createCoverNoticeJobs(() => notice) }).registerJobs(worker, new Set());
  service = createScheduleService({ scope: database.forGym, clock, coverNotice: notice });
});
const as = (name: Name) => ({ gymId, actor: { kind: 'user' as const, userId: people[name].userId! } });
async function session(coach: Name = 'coachA') {
  const row = await factory('classSessions', gymId, { name: 'Evening Fundamentals', startsAt, endsAt, coachId: people[coach].profileId });
  await factory('classSessionPrograms', gymId, { sessionId: row.id, programId: program });
  return row;
}
const drain = async () => { while (await worker.runNext()) { /* run every due job */ } };
/** The class's sent audits in the order they were written (the test clock stands still, so not by `occurredAt`). */
const sent = (sessionId: string) => database.forGym(gymId, tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.targetId, sessionId), eq(auditEvents.action, 'schedule.cover.notice_sent')))
  .orderBy(auditEvents.createdAt, auditEvents.id));
const recipients = (to: string) => to.split(', ').sort();

describe('the request email', () => {
  it('reaches the other coaches, admins and owners once, with the class, its local time, the note and the link', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, { note: 'Away at a seminar' });
    expect(worker.jobs).toEqual([expect.objectContaining({ name: coverNoticeJob, payload: { requestId: coverRequest!.id, kind: 'requested' },
      options: expect.objectContaining({ gymId, timezone: 'America/New_York', idempotencyKey: `schedule.cover.requested:${coverRequest!.id}` }) })]);
    await drain();
    expect(email.messages).toHaveLength(1);
    const [message] = email.messages;
    // The owner, the admin (once, whatever the case) and coach B; never coach A, coach C (no login) or another gym's staff.
    expect(recipients(message!.to)).toEqual(['admin@example.test', 'coach.b@example.test', 'owner@example.test']);
    expect(message!.subject).toMatch(/^Cover needed: Evening Fundamentals on Mon, Mar 2, 2026 at 1:00\sPM$/u);
    for (const part of [message!.text, message!.html]) {
      expect(part).toContain('Coach A asked for someone to cover Evening Fundamentals');
      expect(part).toContain('Their note: Away at a seminar');
      expect(part).toContain(`${origin}/admin/schedule?session=${row.id}`);
      expect(part).not.toContain('other.coach@example.test');
      // Not every recipient can take the class, so the button only opens it.
      expect(part).toContain('Open the class');
      expect(part).not.toContain('to cover it');
    }
    expect((await sent(row.id)).map(audit => audit.after)).toEqual([{ requestId: coverRequest!.id, kind: 'requested', recipients: 3 }]);
  });
  it('sends one message when the same job runs twice', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    await drain();
    const context = { jobId: 'again', gymId, timezone: 'America/New_York', attempt: 2, clock };
    await notice.send({ requestId: coverRequest!.id, kind: 'requested' }, context);
    await Promise.all([notice.send({ requestId: coverRequest!.id, kind: 'requested' }, context),
      notice.send({ requestId: coverRequest!.id, kind: 'requested' }, context)]);
    expect(email.messages).toHaveLength(1);
    expect(await sent(row.id)).toHaveLength(1);
  });
  it('sends nothing for a request withdrawn, or a session cancelled, before its job runs', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    await service.withdrawCover(as('coachA'), row.id, { requestId: coverRequest!.id });
    const cancelled = await session(), asked = await service.requestCover(as('coachA'), cancelled.id, {});
    await service.changeSession(as('owner'), cancelled.id, 'cancel', { revision: asked.revision });
    await drain();
    expect(email.messages).toEqual([]);
    expect(worker.jobs.map(job => job.status)).toEqual(['completed', 'completed']);
    expect([...await sent(row.id), ...await sent(cancelled.id)]).toEqual([]);
  });
  it('sends nothing once the class has started', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    clock.set(startsAt);
    await drain();
    expect(email.messages).toEqual([]);
    expect(await sent(row.id)).toEqual([]);
    expect(coverRequest).not.toBeNull();
  });
});

describe('the cover email', () => {
  it('tells the coach who asked who covers the class', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    await drain();
    await service.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id });
    await drain();
    expect(email.messages).toHaveLength(2);
    const message = email.messages[1]!;
    expect(message.to).toBe('coach.a@example.test');
    expect(message.subject).toBe('Coach B is covering Evening Fundamentals on Mon, Mar 2, 2026');
    expect(message.text).toMatch(/Coach B is covering Evening Fundamentals on Mon, Mar 2, 2026 at 1:00\sPM/u);
    expect(message.text).toContain(`${origin}/admin/schedule?session=${row.id}`);
    expect((await sent(row.id)).map(audit => audit.after)).toEqual([
      { requestId: coverRequest!.id, kind: 'requested', recipients: 3 }, { requestId: coverRequest!.id, kind: 'covered', recipients: 1 }]);
  });
  it('sends nothing, without an error, when the coach who asked has no login', async () => {
    const row = await session('coachC'), { coverRequest } = await service.requestCover(as('admin'), row.id, {});
    await drain();
    await service.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id });
    await drain();
    // The request email still reaches everyone with a login; the cover email has nobody to go to.
    expect(email.messages.map(message => recipients(message.to))).toEqual([
      ['admin@example.test', 'coach.a@example.test', 'coach.b@example.test', 'owner@example.test']]);
    expect(worker.jobs.map(job => [job.payload, job.status])).toEqual([
      [{ requestId: coverRequest!.id, kind: 'requested' }, 'completed'], [{ requestId: coverRequest!.id, kind: 'covered' }, 'completed']]);
  });
  it('sends nothing, without an error, for a class cancelled after its cover and before the job runs', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    await drain();
    const covered = await service.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id });
    await service.changeSession(as('owner'), row.id, 'cancel', { revision: covered.revision });
    await drain();
    expect(email.messages.map(message => message.subject)).toEqual([expect.stringMatching(/^Cover needed/u)]);
    expect(worker.jobs.filter(job => job.name === coverNoticeJob).map(job => [job.payload, job.status])).toEqual([
      [{ requestId: coverRequest!.id, kind: 'requested' }, 'completed'], [{ requestId: coverRequest!.id, kind: 'covered' }, 'completed']]);
    expect((await sent(row.id)).map(audit => (audit.after as { kind: string }).kind)).toEqual(['requested']);
  });
  it('sends nothing, without an error, when a swap gives the class to another coach after its cover and before the job runs', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    await drain();
    const covered = await service.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id });
    await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachC.profileId, revision: covered.revision });
    const lines: string[] = [], previous = setLogSink(line => lines.push(line));
    try { await drain(); } finally { setLogSink(previous); }
    expect(email.messages.map(message => message.subject)).toEqual([expect.stringMatching(/^Cover needed/u)]);
    expect(worker.jobs.filter(job => job.name === coverNoticeJob).map(job => job.status)).toEqual(['completed', 'completed']);
    expect((await sent(row.id)).map(audit => (audit.after as { kind: string }).kind)).toEqual(['requested']);
    expect(lines.map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({ event: 'schedule.cover_notice_skipped',
      requestId: coverRequest!.id, kind: 'covered', reason: 'coach_changed' }));
  });
  it('sends the cover email when a swap gives the class back to the covering coach before the job runs', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    await drain();
    const covered = await service.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id });
    const swapped = await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachC.profileId, revision: covered.revision });
    await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachB.profileId, revision: swapped.revision });
    await drain();
    expect(email.messages).toHaveLength(2);
    expect(email.messages[1]).toMatchObject({ to: 'coach.a@example.test', subject: 'Coach B is covering Evening Fundamentals on Mon, Mar 2, 2026' });
  });
  describe('around a cancellation and a restore', () => {
    const coverJobs = () => worker.jobs.filter(job => job.name === coverNoticeJob);
    const kinds = async (sessionId: string) => (await sent(sessionId)).map(audit => (audit.after as { kind: string }).kind);
    const cancel = async (id: string, revision: number) => service.changeSession(as('owner'), id, 'cancel', { revision });
    const restore = async (id: string) => service.restoreSession(as('owner'), id, { revision: (await service.getSession(gymId, id)).revision });
    /** Coach A asks, the request email goes, and coach B covers. */
    async function coveredClass() {
      const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
      await drain();
      const covered = await service.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id });
      return { row, requestId: coverRequest!.id, covered };
    }

    it('sends the cover email a cancellation skipped once the class is restored, and only once', async () => {
      const { row, requestId, covered } = await coveredClass();
      await cancel(row.id, covered.revision);
      await drain();
      expect(email.messages).toHaveLength(1);
      const before = coverJobs().length;
      await restore(row.id);
      expect(coverJobs().slice(before)).toEqual([expect.objectContaining({ payload: { requestId, kind: 'covered' },
        options: expect.objectContaining({ idempotencyKey: `schedule.cover.covered:${requestId}:restored:1` }) })]);
      await drain();
      expect(email.messages).toHaveLength(2);
      expect(email.messages[1]).toMatchObject({ to: 'coach.a@example.test', subject: 'Coach B is covering Evening Fundamentals on Mon, Mar 2, 2026' });
      expect(await kinds(row.id)).toEqual(['requested', 'covered']);

      const jobs = coverJobs().length;
      await cancel(row.id, (await service.getSession(gymId, row.id)).revision);
      await restore(row.id);
      await drain();
      expect(coverJobs()).toHaveLength(jobs);
      expect(email.messages).toHaveLength(2);
    });
    it('sends the cover email a cancellation skipped once the class is restored, though the covering coach\'s own later request was withdrawn', async () => {
      const { row, requestId } = await coveredClass();
      await service.requestCover(as('coachB'), row.id, {});
      await cancel(row.id, (await service.getSession(gymId, row.id)).revision);
      await drain();
      expect(email.messages).toHaveLength(1);
      const before = coverJobs().length;
      await restore(row.id);
      expect(coverJobs().slice(before)).toEqual([expect.objectContaining({ payload: { requestId, kind: 'covered' },
        options: expect.objectContaining({ idempotencyKey: `schedule.cover.covered:${requestId}:restored:1` }) })]);
      await drain();
      expect(email.messages).toHaveLength(2);
      expect(email.messages[1]).toMatchObject({ to: 'coach.a@example.test', subject: 'Coach B is covering Evening Fundamentals on Mon, Mar 2, 2026' });
      expect(await kinds(row.id)).toEqual(['requested', 'covered']);
    });
    it('sends one cover email when the class is cancelled and restored before the job runs', async () => {
      const { row, covered } = await coveredClass();
      await cancel(row.id, covered.revision);
      await restore(row.id);
      await drain();
      expect(coverJobs().filter(job => (job.payload as { kind: string }).kind === 'covered').map(job => job.status)).toEqual(['completed', 'completed']);
      expect(email.messages.filter(message => message.to === 'coach.a@example.test')).toHaveLength(1);
      expect(email.messages).toHaveLength(2);
      expect(await kinds(row.id)).toEqual(['requested', 'covered']);
    });
    it('queues nothing when the covering coach no longer has the class', async () => {
      const { row, covered } = await coveredClass();
      const swapped = await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachC.profileId, revision: covered.revision });
      await cancel(row.id, swapped.revision);
      await drain();
      const jobs = coverJobs().length;
      await restore(row.id);
      expect(coverJobs()).toHaveLength(jobs);
    });
    it('queues no cover email for a request the cancellation withdrew', async () => {
      const row = await session(), asked = await service.requestCover(as('coachA'), row.id, {});
      await cancel(row.id, asked.revision);
      await restore(row.id);
      expect(coverJobs().filter(job => (job.payload as { kind: string }).kind === 'covered')).toEqual([]);
    });
    it('queues nothing when the cover email already went', async () => {
      const { row, covered } = await coveredClass();
      await drain();
      expect(await kinds(row.id)).toEqual(['requested', 'covered']);
      await cancel(row.id, covered.revision);
      const jobs = coverJobs().length;
      await restore(row.id);
      expect(coverJobs()).toHaveLength(jobs);
    });
  });
  it('goes to the coach who asked when a swap hands their class to another coach', async () => {
    const row = await session(), asked = await service.requestCover(as('coachA'), row.id, {});
    await drain();
    await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachB.profileId, revision: asked.revision });
    await drain();
    expect(email.messages.map(message => [message.to, message.subject])).toEqual([
      [expect.any(String), expect.stringMatching(/^Cover needed/u)],
      ['coach.a@example.test', 'Coach B is covering Evening Fundamentals on Mon, Mar 2, 2026']]);
  });
  it('goes to the coach who asked when a full update gives their class another coach, and drops the request email it overtook', async () => {
    const row = await session(), asked = await service.requestCover(as('coachA'), row.id, {});
    await service.updateSession(as('owner'), row.id, { name: row.name, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(),
      coachId: people.coachB.profileId, capacity: null, notes: null, programIds: [program], tagIds: [], revision: asked.revision });
    await drain();
    // The request was covered before its own email went, so only the cover email is sent.
    expect(email.messages.map(message => message.to)).toEqual(['coach.a@example.test']);
    expect(worker.jobs.map(job => job.status)).toEqual(['completed', 'completed']);
  });
  it('queues the cover email a swap skipped again when a swap gives the class back to the covering coach', async () => {
    const coverJobs = () => worker.jobs.filter(job => job.name === coverNoticeJob);
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    await drain();
    const covered = await service.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id });
    const swapped = await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachC.profileId, revision: covered.revision });
    await drain();
    expect(email.messages).toHaveLength(1);
    const before = coverJobs().length;
    const back = await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachB.profileId, revision: swapped.revision });
    expect(coverJobs().slice(before)).toEqual([expect.objectContaining({ payload: { requestId: coverRequest!.id, kind: 'covered' },
      options: expect.objectContaining({ idempotencyKey: `schedule.cover.covered:${coverRequest!.id}:swapped:${back.revision}` }) })]);
    await drain();
    expect(email.messages).toHaveLength(2);
    expect(email.messages[1]).toMatchObject({ to: 'coach.a@example.test', subject: 'Coach B is covering Evening Fundamentals on Mon, Mar 2, 2026' });
    expect((await sent(row.id)).map(audit => (audit.after as { kind: string }).kind)).toEqual(['requested', 'covered']);
  });
  it('queues it again when a full update gives the class back', async () => {
    const coverJobs = () => worker.jobs.filter(job => job.name === coverNoticeJob);
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    await drain();
    const covered = await service.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id });
    const swapped = await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachC.profileId, revision: covered.revision });
    await drain();
    const before = coverJobs().length;
    const updated = await service.updateSession(as('owner'), row.id, { name: row.name, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(),
      coachId: people.coachB.profileId, capacity: null, notes: null, programIds: [program], tagIds: [], revision: swapped.revision });
    expect(coverJobs().slice(before)).toEqual([expect.objectContaining({ payload: { requestId: coverRequest!.id, kind: 'covered' },
      options: expect.objectContaining({ idempotencyKey: `schedule.cover.covered:${coverRequest!.id}:swapped:${updated.revision}` }) })]);
    await drain();
    expect(email.messages).toHaveLength(2);
    expect(email.messages[1]!.to).toBe('coach.a@example.test');
  });
  it('queues nothing when the class comes back after its cover email went', async () => {
    const coverJobs = () => worker.jobs.filter(job => job.name === coverNoticeJob);
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    await drain();
    const covered = await service.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id });
    await drain();
    expect(email.messages).toHaveLength(2);
    const swapped = await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachC.profileId, revision: covered.revision });
    await drain();
    const before = coverJobs().length;
    await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachB.profileId, revision: swapped.revision });
    expect(coverJobs()).toHaveLength(before);
    await drain();
    expect(email.messages).toHaveLength(2);
  });
  it('writes the lost audit of an accepted cover email when a swap, or a cancellation, comes before the retry', async () => {
    for (const change of ['swap', 'cancel'] as const) {
      const messages = email.messages.length;
      const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
      await drain();
      const covered = await service.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id });
      // An earlier attempt's email was accepted, and its audit was never written.
      await createEmailDeliveries({ scope: database.forGym, clock }).send(gymId, coverNoticeKey('covered', coverRequest!.id), email,
        { to: 'coach.a@example.test', subject: 'Earlier attempt', html: '<p>Earlier attempt</p>', text: 'Earlier attempt' });
      if (change === 'swap') await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachC.profileId, revision: covered.revision });
      else await service.changeSession(as('owner'), row.id, 'cancel', { revision: covered.revision });
      const lines: string[] = [], previous = setLogSink(line => lines.push(line));
      try { await drain(); } finally { setLogSink(previous); }
      expect(email.messages.slice(messages).map(message => message.subject)).toEqual([expect.stringMatching(/^Cover needed/u), 'Earlier attempt']);
      const audits = [{ requestId: coverRequest!.id, kind: 'requested', recipients: 3 }, { requestId: coverRequest!.id, kind: 'covered', recipients: 1 }];
      expect((await sent(row.id)).map(audit => audit.after)).toEqual(audits);
      expect(lines.map(line => JSON.parse(line))).not.toContainEqual(expect.objectContaining({ event: 'schedule.cover_notice_skipped', kind: 'covered' }));
      await notice.send({ requestId: coverRequest!.id, kind: 'covered' }, { jobId: 'again', gymId, timezone: 'America/New_York', attempt: 2, clock });
      expect(await sent(row.id)).toHaveLength(2);
      expect(email.messages).toHaveLength(messages + 2);
    }
  });
});

describe('once the class has started', () => {
  /** Every job runs; answers what it logged. */
  async function logged() {
    const lines: string[] = [], previous = setLogSink(line => lines.push(line));
    try { await drain(); } finally { setLogSink(previous); }
    return lines.map(line => JSON.parse(line) as Record<string, unknown>);
  }
  const skipped = (requestId: string) => expect.objectContaining({ event: 'schedule.cover_notice_skipped', requestId, kind: 'covered', reason: 'session_started' });

  it('sends no cover email when a swap gives the class back to the covering coach', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    await drain();
    const covered = await service.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id });
    const swapped = await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachC.profileId, revision: covered.revision });
    await drain();
    clock.set(startsAt);
    await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachB.profileId, revision: swapped.revision });
    expect(await logged()).toContainEqual(skipped(coverRequest!.id));
    expect(email.messages.map(message => message.subject)).toEqual([expect.stringMatching(/^Cover needed/u)]);
    expect((await sent(row.id)).map(audit => (audit.after as { kind: string }).kind)).toEqual(['requested']);
  });
  it('sends no cover email when a swap covers a request nobody took', async () => {
    const row = await session(), asked = await service.requestCover(as('coachA'), row.id, {});
    await drain();
    clock.set(startsAt);
    await service.changeSession(as('owner'), row.id, 'coach', { coachId: people.coachB.profileId, revision: asked.revision });
    expect(await logged()).toContainEqual(skipped(asked.coverRequest!.id));
    expect(email.messages.map(message => message.subject)).toEqual([expect.stringMatching(/^Cover needed/u)]);
    expect((await sent(row.id)).map(audit => (audit.after as { kind: string }).kind)).toEqual(['requested']);
  });
});

describe('an accepted email whose audit was lost', () => {
  const context = () => ({ jobId: 'again', gymId, timezone: 'America/New_York', attempt: 2, clock });
  /** Once the key's email is accepted, `then` runs before the notice's next transaction, which is its audit's. */
  function onceAccepted(key: string, then: () => Promise<unknown>) {
    between = async () => {
      if (await createEmailDeliveries({ scope: database.forGym, clock }).state(gymId, key) !== 'accepted') return;
      between = undefined;
      await then();
    };
  }
  /** Coach A asks and, for the cover email, coach B covers; its job is still to run. */
  async function queued(kind: CoverNoticeKind) {
    const row = await session(), asked = await service.requestCover(as('coachA'), row.id, {});
    const requestId = asked.coverRequest!.id;
    let { revision } = asked;
    if (kind === 'covered') {
      await drain();
      ({ revision } = await service.coverSession(as('coachB'), row.id, { requestId }));
    }
    return { row, requestId, revision, key: coverNoticeKey(kind, requestId) };
  }
  /** The email is accepted, and the attempt dies before its audit. */
  async function lost(kind: CoverNoticeKind) {
    const notified = await queued(kind);
    onceAccepted(notified.key, async () => { throw new Error('Died before the audit'); });
    await drain();
    expect(worker.jobs.at(-1)).toMatchObject({ status: 'queued', attempt: 1 });
    expect(await audits(notified.row.id, kind)).toEqual([]);
    return notified;
  }
  const audits = async (sessionId: string, kind: CoverNoticeKind) => (await sent(sessionId))
    .map(audit => audit.after as { kind: string }).filter(after => after.kind === kind);
  const expected = (kind: CoverNoticeKind, requestId: string) => [{ requestId, kind, recipients: kind === 'requested' ? 3 : 1 }];
  const changes = {
    'the request is withdrawn': ({ row, requestId }) => service.withdrawCover(as('coachA'), row.id, { requestId }),
    'the class is cancelled': ({ row, revision }) => service.changeSession(as('owner'), row.id, 'cancel', { revision }),
    'the class has started': async () => clock.set(startsAt),
    'nobody is left to send to': async () => { nobody = true; },
    'the gym has no email settings': async () => { mailer = false; },
  } satisfies Record<string, (notified: Awaited<ReturnType<typeof queued>>) => Promise<unknown>>;

  it.each<[CoverNoticeKind, keyof typeof changes]>([
    ['requested', 'the request is withdrawn'], ['requested', 'the class is cancelled'], ['requested', 'the class has started'],
    ['requested', 'nobody is left to send to'], ['requested', 'the gym has no email settings'],
    // A cover email's cancelled class and changed coach are above.
    ['covered', 'the class has started'], ['covered', 'nobody is left to send to'], ['covered', 'the gym has no email settings'],
  ])('writes the audit of the %s email on a retry after %s', async (kind, change) => {
    const notified = await lost(kind), messages = email.messages.length;
    await changes[change](notified);
    clock.advance(1000);
    await drain();
    expect(worker.jobs.at(-1)).toMatchObject({ status: 'completed', attempt: 2 });
    expect(await audits(notified.row.id, kind)).toEqual(expected(kind, notified.requestId));
    await notice.send({ requestId: notified.requestId, kind }, context());
    expect(await audits(notified.row.id, kind)).toHaveLength(1);
    expect(email.messages).toHaveLength(messages);
  });
  it.each(coverNoticeKinds)('writes one audit when a second %s job runs between the acceptance and the audit', async kind => {
    const { row, requestId, key } = await queued(kind), messages = email.messages.length;
    onceAccepted(key, () => notice.send({ requestId, kind }, context()));
    await drain();
    expect(between).toBeUndefined();
    expect(await audits(row.id, kind)).toEqual(expected(kind, requestId));
    expect(email.messages).toHaveLength(messages + 1);
  });
  it.each(coverNoticeKinds)('writes one audit when two %s jobs find it lost at once', async kind => {
    const { row, requestId } = await lost(kind), messages = email.messages.length;
    await Promise.all([notice.send({ requestId, kind }, context()), notice.send({ requestId, kind }, context())]);
    expect(await audits(row.id, kind)).toEqual(expected(kind, requestId));
    expect(email.messages).toHaveLength(messages);
  });
});

describe('languages', () => {
  it('writes each staff recipient\'s notice in their own language, else the gym\'s, one message per language', async () => {
    const brazil = uuidv7();
    await factory('gyms', brazil, { timezone: 'America/Sao_Paulo', language: 'pt-BR', region: 'BR' });
    const asking = await person(brazil, 'coach', 'Ana', 'ana@example.test');
    const covering = await person(brazil, 'coach', 'Bruno', 'bruno@example.test');
    const owner = await person(brazil, 'owner', 'Olivia', 'olivia@example.test');
    await database.forGym(brazil, tx => tx.update(staffProfiles).set({ language: 'en' }).where(eq(staffProfiles.id, owner.profileId!)));
    others.push(asking, covering, owner);
    const lessons = (await factory('programs', brazil)).id;
    const row = await factory('classSessions', brazil, { name: 'Evening Fundamentals', startsAt, endsAt, coachId: asking.profileId });
    await factory('classSessionPrograms', brazil, { sessionId: row.id, programId: lessons });
    const actor = (who: Person) => ({ gymId: brazil, actor: { kind: 'user' as const, userId: who.userId! } });

    const { coverRequest } = await service.requestCover(actor(asking), row.id, {});
    await drain();
    expect(email.messages).toHaveLength(2);
    const to = (address: string) => email.messages.find(message => message.to === address)!;
    expect(to('olivia@example.test').subject).toMatch(/^Cover needed: Evening Fundamentals on /u);
    expect(to('bruno@example.test').subject).toMatch(/^Substituto necessário: Evening Fundamentals, .*mar.*15:00$/u);
    expect(to('bruno@example.test').html).toContain('lang="pt-BR"');
    expect(to('bruno@example.test').text).toContain('Abrir a aula');

    await service.coverSession(actor(covering), row.id, { requestId: coverRequest!.id });
    await drain();
    expect(email.messages).toHaveLength(3);
    expect(email.messages[2]).toMatchObject({ to: 'ana@example.test' });
    expect(email.messages[2]!.subject).toMatch(/^Bruno vai substituir na aula Evening Fundamentals, /u);
    const audits = await database.forGym(brazil, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.targetId, row.id), eq(auditEvents.action, 'schedule.cover.notice_sent')))
      .orderBy(auditEvents.createdAt, auditEvents.id));
    expect(audits.map(audit => audit.after)).toEqual([
      { requestId: coverRequest!.id, kind: 'requested', recipients: 2 }, { requestId: coverRequest!.id, kind: 'covered', recipients: 1 }]);
  });
  it('retries only a refused language, grouped as at first though a language changed meanwhile, and audits each send once', async () => {
    const brazil = uuidv7();
    await factory('gyms', brazil, { timezone: 'America/Sao_Paulo', language: 'pt-BR', region: 'BR' });
    const asking = await person(brazil, 'coach', 'Carla', 'carla@example.test');
    const reading = await person(brazil, 'coach', 'Davi', 'davi@example.test');
    const owner = await person(brazil, 'owner', 'Oscar', 'oscar@example.test');
    await database.forGym(brazil, tx => tx.update(staffProfiles).set({ language: 'en' }).where(eq(staffProfiles.id, owner.profileId!)));
    others.push(asking, reading, owner);
    const lessons = (await factory('programs', brazil)).id;
    const row = await factory('classSessions', brazil, { name: 'Evening Fundamentals', startsAt, endsAt, coachId: asking.profileId });
    await factory('classSessionPrograms', brazil, { sessionId: row.id, programId: lessons });
    await service.requestCover({ gymId: brazil, actor: { kind: 'user' as const, userId: asking.userId! } }, row.id, {});
    const audited = async () => (await database.forGym(brazil, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.targetId, row.id), eq(auditEvents.action, 'schedule.cover.notice_sent')))
      .orderBy(auditEvents.createdAt, auditEvents.id))).map(audit => (audit.after as { recipients: number }).recipients);

    // The first message is refused before acceptance; the other language's goes and is audited at once.
    email.respondNext(new DeliveryError('not_accepted', 'Connection refused'));
    await drain();
    expect(email.messages).toHaveLength(1);
    expect(await audited()).toEqual([1]);
    await database.forGym(brazil, tx => tx.update(staffProfiles).set({ language: 'pt-BR' }).where(eq(staffProfiles.id, owner.profileId!)));
    clock.advance(1000);
    await drain();
    expect(email.messages.map(message => message.to).sort()).toEqual(['davi@example.test', 'oscar@example.test']);
    expect(email.messages.find(message => message.to === 'oscar@example.test')!.subject).toMatch(/^Cover needed/u);
    expect(await audited()).toEqual([1, 1]);
  });
});

describe('reads and counts', () => {
  /** A Brazilian gym whose owner reads English: the coach who asks, and a coach reading the gym's Portuguese. */
  async function brazilian() {
    const brazil = uuidv7();
    await factory('gyms', brazil, { timezone: 'America/Sao_Paulo', language: 'pt-BR', region: 'BR' });
    const staff = async (role: StaffRole | null, language: string | null) => {
      const id = uuidv7(), added = await person(brazil, role, `Person ${id}`, `${id}@example.test`);
      if (language) await database.forGym(brazil, tx => tx.update(staffProfiles).set({ language }).where(eq(staffProfiles.id, added.profileId!)));
      others.push(added);
      return added;
    };
    const asking = await staff('coach', null), reading = await staff('coach', null), owner = await staff('owner', 'en');
    const lessons = (await factory('programs', brazil)).id;
    const row = await factory('classSessions', brazil, { name: 'Evening Fundamentals', startsAt, endsAt, coachId: asking.profileId });
    await factory('classSessionPrograms', brazil, { sessionId: row.id, programId: lessons });
    const ask = () => service.requestCover({ gymId: brazil, actor: { kind: 'user' as const, userId: asking.userId! } }, row.id, {});
    const audited = async () => (await database.forGym(brazil, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.targetId, row.id), eq(auditEvents.action, 'schedule.cover.notice_sent')))
      .orderBy(auditEvents.createdAt, auditEvents.id))).map(audit => (audit.after as { recipients: number }).recipients);
    const mailed = () => email.messages.flatMap(message => message.to.split(', ')).sort();
    return { gym: brazil, staff, asking, reading, owner, ask, audited, mailed };
  }
  const addresses = (...staff: Person[]) => staff.map(row => row.email!).sort();
  /** The mailer accepts the next message and refuses the one after it, before accepting it. */
  function refuseSecond() {
    const mailing = email, send = mailing.sendEmail.bind(mailing);
    mailing.sendEmail = async message => {
      mailing.sendEmail = send;
      const result = await send(message);
      mailing.respondNext(new DeliveryError('not_accepted', 'Connection refused'));
      return result;
    };
  }

  it('keeps only the languages of those who can receive the request in its job', async () => {
    const f = await brazilian();
    const admin = await f.staff('admin', 'pt-BR');
    await f.staff('front_desk', 'en');
    // A profile whose login no longer holds a role.
    await f.staff(null, 'en');
    await f.ask();
    expect((worker.jobs[0]!.payload as { languages: unknown }).languages)
      .toEqual({ gym: 'pt-BR', staff: { [f.owner.userId!]: 'en', [admin.userId!]: 'pt-BR' } });
  });
  it('reads the addresses once in an attempt, however many staff there are', async () => {
    const f = await brazilian();
    for (const language of ['en', 'pt-BR', 'en', 'pt-BR']) await f.staff('coach', language);
    await f.ask();
    email.respondNext(new DeliveryError('not_accepted', 'Connection refused'));
    await drain();
    expect(reads).toEqual(['staffLogins']);
    clock.advance(1000);
    await drain();
    expect(reads).toEqual(['staffLogins', 'staffLogins']);
    expect(f.mailed()).toHaveLength(6);
  });
  it('audits the people emailed when staff join between a partly refused send and its retry', async () => {
    const f = await brazilian();
    await f.ask();
    // Portuguese goes first and is refused; English is accepted.
    email.respondNext(new DeliveryError('not_accepted', 'Connection refused'));
    await drain();
    expect(f.mailed()).toEqual(addresses(f.owner));
    // Hired since: their language isn't in the job, so they read the gym's, the refused one.
    const late = await f.staff('coach', null);
    clock.advance(1000);
    await drain();
    expect(f.mailed()).toEqual(addresses(f.reading, f.owner, late));
    expect(await f.audited()).toEqual([1, 2]);
  });
  it('counts nobody who joins a language whose message already went', async () => {
    const f = await brazilian();
    // The gym's Portuguese is accepted; English, the second message, is refused.
    await f.ask();
    refuseSecond();
    await drain();
    expect(await f.audited()).toEqual([1]);
    const late = await f.staff('coach', null);
    clock.advance(1000);
    await drain();
    expect(f.mailed()).not.toContain(late.email);
    expect(await f.audited()).toEqual([1, 1]);
    expect(f.mailed()).toHaveLength(2);
  });
  it.each(['one', 'all'])('audits the people emailed when %s of those emailed leave before the retry of a refused language', async leaving => {
    const f = await brazilian(), second = await f.staff('coach', null);
    await f.ask();
    refuseSecond();
    await drain();
    expect(await f.audited()).toEqual([2]);
    f.reading.role = null;
    if (leaving === 'all') second.role = null;
    clock.advance(1000);
    await drain();
    expect(await f.audited()).toEqual([2, 1]);
    expect(f.mailed()).toEqual(addresses(f.reading, second, f.owner));
  });
  it('sends a job holding every profile\'s language, past a delivery record without a count, nothing twice', async () => {
    const f = await brazilian(), desk = await f.staff('front_desk', 'en');
    const { coverRequest } = await f.ask();
    // As an earlier release queued it, after its Portuguese message was accepted and before it was audited.
    const key = coverNoticeKey('requested', coverRequest!.id);
    const payload = { requestId: coverRequest!.id, kind: 'requested',
      languages: { gym: 'pt-BR', staff: { [f.owner.userId!]: 'en', [desk.userId!]: 'en', [uuidv7()]: 'pt-BR' } } };
    await createEmailDeliveries({ scope: database.forGym, clock }).send(f.gym, `${key}:pt-BR`, email,
      { to: f.reading.email!, subject: 'Earlier attempt', html: '<p>Earlier attempt</p>', text: 'Earlier attempt' });
    const context = { jobId: 'earlier', gymId: f.gym, timezone: 'America/Sao_Paulo', attempt: 2, clock };
    await notice.send(payload, context);
    await notice.send(payload, context);
    expect(email.messages.map(message => message.to)).toEqual([f.reading.email, f.owner.email]);
    expect(await f.audited()).toEqual([2]);
  });
});

describe('sending', () => {
  it('completes without sending or retrying when the gym has no email settings', async () => {
    mailer = false;
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    await service.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id });
    await drain();
    expect(email.messages).toEqual([]);
    expect(worker.jobs.map(job => [job.status, job.attempt])).toEqual([['completed', 1], ['completed', 1]]);
    expect(await sent(row.id)).toEqual([]);
  });
  it('retries a refusal before acceptance, and never resends a message that may have been accepted', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    email.respondNext(new DeliveryError('not_accepted', 'Connection refused'));
    await drain();
    expect(worker.jobs[0]).toMatchObject({ status: 'queued', attempt: 1 });
    expect(email.messages).toEqual([]);
    clock.advance(1000);
    await drain();
    expect(worker.jobs[0]).toMatchObject({ status: 'completed', attempt: 2 });
    expect(email.messages).toHaveLength(1);

    await service.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id });
    email.respondNext(new Error('Connection reset after DATA'));
    await drain();
    expect(worker.jobs[1]).toMatchObject({ status: 'completed', attempt: 1 });
    await notice.send({ requestId: coverRequest!.id, kind: 'covered' }, { jobId: 'again', gymId, timezone: 'America/New_York', attempt: 2, clock });
    expect(email.messages).toHaveLength(1);
    expect((await sent(row.id)).map(audit => (audit.after as { kind: string }).kind)).toEqual(['requested']);
  });
  it('commits the job with the change: a refused cover leaves no job', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    await expect(service.coverSession(as('coachA'), row.id, { requestId: coverRequest!.id })).rejects.toMatchObject({ code: 'conflict' });
    expect(worker.jobs.map(job => (job.payload as { kind: string }).kind)).toEqual(['requested']);
    const [stored] = await database.forGym(gymId, tx => tx.select().from(classSessions).where(eq(classSessions.id, row.id)));
    expect(stored!.coachId).toBe(people.coachA.profileId);
  });
});
