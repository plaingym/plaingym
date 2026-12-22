// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { forGym, gyms, writeAudit } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { latestBirthDateForAge, localDate } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { keepAnnouncementOptOut, optedOutOfAnnouncements } from '../../areas/announcements/erasure.js';
import { createAttendanceService } from '../../areas/attendance/attendance.js';
import { createBookingService } from '../../areas/bookings/bookings.js';
import { createMembersService } from '../../areas/members/members.js';
import { createStaffProfileService } from '../../areas/staff/profiles.js';
import { createScheduleService } from '../../areas/schedule/schedule.js';
import { sandboxSettings } from '../config.js';
import type { SeedStep } from './index.js';
import { demoFlavours } from './flavours/index.js';
import { demoHouseholds, findDemoMembers, findHousehold, memberKey } from './members.js';

/** Staff notes on two sample members, which the owner and coach logins read on their profiles. */
export const demoStaffNotes: Readonly<Record<string, string>> = {
  'Marcus Rivera': 'Helps run the Saturday morning class. Happy to mentor new members.',
  "Grace O'Neill": 'Asked about private lessons before her first competition. Prefers evening classes.',
};
/** The sample member who opted out of announcement emails, which their profile shows and staff can clear. */
export const demoAnnouncementOptOut = 'Tom Becker';
/** The sample member whose birthday is the gym's today, and the age it marks. */
export const demoBirthday = { member: 'Kenji Watanabe', age: 27 } as const;

type Options = { scope?: typeof forGym; clock?: Clock };
const actor = (gymId: string): MutationContext => ({ gymId, actor: { kind: 'system' } });

/**
 * Opts the sample member out of announcement emails, as their own unsubscribe link would (staff can only clear an opt-out),
 * so their profile says so to the owner and coach logins.
 */
async function seedAnnouncementOptOut(gymId: string, memberId: string, { scope, clock }: Required<Options>) {
  await scope(gymId, async tx => {
    if (await optedOutOfAnnouncements(tx, memberId)) return;
    const now = clock.now();
    await keepAnnouncementOptOut(tx, gymId, memberId, now);
    await writeAudit(tx, { gymId, actorKind: 'system', action: 'announcement.unsubscribed', targetType: 'member', targetId: memberId,
      before: { optedOut: false }, after: { optedOut: true }, occurredAt: now });
  });
}

/** Staff notes on the sample members, one opted out of announcements, and a birthday today. Repeating it changes nothing. */
export function memberNotesSeed(options: Options = {}): SeedStep {
  return { id: 'memberNotes', kind: 'shared', async run(context) {
    const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
    const service = createMembersService({ scope, clock }), found = await findDemoMembers(service, context.gymId);
    for (const [name, note] of Object.entries(demoStaffNotes)) {
      const member = found.get(name);
      if (!member) continue;
      const notes = await service.getStaffNotes(context.gymId, member.id, 'system');
      if (notes.staffNotes === null)
        await service.updateStaffNotes(actor(context.gymId), member.id, { staffNotes: note, revision: notes.revision }, 'system');
    }
    const optedOut = found.get(demoAnnouncementOptOut);
    if (optedOut) await seedAnnouncementOptOut(context.gymId, optedOut.id, { scope, clock });
    await seedBirthday(context.gymId, context.timezone, { scope, clock });
  } };
}

/**
 * Moves the sample member's birth date to the gym's today, keeping their age, so the dashboard and their profile show a
 * birthday. A pool gym may wait days before it is shown, so the pool runs this again just before (`topUpBirthday`).
 */
async function seedBirthday(gymId: string, timezone: string, options: Required<Options>) {
  // Only the member's own seeded household is read: the pool runs this while a visitor waits for the gym.
  const service = createMembersService(options), home = demoHouseholds.find(row => row.members.some(person => memberKey(person) === demoBirthday.member))!;
  const household = await findHousehold(service, gymId, home);
  if (!household) return;
  const member = (await service.listMembers(gymId, { householdId: household.id, limit: 100, offset: 0 })).data
    .find(row => memberKey(row) === demoBirthday.member);
  if (!member) return;
  const today = localDate(options.clock.now(), timezone);
  // On 29 February only a leap year's birth date has its birthday that day.
  const age = today.endsWith('-02-29') ? demoBirthday.age - (demoBirthday.age % 4) : demoBirthday.age;
  const dateOfBirth = latestBirthDateForAge(age, today);
  if (member.dateOfBirth !== dateOfBirth) await service.updateMember(actor(gymId), member.id, { dateOfBirth, revision: member.revision });
  return member.id;
}

const dayMs = 24 * 60 * 60_000;
/** Every flavour's youth class names (Kids BJJ, Teen Strength), read when called: the flavours import this module's importers. */
const youthClasses = () => new Set([...demoFlavours.values()].flatMap(flavour => flavour.templates)
  .filter(item => item.track === 'kids').map(item => item.name));

/**
 * Checks the sample birthday member in to the latest of today's adult sessions that has already started, or, when none
 * has, books them into the next one, so a session roster shows their birthday mark to the owner and coach logins
 * without a check-in ahead of the class. Repeating it changes nothing.
 */
export async function seedBirthdaySession(gymId: string, timezone: string, options: Options = {}): Promise<void> {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const service = createMembersService({ scope, clock }), home = demoHouseholds.find(row => row.members.some(person => memberKey(person) === demoBirthday.member))!;
  const household = await findHousehold(service, gymId, home);
  if (!household) return;
  const member = (await service.listMembers(gymId, { householdId: household.id, limit: 100, offset: 0 })).data
    .find(row => memberKey(row) === demoBirthday.member);
  if (!member) return;
  const now = clock.now(), today = localDate(now, timezone);
  const schedule = createScheduleService({ scope, clock });
  const sessions = (await schedule.listSessions(gymId, {
    from: new Date(now.getTime() - dayMs).toISOString(),
    until: new Date(now.getTime() + dayMs).toISOString(),
    limit: 100, offset: 0,
  })).data.filter(row => row.status === 'scheduled' && localDate(new Date(row.startsAt), timezone) === today);
  // An adult's class: never one of a flavour's youth classes.
  const youth = youthClasses(), adult = sessions.filter(row => !youth.has(row.name));
  const byStart = [...adult].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const started = byStart.filter(row => new Date(row.startsAt).getTime() <= now.getTime());
  const latest = started.at(-1);
  if (!latest) {
    // Nothing has started yet: book the next class instead of checking in, which puts the member on its roster.
    // Only a class with a capacity takes reservations; one without (an open mat) leaves him with neither.
    const reservable = byStart.filter(row => row.capacity !== null);
    const next = reservable.find(row => row.programIds.length > 0) ?? reservable[0];
    if (!next) return;
    const roles = (await createStaffProfileService(scope).listRoles(gymId, { limit: 100, offset: 0 })).data;
    const staff = roles.find(row => row.role === 'coach') ?? roles.find(row => row.role === 'owner');
    if (!staff) return;
    try {
      await createBookingService({ scope, clock }).book({ gymId, actor: { kind: 'user', userId: staff.userId } },
        { memberId: member.id, sessionId: next.id, allowWaitlist: false });
    } catch (error) {
      // A seeding nicety never fails the gym's seed: a class that can't take him leaves him with neither.
      if (!(error instanceof AppError && error.code === 'conflict')) throw error;
    }
    return;
  }
  // One visit a day: a repeat later in the day, after another class has started, adds nothing.
  const visits = await createAttendanceService({ scope, clock }).list(gymId,
    { memberId: member.id, since: new Date(now.getTime() - dayMs).toISOString(), limit: 100, offset: 0 });
  if (visits.data.some(row => localDate(new Date(row.occurredAt), timezone) === today)) return;
  // The latest class that has started, preferring one of the same start with a program.
  const target = started.filter(row => row.startsAt === latest.startsAt).find(row => row.programIds.length > 0) ?? latest;
  const attendance = createAttendanceService({ scope, clock });
  const existing = await attendance.list(gymId, { memberId: member.id, sessionId: target.id, limit: 1, offset: 0 });
  if (existing.data.length > 0) return;
  await attendance.record(actor(gymId), {
    memberId: member.id, sessionId: target.id, programId: target.programIds[0] ?? null, occurredAt: now.toISOString(),
  }, { source: 'coach' });
}

/**
 * Brings the sample birthday to the gym's today, for a seeded gym about to be shown. Only a gym still waiting for a
 * visitor: a visitor's copy and the showcase are never changed.
 */
export async function topUpBirthday(gymId: string, options: Options = {}): Promise<void> {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const [gym] = await scope(gymId, tx => tx.select({ timezone: gyms.timezone, settings: gyms.settings }).from(gyms).where(eq(gyms.id, gymId)));
  const kind = sandboxSettings(gym?.settings)?.kind;
  if (!gym || (kind !== 'pool' && kind !== 'queued')) return;
  await seedBirthday(gymId, gym.timezone, { scope, clock });
  await seedBirthdaySession(gymId, gym.timezone, { scope, clock });
}
