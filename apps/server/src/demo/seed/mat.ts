// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray } from 'drizzle-orm';
import { classSessionPrograms, classSessions, classTemplatePrograms, forGym } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import type { ClassSession, Program } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { createAttendanceQueries, createAttendanceService } from '../../areas/attendance/attendance.js';
import { createMembersService } from '../../areas/members/members.js';
import { createPromotionCriteria } from '../../areas/ranks/criteria.js';
import { createRanksService } from '../../areas/ranks/ranks.service.js';
import { createScheduleService } from '../../areas/schedule/schedule.js';
import { createStaffProfileService } from '../../areas/staff/profiles.js';
import { classPrograms, flavourOf } from './flavours/index.js';
import type { DemoTrack } from './flavours/types.js';
import { day, findDemoMembers, inBatches, settableClock } from './members.js';
import type { SeedStep } from './index.js';

/** Sessions and attendance history cover four whole weeks before the seed runs. Materializing from
 * that point creates eight weeks of sessions, four of them ahead; the nightly job extends the rest. */
export const historyWeeks = 4;
const week = 7 * day, page = { limit: 100, offset: 0 } as const;
interface MatProfile {
  readonly track: DemoTrack; readonly perWeek: number; readonly lastSeenDaysAgo?: number; readonly openMat?: boolean;
}
/**
 * How each sample member trains, the same in every flavour; their promotions are the flavour's. Every flavour with ranks
 * makes Marcus, Sofia, Tom, Ava, and Leo promotion-ready. Grace and Owen haven't been seen for 14+ days.
 */
export const matProfiles: Readonly<Record<string, MatProfile>> = {
  'Marcus Rivera': { track: 'adult', perWeek: 7, openMat: true },
  'Sofia Rivera': { track: 'adult', perWeek: 4 },
  'Mateo Rivera': { track: 'kids', perWeek: 3 },
  'Lucia Rivera': { track: 'kids', perWeek: 2 },
  'Daniel Chen': { track: 'adult', perWeek: 3 },
  'Ava Chen': { track: 'kids', perWeek: 3 },
  'Aisha Khan': { track: 'adult', perWeek: 2, openMat: true },
  'Zoe Khan': { track: 'kids', perWeek: 2 },
  'Tom Becker': { track: 'adult', perWeek: 4 },
  'Leo Becker': { track: 'kids', perWeek: 3 },
  'Tobi Adeyemi': { track: 'adult', perWeek: 5, openMat: true },
  'Kemi Adeyemi': { track: 'kids', perWeek: 3 },
  'Elena Petrova': { track: 'adult', perWeek: 1, openMat: true },
  'Kenji Watanabe': { track: 'adult', perWeek: 4 },
  "Grace O'Neill": { track: 'adult', perWeek: 2, lastSeenDaysAgo: 20 },
  'Owen Murphy': { track: 'adult', perWeek: 1, lastSeenDaysAgo: 24 },
  'Bruno Silva': { track: 'adult', perWeek: 3 },
  'Luis Ortega': { track: 'adult', perWeek: 0 },
  'Hannah Schmidt': { track: 'adult', perWeek: 2 },
  'Marta Novak': { track: 'adult', perWeek: 0 },
};
/** Stable choice of classes, so a seed with the same clock produces the same history. */
function hash(value: string): number {
  let result = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) result = Math.imul(result ^ value.charCodeAt(index), 0x01000193) >>> 0;
  return result;
}

export function matSeed(options: { scope?: typeof forGym; clock?: Clock } = {}): SeedStep {
  const scope = options.scope ?? forGym;
  return { id: 'mat', kind: 'flavour', async run(context) {
    const flavour = flavourOf(context);
    const now = (options.clock ?? defaultClock).now(), fixed = { now: () => new Date(now) }, gymId = context.gymId;
    const actor: MutationContext = { gymId, actor: { kind: 'system' } };
    const ranks = createRanksService({ scope, clock: fixed, criteria: createPromotionCriteria(createAttendanceQueries({ scope })) });
    const schedule = createScheduleService({ scope, clock: fixed });
    const programs = (await ranks.listPrograms(gymId, page)).data;
    // Programs and class tags come from the flavour's content pack, applied by the foundation step.
    const programNamed = (name: string): Program => {
      const found = programs.find((row) => row.name === name);
      if (!found || (flavour.ranks && !found.rankSystemId)) throw new Error(`Demo seed requires the "${name}" program`);
      return found;
    };
    const program = (track: DemoTrack) => programNamed(flavour.programs[track]);
    const rankLists = new Map<string, Awaited<ReturnType<typeof ranks.listRanks>>['data']>();
    if (flavour.ranks) for (const track of ['adult', 'kids'] as const) {
      const system = program(track).rankSystemId!;
      if (rankLists.has(system)) continue;
      const list = (await ranks.listRanks(gymId, { ...page, rankSystemId: system })).data;
      for (const rank of list) {
        // Applied only to ranks that still have no criteria; the gym can edit them like any other.
        if (rank.criteria.length) continue;
        const target = flavour.criteria[track], times = target.perRank ? rank.position + 1 : 1;
        Object.assign(rank, await ranks.updateRank(actor, rank.id, { revision: rank.revision, criteria: [
          { providerId: 'classes-since-promotion', config: { target: target.classes * times } },
          { providerId: 'time-at-rank', config: { target: target.days * times } }] }));
      }
      rankLists.set(system, list);
    }

    const coaches = new Map((await createStaffProfileService(scope).listProfiles(gymId, page)).data.map((row) => [row.displayName, row.id]));
    const tags = new Map((await schedule.listTags(gymId, page)).data.map((row) => [row.name, row.id]));
    const existing = (await schedule.listTemplates(gymId, page)).data;
    for (const item of flavour.templates) for (const weekday of item.weekdays) {
      if (existing.some((row) => row.name === item.name && row.weekday === weekday && row.localStartTime === item.time)) continue;
      const names = classPrograms(flavour, item);
      const created = await schedule.createTemplate(actor, { name: item.name, weekday, localStartTime: item.time, durationMinutes: item.minutes,
        coachId: (item.coach && coaches.get(item.coach)) || null, capacity: item.capacity, notes: null,
        programIds: (names.length ? names : [flavour.programs[item.track]]).map((name) => programNamed(name).id),
        tagIds: item.tags.flatMap((name) => tags.get(name) ?? []) });
      // A class without a program (the open training session) can't be saved through the schedule, which asks for one,
      // so its program links go right after: the template's, and those of the sessions the save materialized ahead.
      // The history materialized below copies the template's empty list. Its visits then count toward no program's grades.
      if (!names.length) await scope(gymId, async (tx) => {
        await tx.delete(classTemplatePrograms).where(and(eq(classTemplatePrograms.gymId, gymId), eq(classTemplatePrograms.templateId, created.id)));
        await tx.delete(classSessionPrograms).where(and(eq(classSessionPrograms.gymId, gymId), inArray(classSessionPrograms.sessionId,
          tx.select({ id: classSessions.id }).from(classSessions).where(eq(classSessions.templateId, created.id)))));
      });
    }
    // Materializing from a past clock generates the history through the same job code as future sessions.
    const start = now.getTime() - historyWeeks * week;
    await schedule.materialize(gymId, context.timezone, { now: () => new Date(start) });
    const sessions = await sessionsBetween(schedule, gymId, new Date(start), new Date(now.getTime() + 14 * day));
    const upcoming = sessions.filter((row) => row.name === flavour.cancelledClass && Date.parse(row.startsAt) > now.getTime());
    if (upcoming.length && !upcoming.some((row) => row.status === 'cancelled'))
      await schedule.changeSession(actor, upcoming[0]!.id, 'cancel', { revision: upcoming[0]!.revision });

    const members = await findDemoMembers(createMembersService({ scope }), gymId);
    const roster = Object.entries(matProfiles).flatMap(([name, profile]) => {
      const member = members.get(name);
      return member ? [{ name, profile, member, track: program(profile.track) }] : [];
    });
    if (flavour.ranks) await inBatches(roster, async ({ name, member, track }) => {
      const rankSystemId = track.rankSystemId!;
      const done = new Set((await ranks.listPromotions(gymId, { ...page, memberId: member.id, programId: track.id })).data.map((row) => `${row.rankId}:${row.subRank}`));
      for (const [rankName, subRank, daysAgo] of flavour.promotions[name] ?? []) {
        const rank = rankLists.get(rankSystemId)!.find((row) => row.name === rankName);
        if (!rank) throw new Error(`Demo seed requires the "${rankName}" rank`);
        if (done.has(`${rank.id}:${subRank}`)) continue;
        await ranks.promote(actor, { memberId: member.id, programId: track.id, rankId: rank.id, rankSystemId,
          subRank, promotedAt: new Date(now.getTime() - daysAgo * day).toISOString() });
      }
    });

    // Members train by their class's track, not its programs, so they attend the same classes in every flavour.
    const trackOf = new Map(flavour.templates.map((item) => [item.name, item.track]));
    const past = sessions.filter((row) => trackOf.has(row.name) && row.status === 'scheduled' && Date.parse(row.startsAt) < now.getTime());
    // A class in two programs counts toward the grades of both.
    const twoPrograms = new Set(flavour.templates.filter((item) => (item.programs?.length ?? 0) > 1).map((item) => item.name));
    // Open training belongs to no program; only the members who come to it visit it.
    const openTraining = new Set(flavour.templates.filter((item) => !classPrograms(flavour, item).length).map((item) => item.name));
    await inBatches(roster, async ({ name, profile, member }) => {
      // Each visit is recorded at its check-in time, so attendance rows and audits carry history dates.
      const at = settableClock(now), attendance = createAttendanceService({ scope, clock: at });
      // Weeks shift with the clock, so a rerun leaves members who already have history alone.
      if ((await attendance.list(gymId, { memberId: member.id, limit: 1, offset: 0 })).pagination.total) return;
      const from = Date.parse(member.createdAt), until = now.getTime() - (profile.lastSeenDaysAgo ?? 0) * day;
      const open = (row: ClassSession) => Date.parse(row.startsAt) >= from && Date.parse(row.startsAt) <= until && trackOf.get(row.name) === profile.track;
      const weeks = new Map<number, ClassSession[]>();
      for (const row of past.filter((item) => open(item) && !openTraining.has(item.name))) {
        const index = Math.floor((now.getTime() - Date.parse(row.startsAt)) / week);
        weeks.set(index, [...weeks.get(index) ?? [], row]);
      }
      // A member visits a class in two programs fewer times than a first grade asks for, another class taking its place,
      // so the same members are ready for promotion on whatever date the gym is seeded.
      let spare = (flavour.criteria?.[profile.track].classes ?? 0) - 1;
      const visits = [...weeks.values()].flatMap((rows) => {
        const picked: ClassSession[] = [];
        for (const row of rows.sort((a, b) => hash(name + a.startsAt + a.name) - hash(name + b.startsAt + b.name))) {
          if (picked.length === profile.perWeek) break;
          if (twoPrograms.has(row.name) && spare-- <= 0) continue;
          picked.push(row);
        }
        return picked;
      });
      if (profile.openMat) visits.push(...past.filter((item) => open(item) && openTraining.has(item.name)));
      for (const session of visits) {
        const seed = hash(name + session.startsAt + session.name);
        at.set(Date.parse(session.startsAt) - (seed % 600_000));
        await attendance.record({ gymId, actor: { kind: 'system' } }, { memberId: member.id, sessionId: session.id, programId: null,
          occurredAt: at.now().toISOString() }, { source: seed % 3 ? 'kiosk' : 'coach' });
      }
    });
  } };
}
export async function sessionsBetween(schedule: ReturnType<typeof createScheduleService>, gymId: string, from: Date, until: Date) {
  const rows: ClassSession[] = [];
  for (let offset = 0; ; offset += 100) {
    const result = await schedule.listSessions(gymId, { limit: 100, offset, from: from.toISOString(), until: until.toISOString() });
    rows.push(...result.data);
    if (offset + 100 >= result.pagination.total) return rows;
  }
}
export const seeds: readonly SeedStep[] = [matSeed()];
