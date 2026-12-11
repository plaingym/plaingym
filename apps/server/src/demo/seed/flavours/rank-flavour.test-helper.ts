// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  classCoverRequests, classSessions, classTags, classTemplatePrograms, classTemplates, classTemplateTags, gyms, memberRanks, members,
  programs, ranks, roundTimers, staffProfiles,
} from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createAttendanceQueries } from '../../../areas/attendance/attendance.js';
import { createPromotionCriteria } from '../../../areas/ranks/criteria.js';
import { loadContentPacks } from '../../../areas/ranks/packs.loader.js';
import { createRanksService } from '../../../areas/ranks/ranks.service.js';
import { TestClock } from '../../../core/clock.js';
import { day, matHarness, widget } from '../mat.fixture.test-helper.js';
import { expectDemoCredentials } from '../credentials.test-helper.js';
import { memberKey } from '../members.js';
import { portalFixture, studentRows } from '../portal.fixture.test-helper.js';
import { demoStudent, studentClassesPerWeek, waitlistFillers } from '../portal.js';
import { expectValidFlavour } from './flavour.test-helper.js';
import { classPrograms } from './index.js';
import { type BeginnersClass, expectBeginnersAttendance } from './rankless-seed.test-helper.js';
import type { DemoFlavour, DemoPromotion } from './types.js';

/** The sample members the readiness screen shows, in every flavour with ranks. */
const readyMembers = ['Ava Chen', 'Leo Becker', 'Marcus Rivera', 'Sofia Rivera', 'Tom Becker'];
/** Words only the default flavour's discipline uses. A lone "stripe" is left out: it also names the payment provider. */
const defaultWords = /\bbjj\b|jiu[- ]?jitsu|\bgis?\b|\bstripes\b|\b\d+ stripes?\b|\bbelt stripe/i;
/** Columns of random bytes written as text, where any short word can turn up by chance. */
const randomColumn = /hash|token|secret|digest|^pin|^code|key$|^slug$/i;
const sorted = (values: readonly string[]) => [...values].sort();

/**
 * The tests of a flavour with ranks, named by its file: it resolves against its content pack, and a sandbox of it,
 * seeded the way the demo seeds one, holds its classes, ranks and timers and lines up with the default academy. Its
 * beginners' class is in the adult program only, tagged Fundamentals. `crowded` is a second seeding time, at which the
 * same members must be ready for promotion.
 */
export function rankFlavourTests(flavour: DemoFlavour, file: string, beginners: BeginnersClass, crowded: string) {
  const db = useTestDatabase();
  const { dashboard } = matHarness(db);
  const pack = async () => (await loadContentPacks()).find((item) => item.id === flavour.pack)!;
  /** The names on the readiness screen. */
  const ready = async (gymId: string, clock: TestClock) => {
    const view = await dashboard(clock).get({ gymId, roles: ['owner'], clock });
    return sorted(widget(view.data.widgets, 'promotion_ready').members.map(memberKey));
  };

  /** Every row a gym owns, and the gym's own, as text without the random columns. */
  async function gymText(gymId: string) {
    const tables = await db.app.sql`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'gym_id' order by table_name`;
    const texts: string[] = [];
    const text = (table: string, row: object) => `${table}: ${JSON.stringify(row, (key, value: unknown) => randomColumn.test(key) ? undefined : value)}`;
    await db.system.sql.begin(async (query) => {
      await query`select set_config('app.gym_id', ${gymId}, true)`;
      for (const table of tables) {
        const name = String(table.table_name);
        for (const row of await query`select to_jsonb(t) as data from ${query(name)} t where gym_id = ${gymId}`) texts.push(text(name, row.data as object));
      }
    });
    const [gym] = await db.forGym(gymId, (tx) => tx.select().from(gyms));
    return [...texts, text('gyms', gym!)];
  }

  it('resolves every class, rank and promotion against its content pack', async () => {
    await expectValidFlavour(flavour, file);
    expect(flavour.ranks).toBe(true);
    const content = await pack(), names = content.rankSystems.flatMap((system) => system.ranks.map((rank) => rank.name));
    for (const [coach, { rank }] of Object.entries(flavour.staff)) expect(names, coach).toContain(rank);
    expect(flavour.templates.reduce((total, item) => total + item.weekdays.length, 0)).toBe(15);
  });

  it('runs the timer presets of its content pack', async () => {
    const presets = (await pack()).timerPresets!;
    expect(flavour.timers).toEqual(presets.map(({ id: _id, ...settings }) => settings));
  });

  it('seeds a sandbox with its classes, ranks and timers, and the same members ready for promotion as the default', async () => {
    const f = portalFixture(db, true);
    const sandbox = async (id: string) => {
      const { gymId } = await f.service.reserve(undefined, undefined, id);
      await f.service.prepare(gymId);
      return gymId;
    };
    const academy = await sandbox('bjj'), gymId = await sandbox(file), now = f.clock.now().getTime();
    const rows = await db.forGym(gymId, async (tx) => ({
      gym: (await tx.select().from(gyms))[0]!, members: await tx.select().from(members), programs: await tx.select().from(programs),
      ranks: await tx.select().from(ranks), promotions: await tx.select().from(memberRanks),
      templates: await tx.select().from(classTemplates), templatePrograms: await tx.select().from(classTemplatePrograms),
      templateTags: await tx.select().from(classTemplateTags), tags: await tx.select().from(classTags),
      profiles: await tx.select().from(staffProfiles), covers: await tx.select().from(classCoverRequests),
      cancelled: await tx.select().from(classSessions).where(eq(classSessions.status, 'cancelled')),
      timers: await tx.select().from(roundTimers),
    }));
    expect(rows.gym.name).toBe(flavour.gymName);

    const named = <Row extends { id: string }>(list: readonly Row[], id: string | null) => list.find((row) => row.id === id)!;
    const programsOf = (templateId: string) => sorted(rows.templatePrograms.filter((item) => item.templateId === templateId)
      .map((item) => named(rows.programs, item.programId).name));
    const schedule = rows.templates.map((row) => [row.name, row.weekday, row.localStartTime.slice(0, 5), programsOf(row.id).join(', '),
      sorted(rows.templateTags.filter((item) => item.templateId === row.id).map((item) => named(rows.tags, item.tagId).name)).join(', '),
      row.coachId ? named(rows.profiles, row.coachId).displayName : null].join('|'));
    expect(sorted(schedule)).toEqual(sorted(flavour.templates.flatMap((item) => item.weekdays.map((weekday) =>
      [item.name, weekday, item.time, sorted(classPrograms(flavour, item)).join(', '), sorted(item.tags).join(', '), item.coach].join('|')))));
    const beginnersRows = rows.templates.filter((row) => row.name === beginners.name);
    expect(beginnersRows).toHaveLength(3);
    for (const row of beginnersRows) expect(programsOf(row.id)).toEqual([beginners.program]);
    expect(beginners.program).toBe(flavour.programs.adult);
    expect(rows.cancelled.map((row) => row.name)).toEqual([flavour.cancelledClass]);
    expect(rows.covers).toHaveLength(flavour.covers.length);

    const student = memberKey(demoStudent);
    const history: Readonly<Record<string, readonly DemoPromotion[]>> = { ...flavour.promotions, [student]: flavour.student.promotions };
    const held = new Map(rows.members.map((member) => [memberKey(member), rows.promotions.filter((row) => row.memberId === member.id)
      .sort((a, b) => a.promotedAt.getTime() - b.promotedAt.getTime())
      .map((row): DemoPromotion => [named(rows.ranks, row.rankId).name, row.subRank, Math.round((now - row.promotedAt.getTime()) / day)])]));
    for (const [name, promotions] of Object.entries(history)) expect(held.get(name), name).toEqual(promotions);
    expect(rows.promotions).toHaveLength(Object.values(history).flat().length);

    expect(await ready(academy, f.clock)).toEqual(readyMembers);
    expect(await ready(gymId, f.clock)).toEqual(readyMembers);

    // The student is part of the way to the next grade.
    const own = await studentRows(db, gymId), adult = rows.programs.find((row) => row.name === flavour.programs.adult)!;
    const progress = await createRanksService({ scope: db.forGym, clock: f.clock,
      criteria: createPromotionCriteria(createAttendanceQueries({ scope: db.forGym })) })
      .memberProgress(gymId, { memberId: own.member.id, dateOfBirth: own.member.dateOfBirth, createdAt: own.member.createdAt,
        history: own.promotions, attendedProgramIds: [adult.id], attendanceScope: { kind: 'gym', gymId } });
    expect(progress.programs.map((row) => row.id)).toEqual([adult.id]);
    if (!flavour.ranks) throw new Error(`${file} has no ranks`);
    expect(progress.criteria).toContainEqual(expect.objectContaining({ criterionId: 'classes-since-promotion',
      current: 4 * studentClassesPerWeek, required: flavour.criteria.adult.classes, eligible: false }));
    expect(4 * studentClassesPerWeek).toBeLessThan(flavour.criteria.adult.classes);
    await expectBeginnersAttendance(db, gymId, beginners.name);
    const [waiting] = own.bookings.filter((row) => row.booking.status === 'waitlisted');
    expect(waiting).toMatchObject({ booking: { waitlistPosition: 1 }, session: { name: flavour.student.waitlistClass, capacity: waitlistFillers.length } });

    // Its credentials: the governing body memberships it names, and what every flavour's coaches hold.
    await expectDemoCredentials(db, gymId, flavour, f.clock);

    const timers = [...rows.timers].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    expect(timers.map(({ name, rounds, roundSeconds, restSeconds, prepSeconds, warningSeconds }) =>
      ({ name, rounds, roundSeconds, restSeconds, prepSeconds, warningSeconds }))).toEqual(flavour.timers);

    // The search finds the default academy's words, and none in this flavour's gym.
    expect((await gymText(academy)).some((row) => defaultWords.test(row))).toBe(true);
    expect((await gymText(gymId)).filter((row) => defaultWords.test(row))).toEqual([]);
  }, 180_000);

  it('keeps the same members ready on another seeding date', async () => {
    const f = portalFixture(db, true, new TestClock(crowded));
    const { gymId } = await f.service.reserve(undefined, undefined, file);
    await f.service.prepare(gymId);
    expect(await ready(gymId, f.clock)).toEqual(readyMembers);
  }, 120_000);
}
