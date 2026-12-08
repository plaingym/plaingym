// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from 'node:fs/promises';
import { and, desc, eq, gte, inArray, lte } from 'drizzle-orm';
import { attendances, auditEvents, forGym, gyms, members, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { addDays, localDate, localMidnight, startOfWeek, zonedInstant } from '@plaingym/shared/time';
import { demoAvatarsUrl, demoDisplayPosterUrl } from '../../assets.js';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { createDisplayDocumentService, type DisplayDocumentUploads } from '../../areas/displays/documents.js';
import { adultBornOnOrBefore, createLeaderboardSettingsService, leaderboardSources, leaderboardStatuses } from '../../areas/displays/leaderboard.js';
import { createDisplayLinkService } from '../../areas/displays/link.js';
import { createMembersService, type MembersService } from '../../areas/members/members.js';
import { createMemberPhotoService, type MemberUploads } from '../../areas/members/photos.js';
import { createTimerService } from '../../areas/timers/service.js';
import { renderPdf } from '../../infra/pdf/index.js';
import { sandboxSettings } from '../config.js';
import { demoStudent } from '../identities.js';
import { findDemoMembers, memberKey, settableClock } from './members.js';
import { findStudent } from './portal.js';
import { flavourOf, type DemoFlavour } from './flavours/index.js';
import type { SeedStep } from './index.js';
import { seedSequence } from './sequence.js';

export const displaysSeeded = 'demo.displays_seeded';
export const displaysToppedUp = 'demo.displays_topped_up';

/** This adult asked to be left off the leaderboard, however often they check in. */
export const demoHiddenMember = 'Kenji Watanabe';
/**
 * Adults a visitor can check in at the kiosk and see the leaderboard move: this step never dates their check-ins today,
 * as a gym counts one open-mat visit per member a day. On a Monday they therefore get none. From Tuesday on they get
 * enough to sit at tenth place or higher, or level with it just below, so one more visit shows on the board. The
 * student, whose own QR code checks in there, is dated the same way.
 */
export const demoKioskMembers: readonly string[] = ['Marcus Rivera', 'Elena Petrova'];
/** The one-click student, whose portal shows their own leaderboard photo switch. */
export const demoStudentName = `${demoStudent.firstName} ${demoStudent.lastName}`;
/** The adults this step checks in this week, in the order they are preferred when their earlier visits are equal. */
export const demoBoardRoster = [
  'Marcus Rivera', 'Tobi Adeyemi', demoStudentName, 'Sofia Rivera', 'Tom Becker', 'Rosa Delgado', 'Aisha Khan', 'Daniel Chen',
  'Jonas Weber', 'Bruno Silva', 'Maya Lindqvist', 'Elena Petrova', 'Hannah Schmidt',
] as const;
/** The roster's check-ins this week, most first: ten distinct places with one tie, then three people below the board. */
export const demoBoardCounts = [11, 10, 9, 8, 7, 6, 5, 4, 4, 3, 2, 1, 1] as const;
/**
 * The members given an avatar, an illustration file in `assets/demo/avatars/`, and whether they show it on the
 * leaderboard. Most adults on the board do, the student among them; Rosa keeps hers off it, and Hannah and the Rivera
 * household, the family the kiosk examples look up, have none, so the board shows a few initials too.
 */
export const demoAvatars: ReadonlyMap<string, { readonly file: string; readonly onBoard: boolean }> = new Map([
  ['Tobi Adeyemi', 'tobi.webp'], [demoStudentName, 'alex.webp'],
  ['Tom Becker', 'tom.webp'], ['Rosa Delgado', 'rosa.webp'], ['Aisha Khan', 'aisha.webp'], ['Daniel Chen', 'daniel.webp'],
  ['Jonas Weber', 'jonas.webp'], ['Bruno Silva', 'bruno.webp'], ['Maya Lindqvist', 'maya.webp'], ['Elena Petrova', 'elena.webp'],
].map(([name, file]) => [name!, { file: file!, onBoard: name !== 'Rosa Delgado' }]));

/** The display's poster image, shown after the flavour's creed and rules sheet. */
export const demoPoster = { title: 'Open training poster' } as const;

/** The most open training check-ins the seed gives one member on one day. */
export const demoVisitsPerDay = 2;
/** Times of day check-ins are placed at, the busiest first. */
const slots = ['18:05', '12:10', '07:15', '19:35', '09:05', '16:35', '10:40', '13:40', '06:10', '15:05', '20:50'] as const;
/** When the gym opens, before the earliest of those. */
const opens = '06:00';
/** Nearer than this to a visit already there, a time is that visit's own: the times above are further apart. */
const sameVisit = 30 * 60_000;

/**
 * Up to `count` times between `from` and `now`, at times a gym is open, spread over the days with at most
 * `demoVisitsPerDay` on each, so early in the week fewer than `count` fit. `held` is the member's visits already there:
 * they count towards their day's most, and no new time is placed beside one. When fewer than a day's worth of those
 * times have passed (early on a Monday) and nothing is held, the rest of a day's worth are spread over what there is
 * instead, from the opening time once it has passed. `phase` keeps different members off the same minute.
 */
export function checkInTimes(from: Date, now: Date, count: number, timezone: string, phase: number, held: readonly Date[] = []): Date[] {
  const dates: string[] = [];
  for (let date = localDate(from, timezone); date <= localDate(now, timezone); date = addDays(date, 1)) dates.push(date);
  const times: Date[] = [], onDate = new Map<string, Date[]>();
  const keep = (date: string, at: Date) => onDate.set(date, [...onDate.get(date) ?? [], at]);
  for (const at of held) keep(localDate(at, timezone), at);
  for (const time of slots) {
    for (let index = 0; index < dates.length; index++) {
      const date = dates[(index + phase) % dates.length]!, taken = onDate.get(date) ?? [];
      const at = new Date(zonedInstant(date, time, timezone, { gap: 'shift' })!.getTime() + phase * 60_000);
      if (times.length >= count || taken.length >= demoVisitsPerDay || at < from || at > now
        || taken.some((other) => Math.abs(other.getTime() - at.getTime()) < sameVisit)) continue;
      keep(date, at);
      times.push(at);
    }
  }
  const short = Math.min(count, demoVisitsPerDay) - times.length;
  if (short <= 0 || held.length) return times;
  const opening = zonedInstant(localDate(now, timezone), opens, timezone, { gap: 'shift' })!;
  const start = opening > from && opening < now ? opening : from, span = now.getTime() - start.getTime();
  return [...times, ...Array.from({ length: short }, (_, index) =>
    new Date(start.getTime() + Math.floor(span * (index + 0.5 + (phase % 12) / 24) / (short + 1))))];
}

export interface DisplaysSeedOptions {
  readonly scope?: typeof forGym; readonly clock?: Clock; readonly uploadsFor?: DisplayDocumentUploads;
}

/**
 * Shows off the gym's displays: the display link, the leaderboard (on, Podium, with photos, without members under
 * 18), one adult who hides from the leaderboard, the sample members' avatars (`demoAvatars`), the flavour's round timers,
 * three documents, and this week's check-ins of the sample members up to the time of the seed. It runs once; a retry
 * after an interruption adds only what is missing, and an owner's later changes are kept. Documents and avatars go
 * through the same checks as a manager's upload, with the seed's own upload resolver.
 */
export function displaysSeed(options: DisplaysSeedOptions = {}): SeedStep {
  return seedSequence('displays', displaySettingsSeed(options), displayContentSeed(options));
}
/** The display link, the leaderboard settings, the adult who hides from it and the avatars: the same in every flavour. */
export function displaySettingsSeed(options: DisplaysSeedOptions = {}): SeedStep {
  const scope = options.scope ?? forGym;
  return { id: 'displays', kind: 'shared', async run(context) {
    const { gymId } = context, clock = options.clock ?? defaultClock;
    const actor: MutationContext = { gymId, actor: { kind: 'system' } };
    if (await scope(gymId, (tx) => displaysWereSeeded(tx, gymId))) return;

    const links = createDisplayLinkService({ scope, clock }), link = await links.read(gymId);
    if (!link.link) await links.create(actor, { revision: link.revision });
    const leaderboard = createLeaderboardSettingsService({ scope, clock }), settings = await leaderboard.read(gymId);
    if (!settings.enabled)
      await leaderboard.update(actor, { enabled: true, includeMinors: false, style: 'podium', showPhotos: true, revision: settings.revision });

    const people = createMembersService({ scope, clock }), { found, ids } = await seededMembers(scope, people, gymId);
    const hidden = found.get(demoHiddenMember);
    if (hidden && !hidden.leaderboardHidden)
      await people.changeMemberLeaderboardHidden(actor, hidden.id, { hidden: true, revision: hidden.revision });
    if (options.uploadsFor) await seedAvatars(people, options.uploadsFor, actor, ids);
  } };
}
/**
 * The flavour's round timers and documents, and this week's check-ins, which count the visits the flavour's classes
 * already hold. Its marker audit ends the displays seed.
 */
export function displayContentSeed(options: DisplaysSeedOptions = {}): SeedStep {
  const scope = options.scope ?? forGym;
  return { id: 'display-content', kind: 'flavour', async run(context) {
    const { gymId, timezone } = context, clock = options.clock ?? defaultClock, now = clock.now(), flavour = flavourOf(context);
    const actor: MutationContext = { gymId, actor: { kind: 'system' } };
    const seeded = (tx: Transaction) => displaysWereSeeded(tx, gymId);
    if (await scope(gymId, seeded)) return;
    await seedTimers(scope, now, actor, flavour.timers);
    await seedDocuments({ ...options, scope }, now, actor, flavour);
    const { ids } = await seededMembers(scope, createMembersService({ scope, clock }), gymId);

    await scope(gymId, async (tx) => {
      // The gym row is locked so two runs of this step can't both add the week's check-ins.
      await tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, gymId)).for('update');
      if (await seeded(tx)) return;
      const checkIns = await addWeekCheckIns(tx, { gymId, timezone, now }, ids);
      await writeAudit(tx, { gymId, actorKind: 'system', action: displaysSeeded, targetType: 'gym', targetId: gymId,
        after: { checkIns }, occurredAt: now });
    });
  } };
}

/**
 * Brings the leaderboard of a seeded demo gym up to `now`: a gym can wait to be handed out on a later day than it was
 * seeded, or in a later week. It adds the check-ins a gym filled today would have and removes none. Only a gym still
 * waiting (in the pool, or claimed and not yet handed out) is written, so no visitor's changes are met and the shared
 * showcase stays read-only. It adds nothing to a gym the seed or an earlier top-up has already filled today, or to one
 * seeded without the displays.
 */
export async function topUpBoardCheckIns(gymId: string, options: { scope?: typeof forGym; clock?: Clock } = {}): Promise<void> {
  const scope = options.scope ?? forGym;
  await scope(gymId, async (tx) => {
    const [gym] = await tx.select({ timezone: gyms.timezone, settings: gyms.settings }).from(gyms).where(eq(gyms.id, gymId)).for('update');
    const kind = sandboxSettings(gym?.settings)?.kind;
    if (!gym || (kind !== 'pool' && kind !== 'queued') || !(await displaysWereSeeded(tx, gymId))) return;
    const now = (options.clock ?? defaultClock).now();
    const today = localMidnight(localDate(now, gym.timezone), gym.timezone);
    const [filled] = await tx.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
      inArray(auditEvents.action, [displaysSeeded, displaysToppedUp]), gte(auditEvents.occurredAt, today))).limit(1);
    if (filled) return;
    // Nobody has used this gym yet, so its members are the seed's own; the earliest of a name is kept.
    const rows = await tx.select({ id: members.id, firstName: members.firstName, lastName: members.lastName }).from(members)
      .where(eq(members.gymId, gymId)).orderBy(desc(members.createdAt));
    const checkIns = await addWeekCheckIns(tx, { gymId, timezone: gym.timezone, now }, new Map(rows.map((row) => [memberKey(row), row.id])));
    // Written when nothing was missing too, so nothing is added later the same day either.
    await writeAudit(tx, { gymId, actorKind: 'system', action: displaysToppedUp, targetType: 'gym', targetId: gymId,
      after: { checkIns }, occurredAt: now });
  });
}

/** The seeded members by name, the student among them in a sandbox. */
async function seededMembers(scope: typeof forGym, people: MembersService, gymId: string) {
  const found = await findDemoMembers(people, gymId), ids = new Map([...found].map(([name, member]) => [name, member.id]));
  const student = await findStudent(scope, people, gymId);
  if (student) ids.set(demoStudentName, student.member.id);
  return { found, ids };
}

async function displaysWereSeeded(tx: Transaction, gymId: string) {
  return (await tx.select({ id: auditEvents.id }).from(auditEvents)
    .where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, displaysSeeded))).limit(1)).length > 0;
}

/**
 * Adds the open-mat check-ins the week of `now` still lacks, up to `now` (up to yesterday for `demoKioskMembers` and
 * the student), so the leaderboard shows the roster in the order of `demoBoardCounts` with the hidden adult left off.
 * Early in the week, when the days can't hold those counts (`checkInTimes`), they are scaled down together.
 * Visits already recorded count towards them and towards their day's most. `ids` names the seeded members. Returns how
 * many check-ins it added.
 */
async function addWeekCheckIns(tx: Transaction, week: { gymId: string; timezone: string; now: Date }, ids: ReadonlyMap<string, string>) {
  const { gymId, timezone, now } = week, today = localDate(now, timezone), weekStart = localMidnight(startOfWeek(today), timezone);
  const visits = await tx.select({ memberId: attendances.memberId, sessionId: attendances.sessionId, occurredAt: attendances.occurredAt })
    .from(attendances).where(and(eq(attendances.gymId, gymId), gte(attendances.occurredAt, weekStart), lte(attendances.occurredAt, now),
      inArray(attendances.source, [...leaderboardSources])));
  const earlier = new Map<string, number>(), openTraining = new Map<string, Date[]>();
  for (const { memberId, sessionId, occurredAt } of visits) {
    earlier.set(memberId, (earlier.get(memberId) ?? 0) + 1);
    if (sessionId === null) openTraining.set(memberId, [...openTraining.get(memberId) ?? [], occurredAt]);
  }
  const everyone = await tx.select({ id: members.id, status: members.status, dateOfBirth: members.dateOfBirth, createdAt: members.createdAt })
    .from(members).where(eq(members.gymId, gymId));
  const rows = new Map(everyone.map((row) => [row.id, row]));
  const yesterdayEnd = new Date(localMidnight(today, timezone).getTime() - 1);
  /** The member and the times this week their check-ins can be placed in; nothing when there are none. */
  const attending = (name: string) => {
    const row = rows.get(ids.get(name) ?? '');
    if (!row) return undefined;
    // The student's member is made with the sandbox, yet the portal seed has them training for weeks before it.
    const from = name !== demoStudentName && row.createdAt > weekStart && row.createdAt <= now ? row.createdAt : weekStart;
    // The student's own QR code checks in at the kiosk too, so their visits keep off today as well. On a Monday that
    // leaves them none: a whole week's visits in one morning would fill their progress page with it.
    const until = demoKioskMembers.includes(name) || name === demoStudentName ? yesterdayEnd : now;
    const photo = demoAvatars.get(name)?.onBoard === true, kiosk = demoKioskMembers.includes(name);
    return from <= until ? { row, from, until, photo, kiosk, earlier: earlier.get(row.id) ?? 0 } : undefined;
  };
  // The places keep their shape when the week can't hold them yet, rather than most of the board meeting at the most.
  const most = checkInTimes(weekStart, now, demoBoardCounts[0], timezone, 0).length;
  const counts = demoBoardCounts.map((count) => Math.max(1, Math.round(count * most / demoBoardCounts[0])));
  const tenth = counts[9]!;
  // Those already seen most this week take the higher places; the sort keeps the roster's order between equals. A
  // member with no day to fill (a kiosk member or the student, on a Monday) is left out, and stays below the board like
  // any other member. A kiosk member not yet seen more than the tenth place takes that place, or the one level with it
  // just below. The podium is mostly photos: only the first of those who show initials may take a step of it.
  // The student, when listed, keeps their place on the podium whatever their earlier visits.
  const student = attending(demoStudentName);
  const seen = demoBoardRoster.flatMap((name) => name === demoStudentName ? [] : attending(name) ?? []).sort((a, b) => b.earlier - a.earlier);
  const waiting = seen.filter((entry) => entry.kiosk && entry.earlier <= tenth);
  const others = seen.filter((entry) => !waiting.includes(entry));
  const initials = others.find((entry) => !entry.photo);
  const steps = others.filter((entry) => entry.photo || entry === initials).slice(0, 3);
  const roster = [...steps, ...others.filter((entry) => !steps.includes(entry))];
  if (student) roster.splice(Math.min(demoBoardRoster.indexOf(demoStudentName), roster.length), 0, student);
  roster.splice(Math.min(9, roster.length), 0, ...waiting);
  const listed = new Set([...roster.map(({ row }) => row.id), ids.get(demoHiddenMember)]);
  const placed = roster.map((entry, index) => waiting.includes(entry) ? tenth : counts[index]!);
  /** The visits this week of the adults the board can list who are neither on the roster nor hidden. */
  const unlisted = everyone.filter((row) => !listed.has(row.id) && (leaderboardStatuses as readonly string[]).includes(row.status)
    && (row.dateOfBirth === null || row.dateOfBirth <= adultBornOnOrBefore(today))).map((row) => earlier.get(row.id) ?? 0);
  // Every target is raised by the same amount until nobody's earlier visits break the order, on the roster or off it.
  const raise = Math.max(0,
    ...roster.map((entry, index) => entry.earlier - placed[index]!),
    ...unlisted.map((visits) => visits - tenth + 1));
  const targets = roster.map((entry, index) => ({ ...entry, target: placed[index]! + raise }));
  const absent = attending(demoHiddenMember);
  // The hidden adult trains as much as the second place, and is still left off.
  if (absent) targets.push({ ...absent, target: Math.max(absent.earlier, counts[1]! + raise) });
  const timesFor = (entry: typeof targets[number], phase: number, target = entry.target) =>
    checkInTimes(entry.from, entry.until, target - entry.earlier, timezone, phase, openTraining.get(entry.row.id));
  // The day's cap can leave a podium step short of its target, and no raise then lifts it over others' class visits. So
  // whoever shows initials without holding a step gets no check-in that would bring them level with one. Nor does anyone
  // else off the steps when these check-ins alone reach that high, or early in the week the whole board would meet there.
  const meant = new Set([...steps, ...(student ? [student] : [])].map(({ row }) => row.id));
  const lowestStep = Math.min(...targets.flatMap((entry, phase) =>
    meant.has(entry.row.id) ? [entry.earlier + timesFor(entry, phase).length] : []));
  const alone = checkInTimes(weekStart, now, lowestStep, timezone, 0).length >= lowestStep;
  const below = new Set(roster.filter(({ row, photo }) => !meant.has(row.id) && (!photo || alone)).map(({ row }) => row.id));
  const planned = targets.map((entry, phase) =>
    timesFor(entry, phase, below.has(entry.row.id) ? Math.min(entry.target, Math.max(1, lowestStep - 1)) : entry.target));
  // Visits already there can hold the tenth place above that, as on the day after a Monday's seed. A kiosk member is
  // never left behind it: the count tenth from the top, leaving out those who wait for that place.
  const waitingIds = new Set(waiting.map(({ row }) => row.id));
  const bar = [...unlisted, ...targets.flatMap((entry, phase) => waitingIds.has(entry.row.id) || entry.row.id === absent?.row.id
    ? [] : [entry.earlier + planned[phase]!.length])].sort((a, b) => b - a)[9] ?? 0;
  const added = targets.flatMap((entry, phase) =>
    (entry.kiosk && entry.earlier + planned[phase]!.length < bar ? timesFor(entry, phase, bar) : planned[phase]!)
      .map((occurredAt, index) => ({
        id: uuidv7(occurredAt.getTime()), gymId, createdAt: now, memberId: entry.row.id, sessionId: null, programId: null,
        occurredAt, source: index % 4 === 3 ? 'coach' : 'kiosk', sourceKey: null,
      })));
  if (added.length) await tx.insert(attendances).values(added);
  return added.length;
}

/**
 * Gives each of `demoAvatars` found in `ids` their avatar as a member photo, through the photo service's checks, and
 * turns on showing it on the leaderboard where they chose to. A member who already has a photo keeps it.
 */
async function seedAvatars(people: MembersService, uploadsFor: MemberUploads, actor: MutationContext, ids: ReadonlyMap<string, string>) {
  const photos = createMemberPhotoService(people, uploadsFor);
  for (const [name, avatar] of demoAvatars) {
    const id = ids.get(name);
    if (!id) continue;
    const member = await people.getMember(actor.gymId, id);
    const revision = member.photoKey ? member.revision : (await photos.upload(actor, id, member.revision,
      new Uint8Array(await readFile(new URL(avatar.file, demoAvatarsUrl))), 'image/webp')).revision;
    if (avatar.onBoard && !member.leaderboardPhoto)
      // The member's own choice, as their portal would make it: staff can't turn it on.
      await people.changeMemberLeaderboardPhoto(actor, id, { showPhoto: true, revision }, 'portal');
  }
}

async function seedTimers(scope: typeof forGym, now: Date, actor: MutationContext, demoTimers: DemoFlavour['timers']) {
  const at = settableClock(now), timers = createTimerService({ scope, clock: at });
  const names = new Set((await timers.list(actor.gymId)).map((timer) => timer.name));
  for (const [index, timer] of demoTimers.entries()) {
    // A millisecond apart and none after the time of the seed, so the list keeps this order.
    at.set(now.getTime() - (demoTimers.length - 1 - index));
    if (!names.has(timer.name)) await timers.create(actor, timer);
  }
}

async function seedDocuments(options: DisplaysSeedOptions & { scope: typeof forGym }, now: Date, actor: MutationContext,
  { creed: demoCreed, rules: demoRules }: DemoFlavour) {
  const documents = createDisplayDocumentService({ scope: options.scope, clock: { now: () => now },
    ...(options.uploadsFor ? { uploadsFor: options.uploadsFor } : {}) });
  const titles = new Set((await documents.list(actor.gymId)).map((document) => document.title));
  const addFile = async (kind: 'pdf' | 'image', title: string, bytes: () => Promise<Uint8Array>) => {
    if (titles.has(title)) return;
    const { key, hash } = await documents.uploadFile(actor, await bytes());
    await documents.create(actor, { kind, title, file: { key, hash } });
  };
  if (!titles.has(demoCreed.title)) await documents.create(actor, { kind: 'text', ...demoCreed });
  await addFile('pdf', demoRules.title, () => renderPdf({ title: demoRules.title, createdAt: now, footer: 'Sample document for a demo gym.',
    blocks: [{ kind: 'text', text: demoRules.title, size: 22 },
      ...demoRules.rules.map((rule, index) => ({ kind: 'text' as const, text: `${index + 1}. ${rule}`, size: 14 }))] }));
  await addFile('image', demoPoster.title, async () => new Uint8Array(await readFile(demoDisplayPosterUrl)));
}
