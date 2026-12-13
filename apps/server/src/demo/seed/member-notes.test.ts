// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { gyms, members } from '@plaingym/db';
import { localDate } from '@plaingym/shared/time';
import { TestClock } from '../../core/clock.js';
import { createBookingService } from '../../areas/bookings/bookings.js';
import { createMembersService } from '../../areas/members/members.js';
import { createDashboardService } from '../../areas/dashboard/dashboard.js';
import { createNotSeenRead } from '../../areas/dashboard/not-seen.js';
import { createScheduleService } from '../../areas/schedule/schedule.js';
import { useUnconfiguredSandbox } from './portal.fixture.test-helper.js';
import { demoBirthday, demoStaffNotes, memberNotesSeed, topUpBirthday } from './member-notes.js';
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
      expect((await service.getStaffNotes(gymId, found.get(name)!.id)).staffNotes).toBe(note);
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
});
