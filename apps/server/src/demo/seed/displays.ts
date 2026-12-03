// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from 'node:fs/promises';
import { and, desc, eq, gte, inArray, lte } from 'drizzle-orm';
import { attendances, auditEvents, forGym, gyms, members, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import type { CreateRoundTimerRequest } from '@plaingym/shared/contracts';
import { addDays, localDate, localMidnight, startOfWeek, zonedInstant } from '@plaingym/shared/time';
import { demoDisplayPosterUrl } from '../../assets.js';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { createDisplayDocumentService, type DisplayDocumentUploads } from '../../areas/displays/documents.js';
import { adultBornOnOrBefore, createLeaderboardSettingsService, leaderboardSources, leaderboardStatuses } from '../../areas/displays/leaderboard.js';
import { createDisplayLinkService } from '../../areas/displays/link.js';
import { createMembersService } from '../../areas/members/members.js';
import type { HouseholdPinSecret } from '../../areas/members/pin.js';
import { createTimerService } from '../../areas/timers/service.js';
import { renderPdf } from '../../infra/pdf/index.js';
import { sandboxSettings } from '../config.js';
import { day, demoPin, environmentPinSecret, findDemoMembers, findHousehold, householdEmail, memberKey, settableClock, type DemoHousehold } from './members.js';
import type { SeedStep } from './index.js';

export const displaysSeeded = 'demo.displays_seeded';
export const displaysToppedUp = 'demo.displays_topped_up';

/** Added by this step: more adults, so the weekly leaderboard has ten places to fill and a couple of people just below it. */
export const demoBoardHouseholds: readonly DemoHousehold[] = [
  { name: 'Rosa Delgado', slug: 'delgado', phone: '555-0115', members: [{ firstName: 'Rosa', lastName: 'Delgado', age: 34, status: 'active', joinedDaysAgo: 200 }] },
  { name: 'Jonas Weber', slug: 'weber', phone: '555-0116', members: [{ firstName: 'Jonas', lastName: 'Weber', age: 29, status: 'active', joinedDaysAgo: 120 }] },
  { name: 'Maya Lindqvist', slug: 'lindqvist', phone: '555-0117', members: [{ firstName: 'Maya', lastName: 'Lindqvist', age: 41, status: 'active', joinedDaysAgo: 90 }] },
];
/** This adult asked to be left off the leaderboard, however often they check in. */
export const demoHiddenMember = 'Kenji Watanabe';
/** The adults this step checks in this week, in the order they are preferred when their earlier visits are equal. */
export const demoBoardRoster = [
  'Marcus Rivera', 'Tobi Adeyemi', 'Sofia Rivera', 'Tom Becker', 'Rosa Delgado', 'Aisha Khan', 'Daniel Chen', 'Jonas Weber',
  'Bruno Silva', 'Maya Lindqvist', 'Elena Petrova', 'Hannah Schmidt',
] as const;
/** The roster's check-ins this week, most first: ten distinct places with one tie, then two people below the board. */
export const demoBoardCounts = [11, 10, 9, 8, 7, 6, 5, 4, 4, 3, 2, 1] as const;

export const demoTimers: readonly CreateRoundTimerRequest[] = [
  { name: 'BJJ rounds', rounds: 5, roundSeconds: 300, restSeconds: 60, prepSeconds: 10, warningSeconds: 30 },
  { name: 'Tabata', rounds: 8, roundSeconds: 20, restSeconds: 10, prepSeconds: 0, warningSeconds: 0 },
];

/** Fictional sample documents, in the order the display shows them. */
export const demoCreed = {
  title: 'Student creed',
  body: [
    'I train to improve myself, not to prove myself.',
    'I show up, I listen, and I help the person next to me learn.',
    'I tap early and let go at once, so my partners go home healthy.',
    'I keep the mats clean and my word good.',
    'After every setback, I start again.',
  ].join('\n\n'),
} as const;
export const demoRules = {
  title: 'Gym rules',
  rules: [
    'Check in at the front desk or the kiosk before class.',
    'Arrive clean, with short nails and a washed uniform.',
    'Take off rings, watches and other jewellery before training.',
    'Wear sandals off the mat and never shoes on it.',
    'Tell your coach about any injury before you start.',
    'Respect every partner. Stop as soon as they tap or ask.',
    'Wipe down shared equipment and take your things home.',
  ],
} as const;
export const demoPoster = { title: 'Open mat poster' } as const;

/** Times of day check-ins are placed at, the busiest first. */
const slots = ['18:05', '12:10', '07:15', '19:35', '09:05', '16:35', '10:40', '13:40', '06:10', '15:05', '20:50'] as const;

/**
 * `count` times between `from` and `now`, spread over the days that have passed, at times a gym is open. Early in the
 * week, when too few of those have passed, the times are spread evenly over what there is instead (on a Monday morning,
 * earlier that day). `phase` keeps different members off the same minute.
 */
export function checkInTimes(from: Date, now: Date, count: number, timezone: string, phase: number): Date[] {
  const dates: string[] = [];
  for (let date = localDate(from, timezone); date <= localDate(now, timezone); date = addDays(date, 1)) dates.push(date);
  const candidates: Date[] = [];
  for (const time of slots) {
    for (let index = 0; index < dates.length; index++) {
      const start = zonedInstant(dates[(index + phase) % dates.length]!, time, timezone, { gap: 'shift' })!;
      const at = new Date(start.getTime() + phase * 60_000);
      if (at >= from && at <= now) candidates.push(at);
    }
  }
  if (candidates.length >= count) return candidates.slice(0, count);
  const span = now.getTime() - from.getTime();
  return Array.from({ length: count }, (_, index) => new Date(from.getTime() + Math.floor(span * (index + 0.5 + (phase % 12) / 24) / (count + 1))));
}

export interface DisplaysSeedOptions {
  readonly scope?: typeof forGym; readonly clock?: Clock; readonly uploadsFor?: DisplayDocumentUploads;
  readonly pinSecret?: HouseholdPinSecret | null;
}

/**
 * Shows off the gym's displays: the display link, the leaderboard (on, without members under 18), two round timers,
 * three documents, a few more adult members, one adult who hides from the leaderboard, and this week's check-ins up to
 * the time of the seed. It runs once; a retry after an interruption adds only what is missing, and an owner's later
 * changes are kept. Documents go through the same checks as a manager's upload, with the seed's own upload resolver.
 */
export function displaysSeed(options: DisplaysSeedOptions = {}): SeedStep {
  const scope = options.scope ?? forGym;
  return { id: 'displays', async run(context) {
    const { gymId, timezone } = context, clock = options.clock ?? defaultClock, now = clock.now();
    const actor: MutationContext = { gymId, actor: { kind: 'system' } };
    const seeded = (tx: Transaction) => displaysWereSeeded(tx, gymId);
    if (await scope(gymId, seeded)) return;

    const links = createDisplayLinkService({ scope, clock }), link = await links.read(gymId);
    if (!link.link) await links.create(actor, { revision: link.revision });
    const leaderboard = createLeaderboardSettingsService({ scope, clock }), settings = await leaderboard.read(gymId);
    if (!settings.enabled) await leaderboard.update(actor, { enabled: true, includeMinors: false, revision: settings.revision });
    await seedTimers(scope, now, actor);
    await seedDocuments({ ...options, scope }, now, actor);

    const pinSecret = options.pinSecret === undefined ? environmentPinSecret(scope) : options.pinSecret;
    const found = await seedBoardMembers(scope, now, context.timezone, pinSecret, actor);
    const hidden = found.get(demoHiddenMember);
    if (hidden && !hidden.leaderboardHidden)
      await createMembersService({ scope, clock }).changeMemberLeaderboardHidden(actor, hidden.id, { hidden: true, revision: hidden.revision });

    await scope(gymId, async (tx) => {
      // The gym row is locked so two runs of this step can't both add the week's check-ins.
      await tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, gymId)).for('update');
      if (await seeded(tx)) return;
      const checkIns = await addWeekCheckIns(tx, { gymId, timezone, now }, new Map([...found].map(([name, member]) => [name, member.id])));
      await writeAudit(tx, { gymId, actorKind: 'system', action: displaysSeeded, targetType: 'gym', targetId: gymId,
        after: { checkIns }, occurredAt: now });
    });
  } };
}

/**
 * Brings the leaderboard of a seeded demo gym into the week of `now`: a gym can wait to be handed out into a week
 * after the one it was seeded in. Only a gym still waiting (in the pool, or claimed and not yet handed out) is written,
 * so no visitor's changes are met and the shared showcase stays read-only. It adds nothing to a gym whose week already
 * has its check-ins, or to one seeded without the displays.
 */
export async function topUpBoardCheckIns(gymId: string, options: { scope?: typeof forGym; clock?: Clock } = {}): Promise<void> {
  const scope = options.scope ?? forGym;
  await scope(gymId, async (tx) => {
    const [gym] = await tx.select({ timezone: gyms.timezone, settings: gyms.settings }).from(gyms).where(eq(gyms.id, gymId)).for('update');
    const kind = sandboxSettings(gym?.settings)?.kind;
    if (!gym || (kind !== 'pool' && kind !== 'queued') || !(await displaysWereSeeded(tx, gymId))) return;
    const now = (options.clock ?? defaultClock).now();
    // Nobody has used this gym yet, so its members are the seed's own; the earliest of a name is kept.
    const rows = await tx.select({ id: members.id, firstName: members.firstName, lastName: members.lastName }).from(members)
      .where(eq(members.gymId, gymId)).orderBy(desc(members.createdAt));
    const checkIns = await addWeekCheckIns(tx, { gymId, timezone: gym.timezone, now }, new Map(rows.map((row) => [memberKey(row), row.id])));
    if (checkIns) await writeAudit(tx, { gymId, actorKind: 'system', action: displaysToppedUp, targetType: 'gym', targetId: gymId,
      after: { checkIns }, occurredAt: now });
  });
}

async function displaysWereSeeded(tx: Transaction, gymId: string) {
  return (await tx.select({ id: auditEvents.id }).from(auditEvents)
    .where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, displaysSeeded))).limit(1)).length > 0;
}

/**
 * Adds the open-mat check-ins the week of `now` still lacks, up to `now`, so the leaderboard shows the roster in the
 * order of `demoBoardCounts` with the hidden adult left off. Visits already recorded count towards them. `ids` names
 * the seeded members. Returns how many check-ins it added.
 */
async function addWeekCheckIns(tx: Transaction, week: { gymId: string; timezone: string; now: Date }, ids: ReadonlyMap<string, string>) {
  const { gymId, timezone, now } = week, today = localDate(now, timezone), weekStart = localMidnight(startOfWeek(today), timezone);
  const visits = await tx.select({ memberId: attendances.memberId }).from(attendances).where(and(eq(attendances.gymId, gymId),
    gte(attendances.occurredAt, weekStart), lte(attendances.occurredAt, now), inArray(attendances.source, [...leaderboardSources])));
  const earlier = new Map<string, number>();
  for (const { memberId } of visits) earlier.set(memberId, (earlier.get(memberId) ?? 0) + 1);
  const everyone = await tx.select({ id: members.id, status: members.status, dateOfBirth: members.dateOfBirth, createdAt: members.createdAt })
    .from(members).where(eq(members.gymId, gymId));
  const rows = new Map(everyone.map((row) => [row.id, row]));
  const attending = (name: string) => {
    const row = rows.get(ids.get(name) ?? '');
    return row ? { row, earlier: earlier.get(row.id) ?? 0 } : undefined;
  };
  // Those already seen most this week take the higher places; the sort keeps the roster's order between equals.
  const roster = demoBoardRoster.flatMap((name) => attending(name) ?? []).sort((a, b) => b.earlier - a.earlier);
  const listed = new Set([...roster.map(({ row }) => row.id), ids.get(demoHiddenMember)]);
  // Every target is raised by the same amount until nobody's earlier visits break the order, on the roster or off it.
  const tenth = demoBoardCounts[9];
  const raise = Math.max(0,
    ...roster.map((entry, index) => entry.earlier - demoBoardCounts[index]!),
    ...everyone.filter((row) => !listed.has(row.id) && (leaderboardStatuses as readonly string[]).includes(row.status)
      && (row.dateOfBirth === null || row.dateOfBirth <= adultBornOnOrBefore(today)))
      .map((row) => (earlier.get(row.id) ?? 0) - tenth + 1));
  const targets = roster.map((entry, index) => ({ ...entry, target: demoBoardCounts[index]! + raise }));
  const absent = attending(demoHiddenMember);
  // The hidden adult trains as much as the second place, and is still left off.
  if (absent) targets.push({ ...absent, target: Math.max(absent.earlier, demoBoardCounts[1] + raise) });
  const added = targets.flatMap((entry, phase) => {
    const from = entry.row.createdAt > weekStart && entry.row.createdAt <= now ? entry.row.createdAt : weekStart;
    return checkInTimes(from, now, entry.target - entry.earlier, timezone, phase).map((occurredAt, index) => ({
      id: uuidv7(occurredAt.getTime()), gymId, createdAt: now, memberId: entry.row.id, sessionId: null, programId: null,
      occurredAt, source: index % 4 === 3 ? 'coach' : 'kiosk', sourceKey: null, kind: 'open_mat',
    }));
  });
  if (added.length) await tx.insert(attendances).values(added);
  return added.length;
}

async function seedTimers(scope: typeof forGym, now: Date, actor: MutationContext) {
  const at = settableClock(now), timers = createTimerService({ scope, clock: at });
  const names = new Set((await timers.list(actor.gymId)).map((timer) => timer.name));
  for (const [index, timer] of demoTimers.entries()) {
    // A millisecond apart and none after the time of the seed, so the list keeps this order.
    at.set(now.getTime() - (demoTimers.length - 1 - index));
    if (!names.has(timer.name)) await timers.create(actor, timer);
  }
}

async function seedDocuments(options: DisplaysSeedOptions & { scope: typeof forGym }, now: Date, actor: MutationContext) {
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

/** The seeded members by name, after adding this step's own households where they are missing. */
async function seedBoardMembers(scope: typeof forGym, now: Date, timezone: string, pinSecret: HouseholdPinSecret | null, actor: MutationContext) {
  const joined = settableClock(now), service = createMembersService({ scope, clock: joined, ...(pinSecret ? { pinSecret } : {}) });
  const today = localDate(now, timezone), found = await findDemoMembers(service, actor.gymId);
  for (const home of demoBoardHouseholds) {
    const person = home.members[0]!;
    joined.set(now.getTime() - person.joinedDaysAgo * day);
    let household = await findHousehold(service, actor.gymId, home);
    household ??= await service.createHousehold(actor, { name: home.name, email: householdEmail(home), phone: home.phone,
      address: { city: 'Riverside', countryCode: 'US' } });
    // Also for a household an interrupted run created without getting as far as its PIN.
    if (pinSecret && !household.pinSet) household = (await service.setHouseholdPin(actor, household.id, { pin: demoPin, revision: household.revision })).data;
    const existing = (await service.listMembers(actor.gymId, { limit: 100, offset: 0, householdId: household.id })).data
      .find((row) => memberKey(row) === memberKey(person));
    found.set(memberKey(person), existing ?? await service.createMember(actor, { householdId: household.id, firstName: person.firstName,
      lastName: person.lastName, status: person.status, dateOfBirth: addDays(today, -(person.age * 365 + person.joinedDaysAgo % 200)),
      email: `${person.firstName.toLowerCase()}.${home.slug}@example.invalid`, phone: home.phone,
      emergencyContacts: [{ name: 'Sam Doe', relationship: 'Partner', phone: '555-0199', email: null }] }));
  }
  return found;
}
