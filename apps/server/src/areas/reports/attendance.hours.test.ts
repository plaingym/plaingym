// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { attendances, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, errorResponse, staffRoles, type StaffRole } from '@plaingym/shared';
import { attendanceHoursReportResponseSchema } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { authorize } from '../staff/auth.permissions.js';
import { createAttendanceReportService } from './attendance.js';
import { createAttendanceHoursReportService, weekStartsOn } from './attendance.hours.js';
import { createAttendanceReportRoutes } from './attendance.routes.js';
import { measureReportStatements } from './statements.test-helper.js';

const database = useTestDatabase(), factory = createFactories(database);
const clock = new TestClock('2026-12-01T00:30:00Z'); // Monday evening, 30 November, in New York.
const service = createAttendanceHoursReportService(database.forGym);
async function fixture(timezone = 'America/New_York', region: string | null = null) {
  const gymId = uuidv7(); await factory('gyms', gymId, { timezone, region });
  const member = await factory('members', gymId);
  return { gymId, member, timezone, region, clock };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function visit(f: Fixture, ...instants: string[]) {
  for (const instant of instants) await factory('attendances', f.gymId, { memberId: f.member.id, occurredAt: new Date(instant) });
}
const march = { from: '2026-03', to: '2026-03' };
const sunday = 0, monday = 1, tuesday = 2;

function app(f: Fixture, roles: readonly StaffRole[] = ['owner']) {
  const server = new OpenAPIHono<RequestEnvironment>();
  server.use('*', async (c, next) => {
    c.set('context', { requestId: 'hours-test', gym: { gymId: f.gymId, timezone: f.timezone, region: f.region, enabledModules: new Set() },
      clock, principal: { kind: 'staff', gymId: f.gymId, userId: uuidv7(), roles } });
    await next();
  });
  server.onError((error, c) => c.json(errorResponse(error, 'hours-test'), error instanceof AppError ? error.status : 500));
  createServerRegistry({ routes: createAttendanceReportRoutes(undefined, service) }).mount(server, authorize, new Set());
  return server;
}
const url = (range = march) => '/api/reports/attendance/hours?' + new URLSearchParams(range);

describe('check-ins by weekday and hour with real PostgreSQL and RLS', () => {
  it('reads each check-in in the gym wall time on both sides of the spring clock change', async () => {
    const f = await fixture();
    // Clocks go from 02:00 to 03:00 on Sunday 8 March: 11:00Z is 06:00 the Sunday before and 07:00 that day.
    await visit(f, '2026-03-01T11:00:00Z', '2026-03-08T06:59:59.999Z', '2026-03-08T07:00:00Z', '2026-03-08T11:00:00Z');
    const { data } = attendanceHoursReportResponseSchema.parse(await service.get(f, march));
    expect(data.hours).toEqual([
      { weekday: sunday, hour: 1, checkIns: 1 }, { weekday: sunday, hour: 3, checkIns: 1 },
      { weekday: sunday, hour: 6, checkIns: 1 }, { weekday: sunday, hour: 7, checkIns: 1 },
    ]);
    expect(data.checkIns).toBe(4);
  });
  it('counts both passes of the repeated autumn hour, and the month edges, in local time', async () => {
    const f = await fixture();
    // 01:30 happens twice on Sunday 1 November; the first instant below is still October.
    await visit(f, '2026-11-01T03:59:59.999Z', '2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z', '2026-11-02T04:59:59.999Z',
      '2026-11-02T05:00:00Z', '2026-12-01T04:59:59.999Z', '2026-12-01T05:00:00Z');
    const { data } = await service.get(f, { from: '2026-11', to: '2026-11' });
    expect(data.hours).toEqual([
      { weekday: sunday, hour: 1, checkIns: 2 }, { weekday: sunday, hour: 23, checkIns: 1 },
      { weekday: monday, hour: 0, checkIns: 1 }, { weekday: monday, hour: 23, checkIns: 1 },
    ]);
    expect(data.checkIns).toBe(5);
  });
  it('places the hour of a zone that is not a whole number of hours from UTC', async () => {
    const f = await fixture('Asia/Kathmandu'); // UTC+05:45.
    await visit(f, '2026-03-02T00:14:59Z', '2026-03-02T00:15:00Z', '2026-03-02T01:14:59Z');
    expect((await service.get(f, march)).data.hours)
      .toEqual([{ weekday: monday, hour: 5, checkIns: 1 }, { weekday: monday, hour: 6, checkIns: 2 }]);
  });
  it('totals the same check-ins as the attendance report over the same range', async () => {
    const f = await fixture();
    await visit(f, '2025-12-31T23:00:00Z', '2026-01-01T05:00:00Z', '2026-03-03T12:00:00Z', '2026-06-04T12:00:00Z',
      '2026-11-30T23:00:00Z', '2026-12-01T05:00:00Z');
    const range = { from: '2026-01', to: '2026-11' };
    const report = await createAttendanceReportService(database.forGym).get(f, { ...range, granularity: 'week' });
    const total = report.data.buckets.reduce((sum, bucket) => sum + bucket.totals.checkIns, 0);
    const { data } = await service.get(f, range);
    expect(total).toBe(4);
    expect(data.checkIns).toBe(total);
    expect(data.hours.reduce((sum, slot) => sum + slot.checkIns, 0)).toBe(total);
  });
  it('counts how often each weekday has come in the range, up to today in the gym', async () => {
    const f = await fixture();
    // March 2026 has five Sundays, Mondays and Tuesdays, and four of each other day.
    expect((await service.get(f, march)).data.weekdayCounts).toEqual([5, 5, 5, 4, 4, 4, 4]);
    // Early on Tuesday 10 November in UTC it is still Monday the 9th in New York.
    const current = await service.get({ ...f, clock: new TestClock('2026-11-10T03:00:00Z') }, { from: '2026-11', to: '2026-11' });
    expect(current.data.weekdayCounts).toEqual([2, 2, 1, 1, 1, 1, 1]);
  });
  it('answers an empty range with no hours', async () => {
    const f = await fixture();
    await visit(f, '2026-02-03T12:00:00Z');
    const { data } = attendanceHoursReportResponseSchema.parse(await service.get(f, march));
    expect(data).toMatchObject({ checkIns: 0, withoutTime: 0, hours: [], averageFrom: '2026-03-01', timezone: 'America/New_York' });
    // A gym with no check-in at all counts from the range's start too.
    expect((await service.get(await fixture(), march)).data)
      .toMatchObject({ averageFrom: '2026-03-01', weekdayCounts: [5, 5, 5, 4, 4, 4, 4] });
  });
  it('starts the week where the gym country does, and on Monday without one', async () => {
    expect([null, undefined, 'DE', 'GB', 'US', 'BR', 'EG'].map(weekStartsOn)).toEqual([1, 1, 1, 1, 0, 0, 6]);
    const [american, german] = [await fixture('UTC', 'US'), await fixture('UTC', 'DE')];
    expect((await service.get(american, march)).data.weekStartsOn).toBe(sunday);
    expect((await service.get(german, march)).data.weekStartsOn).toBe(monday);
    // The route takes the country from the request's gym.
    const body = attendanceHoursReportResponseSchema.parse(await (await app(american).request(url())).json());
    expect(body.data.weekStartsOn).toBe(sunday);
  });
  async function imported(f: Fixture, ...instants: string[]) {
    for (const instant of instants)
      await factory('attendances', f.gymId, { memberId: f.member.id, occurredAt: new Date(instant), source: 'import' });
  }
  const placed = (data: { hours: { checkIns: number }[]; withoutTime: number }) =>
    data.hours.reduce((sum, slot) => sum + slot.checkIns, data.withoutTime);
  it('leaves a history imported as dates alone out of the hours, and counts it in the total', async () => {
    const f = await fixture();
    await imported(f, '2026-03-02T05:00:00Z', '2026-03-02T05:00:00Z', '2026-03-10T04:00:00Z'); // Local midnights.
    const { data } = attendanceHoursReportResponseSchema.parse(await service.get(f, march));
    expect(data).toMatchObject({ checkIns: 3, withoutTime: 3, hours: [] });
  });
  it('places imported check-ins with a time, and only an import at exactly midnight is without one', async () => {
    const f = await fixture('Asia/Kathmandu'); // UTC+05:45, so local midnight is at 18:15 UTC.
    // Midnight; a millisecond and fifteen minutes after it; an ordinary evening; midnight UTC, which is not local midnight.
    await imported(f, '2026-03-01T18:15:00Z', '2026-03-01T18:15:00.001Z', '2026-03-01T18:30:00Z', '2026-03-02T12:00:00Z',
      '2026-03-03T00:00:00Z');
    await visit(f, '2026-03-01T18:15:00Z'); // Checked in at midnight in the app.
    const { data } = await service.get(f, march);
    expect(data.withoutTime).toBe(1);
    expect(data.hours).toEqual([
      { weekday: monday, hour: 0, checkIns: 3 }, { weekday: monday, hour: 17, checkIns: 1 }, { weekday: tuesday, hour: 5, checkIns: 1 },
    ]);
    expect(data.checkIns).toBe(6);
    expect(placed(data)).toBe(data.checkIns);
  });
  it('finds a date without a time on a day whose midnight a clock change skips', async () => {
    const f = await fixture('America/Santiago'); // On Sunday 6 September 2026, 00:00 becomes 01:00.
    await imported(f, '2026-09-06T04:00:00Z', '2026-09-07T04:00:00Z');
    const { data } = await service.get(f, { from: '2026-09', to: '2026-09' });
    // The first is the start of the skipped day; the second is 01:00 on an ordinary Monday.
    expect(data).toMatchObject({ checkIns: 2, withoutTime: 1, hours: [{ weekday: monday, hour: 1, checkIns: 1 }] });
  });
  it('counts weekdays from the gym first check-in when it is later than the range start', async () => {
    const f = await fixture();
    await visit(f, '2026-03-20T03:30:00Z'); // Thursday 19 March in New York.
    await imported(f, '2026-03-25T04:00:00Z');
    const { data } = await service.get(f, march);
    expect(data.averageFrom).toBe('2026-03-19');
    expect(data.weekdayCounts).toEqual([2, 2, 2, 1, 2, 2, 2]);
    // Nothing yet in a range that ends before it.
    const earlier = await service.get(f, { from: '2026-02', to: '2026-02' });
    expect(earlier.data).toMatchObject({ checkIns: 0, withoutTime: 0, hours: [], weekdayCounts: [0, 0, 0, 0, 0, 0, 0] });
  });
  it('counts weekdays from the range start when the first timed check-in is before it', async () => {
    const f = await fixture();
    await visit(f, '2026-01-05T23:00:00Z', '2026-03-20T12:00:00Z');
    const { data } = await service.get(f, march);
    expect(data.averageFrom).toBe('2026-03-01');
    expect(data.weekdayCounts).toEqual([5, 5, 5, 4, 4, 4, 4]);
  });
  it('counts weekdays from the first timed check-in, not from the imported dates before it', async () => {
    const f = await fixture();
    // Dates without a time in January and March, then the first check-in in the app on Thursday 19 March.
    await imported(f, '2026-01-05T05:00:00Z', '2026-03-02T05:00:00Z', '2026-03-10T04:00:00Z');
    await visit(f, '2026-03-20T03:30:00Z');
    await imported(f, '2026-03-25T04:00:00Z');
    const { data } = await service.get(f, march);
    expect(data).toMatchObject({ averageFrom: '2026-03-19', weekdayCounts: [2, 2, 2, 1, 2, 2, 2], checkIns: 4, withoutTime: 3 });
    // A range of dates alone, all before it, has no day to average over.
    expect((await service.get(f, { from: '2026-01', to: '2026-01' })).data)
      .toMatchObject({ checkIns: 1, withoutTime: 1, hours: [], averageFrom: '2026-03-19', weekdayCounts: [0, 0, 0, 0, 0, 0, 0] });
  });
  it.each([
    ['on a quarter hour', '2026-03-12T22:00:00Z'], // Thursday 12 March, 18:00 in New York.
    ['off the quarter hour', '2026-03-12T22:03:20Z'],
    ['at midnight in UTC', '2026-03-13T00:00:00Z'], // 20:00 the evening before in New York.
  ])('counts an imported check-in with a time %s as the first timed one', async (_, instant) => {
    const f = await fixture();
    await imported(f, '2026-03-02T05:00:00Z', instant, '2026-03-16T04:00:00Z');
    await visit(f, '2026-03-20T12:00:00Z');
    expect((await service.get(f, march)).data).toMatchObject({ averageFrom: '2026-03-12', withoutTime: 2 });
    // It holds for a range that doesn't include it.
    expect((await service.get(f, { from: '2026-04', to: '2026-04' })).data.averageFrom).toBe('2026-04-01');
    expect((await service.get(f, { from: '2026-02', to: '2026-02' })).data.averageFrom).toBe('2026-03-12');
  });
  it('takes the earliest of several imported check-ins with a time', async () => {
    const f = await fixture();
    await imported(f, '2026-03-12T22:00:00Z', '2026-03-10T22:00:00Z', '2026-03-17T22:00:00Z');
    expect((await service.get(f, march)).data).toMatchObject({ averageFrom: '2026-03-10', withoutTime: 0 });
  });
  it('counts weekdays from the first imported date for a gym with dates alone', async () => {
    const f = await fixture();
    await imported(f, '2026-03-10T04:00:00Z', '2026-03-24T04:00:00Z');
    expect((await service.get(f, march)).data)
      .toMatchObject({ averageFrom: '2026-03-10', weekdayCounts: [3, 3, 4, 3, 3, 3, 3], checkIns: 2, withoutTime: 2, hours: [] });
  });
  it('never starts the average at gym B first timed check-in', async () => {
    const a = await fixture('UTC'), b = await fixture('UTC');
    await imported(a, '2026-03-02T00:00:00Z');
    await visit(a, '2026-03-20T12:00:00Z');
    await visit(b, '2026-03-04T12:00:00Z');
    await imported(b, '2026-03-05T12:00:00Z');
    expect((await service.get(a, march)).data).toMatchObject({ averageFrom: '2026-03-20', checkIns: 2 });
    expect((await service.get(b, march)).data).toMatchObject({ averageFrom: '2026-03-04', checkIns: 2 });
  });
  it('never counts gym B check-ins, on the service or HTTP path', async () => {
    const a = await fixture('UTC'), b = await fixture('UTC');
    await visit(a, '2026-03-02T18:00:00Z');
    await visit(b, '2026-03-03T07:00:00Z', '2026-03-03T07:05:00Z');
    const response = await app(a).request(url());
    expect(response.status).toBe(200);
    expect(attendanceHoursReportResponseSchema.parse(await response.json()).data)
      .toMatchObject({ checkIns: 1, hours: [{ weekday: monday, hour: 18, checkIns: 1 }] });
    expect((await service.get(b, march)).data.hours).toEqual([{ weekday: tuesday, hour: 7, checkIns: 2 }]);
  });
  it.each(staffRoles)('enforces reports.read for %s and disables caching', async role => {
    const f = await fixture(), response = await app(f, [role]).request(url());
    expect(response.status).toBe(role === 'front_desk' ? 403 : 200);
    if (response.status === 200) expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
  it.each([{ from: '2024-11', to: '2026-11' }, { from: '2026-04', to: '2026-03' }, { from: '2026-12', to: '2026-12' }])(
    'rejects invalid and future ranges through HTTP: %j', async range => {
      const f = await fixture();
      expect((await app(f).request(url(range))).status).toBe(400);
    });
  it('runs one report statement in one scope however long the range and however many visits', async () => {
    const f = await fixture();
    await database.forGym(f.gymId, tx => tx.insert(attendances).values(Array.from({ length: 250 }, () => ({
      gymId: f.gymId, memberId: f.member.id, source: 'coach', occurredAt: new Date('2026-03-04T12:00:00Z') }))));
    const measured = await measureReportStatements(database.appUrl,
      scope => createAttendanceHoursReportService(scope).get(f, { from: '2024-12', to: '2026-11' }));
    expect(measured.reportStatements).toHaveLength(1);
    expect(measured.statements).toHaveLength(4); // BEGIN, gym context, report, COMMIT.
    expect(measured.result.data.hours).toEqual([{ weekday: 3, hour: 7, checkIns: 250 }]);
  });
});
