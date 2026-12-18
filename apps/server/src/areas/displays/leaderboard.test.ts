// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, inject, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { attendances, auditEvents, households, members, RevisionConflictError, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- ANALYZE uses the disposable database's admin connection.
import { openConnection } from '@plaingym/db/client';
import { databaseUrl, useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { displayContracts, displayPagePath, leaderboardSettingsResponseSchema, leaderboardStyles, updateLeaderboardSettingsRequestSchema,
  type LeaderboardStyle } from '@plaingym/shared/contracts';
import type { StaffRole } from '@plaingym/shared';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { TestClock } from '../../core/clock.js';
import { authorize } from '../staff/auth.permissions.js';
import { createHubRoutes } from './hub.routes.js';
import { adultBornOnOrBefore, createLeaderboardQuery, createLeaderboardSettingsService, placesOf } from './leaderboard.js';
import { createLeaderboardRoutes, createLeaderboardTiles } from './leaderboard.routes.js';
import { createDisplayLinkService, createDisplayMiddleware } from './link.js';
import { displayRefreshBrowserScript, displayRefreshScriptPath } from './refresh.browser.js';

// Wednesday 2 December 2026, 12:00 in Los Angeles: the week started Monday 30 November at 08:00 UTC.
const timezone = 'America/Los_Angeles', now = '2026-12-02T20:00:00Z';
const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock(now);
const links = createDisplayLinkService({ scope: db.forGym, clock });
const settings = createLeaderboardSettingsService({ scope: db.forGym, clock });
const query = createLeaderboardQuery({ scope: db.forGym, clock });

async function gym(locale: { language?: string; region?: string } = {}) {
  const gymId = uuidv7(); await factory('gyms', gymId, { name: 'Harbour Gym', timezone, ...locale });
  const user = await factory('authUser', gymId);
  return { gymId, user, locale };
}
type Gym = Awaited<ReturnType<typeof gym>>;
const staff = (g: Gym, role: StaffRole = 'owner'): Principal => ({ kind: 'staff', gymId: g.gymId, userId: g.user.id, roles: [role] });
const context = (g: Gym) => ({ gymId: g.gymId, actor: { kind: 'user' as const, userId: g.user.id } });
async function member(g: Gym, fields: { firstName?: string; lastName?: string; dateOfBirth?: string | null; status?: string;
  householdId?: string; leaderboardHidden?: boolean; anonymizedAt?: Date } = {}) {
  const householdId = fields.householdId ?? String((await factory('households', g.gymId)).id);
  const row = await factory('members', g.gymId, { status: 'active', dateOfBirth: '1990-05-01', ...fields, householdId });
  return { id: String(row.id), householdId };
}
async function checkins(g: Gym, memberId: string, times: number | readonly string[], source = 'kiosk') {
  const at = typeof times === 'number' ? Array.from({ length: times }, (_, index) => new Date(Date.parse(now) - (index + 1) * 60_000).toISOString()) : times;
  for (const occurredAt of at) await factory('attendances', g.gymId, { memberId, occurredAt: new Date(occurredAt), source });
}
async function turnOn(g: Gym, includeMinors = false) {
  return settings.update(context(g), { enabled: true, includeMinors, revision: (await settings.read(g.gymId)).revision });
}
async function style(g: Gym, value: LeaderboardStyle) {
  const current = await settings.read(g.gymId);
  return settings.update(context(g), { ...current, style: value });
}
const names = async (g: Gym, includeMinors: boolean) =>
  (await query(g.gymId, timezone, { includeMinors })).entries.map((entry) => entry.firstName);

/**
 * A scope for the leaderboard query that runs `mutation`, committed on a connection of its own, after the members are
 * counted and before the read of their check-ins (the one select of `occurredAt`).
 */
function betweenReads(mutation: () => Promise<unknown>) {
  let go!: () => void, ran = false;
  // Chained here, outside the query's scope, so the mutation opens a transaction of its own.
  const done = new Promise<void>((resolve) => { go = resolve; }).then(mutation).then(() => { ran = true; });
  type Query = PromiseLike<unknown>;
  type Select = (fields: object) => { from: (table: unknown) => Query };
  const held = (select: Select): Select => (fields) => {
    const builder = select(fields);
    if (!('occurredAt' in fields)) return builder;
    const from = builder.from.bind(builder);
    builder.from = (table) => {
      const query = from(table), then = query.then.bind(query);
      query.then = ((ok, fail) => { go(); return done.then(() => then((result) => result)).then(ok, fail); }) as Query['then'];
      return query;
    };
    return builder;
  };
  const scope: typeof db.forGym = (gymId, fn) => db.forGym(gymId, (tx) => fn(new Proxy(tx, { get(target, key) {
    const value = Reflect.get(target, key) as unknown;
    if (typeof value !== 'function') return value;
    return key === 'select' ? held(value.bind(target) as Select) : value.bind(target) as unknown;
  } })));
  return { scope, ran: () => ran };
}

function server(g: Gym, principal: Principal = { kind: 'anonymous' }) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: g.gymId, timezone, enabledModules: new Set(), ...g.locale }, principal, clock, requestId: 'leaderboard-test',
      clientIp: '203.0.113.7' });
    await next();
  });
  app.onError(errorHandler);
  const access = createDisplayMiddleware({ links, store: () => undefined });
  const tiles = createLeaderboardTiles({ settings });
  const routes = [...createHubRoutes({ access, providers: [tiles], scope: db.forGym }),
    ...createLeaderboardRoutes({ access, scope: db.forGym, clock, settings })];
  createServerRegistry({ routes }).mount(app, authorize, () => new Set());
  return app;
}
async function linkOf(g: Gym) {
  return (await links.create(context(g), { revision: (await links.read(g.gymId)).revision })).link!.token;
}

describe('the leaderboard rules', () => {
  it('ties share a place', () => {
    expect(placesOf([9, 7, 7, 4, 4, 4, 1])).toEqual([1, 2, 2, 4, 4, 4, 7]);
    expect(placesOf([])).toEqual([]);
  });
  it('counts someone as 18 from their 18th birthday on the gym\'s date', () => {
    expect(adultBornOnOrBefore('2026-12-02')).toBe('2008-12-02');
    expect(adultBornOnOrBefore('2028-02-29')).toBe('2010-02-28');
    expect(adultBornOnOrBefore('2032-02-29')).toBe('2014-02-28');
    expect(adultBornOnOrBefore('2034-02-28')).toBe('2016-02-28');
  });
});

describe('the weekly leaderboard query', () => {
  it('shows the top 10 in order, with shared places for ties ordered by name', async () => {
    const g = await gym();
    const counts: [string, number][] = [['Ana', 9], ['Zoe', 7], ['Ben', 7], ['Cal', 6], ['Dee', 5], ['Eve', 4], ['Fay', 4],
      ['Gus', 3], ['Hal', 2], ['Ivy', 2], ['Jon', 2], ['Kim', 1]];
    for (const [firstName, count] of counts) await checkins(g, (await member(g, { firstName, lastName: 'Ölund' })).id, count);
    const result = await query(g.gymId, timezone, { includeMinors: false });
    expect(result.weekStart).toBe('2026-11-30');
    expect(result.weekEnd).toBe('2026-12-06');
    expect(result.days).toEqual(['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']);
    expect(result.today).toBe('2026-12-02');
    // Every check-in was this Wednesday morning; each entry has initials and no photo yet.
    for (const entry of result.entries) {
      expect(entry.days).toEqual([0, 0, entry.count, 0, 0, 0, 0]);
      expect(entry.initials).toBe(entry.firstName[0] + 'Ö');
      expect(entry.photo).toBeNull();
    }
    expect(result.entries.map(({ place, firstName, lastInitial, count }) => ({ place, firstName, lastInitial, count }))).toEqual([
      { place: 1, firstName: 'Ana', lastInitial: 'Ö', count: 9 }, { place: 2, firstName: 'Ben', lastInitial: 'Ö', count: 7 },
      { place: 2, firstName: 'Zoe', lastInitial: 'Ö', count: 7 }, { place: 4, firstName: 'Cal', lastInitial: 'Ö', count: 6 },
      { place: 5, firstName: 'Dee', lastInitial: 'Ö', count: 5 }, { place: 6, firstName: 'Eve', lastInitial: 'Ö', count: 4 },
      { place: 6, firstName: 'Fay', lastInitial: 'Ö', count: 4 }, { place: 8, firstName: 'Gus', lastInitial: 'Ö', count: 3 },
      { place: 9, firstName: 'Hal', lastInitial: 'Ö', count: 2 }, { place: 9, firstName: 'Ivy', lastInitial: 'Ö', count: 2 },
    ]);
  });
  it('puts Sunday night and Monday morning check-ins in the right week in the gym\'s timezone', async () => {
    const g = await gym();
    const sunday = await member(g, { firstName: 'Sunday' }), monday = await member(g, { firstName: 'Monday' });
    // 23:30 Sunday and 00:30 Monday in Los Angeles; both are Monday in UTC.
    await checkins(g, sunday.id, ['2026-11-30T07:30:00Z']);
    await checkins(g, monday.id, ['2026-11-30T08:30:00Z']);
    // After now doesn't count either.
    await checkins(g, sunday.id, ['2026-12-02T20:30:00Z']);
    expect(await names(g, false)).toEqual(['Monday']);
  });
  it('leaves out imported attendance and cancelled, prospect, visitor, erased and hidden members', async () => {
    const g = await gym();
    await checkins(g, (await member(g, { firstName: 'Shown' })).id, 1);
    await checkins(g, (await member(g, { firstName: 'Imported' })).id, 3, 'import');
    await checkins(g, (await member(g, { firstName: 'Coach' })).id, 1, 'coach');
    await checkins(g, (await member(g, { firstName: 'Trial', status: 'trial' })).id, 1);
    await checkins(g, (await member(g, { firstName: 'Frozen', status: 'frozen' })).id, 1);
    for (const status of ['cancelled', 'prospect', 'visitor']) await checkins(g, (await member(g, { firstName: status, status })).id, 5);
    await checkins(g, (await member(g, { firstName: 'Erased', anonymizedAt: new Date('2026-12-01T00:00:00Z') })).id, 5);
    await checkins(g, (await member(g, { firstName: 'Hidden', leaderboardHidden: true })).id, 5);
    expect((await names(g, true)).sort()).toEqual(['Coach', 'Frozen', 'Shown', 'Trial']);
  });
  it('shows a 16-year-old only while members under 18 are included', async () => {
    const g = await gym();
    await checkins(g, (await member(g, { firstName: 'Teen', dateOfBirth: '2010-06-01' })).id, 2);
    await checkins(g, (await member(g, { firstName: 'Eighteen', dateOfBirth: '2008-12-02' })).id, 1);
    await checkins(g, (await member(g, { firstName: 'Tomorrow', dateOfBirth: '2008-12-03' })).id, 1);
    expect(await names(g, false)).toEqual(['Eighteen']);
    expect(await names(g, true)).toEqual(['Teen', 'Eighteen', 'Tomorrow']);
  });
  it('without a birth date, counts only a member linked to a payer login as an adult, and counts the others left out', async () => {
    const g = await gym(), other = await gym();
    const link = async (person: { id: string; householdId: string }, scope: string, memberId: string | null = person.id) => {
      const login = await factory('authUser', g.gymId);
      await factory('householdUsers', g.gymId, { householdId: person.householdId, userId: login.id, scope, memberId });
    };
    // A lone adult with a payer login of their own, and their sibling, who has none.
    const payer = await member(g, { firstName: 'Payer', dateOfBirth: null });
    await link(payer, 'payer');
    expect(await settings.undatedMembers(g.gymId)).toBe(0);
    const sibling = await member(g, { firstName: 'Sibling', dateOfBirth: null, householdId: payer.householdId });
    // A lone child: with no login, with a parent's payer login linked to nobody, and with a login that isn't the payer's.
    const alone = await member(g, { firstName: 'Alone', dateOfBirth: null });
    const parented = await member(g, { firstName: 'Parented', dateOfBirth: null });
    await link(parented, 'payer', null);
    const viewer = await member(g, { firstName: 'Viewer', dateOfBirth: null });
    await link(viewer, 'member');
    for (const [index, person] of [payer, sibling, alone, parented, viewer].entries()) await checkins(g, person.id, 5 - index);
    expect(await names(g, false)).toEqual(['Payer']);
    expect(await names(g, true)).toEqual(['Payer', 'Sibling', 'Alone', 'Parented', 'Viewer']);
    expect(await settings.undatedMembers(g.gymId)).toBe(4);
    // Nobody the board leaves out anyway is counted, nor anyone with a birth date, nor another gym's members.
    for (const status of ['cancelled', 'prospect', 'visitor']) await member(g, { dateOfBirth: null, status });
    await member(g, { dateOfBirth: null, leaderboardHidden: true });
    await member(g, { dateOfBirth: null, anonymizedAt: new Date('2026-11-01T00:00:00Z') });
    await member(g, { dateOfBirth: '2015-01-01' });
    await member(other, { dateOfBirth: null });
    expect(await settings.undatedMembers(g.gymId)).toBe(4);
    expect(await settings.undatedMembers(other.gymId)).toBe(1);
    await db.forGym(g.gymId, (tx) => tx.update(members).set({ dateOfBirth: '1995-03-04' }).where(eq(members.id, sibling.id)));
    expect(await names(g, false)).toEqual(['Payer', 'Sibling']);
    expect(await settings.undatedMembers(g.gymId)).toBe(3);
  });
  it('never shows another gym\'s check-ins', async () => {
    const a = await gym(), b = await gym();
    await checkins(a, (await member(a, { firstName: 'Home' })).id, 1);
    await checkins(b, (await member(b, { firstName: 'Away' })).id, 9);
    expect(await names(a, true)).toEqual(['Home']);
    expect(await names(b, true)).toEqual(['Away']);
  });
  it('counts, orders and places each entry by the check-ins it splits by day when more are recorded during the read', async () => {
    const g = await gym(), ids = new Map<string, string>();
    for (const [firstName, count] of [['Zoe', 3], ['Ben', 2], ['Ana', 2], ['Cal', 1]] as const) {
      ids.set(firstName, (await member(g, { firstName })).id);
      await checkins(g, ids.get(firstName)!, count);
    }
    // Ben draws level with Zoe and Cal passes them both.
    const during = betweenReads(async () => {
      await checkins(g, ids.get('Ben')!, ['2026-12-01T17:00:00Z']);
      await checkins(g, ids.get('Cal')!, ['2026-11-30T17:00:00Z', '2026-11-30T18:00:00Z', '2026-12-01T18:00:00Z']);
    });
    const result = await createLeaderboardQuery({ scope: during.scope, clock })(g.gymId, timezone, { includeMinors: false });
    expect(during.ran()).toBe(true);
    expect(result.entries.map(({ place, firstName, count, days }) => ({ place, firstName, count, days }))).toEqual([
      { place: 1, firstName: 'Cal', count: 4, days: [2, 1, 1, 0, 0, 0, 0] },
      { place: 2, firstName: 'Ben', count: 3, days: [0, 1, 2, 0, 0, 0, 0] },
      { place: 2, firstName: 'Zoe', count: 3, days: [0, 0, 3, 0, 0, 0, 0] },
      { place: 4, firstName: 'Ana', count: 2, days: [0, 0, 2, 0, 0, 0, 0] },
    ]);
  });
  it('orders and names tied members from one read when one is renamed during it', async () => {
    const g = await gym(), ana = await member(g, { firstName: 'Ana', lastName: 'Silva' }), ben = await member(g, { firstName: 'Ben' });
    await checkins(g, ana.id, 2);
    await checkins(g, ben.id, 2);
    const during = betweenReads(() => db.forGym(g.gymId, (tx) =>
      tx.update(members).set({ firstName: 'Zia', lastName: 'Duarte' }).where(eq(members.id, ana.id))));
    const result = await createLeaderboardQuery({ scope: during.scope, clock })(g.gymId, timezone, { includeMinors: false });
    expect(during.ran()).toBe(true);
    expect(result.entries.map(({ place, firstName }) => ({ place, firstName }))).toEqual([
      { place: 1, firstName: 'Ben' }, { place: 1, firstName: 'Zia' },
    ]);
    expect(result.entries[1]).toMatchObject({ lastInitial: 'D', initials: 'ZD' });
  });
  it('drops an entry hidden, erased or no longer an adult during the read', async () => {
    const g = await gym(), ids = new Map<string, string>();
    for (const firstName of ['Stays', 'Hidden', 'Erased', 'Younger']) {
      ids.set(firstName, (await member(g, { firstName })).id);
      await checkins(g, ids.get(firstName)!, 1);
    }
    const during = betweenReads(() => db.forGym(g.gymId, async (tx) => {
      await tx.update(members).set({ leaderboardHidden: true }).where(eq(members.id, ids.get('Hidden')!));
      await tx.update(members).set({ anonymizedAt: clock.now() }).where(eq(members.id, ids.get('Erased')!));
      await tx.update(members).set({ dateOfBirth: '2012-06-01' }).where(eq(members.id, ids.get('Younger')!));
    }));
    const result = await createLeaderboardQuery({ scope: during.scope, clock })(g.gymId, timezone, { includeMinors: false });
    expect(during.ran()).toBe(true);
    expect(result.entries.map((entry) => entry.firstName)).toEqual(['Stays']);
  });
  it('drops an entry whose check-ins are all undone during the read', async () => {
    const g = await gym(), stays = await member(g, { firstName: 'Stays' }), undone = await member(g, { firstName: 'Undone' });
    await checkins(g, stays.id, 1);
    await checkins(g, undone.id, 2);
    const during = betweenReads(() => db.forGym(g.gymId, (tx) => tx.delete(attendances).where(eq(attendances.memberId, undone.id))));
    const result = await createLeaderboardQuery({ scope: during.scope, clock })(g.gymId, timezone, { includeMinors: false });
    expect(during.ran()).toBe(true);
    expect(result.entries.map(({ place, firstName, count }) => ({ place, firstName, count }))).toEqual([{ place: 1, firstName: 'Stays', count: 1 }]);
  });
  it('splits each entry\'s check-ins by the gym\'s local days across a daylight-saving change', async () => {
    // Los Angeles leaves daylight saving at 02:00 on Sunday 1 November 2026; now is that Sunday at 22:00 (PST).
    const g = await gym(), at = new Date('2026-11-02T06:00:00Z');
    const dana = await member(g, { firstName: 'Dana', lastName: 'Reyes' });
    await checkins(g, dana.id, [
      '2026-10-26T06:45:00Z', // Sunday 25 October 23:45 PDT: last week
      '2026-10-26T07:15:00Z', // Monday 00:15 PDT
      '2026-11-01T06:30:00Z', // Saturday 23:30 PDT, Sunday in UTC
      '2026-11-01T07:30:00Z', // Sunday 00:30 PDT
      '2026-11-01T09:30:00Z', // Sunday 01:30 PST, the second 01:30
      '2026-11-02T06:30:00Z', // Sunday 22:30 PST, after now
    ]);
    const result = await query(g.gymId, timezone, { includeMinors: false, now: at });
    expect(result.days[0]).toBe('2026-10-26');
    expect(result.today).toBe('2026-11-01');
    expect(result.entries).toEqual([{ place: 1, firstName: 'Dana', lastInitial: 'R', initials: 'DR', count: 4, days: [1, 0, 0, 0, 0, 1, 2], photo: null }]);
    expect(result.totals.thisWeek).toEqual([1, 0, 0, 0, 0, 1, 2]);
    expect(result.totals.lastWeek).toEqual([0, 0, 0, 0, 0, 0, 1]);
  });
});

describe('the gym\'s totals', () => {
  it('count every kiosk and coach check-in at the gym, hidden and under-18 members included, and never another gym\'s', async () => {
    const a = await gym(), b = await gym();
    const adult = await member(a, { firstName: 'Adult' }), hidden = await member(a, { firstName: 'Hidden', leaderboardHidden: true });
    const teen = await member(a, { firstName: 'Teen', dateOfBirth: '2012-01-01' }), gone = await member(a, { firstName: 'Gone', status: 'cancelled' });
    await checkins(a, adult.id, ['2026-11-30T17:00:00Z', '2026-11-30T18:00:00Z']); // Monday
    await checkins(a, hidden.id, ['2026-12-01T17:00:00Z'], 'coach'); // Tuesday
    await checkins(a, teen.id, ['2026-12-02T17:00:00Z']); // Wednesday morning
    await checkins(a, gone.id, ['2026-12-02T18:00:00Z']);
    await checkins(a, adult.id, ['2026-12-02T18:30:00Z'], 'import');
    await checkins(a, adult.id, ['2026-12-02T21:00:00Z']); // after now
    // Last week: Monday, Wednesday before and after noon, and Sunday.
    await checkins(a, teen.id, ['2026-11-23T17:00:00Z', '2026-11-25T19:00:00Z', '2026-11-25T21:00:00Z', '2026-11-30T03:00:00Z']);
    const otherMember = await member(b, { firstName: 'Away' });
    await checkins(b, otherMember.id, ['2026-11-23T17:00:00Z', '2026-11-30T17:00:00Z', '2026-12-01T17:00:00Z', '2026-12-02T17:00:00Z']);
    const result = await query(a.gymId, timezone, { includeMinors: false });
    expect(result.entries.map((entry) => entry.firstName)).toEqual(['Adult']);
    expect(result.totals).toEqual({ thisWeek: [2, 1, 2, 0, 0, 0, 0], lastWeek: [1, 0, 2, 0, 0, 0, 1], lastWeekToDate: 2 });
    expect((await query(b.gymId, timezone, { includeMinors: true })).totals)
      .toEqual({ thisWeek: [1, 1, 1, 0, 0, 0, 0], lastWeek: [1, 0, 0, 0, 0, 0, 0], lastWeekToDate: 1 });
  });
  it('set this week against last week up to the same point on a Monday morning and a Sunday night', async () => {
    const g = await gym(), regular = await member(g, { firstName: 'Regular' });
    await checkins(g, regular.id, [
      '2026-11-22T20:00:00Z', // Sunday 22 November: the week before last
      '2026-11-23T14:59:00Z', // Monday 23 November 06:59
      '2026-11-23T15:01:00Z', // Monday 23 November 07:01
      '2026-11-30T07:00:00Z', // Sunday 29 November 23:00
      '2026-11-30T07:45:00Z', // Sunday 29 November 23:45
      '2026-11-30T14:00:00Z', // Monday 30 November 06:00
    ]);
    // Monday 30 November at 07:00: last week up to Monday 23 November 07:00.
    const monday = await query(g.gymId, timezone, { includeMinors: false, now: new Date('2026-11-30T15:00:00Z') });
    expect(monday.today).toBe('2026-11-30');
    expect(monday.totals).toEqual({ thisWeek: [1, 0, 0, 0, 0, 0, 0], lastWeek: [2, 0, 0, 0, 0, 0, 2], lastWeekToDate: 1 });
    // Sunday 6 December at 23:30: last week up to Sunday 29 November 23:30.
    const sunday = await query(g.gymId, timezone, { includeMinors: false, now: new Date('2026-12-07T07:30:00Z') });
    expect(sunday.today).toBe('2026-12-06');
    expect(sunday.totals).toEqual({ thisWeek: [1, 0, 0, 0, 0, 0, 0], lastWeek: [2, 0, 0, 0, 0, 0, 2], lastWeekToDate: 3 });
  });
  it('take last week\'s same point at the same wall-clock time across a daylight-saving change', async () => {
    // Sunday 1 November 2026 at 22:00 PST; a week earlier, 22:00 was PDT, an hour more than seven days of 24 hours back.
    const g = await gym(), regular = await member(g, { firstName: 'Regular' });
    await checkins(g, regular.id, ['2026-10-26T04:30:00Z', '2026-10-26T05:30:00Z']); // Sunday 25 October 21:30 and 22:30 PDT
    const result = await query(g.gymId, timezone, { includeMinors: false, now: new Date('2026-11-02T06:00:00Z') });
    expect(result.totals).toEqual({ thisWeek: [0, 0, 0, 0, 0, 0, 0], lastWeek: [0, 0, 0, 0, 0, 0, 2], lastWeekToDate: 1 });
  });
  // CI holds the query to 50 ms. On a shared development machine other work alone can push every read past that, so
  // without `CI` the test takes more reads, to find a quiet one, under a limit that still fails a query several times
  // slower than it should be.
  const { limit, reads } = process.env.CI ? { limit: 50, reads: 7 } : { limit: 150, reads: 31 };
  it(`come with the whole board in under ${limit} ms at 1,000 members with 5,000 check-ins in the week`, async () => {
    const g = await gym();
    const householdRows = Array.from({ length: 100 }, () => ({ id: uuidv7(), gymId: g.gymId, name: 'Household' }));
    const memberRows = Array.from({ length: 1000 }, (_, index) => ({ id: uuidv7(), gymId: g.gymId, householdId: householdRows[index % 100]!.id,
      firstName: 'Member' + index, lastName: 'Load', status: 'active', dateOfBirth: index % 3 === 0 ? null : '1990-01-01' }));
    const weekStart = Date.parse('2026-11-30T08:00:00Z'), span = Date.parse(now) - weekStart;
    const attendanceRows = Array.from({ length: 5000 }, (_, index) => ({ id: uuidv7(), gymId: g.gymId,
      memberId: memberRows[(index * 7) % 1000]!.id, occurredAt: new Date(weekStart + Math.floor((index / 5000) * span)), source: 'kiosk' }));
    await db.forGym(g.gymId, async (tx) => {
      await tx.insert(households).values(householdRows);
      for (let start = 0; start < memberRows.length; start += 500) await tx.insert(members).values(memberRows.slice(start, start + 500));
      for (let start = 0; start < attendanceRows.length; start += 1000) await tx.insert(attendances).values(attendanceRows.slice(start, start + 1000));
    });
    // A live gym's tables carry planner statistics; a bulk load this size waits for autovacuum to gather them.
    const admin = openConnection(databaseUrl(inject('testDatabase').adminUrl, db.name), 1);
    try { await admin.sql`analyze households, members, household_users, attendances`; } finally { await admin.close(); }
    const timings: number[] = [];
    for (let run = 0; run < reads; run++) {
      const started = performance.now();
      const result = await query(g.gymId, timezone, { includeMinors: false });
      timings.push(performance.now() - started);
      expect(result.entries).toHaveLength(10);
      expect(result.totals.thisWeek.reduce((sum, value) => sum + value, 0)).toBe(5000);
    }
    // The first read warms the connection and the cache, so it doesn't count.
    expect(Math.min(...timings.slice(1)), timings.join(', ')).toBeLessThan(limit);
  }, 90_000);
});

describe('the leaderboard settings', () => {
  it('are off until turned on, share the link\'s revision and are audited', async () => {
    const g = await gym();
    expect(await settings.read(g.gymId)).toEqual({ enabled: false, includeMinors: false, style: 'podium', showPhotos: true, revision: 0 });
    await linkOf(g);
    await expect(settings.update(context(g), { enabled: true, includeMinors: false, revision: 0 })).rejects.toBeInstanceOf(RevisionConflictError);
    expect(await settings.update(context(g), { enabled: true, includeMinors: true, revision: 1 }))
      .toEqual({ enabled: true, includeMinors: true, style: 'podium', showPhotos: true, revision: 2 });
    expect(await settings.update(context(g), { enabled: true, includeMinors: true, style: 'podium', showPhotos: true, revision: 2 }))
      .toEqual({ enabled: true, includeMinors: true, style: 'podium', showPhotos: true, revision: 2 });
    expect((await links.read(g.gymId)).revision).toBe(2);
    const audits = await db.forGym(g.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'display.leaderboard.updated')));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.before).toEqual({ enabled: false, includeMinors: false, style: 'podium', showPhotos: true });
    expect(audits[0]!.after).toEqual({ enabled: true, includeMinors: true, style: 'podium', showPhotos: true });
  });
  it('save the style and the photo switch with the revision and an audit row, and keep them when a save leaves them out', async () => {
    const g = await gym();
    await turnOn(g);
    expect(await settings.update(context(g), { enabled: true, includeMinors: false, style: 'week_grid', showPhotos: false, revision: 1 }))
      .toEqual({ enabled: true, includeMinors: false, style: 'week_grid', showPhotos: false, revision: 2 });
    await expect(settings.update(context(g), { enabled: true, includeMinors: false, style: 'list', showPhotos: false, revision: 1 }))
      .rejects.toBeInstanceOf(RevisionConflictError);
    expect(await settings.update(context(g), { enabled: true, includeMinors: true, revision: 2 }))
      .toEqual({ enabled: true, includeMinors: true, style: 'week_grid', showPhotos: false, revision: 3 });
    expect(() => updateLeaderboardSettingsRequestSchema.parse({ enabled: true, includeMinors: true, style: 'carousel', revision: 3 })).toThrow();
    const audits = await db.forGym(g.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'display.leaderboard.updated')));
    expect(audits).toHaveLength(3);
    expect(audits.map((audit) => [audit.before, audit.after])).toEqual(expect.arrayContaining([
      [{ enabled: false, includeMinors: false, style: 'podium', showPhotos: true }, { enabled: true, includeMinors: false, style: 'podium', showPhotos: true }],
      [{ enabled: true, includeMinors: false, style: 'podium', showPhotos: true }, { enabled: true, includeMinors: false, style: 'week_grid', showPhotos: false }],
      [{ enabled: true, includeMinors: false, style: 'week_grid', showPhotos: false }, { enabled: true, includeMinors: true, style: 'week_grid', showPhotos: false }],
    ]));
  });
  it('create the settings row on a gym\'s first save', async () => {
    const g = await gym();
    expect(await turnOn(g)).toEqual({ enabled: true, includeMinors: false, style: 'podium', showPhotos: true, revision: 1 });
    expect((await links.read(g.gymId)).link).toBeNull();
  });
});

describe('the leaderboard page', () => {
  it('is not found and has no hub tile while the leaderboard is off', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    await checkins(g, (await member(g)).id, 1);
    expect((await app.request(displayPagePath(token, 'leaderboard'))).status).toBe(404);
    const hub = await (await app.request(displayPagePath(token))).text();
    expect(hub).not.toContain(displayPagePath(token, 'leaderboard'));
    await turnOn(g);
    expect(await (await app.request(displayPagePath(token))).text()).toContain(displayPagePath(token, 'leaderboard'));
    expect((await app.request(displayPagePath(token, 'leaderboard'))).status).toBe(200);
    await settings.update(context(g), { enabled: false, includeMinors: false, revision: (await settings.read(g.gymId)).revision });
    expect((await app.request(displayPagePath(token, 'leaderboard'))).status).toBe(404);
  });
  it('shows the week, each place with first name, last initial and count, refreshed by its script with no timed reload', async () => {
    const g = await gym(), token = await linkOf(g); await turnOn(g);
    const first = await member(g, { firstName: 'Rosa', lastName: 'Quintana-Secretname' });
    const second = await member(g, { firstName: 'Ty', lastName: 'Brooks' });
    await checkins(g, first.id, 3); await checkins(g, second.id, 1);
    const response = await server(g).request(displayPagePath(token, 'leaderboard'));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    const html = await response.text();
    expect(html).not.toContain('http-equiv');
    expect(html).toContain(`<script src="${displayRefreshScriptPath}" defer=""></script>`);
    expect(html).toContain(`data-refresh-url="${displayPagePath(token, 'leaderboard')}" data-refresh-seconds="60"`);
    expect(html).not.toMatch(/<script>/i);
    expect(html).toContain('Monday, November 30 to Sunday, December 6');
    expect(html).toMatch(/data-place="1".*Rosa Q\..*3 check-ins.*data-place="2".*Ty B\..*1 check-in</s);
    for (const secret of ['Quintana', 'Secretname', 'Brooks', first.id, second.id, first.householdId]) expect(html).not.toContain(secret);
  });
  it('answers its script\'s read again with the new check-ins, and an old link\'s read with a 404 after Regenerate', async () => {
    const g = await gym(), old = await linkOf(g), app = server(g); await turnOn(g);
    const rosa = await member(g, { firstName: 'Rosa' });
    await checkins(g, rosa.id, 1);
    expect(await (await app.request(displayPagePath(old, 'leaderboard'))).text()).not.toContain('Ty ');
    await checkins(g, (await member(g, { firstName: 'Ty' })).id, 2);
    expect(await (await app.request(displayPagePath(old, 'leaderboard'))).text()).toMatch(/data-place="1".*Ty .*data-place="2".*Rosa /s);
    const token = await linkOf(g);
    const stale = await app.request(displayPagePath(old, 'leaderboard'));
    expect(stale.status).toBe(404);
    expect(stale.headers.get('Cache-Control')).toBe('no-store');
    expect(await stale.text()).not.toContain(old);
    expect((await app.request(displayPagePath(token, 'leaderboard'))).status).toBe(200);
  });
  it('serves its script from the app with the display headers', async () => {
    const response = await server(await gym()).request(displayRefreshScriptPath);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/javascript; charset=utf-8');
    for (const [name, value] of [['Cache-Control', 'no-store'], ['X-Robots-Tag', 'noindex, nofollow'], ['Referrer-Policy', 'no-referrer'],
      ['X-Content-Type-Options', 'nosniff']]) expect(response.headers.get(name!)).toBe(value);
    expect(await response.text()).toBe(displayRefreshBrowserScript);
  });
  it('shows an empty state with no check-ins this week', async () => {
    const g = await gym(), token = await linkOf(g); await turnOn(g);
    await checkins(g, (await member(g)).id, ['2026-11-29T12:00:00Z']);
    const html = await (await server(g).request(displayPagePath(token, 'leaderboard'))).text();
    expect(html).toContain('No check-ins yet this week');
    expect(html).not.toContain('data-place');
  });
  it('draws List with an avatar of initials before each name, ties sharing a place, and an empty week', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    await turnOn(g);
    await style(g, 'list');
    expect(await (await app.request(displayPagePath(token, 'leaderboard'))).text()).toContain('No check-ins yet this week');
    await checkins(g, (await member(g, { firstName: 'Ana', lastName: 'Silva' })).id, 3);
    await checkins(g, (await member(g, { firstName: 'Ben', lastName: 'Okafor' })).id, 2);
    await checkins(g, (await member(g, { firstName: 'Cal', lastName: 'Dunn' })).id, 2);
    const html = await (await app.request(displayPagePath(token, 'leaderboard'))).text();
    expect(html).toContain('data-board="list"');
    expect(html).not.toContain('No check-ins yet this week');
    expect(html).toMatch(new RegExp(['data-place="1".*data-avatar=""[^>]*>AS<.*Ana S\\..*3 check-ins',
      'data-place="2".*data-avatar=""[^>]*>BO<.*Ben O\\..*2 check-ins', 'data-place="2".*data-avatar=""[^>]*>CD<.*Cal D\\..*2 check-ins'].join('.*'), 's'));
    expect(html).toMatch(/<span aria-hidden="true" data-avatar=""/);
    expect(html).not.toContain('<img');
  });
  it('draws every style the gym can pick for the same week, never with a member ID, last name or storage key', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    await turnOn(g, true);
    const people = [await member(g, { firstName: 'Rosa', lastName: 'Quintana-Secretname' }), await member(g, { firstName: 'Ty', lastName: 'Brooks' }),
      await member(g, { firstName: 'Kai', lastName: 'Nakamura', dateOfBirth: '2012-02-02' })];
    const keys = people.map((person) => `${g.gymId}/members/${person.id}/photo-0193.webp`);
    for (const [index, person] of people.entries()) {
      await db.forGym(g.gymId, (tx) => tx.update(members).set({ photoKey: keys[index], leaderboardPhoto: true }).where(eq(members.id, person.id)));
      await checkins(g, person.id, 3 - index);
    }
    for (const value of leaderboardStyles) {
      await style(g, value);
      const response = await app.request(displayPagePath(token, 'leaderboard'));
      expect(response.status, value).toBe(200);
      const html = await response.text();
      expect(html, value).toContain(`data-board="${value}"`);
      expect(html, value).toContain('data-refresh-region');
      for (const secret of ['Quintana', 'Secretname', 'Brooks', 'Nakamura', 'photo-0193', '/members/', ...people.flatMap((person) => [person.id, person.householdId])])
        expect(html, value + ': ' + secret).not.toContain(secret);
    }
  });
  it('is in Portuguese with Brazilian date formats at a pt-BR gym, its hub and every board style', async () => {
    const g = await gym({ language: 'pt-BR', region: 'BR' }), token = await linkOf(g), app = server(g);
    await turnOn(g, true);
    await checkins(g, (await member(g, { firstName: 'Rosa', lastName: 'Quintana' })).id, 3);
    await checkins(g, (await member(g, { firstName: 'Ty', lastName: 'Brooks' })).id, 1);
    const hub = await (await app.request(displayPagePath(token))).text();
    expect(hub).toContain('<html lang="pt-BR"');
    expect(hub).toContain('Tela da academia');
    expect(hub).toContain('Ranking semanal');
    const board = await (await app.request(displayPagePath(token, 'leaderboard'))).text();
    expect(board).toContain('<html lang="pt-BR"');
    expect(board).toContain('Check-ins desta semana');
    expect(board).toContain('segunda-feira, 30 de novembro a domingo, 6 de dezembro');
    for (const value of leaderboardStyles) {
      await style(g, value);
      const html = await (await app.request(displayPagePath(token, 'leaderboard'))).text();
      expect(html, value).toContain(`data-board="${value}"`);
      expect(html, value).not.toMatch(/This week|check-ins? (more|fewer)|still to come|Place \d/);
    }
  });
  it('shows only its own gym\'s board, and another gym\'s token is not found', async () => {
    const a = await gym(), b = await gym(), tokenA = await linkOf(a), tokenB = await linkOf(b);
    await turnOn(a); await turnOn(b);
    await checkins(a, (await member(a, { firstName: 'Home' })).id, 1);
    await checkins(b, (await member(b, { firstName: 'Away' })).id, 9);
    const html = await (await server(a).request(displayPagePath(tokenA, 'leaderboard'))).text();
    expect(html).toContain('Home');
    expect(html).not.toContain('Away');
    expect((await server(a).request(displayPagePath(tokenB, 'leaderboard'))).status).toBe(404);
  });
});

describe('leaderboard settings routes', () => {
  const operations = ['leaderboardSettings', 'updateLeaderboardSettings'] as const;
  const call = (app: OpenAPIHono<RequestEnvironment>, operation: typeof operations[number],
    body: unknown = { enabled: true, includeMinors: false, style: 'race', showPhotos: false, revision: 0 }) => {
    const contract = displayContracts[operation];
    return app.request(contract.path, { method: contract.method.toUpperCase(),
      ...(contract.method === 'get' ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  };
  for (const operation of operations) {
    for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const) it(operation + ' enforces ' + role, async () => {
      const g = await gym(), response = await call(server(g, staff(g, role)), operation);
      const allowed = role === 'owner' || role === 'admin';
      expect(response.status, await response.clone().text()).toBe(allowed ? 200 : 403);
      if (allowed) {
        leaderboardSettingsResponseSchema.parse(await response.json());
        expect(response.headers.get('Cache-Control')).toBe('no-store');
      }
    });
    it(operation + ' denies anonymous, member and device identities', async () => {
      const g = await gym();
      for (const [principal, status] of [
        [{ kind: 'anonymous' }, 401], [{ kind: 'kiosk', gymId: g.gymId, deviceId: uuidv7() }, 403],
        [{ kind: 'member', userId: g.user.id, scope: { gymId: g.gymId, householdId: uuidv7(), role: 'payer' } }, 403],
      ] as const) expect((await call(server(g, principal), operation)).status).toBe(status);
    });
  }
  it('saves the style and photos, answers a stale revision with 409, and changes only the requesting gym', async () => {
    const a = await gym(), b = await gym();
    // Each gym's answers count its own members without a birth date.
    await member(a, { dateOfBirth: null });
    const saved = leaderboardSettingsResponseSchema.parse(await (await call(server(a, staff(a)), 'updateLeaderboardSettings')).json());
    expect(saved.data).toEqual({ enabled: true, includeMinors: false, style: 'race', showPhotos: false, revision: 1, undatedMembers: 1 });
    for (const [g, undatedMembers] of [[a, 1], [b, 0]] as const)
      expect(leaderboardSettingsResponseSchema.parse(await (await call(server(g, staff(g)), 'leaderboardSettings')).json()).data.undatedMembers).toBe(undatedMembers);
    expect((await call(server(a, staff(a)), 'updateLeaderboardSettings', { enabled: true, includeMinors: false, style: 'list', revision: 0 })).status).toBe(409);
    expect((await call(server(a, staff(a)), 'updateLeaderboardSettings', { enabled: true, includeMinors: false, style: 'carousel', revision: 1 })).status).toBe(400);
    expect((await call(server(a, staff(a, 'coach')), 'updateLeaderboardSettings', { enabled: true, includeMinors: false, style: 'list', revision: 1 })).status)
      .toBe(403);
    // Gym B's owner at gym A's host.
    expect((await call(server(a, staff(b)), 'updateLeaderboardSettings', { enabled: false, includeMinors: true, style: 'pips', revision: 1 })).status).toBe(403);
    expect((await call(server(a, staff(b)), 'leaderboardSettings')).status).toBe(403);
    expect(await settings.read(a.gymId)).toEqual({ enabled: true, includeMinors: false, style: 'race', showPhotos: false, revision: 1 });
    expect(await settings.read(b.gymId)).toEqual({ enabled: false, includeMinors: false, style: 'podium', showPhotos: true, revision: 0 });
    const audits = await db.forGym(a.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'display.leaderboard.updated')));
    expect(audits.map((audit) => audit.after)).toEqual([{ enabled: true, includeMinors: false, style: 'race', showPhotos: false }]);
    // Gym B saves its own style at its own host; gym A's board keeps gym A's, and gym B's link is not found at gym A.
    const tokenA = await linkOf(a), tokenB = await linkOf(b);
    await call(server(b, staff(b)), 'updateLeaderboardSettings', { enabled: true, includeMinors: false, style: 'pulse', revision: 1 });
    expect(await (await server(a).request(displayPagePath(tokenA, 'leaderboard'))).text()).toContain('data-board="race"');
    expect(await (await server(b).request(displayPagePath(tokenB, 'leaderboard'))).text()).toContain('data-board="pulse"');
    expect((await server(a).request(displayPagePath(tokenB, 'leaderboard'))).status).toBe(404);
  });
});
