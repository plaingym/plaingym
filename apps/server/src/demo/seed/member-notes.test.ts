// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { announcementOptOuts, attendances, auditEvents, classBookings, classSessions, gyms, members } from '@plaingym/db';
import { localDate } from '@plaingym/shared/time';
import { TestClock } from '../../core/clock.js';
import { createBookingService } from '../../areas/bookings/bookings.js';
import { createMembersService } from '../../areas/members/members.js';
import { createDashboardService } from '../../areas/dashboard/dashboard.js';
import { createNotSeenRead } from '../../areas/dashboard/not-seen.js';
import { createScheduleService } from '../../areas/schedule/schedule.js';
import { useUnconfiguredSandbox } from './portal.fixture.test-helper.js';
import { demoAnnouncementOptOut, demoBirthday, demoStaffNotes, memberNotesSeed, seedBirthdaySession, topUpBirthday } from './member-notes.js';
import { findDemoMembers } from './members.js';

const { db, fixture } = useUnconfiguredSandbox();
// The sandbox's seed clock (`portalFixture`).
const seededAt = new TestClock('2026-10-26T12:00:00Z');
const ranks = { dashboardEligibility: async () => [], hasRankedPrograms: async () => false };
const timezoneOf = (gymId: string) => db.forGym(gymId, async tx => (await tx.select({ timezone: gyms.timezone }).from(gyms))[0]!.timezone);
async function birthdaysFor(gymId: string, role: 'owner' | 'coach', clock: TestClock) {
  const dashboard = createDashboardService({ members: createMembersService({ scope: db.forGym, clock }), ranks, notSeen: createNotSeenRead(db.forGym) });
  const { data } = await dashboard.get({ gymId, roles: [role], clock, timezone: await timezoneOf(gymId) });
  return data.widgets.find(widget => widget.id === 'birthdays_today');
}

describe('demo member notes seed', () => {
  it('saves staff notes the owner and coach read on the profiles, and gives one member a birthday on the seed\'s day', async () => {
    const gymId = db.seeded.gymId, service = createMembersService({ scope: db.forGym, clock: seededAt });
    const found = await findDemoMembers(service, gymId);
    for (const [name, note] of Object.entries(demoStaffNotes))
      expect((await service.getStaffNotes(gymId, found.get(name)!.id, 'system')).staffNotes).toBe(note);
    const kenji = found.get(demoBirthday.member)!;
    for (const role of ['owner', 'coach'] as const)
      expect(await birthdaysFor(gymId, role, seededAt)).toMatchObject({ count: 1,
        members: [{ memberId: kenji.id, firstName: 'Kenji', lastName: 'Watanabe', age: demoBirthday.age }] });
    const timezone = await timezoneOf(gymId), today = localDate(seededAt.now(), timezone);
    const sessions = (await createScheduleService({ scope: db.forGym, clock: seededAt }).listSessions(gymId, {
      from: new Date(seededAt.now().getTime() - 86_400_000).toISOString(),
      until: new Date(seededAt.now().getTime() + 86_400_000).toISOString(),
      limit: 100, offset: 0,
    })).data.filter(row => row.status === 'scheduled' && localDate(new Date(row.startsAt), timezone) === today);
    const rosters = await Promise.all(sessions.map(session => createBookingService({ scope: db.forGym, clock: seededAt })
      .roster(gymId, session.id, { limit: 50, offset: 0, checkInEligible: true })));
    expect(rosters.some(roster => roster.data.some(row => row.displayName === 'Kenji Watanabe' && row.birthday))).toBe(true);
  });

  it('opts one member out of announcements once, which their profile shows and staff can clear', async () => {
    const gymId = db.seeded.gymId, service = createMembersService({ scope: db.forGym, clock: seededAt });
    const { id } = (await findDemoMembers(service, gymId)).get(demoAnnouncementOptOut)!;
    const state = () => db.forGym(gymId, async tx => ({ optedOut: (await tx.select().from(announcementOptOuts)).map(row => row.memberId),
      audits: (await tx.select().from(auditEvents).where(eq(auditEvents.action, 'announcement.unsubscribed'))).map(row => row.targetId) }));
    expect(await state()).toEqual({ optedOut: [id], audits: [id] });
    await memberNotesSeed({ scope: db.forGym, clock: seededAt }).run({ gymId, timezone: await timezoneOf(gymId), enabledModules: new Set() });
    expect(await state()).toEqual({ optedOut: [id], audits: [id] });
    expect(await service.getMember(gymId, id)).toMatchObject({ emailOptOut: false, announcementOptOut: { household: true, elsewhere: false } });
  });

  it('changes nothing when run again the same day, and the pool\'s top-up moves a waiting gym\'s birthday to a later day', { timeout: 120_000 }, async () => {
    const copyId = db.seeded.gymId, timezone = await timezoneOf(copyId);
    const before = await db.forGym(copyId, tx => tx.select().from(members).orderBy(members.id));
    await memberNotesSeed({ scope: db.forGym, clock: seededAt }).run({ gymId: copyId, timezone, enabledModules: new Set() });
    expect(await db.forGym(copyId, tx => tx.select().from(members).orderBy(members.id))).toEqual(before);
    const later = new TestClock('2026-11-03T12:00:00Z');
    // A visitor's copy is theirs: the top-up never changes it.
    await topUpBirthday(copyId, { scope: db.forGym, clock: later });
    expect(await db.forGym(copyId, tx => tx.select().from(members).orderBy(members.id))).toEqual(before);
    const demo = fixture(false, new TestClock(seededAt.now().toISOString()));
    const { gymId } = await demo.service.reserve('pool');
    await demo.service.prepare(gymId);
    // Other sample members' birthdays may fall on that day too.
    const kenjiOn = async () => {
      const widget = await birthdaysFor(gymId, 'owner', later);
      return widget && 'members' in widget ? widget.members.find(row => row.firstName === 'Kenji') : undefined;
    };
    expect(await kenjiOn()).toBeUndefined();
    await topUpBirthday(gymId, { scope: db.forGym, clock: later });
    expect(await kenjiOn()).toMatchObject({ lastName: 'Watanabe', age: demoBirthday.age });
    const [kenji] = await db.forGym(gymId, tx => tx.select({ dateOfBirth: members.dateOfBirth }).from(members)
      .where(eq(members.firstName, 'Kenji')));
    expect(kenji?.dateOfBirth).toBe('1999-11-03');
    const laterZone = await timezoneOf(gymId), today = localDate(later.now(), laterZone);
    const sessions = (await createScheduleService({ scope: db.forGym, clock: later }).listSessions(gymId, {
      from: new Date(later.now().getTime() - 86_400_000).toISOString(),
      until: new Date(later.now().getTime() + 86_400_000).toISOString(),
      limit: 100, offset: 0,
    })).data.filter(row => row.status === 'scheduled' && localDate(new Date(row.startsAt), laterZone) === today);
    const rosters = await Promise.all(sessions.map(session => createBookingService({ scope: db.forGym, clock: later })
      .roster(gymId, session.id, { limit: 50, offset: 0, checkInEligible: true })));
    expect(rosters.some(roster => roster.data.some(row => row.displayName === 'Kenji Watanabe' && row.birthday))).toBe(true);
  });

  it('books the birthday member into the next class before any has started, and checks them in once one has', async () => {
    const gymId = db.seeded.gymId, timezone = await timezoneOf(gymId), today = localDate(seededAt.now(), timezone);
    const kenji = (await findDemoMembers(createMembersService({ scope: db.forGym, clock: seededAt }), gymId)).get(demoBirthday.member)!;
    const sessions = (await db.forGym(gymId, tx => tx.select().from(classSessions)))
      .filter(row => row.status === 'scheduled' && localDate(row.startsAt, timezone) === today)
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    expect(sessions.length).toBeGreaterThan(0);
    const clear = () => db.forGym(gymId, async tx => {
      await tx.delete(attendances).where(eq(attendances.memberId, kenji.id));
      await tx.delete(classBookings).where(eq(classBookings.memberId, kenji.id));
    });
    const state = async () => ({
      visits: await db.forGym(gymId, tx => tx.select().from(attendances).where(eq(attendances.memberId, kenji.id))),
      held: await db.forGym(gymId, tx => tx.select().from(classBookings).where(eq(classBookings.memberId, kenji.id))),
    });
    await clear();
    // Before any class today has started: a booking and no check-in.
    const early = new TestClock(new Date(sessions[0]!.startsAt.getTime() - 3_600_000).toISOString());
    await seedBirthdaySession(gymId, timezone, { scope: db.forGym, clock: early });
    await seedBirthdaySession(gymId, timezone, { scope: db.forGym, clock: early });
    const before = await state();
    expect(before.visits).toHaveLength(0);
    expect(before.held).toHaveLength(1);
    expect(before.held[0]!.status).toBe('booked');
    expect(sessions.some(row => row.id === before.held[0]!.sessionId)).toBe(true);
    // After one has started: a check-in no earlier than that class's start.
    await clear();
    const late = new TestClock(new Date(sessions.at(-1)!.startsAt.getTime() + 60_000).toISOString());
    await seedBirthdaySession(gymId, timezone, { scope: db.forGym, clock: late });
    const after = await state();
    expect(after.visits).toHaveLength(1);
    expect(after.held).toHaveLength(0);
    const visited = sessions.find(row => row.id === after.visits[0]!.sessionId)!;
    expect(after.visits[0]!.occurredAt.getTime()).toBeGreaterThanOrEqual(visited.startsAt.getTime());
    expect(visited.startsAt.getTime()).toBeLessThanOrEqual(late.now().getTime());
    // One check-in a day: a repeat after a later class has started adds none.
    const later = new TestClock(new Date(sessions.at(-1)!.startsAt.getTime() + 3_600_000).toISOString());
    await seedBirthdaySession(gymId, timezone, { scope: db.forGym, clock: later });
    expect((await state()).visits).toHaveLength(1);
  });

  it('leaves the birthday member with neither a booking nor a check-in when no class ahead takes reservations', async () => {
    const gymId = db.seeded.gymId, timezone = await timezoneOf(gymId), today = localDate(seededAt.now(), timezone);
    const kenji = (await findDemoMembers(createMembersService({ scope: db.forGym, clock: seededAt }), gymId)).get(demoBirthday.member)!;
    const sessions = (await db.forGym(gymId, tx => tx.select().from(classSessions)))
      .filter(row => row.status === 'scheduled' && localDate(row.startsAt, timezone) === today)
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    await db.forGym(gymId, async tx => {
      await tx.delete(attendances).where(eq(attendances.memberId, kenji.id));
      await tx.delete(classBookings).where(eq(classBookings.memberId, kenji.id));
      for (const row of sessions) await tx.update(classSessions).set({ capacity: null }).where(eq(classSessions.id, row.id));
    });
    const early = new TestClock(new Date(sessions[0]!.startsAt.getTime() - 3_600_000).toISOString());
    await seedBirthdaySession(gymId, timezone, { scope: db.forGym, clock: early });
    expect(await db.forGym(gymId, tx => tx.select().from(attendances).where(eq(attendances.memberId, kenji.id)))).toHaveLength(0);
    expect(await db.forGym(gymId, tx => tx.select().from(classBookings).where(eq(classBookings.memberId, kenji.id)))).toHaveLength(0);
  });
});
