// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, eq } from 'drizzle-orm';
import { classCoverRequests, classSessionPrograms, classSessions, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, errorResponse, staffRoles, type StaffRole } from '@plaingym/shared';
import { coachingReportResponseSchema, type CoachingReportQuery } from '@plaingym/shared/contracts';
import { zonedInstant } from '@plaingym/shared/time';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { createScheduleService } from '../schedule/schedule.js';
import { authorize } from '../staff/auth.permissions.js';
import { createCoachingReportService } from './coaching.js';
import { createCoachingReportRoutes } from './coaching.routes.js';
import type { ReportContext } from './range.js';
import { measureReportStatements } from './statements.test-helper.js';

const database = useTestDatabase(), factory = createFactories(database);
const timezone = 'America/New_York';
const at = (date: string, time = '18:00') => zonedInstant(date, time, timezone, { gap: 'shift' })!;
const clock = new TestClock(at('2026-11-15', '12:00').toISOString());
const service = createCoachingReportService({ scope: database.forGym });
// Covers are taken before the class starts, so the schedule runs on an earlier clock. The cover emails have their own
// tests (`cover.notices.test.ts`).
const schedule = createScheduleService({ scope: database.forGym, clock: new TestClock('2026-09-01T12:00:00Z'),
  coverNotice: { enqueue: async () => {} } });
const range: CoachingReportQuery = { from: '2026-10', to: '2026-11' };

async function person(gymId: string, role: StaffRole, name: string | null) {
  const user = await factory('authUser', gymId);
  await factory('staffRoles', gymId, { userId: user.id, role });
  const profile = name === null ? null : await factory('staffProfiles', gymId, { userId: user.id, displayName: name });
  return { userId: user.id, profileId: profile?.id ?? '', role };
}
type Person = Awaited<ReturnType<typeof person>>;
async function fixture(prefix = '') {
  const gymId = uuidv7(); await factory('gyms', gymId, { timezone });
  const owner = await person(gymId, 'owner', null), admin = await person(gymId, 'admin', null);
  const a = await person(gymId, 'coach', prefix + 'Coach A'), b = await person(gymId, 'coach', prefix + 'Coach B');
  const bare = await person(gymId, 'coach', null), desk = await person(gymId, 'front_desk', null);
  const program = await factory('programs', gymId);
  const session = async (coach: Person, date: string, overrides: Partial<typeof classSessions.$inferInsert> = {}, time = '18:00') => {
    const startsAt = at(date, time);
    const row = await factory('classSessions', gymId, { name: 'Class', startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000),
      coachId: coach.profileId, ...overrides });
    await factory('classSessionPrograms', gymId, { sessionId: row.id, programId: program.id });
    return row;
  };
  return { gymId, owner, admin, a, b, bare, desk, session };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const as = (f: Fixture, viewer: Person): ReportContext => ({ gymId: f.gymId, timezone, clock,
  staff: { userId: viewer.userId, roles: [viewer.role] } });
function app(f: Fixture, viewer: Person, principalGymId = f.gymId) {
  const server = new OpenAPIHono<RequestEnvironment>();
  server.use('*', async (c, next) => {
    c.set('context', { requestId: 'coaching-test', gym: { gymId: f.gymId, timezone, enabledModules: new Set() }, clock,
      principal: { kind: 'staff', gymId: principalGymId, userId: viewer.userId, roles: [viewer.role] } });
    await next();
  });
  server.onError((error, c) => c.json(errorResponse(error, 'coaching-test'), error instanceof AppError ? error.status : 500));
  createServerRegistry({ routes: createCoachingReportRoutes(service) }).mount(server, authorize, new Set());
  return server;
}
const url = (input = range) => '/api/reports/coaching?' + new URLSearchParams(input);
const counts = (answer: Awaited<ReturnType<typeof service.get>>) => answer.data.buckets.map(bucket => ({
  month: bucket.startDate.slice(0, 7), totals: bucket.totals,
  coaches: Object.fromEntries(bucket.coaches.map(row => [row.staffProfileId, [row.taught, row.covered]])) }));

/** A takes one of B's October classes through a cover request before it starts. */
async function october(f: Fixture) {
  await f.session(f.a, '2026-10-05'); await f.session(f.a, '2026-10-12');
  const taken = await f.session(f.b, '2026-10-19');
  await f.session(f.a, '2026-10-20', { status: 'cancelled' }); await f.session(f.a, '2026-10-21', { coachId: null });
  await f.session(f.b, '2026-10-06'); await f.session(f.b, '2026-10-13');
  await f.session(f.a, '2026-11-20');
  const actor = (viewer: Person) => ({ gymId: f.gymId, actor: { kind: 'user' as const, userId: viewer.userId } });
  await schedule.requestCover(actor(f.b), taken.id, {});
  const [request] = await database.forGym(f.gymId, tx => tx.select().from(classCoverRequests)
    .where(and(eq(classCoverRequests.sessionId, taken.id), eq(classCoverRequests.status, 'open'))));
  await schedule.coverSession(actor(f.a), taken.id, { requestId: request!.id });
  return { taken, actor };
}

describe('coaching report with real PostgreSQL and RLS', () => {
  it('counts started, scheduled classes per coach and month, with the covers each coach took', async () => {
    const f = await fixture();
    await october(f);
    const answer = coachingReportResponseSchema.parse(await service.get(as(f, f.owner), range));
    expect(answer.data).toMatchObject({ from: '2026-10', to: '2026-11', timezone, scope: 'all',
      coaches: [{ staffProfileId: f.a.profileId, name: 'Coach A' }, { staffProfileId: f.b.profileId, name: 'Coach B' }] });
    expect(counts(answer)).toEqual([
      { month: '2026-10', totals: { taught: 5, covered: 1 }, coaches: { [f.a.profileId]: [3, 1], [f.b.profileId]: [2, 0] } },
      { month: '2026-11', totals: { taught: 0, covered: 0 }, coaches: { [f.a.profileId]: [0, 0], [f.b.profileId]: [0, 0] } },
    ]);
    expect(answer.data.buckets[1]).toMatchObject({ inProgress: true, startsAt: '2026-11-01T04:00:00.000Z' });
  });
  it('counts a coached open training session with no program, and nothing for a session without a coach', async () => {
    const f = await fixture();
    const open = await f.session(f.a, '2026-10-10', { name: 'Open training' });
    await database.forGym(f.gymId, tx => tx.delete(classSessionPrograms).where(eq(classSessionPrograms.sessionId, open.id)));
    await f.session(f.b, '2026-10-11', { coachId: null });
    expect(counts(await service.get(as(f, f.owner), range))[0]).toEqual({ month: '2026-10', totals: { taught: 1, covered: 0 },
      coaches: { [f.a.profileId]: [1, 0] } });
  });
  it('counts a class at 23:30 on the last local day of October in October, though it is November in UTC', async () => {
    const f = await fixture(), late = await f.session(f.a, '2026-10-31', {}, '23:30');
    expect(late.startsAt.toISOString()).toBe('2026-11-01T03:30:00.000Z');
    expect(counts(await service.get(as(f, f.owner), range)).map(bucket => bucket.totals.taught)).toEqual([1, 0]);
  });
  it('gives an admin the owner answer, a coach only their own rows, a coach without a profile none, and front desk 403', async () => {
    const f = await fixture();
    await october(f);
    const owner = await service.get(as(f, f.owner), range);
    expect(await service.get(as(f, f.admin), range)).toEqual(owner);
    const response = await app(f, f.a).request(url());
    expect(response.status).toBe(200);
    const own = coachingReportResponseSchema.parse(await response.json());
    expect(own.data).toMatchObject({ scope: 'own', coaches: [{ staffProfileId: f.a.profileId, name: 'Coach A' }] });
    expect(counts(own)).toEqual([
      { month: '2026-10', totals: { taught: 3, covered: 1 }, coaches: { [f.a.profileId]: [3, 1] } },
      { month: '2026-11', totals: { taught: 0, covered: 0 }, coaches: { [f.a.profileId]: [0, 0] } },
    ]);
    expect(JSON.stringify(own)).not.toContain(f.b.profileId);
    expect(JSON.stringify(own)).not.toContain('Coach B');
    const none = await service.get(as(f, f.bare), range);
    expect(none.data).toMatchObject({ scope: 'own', coaches: [] });
    expect(none.data.buckets.map(bucket => [bucket.coaches, bucket.totals])).toEqual([
      [[], { taught: 0, covered: 0 }], [[], { taught: 0, covered: 0 }]]);
    expect((await app(f, f.desk).request(url())).status).toBe(403);
  });
  it('lists a coach with a profile and no classes under their own scope', async () => {
    const f = await fixture();
    await f.session(f.b, '2026-10-06');
    const own = await service.get(as(f, f.a), range);
    expect(own.data.coaches).toEqual([{ staffProfileId: f.a.profileId, name: 'Coach A' }]);
    expect(counts(own).map(bucket => bucket.coaches)).toEqual([{ [f.a.profileId]: [0, 0] }, { [f.a.profileId]: [0, 0] }]);
  });
  it('moves a past class to the new coach when it is swapped', async () => {
    const f = await fixture(), past = await f.session(f.a, '2026-10-05');
    await f.session(f.a, '2026-10-07');
    const before = counts(await service.get(as(f, f.owner), range))[0]!.coaches;
    expect(before).toEqual({ [f.a.profileId]: [2, 0] });
    await createScheduleService({ scope: database.forGym, clock }).changeSession(
      { gymId: f.gymId, actor: { kind: 'user', userId: f.owner.userId } }, past.id, 'coach', { coachId: f.b.profileId, revision: past.revision });
    expect(counts(await service.get(as(f, f.owner), range))[0]!.coaches).toEqual({ [f.a.profileId]: [1, 0], [f.b.profileId]: [1, 0] });
  });
  it('never counts or names gym B sessions and coaches, and sends no-store', async () => {
    const a = await fixture(), b = await fixture('FOREIGN SECRET ');
    await a.session(a.a, '2026-10-05');
    await b.session(b.a, '2026-10-05'); await b.session(b.b, '2026-10-06');
    const response = await app(a, a.owner).request(url());
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const body = coachingReportResponseSchema.parse(await response.json());
    expect(counts(body)[0]).toEqual({ month: '2026-10', totals: { taught: 1, covered: 0 }, coaches: { [a.a.profileId]: [1, 0] } });
    for (const foreign of [b.a.profileId, b.b.profileId, 'FOREIGN SECRET']) expect(JSON.stringify(body)).not.toContain(foreign);
    expect(counts(await service.get(as(b, b.owner), range))[0]!.totals.taught).toBe(2);
    // Gym A's owner session on gym B's host is refused before the report runs, and gets no counts.
    const foreign = await app(b, a.owner, a.gymId).request(url());
    expect(foreign.status).toBe(403);
    expect(await foreign.text()).not.toContain(b.a.profileId);
  });
  it.each(staffRoles)('enforces reports.read for %s and rejects future ranges', async role => {
    const f = await fixture(), viewer = { ...f.a, role };
    const response = await app(f, viewer).request(url());
    expect(response.status).toBe(role === 'front_desk' ? 403 : 200);
    if (response.status === 200) expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect((await app(f, viewer).request(url({ from: '2026-12', to: '2026-12' }))).status).toBe(role === 'front_desk' ? 403 : 400);
  });
  it('runs one report statement in one scope for a 24-month range, for both scopes', async () => {
    const f = await fixture();
    await october(f);
    const long = { from: '2024-12', to: '2026-11' };
    for (const viewer of [f.owner, f.a, f.bare]) {
      const measured = await measureReportStatements(database.appUrl,
        scope => createCoachingReportService({ scope }).get(as(f, viewer), long));
      expect(measured.reportStatements).toHaveLength(1);
      // BEGIN + set_config + report + COMMIT, observed by the real driver.
      expect(measured.statements).toHaveLength(4);
      expect(measured.result.data.buckets).toHaveLength(24);
    }
    const all = await service.get(as(f, f.owner), long);
    expect(all.data.buckets.reduce((sum, bucket) => sum + bucket.totals.taught, 0)).toBe(5);
  });
});
