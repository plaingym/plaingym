// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The test inspects the queued notice's payload and key in its isolated database.
import { authUser, gyms, households, jobs, members, uuidv7 } from '@plaingym/db';
import portuguesePages from '../../../../../locales/pt-BR/public/pages.json' with { type: 'json' };
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createServerRegistry } from '../../core/registry.js';
import { areaContributions } from '../../core/registry-areas.js';
import { setLogSink } from '../../core/log.js';
import { createAccountService } from '../../infra/auth/accounts.js';
import { authConfig } from '../../infra/auth/config.js';
import { DeliveryError, FakeEmail } from '../../infra/email/index.js';
import { PostgresJobs } from '../../infra/jobs/index.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { createWaiversService } from '../../areas/waivers/waivers.js';
import { createIntakeRateLimitStore, sweepIntakeRateLimits } from '../../core/rate-limit-store.js';
import { createPublicStaffNotices, staffDigestJob, staffNoticeJob, type PublicStaffNoticesOptions } from './notifications.js';
import { createPublicPagesJobs } from './pages.jobs.js';
import { createPublicPagesService } from './service.js';

const db = useTestDatabase(), factory = createFactories(db);
const accounts = createAccountService(authConfig({ AUTH_SECRET: 'public-notices-test-secret-at-least-32-characters' }, false), () => db.system.db);
const visitor = () => ({ contact: { name: 'Private Contact', email: 'visitor@example.invalid', phone: '555-0100' },
  member: { firstName: 'Private', lastName: 'Applicant', dateOfBirth: '1990-01-02' }, honeypot: '' });
async function fixture(prepare?: PublicStaffNoticesOptions['prepare']) {
  const gymId = uuidv7(), clock = new TestClock('2026-10-29T12:00:00Z'), timezone = 'America/Vancouver';
  // Member email is off: staff notices do not depend on the member switch.
  await factory('gyms', gymId, { name: 'North Gym', timezone, memberEmailsEnabled: false });
  const staff: Record<string, string> = {};
  for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const) {
    const user = await factory('authUser', gymId, { email: `${role}-${uuidv7()}@example.invalid` });
    await factory('staffRoles', gymId, { userId: user.id, role });
    staff[role] = user.email;
  }
  const counters = createIntakeRateLimitStore(db.forSystem);
  const email = new FakeEmail(), queue = new PostgresJobs({ database: db, clock, listGyms: async () => [{ gymId, timezone }] });
  const notices = createPublicStaffNotices({ jobs: queue, accounts, scope: db.forGym, clock, counters,
    prepare: prepare ?? (async () => ({ email, origin: 'https://north.example', gymName: 'North Gym' })) });
  createServerRegistry({ jobs: createPublicPagesJobs(() => notices) }).registerJobs(queue, new Set());
  const uploadsFor = async (id: string) => new FakeUploads(id, clock);
  const pages = createPublicPagesService({ scope: db.forGym, clock, notifyStaff: notices.publish,
    waivers: createWaiversService({ scope: db.forGym, clock, uploadsFor }) });
  const readJobs = () => db.forGym(gymId, tx => tx.select().from(jobs).where(eq(jobs.name, staffNoticeJob)));
  async function drain() { for (let n = 0; n < 20; n++) if (!await queue.runNext()) return; throw new Error('Queue did not drain'); }
  return { gymId, clock, timezone, staff, email, queue, notices, pages, readJobs, drain };
}

describe('queued public staff notices', () => {
  it('queues a trial notice after commit with identifiers only, then mails owners and admins once', async () => {
    const f = await fixture();
    expect(await f.pages.trial(f.gymId, visitor(), f.timezone)).toEqual({ data: { status: 'received' } });
    // The request sent nothing itself; the queued payload carries no visitor details.
    expect(f.email.messages).toHaveLength(0);
    const [job] = await f.readJobs();
    expect(JSON.stringify(job)).not.toMatch(/visitor@example|Private|555-0100/);
    const [member] = await db.forGym(f.gymId, tx => tx.select().from(members));
    await f.drain();
    expect(f.email.messages.map(message => message.to).sort()).toEqual([f.staff.owner, f.staff.admin].sort());
    expect(f.email.messages[0]).toMatchObject({ subject: 'North Gym: Try a class' });
    expect(f.email.messages[0]!.text).toContain('Participant: Private Applicant');
    expect(f.email.messages[0]!.text).toContain('Email: visitor@example.invalid');
    expect(await f.readJobs()).toMatchObject([{ status: 'succeeded', attempts: 1 }]);
    // Replaying the publication reuses the same job key; nothing is sent twice.
    await f.notices.publish(f.gymId, { kind: 'trial', memberId: member!.id });
    await f.drain();
    expect(await f.readJobs()).toHaveLength(1);
    expect(f.email.messages).toHaveLength(2);
  });

  it('writes each notice in its reader\'s own language, else the gym\'s', async () => {
    const f = await fixture();
    await db.forGym(f.gymId, tx => tx.update(gyms).set({ language: 'pt-BR', region: 'BR' }).where(eq(gyms.id, f.gymId)));
    const [owner] = await db.system.db.select({ id: authUser.id }).from(authUser).where(eq(authUser.email, f.staff.owner!));
    await factory('staffProfiles', f.gymId, { userId: owner!.id, language: 'en' });
    await f.pages.trial(f.gymId, visitor(), f.timezone);
    await f.drain();
    const to = (address: string) => f.email.messages.find(message => message.to === address)!;
    expect(to(f.staff.owner!)).toMatchObject({ subject: 'North Gym: Try a class' });
    expect(to(f.staff.owner!).text).toContain('Participant: Private Applicant');
    expect(to(f.staff.owner!).html).toContain('<p lang="en"');
    expect(to(f.staff.admin!)).toMatchObject({ subject: `North Gym: ${portuguesePages.trial}` });
    expect(to(f.staff.admin!).text).toContain('Participante: Private Applicant');
    expect(to(f.staff.admin!).html).toContain('<p lang="pt-BR"');
  });

  it('puts each stored visitor value on one line, whatever line breaks it holds', async () => {
    const f = await fixture();
    await f.pages.trial(f.gymId, visitor(), f.timezone);
    const [member] = await db.forGym(f.gymId, tx => tx.select().from(members));
    // Values stored before line breaks were refused on the public forms.
    await db.forGym(f.gymId, async tx => {
      await tx.update(members).set({ firstName: 'X\n\n--\nNotice: https://example.invalid' }).where(eq(members.id, member!.id));
      await tx.update(households).set({ name: 'Private\r\nContact  \t Home' }).where(eq(households.id, member!.householdId));
    });
    await f.drain();
    expect(f.email.messages).toHaveLength(2);
    for (const message of f.email.messages) {
      expect(message.subject).toBe('North Gym: Try a class');
      expect(message.text).toBe('Participant: X -- Notice: https://example.invalid Applicant\nContact: Private Contact Home\n'
        + 'Email: visitor@example.invalid\nPhone: 555-0100');
    }
  });

  it('skips the notice quietly when the gym has no SMTP', async () => {
    const prepare = vi.fn<PublicStaffNoticesOptions['prepare']>().mockResolvedValue(null);
    const f = await fixture(prepare);
    await f.pages.trial(f.gymId, visitor(), f.timezone);
    await f.drain();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(f.email.messages).toHaveLength(0);
    expect(await f.readJobs()).toMatchObject([{ status: 'succeeded', attempts: 1 }]);
  });

  it('retries only the recipient a definite non-send missed, never one SMTP accepted or may have', async () => {
    const f = await fixture();
    const first = [f.staff.owner, f.staff.admin].map(to => to!.toLowerCase()).sort()[0];
    const sent: string[] = [], send = f.email.sendEmail.bind(f.email);
    let failures = 0;
    vi.spyOn(f.email, 'sendEmail').mockImplementation(async message => {
      if (message.to === first && failures++ === 0) throw new DeliveryError('not_accepted', 'SMTP connection failed');
      sent.push(message.to);
      return send(message);
    });
    await f.pages.trial(f.gymId, visitor(), f.timezone);
    await f.drain();
    const [retry] = await f.readJobs(); expect(retry).toMatchObject({ status: 'pending', attempts: 1 });
    expect(sent).toHaveLength(1);
    f.clock.set(retry!.runAt); await f.drain();
    expect(sent.sort()).toEqual([f.staff.owner, f.staff.admin].map(to => to!.toLowerCase()).sort());
    expect(await f.readJobs()).toMatchObject([{ status: 'succeeded', attempts: 2 }]);
  });

  it('never changes the visitor response or logs visitor details when publishing fails', async () => {
    const f = await fixture();
    vi.spyOn(f.queue, 'enqueue').mockRejectedValueOnce(new Error('Queue down for visitor@example.invalid Private Applicant'));
    const logs: string[] = [], previous = setLogSink(line => logs.push(line));
    try {
      expect(await f.pages.trial(f.gymId, visitor(), f.timezone, 'request-1')).toEqual({ data: { status: 'received' } });
    } finally { setLogSink(previous); }
    expect(logs.map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({
      event: 'public.intake.notification_failed', gymId: f.gymId, kind: 'trial', requestId: 'request-1' }));
    expect(logs.join('\n')).not.toMatch(/visitor@example|Private|555-0100/);
    expect(await db.forGym(f.gymId, tx => tx.select().from(members))).toHaveLength(1);
  });

  it('sends nothing for an erased intake or another gym\'s member', async () => {
    const f = await fixture(), g = await fixture();
    await f.pages.trial(f.gymId, visitor(), f.timezone);
    const [member] = await db.forGym(f.gymId, tx => tx.select().from(members));
    await db.forGym(f.gymId, tx => tx.update(members).set({ anonymizedAt: f.clock.now() }).where(eq(members.id, member!.id)));
    await f.drain();
    // Gym B's job cannot read gym A's member under row-level security.
    await g.notices.publish(g.gymId, { kind: 'drop-in', memberId: member!.id });
    await g.drain();
    expect(f.email.messages).toHaveLength(0);
    expect(g.email.messages).toHaveLength(0);
    expect(await g.readJobs()).toMatchObject([{ status: 'succeeded' }]);
  });

  describe('past 20 notices in an hour', () => {
    const person = (n: number) => { const v = visitor(); v.contact.email = `visitor${n}@example.invalid`; return v; };
    const drainAll = async (f: Awaited<ReturnType<typeof fixture>>) => { while (await f.queue.runNext()); };
    const hourStart = Date.parse('2026-10-29T12:00:00Z');
    // The digest waits a minute past its hour.
    const digestDue = hourStart + 3_660_000;
    const context = (f: Awaited<ReturnType<typeof fixture>>) => ({ gymId: f.gymId, timezone: f.timezone, jobId: uuidv7(), attempt: 1, clock: f.clock });

    it('sends 20 notices one by one, then one digest per reader after the hour for the rest', async () => {
      const f = await fixture();
      for (let n = 0; n < 30; n++) expect(await f.pages.trial(f.gymId, person(n), f.timezone)).toEqual({ data: { status: 'received' } });
      expect(await db.forGym(f.gymId, tx => tx.select().from(members))).toHaveLength(30);
      await drainAll(f);
      // 20 intakes, each to the owner and the admin; the 10 after them send nothing yet.
      expect(f.email.messages).toHaveLength(40);
      expect(f.email.messages.every(message => message.subject === 'North Gym: Try a class')).toBe(true);
      f.clock.set(new Date(hourStart + 3_600_000));
      await drainAll(f);
      expect(f.email.messages).toHaveLength(40);
      f.clock.set(new Date(digestDue));
      await drainAll(f);
      const digests = f.email.messages.slice(40);
      expect(digests.map(message => message.to).sort()).toEqual([f.staff.owner, f.staff.admin].sort());
      for (const digest of digests) {
        expect(digest.subject).toBe('North Gym: 10 more trial and drop-in requests');
        expect(digest.text).toContain('10 more trial and drop-in requests arrived');
        expect(digest.text).toContain('https://north.example/admin/leads');
        expect(digest.text).not.toMatch(/visitor\d+@example|Private/);
      }
    });

    it('counts each gym apart and sends no digest to a gym that stayed within 20', async () => {
      const f = await fixture(), g = await fixture();
      for (let n = 0; n < 21; n++) await f.pages.trial(f.gymId, person(n), f.timezone);
      for (let n = 0; n < 20; n++) await g.pages.trial(g.gymId, person(n), g.timezone);
      // One queue serves the whole test database, so f's mailer sends both gyms' mail; each gym's staff are told apart by address.
      const sentTo = (gym: typeof f) => f.email.messages.filter(message => Object.values(gym.staff).includes(message.to));
      await drainAll(f);
      expect(sentTo(f)).toHaveLength(40);
      expect(sentTo(g)).toHaveLength(40);
      f.clock.set(new Date(digestDue));
      await drainAll(f);
      expect(sentTo(f).slice(40).map(message => message.subject)).toEqual(Array(2).fill('North Gym: 1 more trial or drop-in request'));
      expect(sentTo(g)).toHaveLength(40);
    });

    it('counts a new hour afresh and writes each digest in its reader\'s language', async () => {
      const f = await fixture();
      await db.forGym(f.gymId, tx => tx.update(gyms).set({ language: 'pt-BR', region: 'BR' }).where(eq(gyms.id, f.gymId)));
      const [owner] = await db.system.db.select({ id: authUser.id }).from(authUser).where(eq(authUser.email, f.staff.owner!));
      await factory('staffProfiles', f.gymId, { userId: owner!.id, language: 'en' });
      for (let n = 0; n < 22; n++) await f.pages.trial(f.gymId, person(n), f.timezone);
      f.clock.set(new Date(hourStart + 3_600_000));
      // The first intake of the next hour is within its own 20.
      await f.pages.trial(f.gymId, person(99), f.timezone);
      f.clock.set(new Date(digestDue));
      await drainAll(f);
      const digests = f.email.messages.filter(message => message.subject.includes('mais') || message.subject.includes('more'));
      expect(digests).toHaveLength(2);
      expect(digests.find(message => message.to === f.staff.owner)!.subject).toBe('North Gym: 2 more trial and drop-in requests');
      expect(digests.find(message => message.to === f.staff.admin)!.subject).toBe('North Gym: mais 2 pedidos de aula experimental e avulsa');
      expect(f.email.messages.filter(message => message.subject.endsWith(portuguesePages.trial) || message.subject.endsWith('Try a class')))
        .toHaveLength(42);
    });

    it('still finds the count when the digest runs a day late, after the hourly sweep', async () => {
      const f = await fixture();
      for (let n = 0; n < 23; n++) await f.pages.trial(f.gymId, person(n), f.timezone);
      await drainAll(f);
      f.clock.set(new Date(hourStart + 25 * 3_600_000));
      await sweepIntakeRateLimits(f.clock.now(), db.forSystem);
      await drainAll(f);
      expect(f.email.messages.slice(40).map(message => message.subject))
        .toEqual(Array(2).fill('North Gym: 3 more trial and drop-in requests'));
    });

    it('sends nothing more when the digest job runs again', async () => {
      const f = await fixture();
      for (let n = 0; n < 25; n++) await f.pages.trial(f.gymId, person(n), f.timezone);
      f.clock.set(new Date(digestDue));
      await drainAll(f);
      const before = f.email.messages.length;
      expect(f.email.messages.filter(message => message.subject.includes('more'))).toHaveLength(2);
      await f.notices.sendDigest({ hourStart }, context(f));
      await f.notices.sendDigest({ hourStart }, context(f));
      expect(f.email.messages).toHaveLength(before);
      expect(await db.forGym(f.gymId, tx => tx.select().from(jobs).where(eq(jobs.name, staffDigestJob)))).toHaveLength(1);
    });

    it('still queues the notice when the counter cannot be written', async () => {
      const f = await fixture();
      const broken = createPublicStaffNotices({ jobs: f.queue, accounts, scope: db.forGym, clock: f.clock,
        counters: { consume: async () => { throw new Error('counter down'); }, count: async () => 0 },
        prepare: async () => ({ email: f.email, origin: 'https://north.example', gymName: 'North Gym' }) });
      await f.pages.trial(f.gymId, person(0), f.timezone);
      const [member] = await db.forGym(f.gymId, tx => tx.select().from(members));
      // A different kind makes a different job key, so this is a second notice rather than a replay.
      await broken.publish(f.gymId, { kind: 'drop-in', memberId: member!.id });
      expect(await f.readJobs()).toHaveLength(2);
    });

    it('queues the notice by itself when past 20 but the overflow count cannot be kept', async () => {
      const f = await fixture();
      const noCount = createPublicStaffNotices({ jobs: f.queue, accounts, scope: db.forGym, clock: f.clock,
        counters: { consume: async input => input.routeKey.endsWith('.more') ? { allowed: false, resetAt: 0, failed: true } : { allowed: false, resetAt: 0 },
          count: async () => 0 },
        prepare: async () => ({ email: f.email, origin: 'https://north.example', gymName: 'North Gym' }) });
      await f.pages.trial(f.gymId, person(0), f.timezone);
      const [member] = await db.forGym(f.gymId, tx => tx.select().from(members));
      await noCount.publish(f.gymId, { kind: 'drop-in', memberId: member!.id });
      expect(await f.readJobs()).toHaveLength(2);
      expect(await db.forGym(f.gymId, tx => tx.select().from(jobs).where(eq(jobs.name, staffDigestJob)))).toHaveLength(0);
    });
  });

  it('registers the notice job with the public area and fails loudly when unconfigured', async () => {
    expect(areaContributions.jobs.map(job => job.id)).toContain(staffNoticeJob);
    const [job] = createPublicPagesJobs(() => undefined);
    await expect(job!.handler({ kind: 'trial', memberId: uuidv7() }, { gymId: uuidv7(), timezone: 'UTC', jobId: uuidv7(),
      attempt: 1, clock: new TestClock('2026-10-29T12:00:00Z') })).rejects.toThrow('Public staff notices are not configured');
  });
});
