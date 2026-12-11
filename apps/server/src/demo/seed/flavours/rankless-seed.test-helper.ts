// SPDX-License-Identifier: AGPL-3.0-only
import { expect } from 'vitest';
import { asc } from 'drizzle-orm';
import { attendances, classBookings, classCoverRequests, classSessions, classTemplatePrograms, classTemplates, displayDocuments, gyms,
  installedPacks, memberRanks, members, programs, ranks, rankSystems, roundTimers, staffProfiles } from '@plaingym/db';
import { loadContentPacks } from '../../../areas/ranks/packs.loader.js';
import { expectDemoCredentials } from '../credentials.test-helper.js';
import { demoPoster } from '../displays.js';
import { demoHouseholds, memberKey } from '../members.js';
import { portalFixture, studentRows } from '../portal.fixture.test-helper.js';
import { waitlistFillers } from '../portal.js';
import type { TestDatabase } from '../seeded-database.test-helper.js';
import type { DemoFlavour } from './types.js';

/** The sample households' children, by name. */
export const demoChildren: readonly string[] = demoHouseholds.flatMap((home) => home.members).filter((member) => member.age < 18).map(memberKey);

/** A flavour's beginners' class and the program it belongs to. */
export interface BeginnersClass { readonly name: string; readonly program: string }

/** Adults train in the beginners' class; the one-click student, past it, has neither a visit nor a booking there. */
export async function expectBeginnersAttendance(db: TestDatabase, gymId: string, name: string) {
  const own = await studentRows(db, gymId);
  const { sessions, visits } = await db.forGym(gymId, async (tx) => ({
    sessions: await tx.select().from(classSessions), visits: await tx.select().from(attendances),
  }));
  const beginners = new Set(sessions.filter((row) => row.name === name).map((row) => row.id));
  expect(visits.filter((row) => row.sessionId !== null && beginners.has(row.sessionId)).length).toBeGreaterThan(0);
  expect([...own.visits, ...own.bookings.map((row) => row.booking)].filter((row) => row.sessionId !== null && beginners.has(row.sessionId)))
    .toEqual([]);
}

/** The flavour's timers that are its pack's presets, compared without the names a flavour may give them. */
export async function presetShapes(flavour: DemoFlavour) {
  const pack = (await loadContentPacks()).find((item) => item.id === flavour.pack)!;
  return (pack.timerPresets ?? []).map(({ rounds, roundSeconds, restSeconds, prepSeconds, warningSeconds }) =>
    ({ rounds, roundSeconds, restSeconds, prepSeconds, warningSeconds }));
}

/**
 * Seeds a sandbox of a flavour without ranks, through `runSeeds` as the demo service runs it, and checks what every such
 * flavour must give: no rank rows, the flavour's content, its beginners' class in the program the test names, and
 * the children training in its kids (or teen) class.
 */
export async function expectRanklessSandbox(db: TestDatabase, flavour: DemoFlavour, beginners: BeginnersClass) {
  const f = portalFixture(db, true);
  const { gymId } = await f.service.reserve('pool', undefined, flavour.id);
  await f.service.prepare(gymId);
  const rows = await db.forGym(gymId, async (tx) => ({
    gym: (await tx.select().from(gyms))[0]!, systems: await tx.select().from(rankSystems), ranks: await tx.select().from(ranks),
    promotions: await tx.select().from(memberRanks), packs: await tx.select().from(installedPacks), programs: await tx.select().from(programs),
    profiles: await tx.select().from(staffProfiles), templates: await tx.select().from(classTemplates),
    templatePrograms: await tx.select().from(classTemplatePrograms), sessions: await tx.select().from(classSessions),
    members: await tx.select().from(members), visits: await tx.select().from(attendances), bookings: await tx.select().from(classBookings),
    covers: await tx.select().from(classCoverRequests), timers: await tx.select().from(roundTimers).orderBy(asc(roundTimers.createdAt)),
    documents: await tx.select().from(displayDocuments),
  }));
  expect(rows.systems).toEqual([]);
  expect(rows.ranks).toEqual([]);
  expect(rows.promotions).toEqual([]);
  expect(rows.programs.filter((row) => row.rankSystemId !== null)).toEqual([]);
  expect(rows.gym.name).toBe(flavour.gymName);
  expect(rows.packs.map((row) => row.packId)).toEqual([flavour.pack]);
  for (const row of rows.profiles) expect({ rank: row.rank, bio: row.bio }).toEqual(flavour.staff[row.displayName as keyof DemoFlavour['staff']]);
  expect(rows.profiles).toHaveLength(Object.keys(flavour.staff).length);

  // Every class of the weekly schedule is there, in its track's program (the beginners' class in the program the test
  // names), and the open training session in none.
  expect(rows.templates).toHaveLength(flavour.templates.reduce((total, item) => total + item.weekdays.length, 0));
  expect(rows.templates.filter((row) => row.name === beginners.name)).toHaveLength(3);
  const programName = new Map(rows.programs.map((row) => [row.id, row.name]));
  for (const row of rows.templates) {
    const item = flavour.templates.find((template) => template.name === row.name)!;
    expect(rows.templatePrograms.filter((link) => link.templateId === row.id).map((link) => programName.get(link.programId)), row.name)
      .toEqual(item.programs?.length === 0 ? [] : [row.name === beginners.name ? beginners.program : flavour.programs[item.track]]);
  }
  await expectBeginnersAttendance(db, gymId, beginners.name);
  expect(rows.sessions.filter((row) => row.status === 'cancelled').map((row) => row.name)).toEqual([flavour.cancelledClass]);

  // The children are members who train in the kids (or teen) class, and in no other.
  const sessions = new Map(rows.sessions.map((row) => [row.id, row]));
  const kidsClasses = new Set(flavour.templates.filter((item) => item.track === 'kids').map((item) => item.name));
  for (const name of demoChildren) {
    const child = rows.members.find((row) => memberKey(row) === name)!;
    const attended = rows.visits.filter((row) => row.memberId === child.id && row.sessionId !== null).map((row) => sessions.get(row.sessionId!)!.name);
    expect(attended.length, name).toBeGreaterThan(0);
    expect(attended.filter((item) => !kidsClasses.has(item)), name).toEqual([]);
  }

  // The one-click student has visits and bookings but no rank.
  const student = await studentRows(db, gymId);
  expect(student.promotions).toEqual([]);
  expect(student.visits.filter((row) => row.sessionId !== null).length).toBeGreaterThan(0);
  expect(student.bookings.filter((row) => row.booking.status === 'booked')).toHaveLength(2);
  expect(student.bookings.filter((row) => row.booking.status === 'waitlisted').map((row) => [row.session.name, row.session.capacity]))
    .toEqual([[flavour.student.waitlistClass, waitlistFillers.length]]);

  expect(rows.covers).toHaveLength(flavour.covers.length);
  expect(rows.timers.map((row) => row.name)).toEqual(flavour.timers.map((timer) => timer.name));
  expect(rows.documents.map((row) => row.title).sort()).toEqual([flavour.creed.title, flavour.rules.title, demoPoster.title].sort());
  await expectDemoCredentials(db, gymId, flavour, f.clock);
  return { f, gymId };
}
