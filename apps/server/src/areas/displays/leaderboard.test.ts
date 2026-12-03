// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, inject, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { attendances, auditEvents, households, members, RevisionConflictError, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- ANALYZE uses the disposable database's admin connection.
import { openConnection } from '@plaingym/db/client';
import { databaseUrl, useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { displayContracts, displayPagePath, leaderboardSettingsResponseSchema } from '@plaingym/shared/contracts';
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

async function gym() {
  const gymId = uuidv7(); await factory('gyms', gymId, { name: 'Harbour Gym', timezone });
  const user = await factory('authUser', gymId);
  return { gymId, user };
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
const names = async (g: Gym, includeMinors: boolean) =>
  (await query(g.gymId, timezone, { includeMinors })).entries.map((entry) => entry.firstName);

function server(g: Gym, principal: Principal = { kind: 'anonymous' }) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: g.gymId, timezone, enabledModules: new Set() }, principal, clock, requestId: 'leaderboard-test',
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
    expect(result.entries).toEqual([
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
  it('without a birth date, counts payer-linked and only members as adults, and others as children', async () => {
    const g = await gym();
    const payer = await member(g, { firstName: 'Payer', dateOfBirth: null });
    const login = await factory('authUser', g.gymId);
    await factory('householdUsers', g.gymId, { householdId: payer.householdId, userId: login.id, scope: 'payer', memberId: payer.id });
    const second = await member(g, { firstName: 'Second', dateOfBirth: null, householdId: payer.householdId });
    const alone = await member(g, { firstName: 'Alone', dateOfBirth: null });
    // An erased housemate doesn't stop a member being their household's only member.
    const solo = await member(g, { firstName: 'Solo', dateOfBirth: null });
    await member(g, { firstName: 'Gone', dateOfBirth: null, householdId: solo.householdId, anonymizedAt: new Date('2026-11-01T00:00:00Z') });
    // A member of a household whose payer login is linked to nobody, beside another member, is a child.
    const pair = await member(g, { firstName: 'Pair', dateOfBirth: null });
    await member(g, { firstName: 'Partner', householdId: pair.householdId });
    for (const [index, person] of [payer, second, alone, solo, pair].entries()) await checkins(g, person.id, 5 - index);
    expect(await names(g, false)).toEqual(['Payer', 'Alone', 'Solo']);
    expect(await names(g, true)).toEqual(['Payer', 'Second', 'Alone', 'Solo', 'Pair']);
    await db.forGym(g.gymId, (tx) => tx.update(members).set({ dateOfBirth: '1995-03-04' }).where(eq(members.id, second.id)));
    expect(await names(g, false)).toEqual(['Payer', 'Second', 'Alone', 'Solo']);
  });
  it('never shows another gym\'s check-ins', async () => {
    const a = await gym(), b = await gym();
    await checkins(a, (await member(a, { firstName: 'Home' })).id, 1);
    await checkins(b, (await member(b, { firstName: 'Away' })).id, 9);
    expect(await names(a, true)).toEqual(['Home']);
    expect(await names(b, true)).toEqual(['Away']);
  });
  it('stays under 50 ms at 1,000 members with 5,000 check-ins in the week', async () => {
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
    for (let run = 0; run < 7; run++) {
      const started = performance.now();
      const result = await query(g.gymId, timezone, { includeMinors: false });
      timings.push(performance.now() - started);
      expect(result.entries).toHaveLength(10);
    }
    expect(Math.min(...timings.slice(1)), timings.join(', ')).toBeLessThan(50);
  });
});

describe('the leaderboard settings', () => {
  it('are off until turned on, share the link\'s revision and are audited', async () => {
    const g = await gym();
    expect(await settings.read(g.gymId)).toEqual({ enabled: false, includeMinors: false, revision: 0 });
    await linkOf(g);
    await expect(settings.update(context(g), { enabled: true, includeMinors: false, revision: 0 })).rejects.toBeInstanceOf(RevisionConflictError);
    expect(await settings.update(context(g), { enabled: true, includeMinors: true, revision: 1 })).toEqual({ enabled: true, includeMinors: true, revision: 2 });
    expect(await settings.update(context(g), { enabled: true, includeMinors: true, revision: 2 })).toEqual({ enabled: true, includeMinors: true, revision: 2 });
    expect((await links.read(g.gymId)).revision).toBe(2);
    const audits = await db.forGym(g.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'display.leaderboard.updated')));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.before).toEqual({ enabled: false, includeMinors: false });
    expect(audits[0]!.after).toEqual({ enabled: true, includeMinors: true });
  });
  it('create the settings row on a gym\'s first save', async () => {
    const g = await gym();
    expect(await turnOn(g)).toEqual({ enabled: true, includeMinors: false, revision: 1 });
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
    expect(html).not.toMatch(/<script>/);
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
    body: unknown = { enabled: true, includeMinors: false, revision: 0 }) => {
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
  it('saves, answers a stale revision with 409, and changes only the requesting gym', async () => {
    const a = await gym(), b = await gym();
    const saved = leaderboardSettingsResponseSchema.parse(await (await call(server(a, staff(a)), 'updateLeaderboardSettings')).json());
    expect(saved.data).toEqual({ enabled: true, includeMinors: false, revision: 1 });
    expect((await call(server(a, staff(a)), 'updateLeaderboardSettings', { enabled: false, includeMinors: false, revision: 0 })).status).toBe(409);
    // Gym B's owner at gym A's host.
    expect((await call(server(a, staff(b)), 'updateLeaderboardSettings', { enabled: false, includeMinors: true, revision: 1 })).status).toBe(403);
    expect((await call(server(a, staff(b)), 'leaderboardSettings')).status).toBe(403);
    expect(await settings.read(a.gymId)).toEqual({ enabled: true, includeMinors: false, revision: 1 });
    expect(await settings.read(b.gymId)).toEqual({ enabled: false, includeMinors: false, revision: 0 });
  });
});
