// SPDX-License-Identifier: AGPL-3.0-only
import { asc, eq, inArray } from 'drizzle-orm';
import { auditEvents, classCoverRequests, forGym, staffProfiles, staffRoles, writeAudit } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import type { ClassSession } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { createScheduleService } from '../../areas/schedule/schedule.js';
import { sessionsBetween } from './mat.js';
import { day, settableClock } from './members.js';
import type { SeedStep } from './index.js';

export const coverSeeded = 'demo.cover_seeded';
type Coach = 'Ana Ribeiro' | 'Jordan Lee' | 'Priya Nair' | 'Sam Okafor';
/**
 * Who asks, who takes the class and how, for one class of the schedule. `asks` is the login that asks: the class's own
 * coach (`coach`, only Jordan has a login) or the owner (`owner`, who may ask for any coach). `taken` covers it by the
 * staff profile's login, `swapped` has the owner swap the coach, and neither leaves the request open.
 */
interface DemoCover {
  readonly name: string; readonly coach: Coach; readonly past: boolean; readonly asks: 'coach' | 'owner'; readonly note: string;
  readonly taken?: Coach; readonly swapped?: Coach;
}
/** Three past covers give the coaching report its covers; three upcoming ones show the schedule's cover states. */
export const demoCovers: readonly DemoCover[] = [
  { name: 'Fundamentals', coach: 'Jordan Lee', past: true, asks: 'coach', note: 'Family wedding out of town.', taken: 'Ana Ribeiro' },
  { name: 'Kids BJJ', coach: 'Priya Nair', past: true, asks: 'owner', note: 'Priya is at a coaching seminar.', taken: 'Jordan Lee' },
  { name: 'No-Gi All Levels', coach: 'Sam Okafor', past: true, asks: 'owner', note: 'Sam is off sick.', swapped: 'Priya Nair' },
  { name: 'No-Gi All Levels', coach: 'Sam Okafor', past: false, asks: 'owner', note: 'Sam is competing this weekend. Can someone take No-Gi?' },
  { name: 'Fundamentals', coach: 'Jordan Lee', past: false, asks: 'coach', note: 'Dentist appointment that morning.' },
  { name: 'Gi All Levels', coach: 'Ana Ribeiro', past: false, asks: 'owner', note: 'Travelling to a referee course.', taken: 'Jordan Lee' },
];
/** Past classes come from the last two weeks and upcoming ones from the next two, both a day or more from now. */
const reach = 14 * day, margin = day;

/**
 * Cover requests through the schedule service, as staff make them: each change runs at a time before the class starts,
 * so past classes keep their covers in the coaching report. No cover email is queued, as no seed job is. A gym without
 * the sample coaches, or without an owner login, gets none; one with the marker audit is left alone.
 */
export function coverSeed(options: { scope?: typeof forGym; clock?: Clock } = {}): SeedStep {
  const scope = options.scope ?? forGym;
  return { id: 'cover', async run(context) {
    const now = (options.clock ?? defaultClock).now(), gymId = context.gymId, at = settableClock(now);
    const found = await scope(gymId, async tx => ({
      seeded: (await tx.select({ id: auditEvents.id }).from(auditEvents).where(eq(auditEvents.action, coverSeeded)).limit(1)).length > 0,
      profiles: await tx.select({ id: staffProfiles.id, name: staffProfiles.displayName, userId: staffProfiles.userId }).from(staffProfiles)
        .where(inArray(staffProfiles.displayName, ['Ana Ribeiro', 'Jordan Lee', 'Priya Nair', 'Sam Okafor'])),
      owner: (await tx.select({ userId: staffRoles.userId }).from(staffRoles).where(eq(staffRoles.role, 'owner')).orderBy(asc(staffRoles.id)).limit(1))[0],
    }));
    if (found.seeded || !found.owner || found.profiles.length !== 4) return;
    const profile = (name: Coach) => found.profiles.find(row => row.name === name)!;
    const as = (userId: string): MutationContext => ({ gymId, actor: { kind: 'user', userId } });
    const owner = as(found.owner.userId);
    const schedule = createScheduleService({ scope, clock: at, coverNotice: { async enqueue() { /* No seed job is queued. */ } } });
    const sessions = await sessionsBetween(schedule, gymId, new Date(now.getTime() - reach), new Date(now.getTime() + reach));
    const asked = new Set((await scope(gymId, tx => tx.select({ sessionId: classCoverRequests.sessionId }).from(classCoverRequests)
      .where(inArray(classCoverRequests.sessionId, sessions.map(row => row.id))))).map(row => row.sessionId));
    const used = new Set<string>();
    let written = 0;
    for (const cover of demoCovers) {
      const coach = profile(cover.coach), taker = cover.taken ? profile(cover.taken) : undefined;
      // The class's coach asks only through their own login; without one the owner asks for them.
      const asker = cover.asks === 'coach' && coach.userId ? as(coach.userId) : owner;
      if (taker && !taker.userId) continue;
      const session = pick(sessions, cover, coach.id, now, id => !asked.has(id) && !used.has(id));
      if (!session) continue;
      used.add(session.id);
      const starts = Date.parse(session.startsAt);
      at.set(starts - 3 * day);
      const requested = await schedule.requestCover(asker, session.id, { note: cover.note });
      if (taker) {
        at.set(starts - 2 * day);
        await schedule.coverSession(as(taker.userId!), session.id, { requestId: requested.coverRequest!.id });
      } else if (cover.swapped) {
        at.set(starts - 2 * day);
        await schedule.changeSession(owner, session.id, 'coach', { coachId: profile(cover.swapped).id, revision: requested.revision });
      }
      written++;
    }
    at.set(now);
    await scope(gymId, tx => writeAudit(tx, { gymId, actorKind: 'system', action: coverSeeded, targetType: 'gym', targetId: gymId,
      after: { covers: written }, occurredAt: now }));
  } };
}

/** The latest past class or the earliest upcoming one of that name, still scheduled with its template's coach. */
function pick(sessions: readonly ClassSession[], cover: DemoCover, coachId: string, now: Date, free: (id: string) => boolean) {
  const rows = sessions.filter(row => row.name === cover.name && row.status === 'scheduled' && row.coachId === coachId && free(row.id)
    && (cover.past ? Date.parse(row.startsAt) < now.getTime() - margin : Date.parse(row.startsAt) > now.getTime() + margin))
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  return cover.past ? rows.at(-1) : rows[0];
}
