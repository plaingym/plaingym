// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, lte } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { attendances, auditEvents, classSessions, households, invoices, kioskDevices, members, paymentAttempts } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { addDays, localDate, localMidnight, startOfWeek } from '@plaingym/shared/time';
import { createDisplayDocumentService } from '../../areas/displays/documents.js';
import { adultBornOnOrBefore, createLeaderboardQuery, createLeaderboardSettingsService, leaderboardSources } from '../../areas/displays/leaderboard.js';
import { createDisplayLinkService } from '../../areas/displays/link.js';
import { createKioskCheckin } from '../../areas/kiosk/standing/checkin.js';
import { createTimerService } from '../../areas/timers/service.js';
import { TestClock } from '../../core/clock.js';
import { parseEncryptionKey } from '../../core/secrets.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { createDemoPool } from '../pool.js';
import { demoUploads } from '../uploads.js';
import { createMembersService } from '../../areas/members/members.js';
import { demoStudent } from '../identities.js';
import { checkInTimes, demoAvatars, demoBoardCounts, demoHiddenMember, demoKioskMembers, demoPoster,
  demoStudentName, demoVisitsPerDay, displaysSeed, displaysSeeded, displaysToppedUp, topUpBoardCheckIns } from './displays.js';
import { demoCreed, demoRules, demoTimers } from './flavours/bjj.js';
import { topUpBirthday } from './member-notes.js';
import { demoPin, memberKey } from './members.js';
import { matHarness } from './mat.fixture.test-helper.js';
import { baseEnv, pinKey, portalFixture, studentRows } from './portal.fixture.test-helper.js';

const db = useTestDatabase(), mat = matHarness(db);
const context = (gymId: string) => ({ gymId, timezone: 'UTC', enabledModules: new Set<string>() });
/** The places of a week long enough to hold every count: one tie, between the eighth and ninth. */
const places = [1, 2, 3, 4, 5, 6, 7, 8, 8, 10];
/** The most open training check-ins any member holds on one day. */
function busiestDay(week: Awaited<ReturnType<typeof weekCheckIns>>) {
  const days = new Map<string, number>();
  for (const { visit } of week) if (visit.sessionId === null) {
    const day = `${visit.memberId} ${localDate(visit.occurredAt, 'UTC')}`;
    days.set(day, (days.get(day) ?? 0) + 1);
  }
  return Math.max(0, ...days.values());
}

/** The open training check-ins dated while the gym is closed. */
const whileClosed = (week: Awaited<ReturnType<typeof weekCheckIns>>) => week.filter((row) => row.visit.sessionId === null
  && (row.visit.occurredAt.getUTCHours() < 6 || row.visit.occurredAt.getUTCHours() > 20));

const board = (gymId: string, now: Date) => createLeaderboardQuery({ scope: db.forGym })(gymId, 'UTC', { includeMinors: false, now });
/** The board's entries with the member ID as the photo of each one whose photo shows. */
const photoBoard = async (gymId: string, now: Date) => (await createLeaderboardQuery({ scope: db.forGym })(gymId, 'UTC',
  { includeMinors: false, now, photo: (source) => source.memberId })).entries;
/** Every check-in recorded at the gym since the week of `now` began, with the member it belongs to. */
async function weekCheckIns(gymId: string, now: Date) {
  const from = localMidnight(startOfWeek(localDate(now, 'UTC')), 'UTC');
  const rows = await db.forGym(gymId, (tx) => tx.select({ visit: attendances, member: members }).from(attendances)
    .innerJoin(members, and(eq(members.gymId, attendances.gymId), eq(members.id, attendances.memberId)))
    .where(and(eq(attendances.gymId, gymId), inArray(attendances.source, [...leaderboardSources]))));
  return rows.filter((row) => row.visit.occurredAt >= from);
}
async function expectFullBoard(gymId: string, now: Date) {
  const { entries } = await board(gymId, now);
  expect(entries).toHaveLength(10);
  expect(entries.map((entry) => `${entry.firstName} ${entry.lastInitial}`)).not.toContain('Kenji W.');
  const week = await weekCheckIns(gymId, now);
  expect(week.filter((row) => row.visit.occurredAt > now)).toEqual([]);
  expect(busiestDay(week)).toBeLessThanOrEqual(demoVisitsPerDay);
  const today = localDate(now, 'UTC'), adultsBorn = adultBornOnOrBefore(today);
  // The board, the hidden adult and the two below it; on a Monday the kiosk members may have nothing yet.
  expect(new Set(week.filter((row) => row.member.dateOfBirth! <= adultsBorn).map((row) => row.member.id)).size)
    .toBeGreaterThanOrEqual(today === startOfWeek(today) ? 11 : 13);
  // A visitor's kiosk check-in of these adults, or with the student's QR code, still counts today: the seed writes no
  // open-mat visit of theirs today.
  expect(week.filter((row) => [...demoKioskMembers, demoStudentName].includes(memberKey(row.member)) && row.visit.sessionId === null
    && localDate(row.visit.occurredAt, 'UTC') === today)).toEqual([]);
  // From Tuesday on, one more visit of either kiosk adult shows on the board: each holds the tenth place's count at least.
  if (today !== startOfWeek(today)) for (const name of demoKioskMembers)
    expect(week.filter((row) => memberKey(row.member) === name).length, name).toBeGreaterThanOrEqual(entries.at(-1)!.count);
  // The hidden adult checks in often enough for a place and is still left off.
  const hidden = week.filter((row) => `${row.member.firstName} ${row.member.lastName}` === demoHiddenMember);
  expect(hidden[0]!.member.leaderboardHidden).toBe(true);
  expect(hidden.length).toBeGreaterThanOrEqual(entries.at(-1)!.count);
  return week;
}

describe('demo displays seed', { timeout: 90_000 }, () => {
  it('gives a new demo gym a display link, a full leaderboard, two timers and three documents', async () => {
    const clock = new TestClock('2026-12-06T20:00:00Z'), uploads = new Map<string, FakeUploads>();
    const { gymId } = await portalFixture(db, false, clock, uploads).service.create(), now = clock.now();
    expect(localDate(now, 'UTC')).toBe(addDays(startOfWeek(localDate(now, 'UTC')), 6));

    const week = await expectFullBoard(gymId, now);
    expect(new Set(week.map((row) => localDate(row.visit.occurredAt, 'UTC'))).size).toBeGreaterThanOrEqual(5);
    const standings = (await board(gymId, now)).entries;
    expect(standings.map((entry) => entry.place)).toEqual(places);
    // The hidden adult checks in as often as the best of the board.
    expect(week.filter((row) => memberKey(row.member) === demoHiddenMember).length).toBeGreaterThanOrEqual(standings[1]!.count);
    expect((await createDisplayLinkService({ scope: db.forGym }).read(gymId)).link).not.toBeNull();
    expect(await createLeaderboardSettingsService({ scope: db.forGym }).read(gymId))
      .toMatchObject({ enabled: true, includeMinors: false, style: 'podium', showPhotos: true });

    // Most of the board shows an avatar, a few show initials, and the student is on the podium with theirs.
    const entries = await photoBoard(gymId, now), people = createMembersService({ scope: db.forGym, clock });
    expect(entries.filter((entry) => entry.photo).length).toBeGreaterThanOrEqual(7);
    expect(entries.filter((entry) => !entry.photo).length).toBeGreaterThanOrEqual(1);
    expect(entries[2]).toMatchObject({ place: 3, firstName: demoStudent.firstName });
    expect(entries.find((entry) => entry.firstName === 'Rosa')?.photo ?? null).toBeNull();
    const student = entries[2]!.photo!, photographed = await db.forGym(gymId, (tx) => tx.select().from(members));
    for (const [name, avatar] of demoAvatars) {
      const row = photographed.find((member) => memberKey(member) === name)!;
      expect(row.photoKey, name).toMatch(new RegExp(`^${gymId}/members/${row.id}/`));
      expect(row.leaderboardPhoto, name).toBe(avatar.onBoard);
      expect((await uploads.get(gymId)!.head(row.photoKey!))?.contentType, name).toBe('image/webp');
    }
    // The student turns the photo off in the portal: the board shows their initials at the next read.
    const studentMember = await people.getMember(gymId, student);
    await people.changeMemberLeaderboardPhoto({ gymId, actor: { kind: 'system' } }, student, { showPhoto: false, revision: studentMember.revision }, 'portal');
    expect((await photoBoard(gymId, now))[2]).toMatchObject({ firstName: demoStudent.firstName, initials: 'AS', photo: null });
    const timers = await createTimerService({ scope: db.forGym }).list(gymId);
    expect(timers.map(({ name, rounds, roundSeconds, restSeconds, prepSeconds, warningSeconds }) =>
      ({ name, rounds, roundSeconds, restSeconds, prepSeconds, warningSeconds }))).toEqual(demoTimers);
    // The gym's history never runs ahead of the time it was seeded.
    const history = await db.forGym(gymId, (tx) => tx.select().from(auditEvents));
    expect(history.filter((row) => row.occurredAt > now)).toEqual([]);

    const files = uploads.get(gymId)!;
    const documents = createDisplayDocumentService({ scope: db.forGym, uploadsFor: async () => files });
    const listed = await documents.list(gymId);
    expect(listed.map((document) => [document.kind, document.title])).toEqual([
      ['text', demoCreed.title], ['pdf', demoRules.title], ['image', demoPoster.title]]);
    expect(listed[0]!.body).toBe(demoCreed.body);
    expect(listed[1]!.file).toMatchObject({ contentType: 'application/pdf', pages: 1 });
    expect(listed[2]!.file).toMatchObject({ contentType: 'image/png' });
    // Both files stay far inside the smallest allowance a demo gym's uploads have.
    for (const document of listed.slice(1)) {
      expect(document.file!.bytes).toBeLessThanOrEqual(512 * 1024);
      const file = await documents.file(gymId, document.id);
      expect((await new Response(file.body).arrayBuffer()).byteLength).toBe(document.file!.bytes);
    }
    await expect(demoUploads(files).put(`${gymId}/displays/documents/visitor.pdf`, new Uint8Array([1]), 'application/pdf'))
      .rejects.toMatchObject({ code: 'forbidden' });
  });

  it('fits the week\'s check-ins into the first minutes of a Monday', async () => {
    const clock = new TestClock('2026-11-30T00:05:00Z');
    const { gymId } = await mat.fixture(clock).service.create(), now = clock.now(), files = new FakeUploads(gymId, clock);
    await displaysSeed({ scope: db.forGym, clock, uploadsFor: async () => files }).run(context(gymId));
    const week = await expectFullBoard(gymId, now);
    expect(new Set(week.map((row) => localDate(row.visit.occurredAt, 'UTC')))).toEqual(new Set(['2026-11-30']));
    // One day can't hold the week's counts.
    expect((await board(gymId, now)).entries[0]!.count).toBeLessThan(demoBoardCounts[0]);
  });

  it('keeps a gym filled on a Tuesday to two check-ins a member a day, at opening times, with ten places', async () => {
    const clock = new TestClock('2026-12-01T12:00:00Z');
    const { gymId } = await mat.fixture(clock).service.create(), now = clock.now(), files = new FakeUploads(gymId, clock);
    await displaysSeed({ scope: db.forGym, clock, uploadsFor: async () => files }).run(context(gymId));
    const week = await expectFullBoard(gymId, now), open = week.filter((row) => row.visit.sessionId === null);
    expect(busiestDay(week)).toBe(demoVisitsPerDay);
    expect(open.filter((row) => row.visit.occurredAt.getUTCHours() < 6 || row.visit.occurredAt.getUTCHours() > 20)).toEqual([]);
    // The student's visits are Monday's alone, and not a week's worth of them.
    const own = open.filter((row) => memberKey(row.member) === demoStudentName);
    expect(own.length).toBeLessThanOrEqual(demoVisitsPerDay);
    expect(own.every((row) => localDate(row.visit.occurredAt, 'UTC') === '2026-11-30')).toBe(true);
    // The places keep a shape: no more than two share the lead.
    expect((await board(gymId, now)).entries.filter((entry) => entry.place === 1).length).toBeLessThanOrEqual(2);
    expect((await photoBoard(gymId, now)).slice(0, 3).filter((entry) => entry.photo).length).toBeGreaterThanOrEqual(2);
  });

  // Only Monday has times to fill, beside its class visits: with everyone given the same, all ten would share the podium
  // and the board would no longer fit a TV.
  it('keeps most of the board off the podium of a gym filled early on a Tuesday', async () => {
    const clock = new TestClock('2026-12-01T00:30:00Z');
    const { gymId } = await portalFixture(db, false, clock).service.create(), now = clock.now();
    await expectFullBoard(gymId, now);
    const steps = (await photoBoard(gymId, now)).filter((entry) => entry.place <= 3);
    expect(steps.length).toBeLessThanOrEqual(6);
    expect(steps.filter((entry) => entry.photo).length).toBeGreaterThanOrEqual(2);
  });

  it.each(['2026-11-30T12:00:00Z', '2026-12-02T14:00:00Z', '2026-12-04T09:00:00Z', '2026-12-06T20:00:00Z'])(
    'fills every board style on any weekday, here %s', async (at) => {
      const clock = new TestClock(at);
      const { gymId } = await mat.fixture(clock).service.create(), now = clock.now(), files = new FakeUploads(gymId, clock);
      await displaysSeed({ scope: db.forGym, clock, uploadsFor: async () => files }).run(context(gymId));
      const full = await board(gymId, now), today = full.days.indexOf(full.today);
      // List, Podium, Pips, Week grid and Race: ten places, three on the podium with their avatars.
      expect(full.entries).toHaveLength(10);
      expect(busiestDay(await weekCheckIns(gymId, now))).toBeLessThanOrEqual(demoVisitsPerDay);
      expect((await photoBoard(gymId, now)).slice(0, 3).filter((entry) => entry.photo).length).toBeGreaterThanOrEqual(2);
      // Gym pulse: check-ins on every day so far, and last week's to compare with.
      expect(full.totals.thisWeek.slice(0, today + 1).every((count) => count > 0), full.totals.thisWeek.join()).toBe(true);
      expect(full.totals.lastWeek.reduce((sum, count) => sum + count, 0)).toBeGreaterThan(0);
      expect(full.totals.lastWeekToDate).toBeGreaterThan(0);
    });

  // Evenings on which two members who show initials had been to more classes than anyone with a photo.
  it.each([['judo', '2026-12-07T23:30:00Z'], ['muay-thai', '2026-12-21T19:30:00Z'], ['karate', '2026-12-07T23:30:00Z']])(
    'keeps photos on the podium of a %s gym filled on a Monday, here %s', async (flavour, at) => {
      const clock = new TestClock(at), demo = portalFixture(db, false, clock);
      const { gymId } = await demo.service.reserve('pool', undefined, flavour);
      await demo.service.prepare(gymId);
      await expectFullBoard(gymId, clock.now());
      expect((await photoBoard(gymId, clock.now())).slice(0, 3).filter((entry) => entry.photo).length).toBeGreaterThanOrEqual(2);
    });

  it.each(['bjj', 'muay-thai'])('shows the student\'s recent visits across days, at class times, in a %s gym seeded at Monday noon', async (flavour) => {
    const clock = new TestClock('2026-11-30T12:00:00Z'), demo = portalFixture(db, false, clock);
    const { gymId } = await demo.service.reserve('pool', undefined, flavour);
    await demo.service.prepare(gymId);
    const own = await studentRows(db, gymId);
    const sessions = new Map((await db.forGym(gymId, (tx) => tx.select().from(classSessions))).map((row) => [row.id, row]));
    // The newest visits, those a progress page opens on.
    const recent = own.visits.sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime()).slice(0, 8);
    expect(recent).toHaveLength(8);
    expect(new Set(recent.map((visit) => localDate(visit.occurredAt, 'UTC'))).size).toBeGreaterThanOrEqual(4);
    for (const visit of recent) {
      const early = sessions.get(visit.sessionId!)!.startsAt.getTime() - visit.occurredAt.getTime();
      expect(early, visit.occurredAt.toISOString()).toBeGreaterThanOrEqual(0);
      expect(early, visit.occurredAt.toISOString()).toBeLessThanOrEqual(15 * 60_000);
    }
    // The board is still filled from this week's check-ins.
    await expectFullBoard(gymId, clock.now());
  });

  it('resumes an interrupted run without repeating anything, then keeps the owner\'s later changes', async () => {
    const clock = new TestClock('2026-12-02T14:00:00Z');
    const { gymId } = await mat.fixture(clock).service.create(), now = clock.now(), files = new FakeUploads(gymId, clock);
    const options = { scope: db.forGym, clock, uploadsFor: async () => files };
    const crash = new Error('Interrupted before the check-ins committed');
    const interrupted = displaysSeed({ ...options, scope: (id, run) => db.forGym(id, async (tx) => {
      const result = await run(tx);
      if ((await tx.select().from(auditEvents).where(eq(auditEvents.action, displaysSeeded))).length) throw crash;
      return result;
    }) });
    const counted = async () => db.forGym(gymId, async (tx) => ({
      households: (await tx.select().from(households)).length, members: (await tx.select().from(members)).length,
      checkIns: (await tx.select().from(attendances).where(lte(attendances.occurredAt, now))).length,
    }));
    const before = await counted();
    await expect(interrupted.run(context(gymId))).rejects.toBe(crash);
    const partial = await counted();
    expect(partial).toEqual(before);
    const link = createDisplayLinkService({ scope: db.forGym, clock }), timers = createTimerService({ scope: db.forGym, clock });
    const first = await link.read(gymId);

    await displaysSeed(options).run(context(gymId));
    await expectFullBoard(gymId, now);
    const complete = await counted();
    expect(complete).toMatchObject({ households: partial.households, members: partial.members });
    expect(complete.checkIns).toBeGreaterThan(partial.checkIns);
    expect(await link.read(gymId)).toEqual(first);
    expect(await timers.list(gymId)).toHaveLength(2);
    expect(await createDisplayDocumentService({ scope: db.forGym }).list(gymId)).toHaveLength(3);
    // The two document files and an avatar for each member who has one, uploaded once.
    expect(await files.list()).toHaveLength(2 + demoAvatars.size);

    const actor = { gymId, actor: { kind: 'system' as const } };
    await link.remove(actor, { revision: first.revision });
    const [timer] = await timers.list(gymId);
    await timers.remove(actor, timer!.id, { revision: timer!.revision });
    await displaysSeed(options).run(context(gymId));
    expect((await link.read(gymId)).link).toBeNull();
    expect(await timers.list(gymId)).toHaveLength(1);
    expect(await counted()).toEqual(complete);
  });
});

describe('demo gyms seeded one week and shown the next', { timeout: 120_000 }, () => {
  /** Sunday evening: the gym is seeded, waits in the pool, and is first shown five minutes into Monday. */
  async function waitingGym() {
    const clock = new TestClock('2026-12-06T20:00:00Z'), demo = portalFixture(db, false, clock);
    const { gymId } = await demo.service.reserve('pool');
    await demo.service.prepare(gymId);
    clock.advance(4 * 3_600_000 + 300_000);
    expect(startOfWeek(localDate(clock.now(), 'UTC'))).toBe('2026-12-07');
    expect((await board(gymId, clock.now())).entries).toEqual([]);
    const pool = createDemoPool({ config: { ...demo.config, poolSize: 0 }, service: demo.service,
      key: parseEncryptionKey(baseEnv.APP_ENCRYPTION_KEY), clock, scope: db.forGym, system: db.forSystem });
    return { clock, demo, gymId, pool };
  }
  const topUps = (gymId: string) => db.forGym(gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, displaysToppedUp)));

  it('hands out a private copy with this week\'s full leaderboard, and never writes it again', async () => {
    const { clock, gymId, pool } = await waitingGym();
    const copy = await pool.request({ role: 'owner', page: '/admin' });
    expect(copy).toMatchObject({ gymId });
    const week = await expectFullBoard(gymId, clock.now());
    expect(new Set(week.map((row) => localDate(row.visit.occurredAt, 'UTC')))).toEqual(new Set(['2026-12-07']));
    expect(await topUps(gymId)).toHaveLength(1);
    // The copy is the visitor's from now on: another week adds nothing to it.
    clock.advance(7 * 86_400_000);
    await topUpBoardCheckIns(gymId, { scope: db.forGym, clock });
    expect(await weekCheckIns(gymId, clock.now())).toEqual([]);
    expect(await topUps(gymId)).toHaveLength(1);
  });

  it('fills the leaderboard before a waiting gym becomes the showcase', async () => {
    const { clock, demo, gymId, pool } = await waitingGym();
    // A second top-up of the same waiting gym finds its week complete.
    await topUpBoardCheckIns(gymId, { scope: db.forGym, clock });
    await topUpBirthday(gymId, { scope: db.forGym, clock });
    const first = await expectFullBoard(gymId, clock.now());
    clock.advance(3_600_000);
    await pool.refill();
    expect(await pool.showcase()).toContain(demo.service.kioskTokenFor(gymId));
    expect(await expectFullBoard(gymId, clock.now())).toHaveLength(first.length);
    expect(await topUps(gymId)).toHaveLength(1);
    await topUpBoardCheckIns(gymId, { scope: db.forGym, clock: new TestClock('2026-12-15T09:00:00Z') });
    expect(await topUps(gymId)).toHaveLength(1);
  });
});

describe('a visitor checking in at the demo kiosk', { timeout: 120_000 }, () => {
  /** A private copy seeded at `at`, or a waiting gym seeded at `seededAt` and topped up at `at`. */
  async function gymAt(at: string, seededAt?: string) {
    const clock = new TestClock(seededAt ?? at), demo = portalFixture(db, false, clock);
    if (!seededAt) return { clock, gymId: (await demo.service.create()).gymId };
    const { gymId } = await demo.service.reserve('pool');
    await demo.service.prepare(gymId);
    clock.advance(Date.parse(at) - Date.parse(seededAt));
    await topUpBoardCheckIns(gymId, { scope: db.forGym, clock });
    return { clock, gymId };
  }

  it.each([
    ['a new gym on a Monday', '2026-11-30T12:00:00Z', undefined],
    ['a new gym on a Sunday', '2026-12-06T20:00:00Z', undefined],
    ['a topped-up gym on a Monday', '2026-12-07T12:00:00Z', '2026-12-06T20:00:00Z'],
    ['a topped-up gym on a Sunday', '2026-12-06T20:00:00Z', '2026-11-29T20:00:00Z'],
    ['a gym filled on a Monday and handed out on Tuesday', '2026-12-01T09:00:00Z', '2026-11-30T12:00:00Z'],
    ['a gym filled on a Monday and handed out on Saturday', '2026-12-05T12:00:00Z', '2026-11-30T12:00:00Z'],
  ])('raises each sample kiosk member\'s count in %s', async (_name, at, seededAt) => {
    const { clock, gymId } = await gymAt(at, seededAt), now = clock.now();
    const week = await expectFullBoard(gymId, now);
    const kiosk = createKioskCheckin({ scope: db.forGym, clock, pinSecret: async () => pinKey });
    const everyone = await db.forGym(gymId, (tx) => tx.select().from(members));
    const [device] = await db.forGym(gymId, (tx) => tx.select().from(kioskDevices));
    for (const name of demoKioskMembers) {
      const member = everyone.find((row) => memberKey(row) === name)!;
      const before = week.filter((row) => row.member.id === member.id).length;
      const [result] = await kiosk.checkin(gymId, device!.id, { name, pin: demoPin, checkins: [{ memberId: member.id, sessionId: null }] });
      expect(result!.status).toBe('checked_in');
      expect((await weekCheckIns(gymId, now)).filter((row) => row.member.id === member.id)).toHaveLength(before + 1);
      // From Tuesday on the visitor sees it: the board now lists them with the new count.
      if (localDate(now, 'UTC') !== startOfWeek(localDate(now, 'UTC'))) expect((await board(gymId, now)).entries)
        .toContainEqual(expect.objectContaining({ firstName: member.firstName, count: before + 1 }));
    }
  });

});

describe('a demo gym filled on a Monday and handed out later that week', { timeout: 120_000 }, () => {
  it.each([
    ['Tuesday', '2026-12-01T09:00:00Z', ['2026-11-30', '2026-12-01']],
    ['Saturday', '2026-12-05T20:00:00Z', ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']],
  ])('has the board of a gym filled that %s', async (_day, at, days) => {
    const clock = new TestClock('2026-11-30T12:00:00Z'), demo = portalFixture(db, false, clock);
    const { gymId } = await demo.service.reserve('pool');
    await demo.service.prepare(gymId);
    const visits = () => db.forGym(gymId, (tx) => tx.select().from(attendances).where(eq(attendances.gymId, gymId)));
    const money = () => db.forGym(gymId, async (tx) => [(await tx.select().from(invoices)).length, (await tx.select().from(paymentAttempts)).length]);
    const history = () => db.forGym(gymId, async (tx) => (await tx.select().from(auditEvents)).map((row) => row.action).sort());
    const filled = await visits(), moneyThen = await money(), historyThen = await history();
    const monday = (await board(gymId, clock.now())).entries[0]!.count;
    // Handed out later the day it was filled: nothing more.
    clock.advance(3_600_000);
    await topUpBoardCheckIns(gymId, { scope: db.forGym, clock });
    expect(await visits()).toHaveLength(filled.length);
    expect(await history()).toEqual(historyThen);

    clock.advance(Date.parse(at) - clock.now().getTime());
    await topUpBoardCheckIns(gymId, { scope: db.forGym, clock });

    const full = await board(gymId, clock.now());
    expect(full.entries[0]!.count).toBeGreaterThan(monday);
    const week = await expectFullBoard(gymId, clock.now());
    expect(new Set(week.map((row) => localDate(row.visit.occurredAt, 'UTC')))).toEqual(new Set(days));
    expect(whileClosed(week)).toEqual([]);
    expect((await photoBoard(gymId, clock.now())).slice(0, 3).filter((entry) => entry.photo).length).toBeGreaterThanOrEqual(2);
    // Nothing recorded before the hand-out changed, and the top-up wrote only check-ins and its own record: no invoice,
    // payment or other work.
    const topped = await visits();
    expect(topped).toEqual(expect.arrayContaining(filled));
    expect(await money()).toEqual(moneyThen);
    expect(await history()).toEqual([...historyThen, displaysToppedUp].sort());
    // The same day again, later: nothing more.
    clock.advance(2 * 3_600_000);
    await topUpBoardCheckIns(gymId, { scope: db.forGym, clock });
    expect(await visits()).toHaveLength(topped.length);
    expect(await history()).toEqual([...historyThen, displaysToppedUp].sort());
  });
});

describe('demo check-in times', () => {
  const monday = new Date('2026-11-30T00:00:00Z');
  it.each(['2026-11-30T00:00:00Z', '2026-11-30T00:05:00Z', '2026-11-30T12:00:00Z', '2026-12-02T08:00:00Z', '2026-12-06T23:59:00Z'])(
    'keeps every time between the start of the week and %s', (at) => {
      const now = new Date(at);
      for (const [count, phase] of [[0, 0], [1, 3], [11, 0], [40, 12]] as const) {
        const times = checkInTimes(monday, now, count, 'UTC', phase);
        // A member with check-ins to be given gets at least one, however little of the week has passed.
        expect(times.length).toBeGreaterThanOrEqual(Math.min(count, 1));
        expect(times.length).toBeLessThanOrEqual(count);
        const days = times.map((time) => localDate(time, 'UTC'));
        for (const day of days) expect(days.filter((other) => other === day).length).toBeLessThanOrEqual(demoVisitsPerDay);
        for (const time of times) {
          expect(time.getTime()).toBeGreaterThanOrEqual(monday.getTime());
          expect(time.getTime()).toBeLessThanOrEqual(now.getTime());
        }
      }
    });
  it('keeps to opening times once the gym has opened, even before any usual time has passed', () => {
    const opening = new Date('2026-11-30T06:00:00Z');
    const times = checkInTimes(monday, new Date('2026-11-30T06:08:00Z'), 11, 'UTC', 5);
    expect(times).toHaveLength(demoVisitsPerDay);
    expect(times.every((time) => time >= opening)).toBe(true);
  });
  it('spreads a full week over its days at opening times', () => {
    const times = checkInTimes(monday, new Date('2026-12-06T23:00:00Z'), 7, 'Europe/London', 2);
    expect(new Set(times.map((time) => localDate(time, 'Europe/London'))).size).toBe(7);
    expect(times.every((time) => time.getUTCHours() === 18)).toBe(true);
  });
});
