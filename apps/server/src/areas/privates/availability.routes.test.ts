// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auditEvents, privateAvailabilityWindows, privateBookings, privateInstructors, privateTimeOff, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { privateAvailabilityContracts as contracts } from '@plaingym/shared/contracts';
import type { StaffRole } from '@plaingym/shared';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { TestClock } from '../../core/clock.js';
import { authorize } from '../staff/auth.permissions.js';
import { createAvailabilityService } from './availability.js';
import { createAvailabilityRoutes } from './availability.routes.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2027-03-01T12:00:00Z');
const timezone = 'America/New_York';

/** A gym with two instructors, X (taught by the coach user) and Y, each with one Monday window and one time off. */
async function fixture() {
  const gymId = uuidv7();
  await factory('gyms', gymId, { timezone });
  const users = { coach: await factory('authUser', gymId), other: await factory('authUser', gymId), desk: await factory('authUser', gymId),
    owner: await factory('authUser', gymId), admin: await factory('authUser', gymId) };
  async function instructor(userId: string, name: string) {
    const profile = await factory('staffProfiles', gymId, { userId, displayName: name });
    const row = await factory('privateInstructors', gymId, { staffProfileId: profile.id });
    const window = await factory('privateAvailabilityWindows', gymId, { instructorId: row.id, weekday: 1, startMinute: 540, endMinute: 720 });
    const timeOff = await factory('privateTimeOff', gymId, { instructorId: row.id, startsAt: new Date('2027-03-10T14:00:00Z'),
      endsAt: new Date('2027-03-10T16:00:00Z') });
    return { ...row, profile, window, timeOff };
  }
  const x = await instructor(users.coach.id, 'Xavier'), y = await instructor(users.other.id, 'Yolanda');
  const service = createAvailabilityService({ scope: db.forGym, clock });
  return { gymId, users, x, y, service };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Role = 'coach' | 'front_desk' | 'owner' | 'admin';
const userOf = (f: Fixture, role: Role) => ({ coach: f.users.coach, front_desk: f.users.desk, owner: f.users.owner, admin: f.users.admin })[role];
const staff = (f: Fixture, role: Role, roles: StaffRole[] = [role]): Principal =>
  ({ kind: 'staff', gymId: f.gymId, userId: userOf(f, role).id, roles });
function server(f: Fixture, principal: Principal) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: f.gymId, timezone, enabledModules: new Set() }, principal, clock, requestId: 'availability-test' });
    await next();
  });
  app.onError(errorHandler);
  createServerRegistry({ routes: createAvailabilityRoutes(f.service) }).mount(app, authorize, new Set());
  return app;
}
// The screen lists instructors from the general instructor list, so this area mounts no instructor list of its own.
type Operation = Exclude<keyof typeof contracts, 'listInstructors'>;
type Target = { instructorId: string; windowId: string; timeOffId: string; windowRevision?: number };
const targetOf = (instructor: Fixture['x']): Target =>
  ({ instructorId: instructor.id, windowId: instructor.window.id, timeOffId: instructor.timeOff.id });
const defaults: Record<Operation, unknown> = {
  read: undefined,
  createWindow: { weekday: 2, startTime: '09:00', endTime: '12:00' },
  updateWindow: { endTime: '13:00', revision: 1 },
  deleteWindow: { revision: 1 },
  createTimeOff: { date: '2027-03-20', wholeDay: true },
  deleteTimeOff: { revision: 1 },
};
function call(app: ReturnType<typeof server>, operation: Operation, target: Target, body: unknown = defaults[operation]) {
  const contract = contracts[operation];
  const path = contract.path.replace('{instructorId}', target.instructorId).replace('{windowId}', target.windowId)
    .replace('{timeOffId}', target.timeOffId);
  return app.request(path, { method: contract.method.toUpperCase(),
    ...(contract.method === 'get' ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
}
const changes = ['createWindow', 'updateWindow', 'deleteWindow', 'createTimeOff', 'deleteTimeOff'] as const;
const audits = (f: Fixture) => db.forGym(f.gymId, tx => tx.select().from(auditEvents).orderBy(auditEvents.id));

describe('private availability routes', () => {
  for (const operation of changes) {
    it(operation + ': the coach changes their own instructor and is refused another', async () => {
      const f = await fixture(), app = server(f, staff(f, 'coach'));
      const own = await call(app, operation, targetOf(f.x)), text = await own.text();
      expect(own.status, text).toBe(contracts[operation].successStatus);
      expect(() => contracts[operation].response.parse(JSON.parse(text))).not.toThrow();
      expect(own.headers.get('Cache-Control')).toBe('no-store');
      expect((await call(app, operation, targetOf(f.y))).status).toBe(403);
    });
    it(operation + ': front desk is refused on anyone; the owner and admin change anyone', async () => {
      const f = await fixture();
      expect((await call(server(f, staff(f, 'front_desk')), operation, targetOf(f.y))).status).toBe(403);
      expect((await call(server(f, staff(f, 'front_desk')), operation, targetOf(f.x))).status).toBe(403);
      for (const [role, target] of [['owner', f.x], ['admin', f.y]] as const) {
        const response = await call(server(f, staff(f, role)), operation, targetOf(target));
        expect(response.status, role + ' ' + await response.clone().text()).toBe(contracts[operation].successStatus);
      }
    });
    it(operation + ': gym B\'s instructor, window and time off are 404 from gym A', async () => {
      const f = await fixture(), other = await fixture();
      expect((await call(server(f, staff(f, 'owner')), operation, targetOf(other.y))).status).toBe(404);
    });
  }
  // The end-after-start check runs after the record is found, so times never tell another gym's records apart.
  for (const [operation, body] of [['createWindow', { weekday: 1, startTime: '12:00', endTime: '12:00' }],
    ['updateWindow', { startTime: '12:00', endTime: '12:00', revision: 1 }],
    ['createTimeOff', { date: '2027-03-20', startTime: '12:00', endTime: '12:00' }]] as const) {
    it(operation + ': times with the end at the start are 404 on gym B\'s record and 400 on the own', async () => {
      const f = await fixture(), other = await fixture(), app = server(f, staff(f, 'owner'));
      expect((await call(app, operation, targetOf(other.x), body)).status).toBe(404);
      expect((await call(app, operation, targetOf(f.x), body)).status).toBe(400);
    });
  }
  it('reads: the coach reads only their own, front desk, owner and admin anyone', async () => {
    const f = await fixture();
    const own = await call(server(f, staff(f, 'coach')), 'read', targetOf(f.x));
    expect(own.status).toBe(200);
    const body = contracts.read.response.parse(await own.json());
    expect(body.data).toMatchObject({ instructor: { id: f.x.id, displayName: 'Xavier', active: true },
      windows: [{ id: f.x.window.id, weekday: 1, startTime: '09:00', endTime: '12:00', revision: 1 }],
      timeOff: [{ id: f.x.timeOff.id, startsAt: '2027-03-10T14:00:00.000Z', endsAt: '2027-03-10T16:00:00.000Z' }] });
    expect((await call(server(f, staff(f, 'coach')), 'read', targetOf(f.y))).status).toBe(403);
    for (const role of ['front_desk', 'owner', 'admin'] as const)
      expect((await call(server(f, staff(f, role)), 'read', targetOf(f.y))).status).toBe(200);
    const foreign = await fixture();
    expect((await call(server(f, staff(f, 'owner')), 'read', targetOf(foreign.x))).status).toBe(404);
  });
  it('reads only time off that ends after now', async () => {
    const f = await fixture();
    await factory('privateTimeOff', f.gymId, { instructorId: f.x.id, startsAt: new Date('2027-02-01T00:00:00Z'), endsAt: new Date('2027-03-01T12:00:00Z') });
    const ongoing = await factory('privateTimeOff', f.gymId, { instructorId: f.x.id, startsAt: new Date('2027-02-28T00:00:00Z'),
      endsAt: new Date('2027-03-01T12:00:01Z') });
    const data = (await f.service.read({ gymId: f.gymId, userId: f.users.owner.id, roles: ['owner'] }, f.x.id));
    expect(data.timeOff.map(row => row.id)).toEqual([ongoing.id, f.x.timeOff.id]);
  });
  it('mounts no instructor list of its own: the former availability instructors path is 404', async () => {
    const f = await fixture();
    for (const role of ['coach', 'owner'] as const)
      expect((await server(f, staff(f, role)).request('/api/privates/availability/instructors')).status).toBe(404);
  });
  it('an instructor marked inactive still reads and changes their own availability', async () => {
    const f = await fixture();
    await db.forGym(f.gymId, tx => tx.update(privateInstructors).set({ active: false }).where(eq(privateInstructors.id, f.x.id)));
    const app = server(f, staff(f, 'coach'));
    expect((await call(app, 'read', targetOf(f.x))).status).toBe(200);
    expect((await call(app, 'createWindow', targetOf(f.x))).status).toBe(201);
    expect((await call(app, 'createWindow', targetOf(f.y))).status).toBe(403);
  });
  it('refuses anonymous, member and device callers before the body is read', async () => {
    const f = await fixture();
    for (const operation of Object.keys(defaults) as Operation[]) for (const [principal, status] of [
      [{ kind: 'anonymous' }, 401], [{ kind: 'kiosk', gymId: f.gymId, deviceId: uuidv7() }, 403],
      [{ kind: 'member', userId: f.users.coach.id, scope: { gymId: f.gymId, householdId: uuidv7(), role: 'payer' } }, 403],
    ] as const) expect((await call(server(f, principal), operation, targetOf(f.x), { invalid: true })).status, operation).toBe(status);
  });
  it('refuses overlapping windows on one weekday (409 window_overlaps), allows touching ones and other days', async () => {
    const f = await fixture(), app = server(f, staff(f, 'coach')), target = targetOf(f.x);
    const overlap = await call(app, 'createWindow', target, { weekday: 1, startTime: '11:30', endTime: '13:00' });
    expect(overlap.status).toBe(409);
    expect((await overlap.json()).error.details.reason).toEqual(['window_overlaps']);
    expect((await call(app, 'createWindow', target, { weekday: 1, startTime: '08:00', endTime: '09:00' })).status).toBe(201);
    expect((await call(app, 'createWindow', target, { weekday: 1, startTime: '12:00', endTime: '24:00' })).status).toBe(201);
    expect((await call(app, 'createWindow', target, { weekday: 2, startTime: '10:00', endTime: '11:00' })).status).toBe(201);
    // Another instructor's window on the same day and time doesn't count.
    expect((await call(server(f, staff(f, 'owner')), 'createWindow', targetOf(f.y), { weekday: 2, startTime: '10:00', endTime: '11:00' })).status).toBe(201);
    // An edit that would overlap is refused too; its own old minutes don't count.
    const moved = await call(app, 'updateWindow', target, { startTime: '07:00', revision: 1 });
    expect(moved.status).toBe(409);
    expect((await call(app, 'updateWindow', target, { startTime: '10:00', endTime: '11:30', revision: 1 })).status).toBe(200);
  });
  it('refuses an end at or before the start (400) and a stale revision (409)', async () => {
    const f = await fixture(), app = server(f, staff(f, 'coach')), target = targetOf(f.x);
    expect((await call(app, 'createWindow', target, { weekday: 3, startTime: '12:00', endTime: '11:00' })).status).toBe(400);
    expect((await call(app, 'createWindow', target, { weekday: 3, startTime: '12:00', endTime: '12:00' })).status).toBe(400);
    expect((await call(app, 'createWindow', target, { weekday: 7, startTime: '09:00', endTime: '10:00' })).status).toBe(400);
    expect((await call(app, 'createWindow', target, { weekday: 3, startTime: '24:00', endTime: '24:00' })).status).toBe(400);
    expect((await call(app, 'updateWindow', target, { endTime: '08:00', revision: 1 })).status).toBe(400);
    expect((await call(app, 'createTimeOff', target, { date: '2027-03-20', startTime: '15:00', endTime: '14:00' })).status).toBe(400);
    expect((await call(app, 'createTimeOff', target, { date: '2027-03-20', wholeDay: false })).status).toBe(400);
    expect((await call(app, 'updateWindow', target, { endTime: '13:00', revision: 1 })).status).toBe(200);
    const stale = await call(app, 'updateWindow', target, { endTime: '14:00', revision: 1 });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.details.reason).toEqual(['revision_conflict']);
    // A stale edit whose end falls before the window's newer start is still a conflict, not a 400.
    expect((await call(app, 'updateWindow', target, { startTime: '07:00', revision: 2 })).status).toBe(200);
    expect((await call(app, 'updateWindow', target, { endTime: '06:00', revision: 2 })).status).toBe(409);
    expect((await call(app, 'deleteWindow', target, { revision: 1 })).status).toBe(409);
    expect((await call(app, 'deleteWindow', target, { revision: 3 })).status).toBe(200);
    expect((await call(app, 'deleteTimeOff', target, { revision: 2 })).status).toBe(409);
    expect((await call(app, 'deleteTimeOff', target, { revision: 1 })).status).toBe(200);
    expect(await db.forGym(f.gymId, tx => tx.select().from(privateAvailabilityWindows)
      .where(eq(privateAvailabilityWindows.instructorId, f.x.id)))).toEqual([]);
  });
  it('audits every change with the actor, before and after', async () => {
    const f = await fixture(), app = server(f, staff(f, 'coach')), target = targetOf(f.x);
    const created = (await (await call(app, 'createWindow', target)).json()).data;
    await call(app, 'updateWindow', target);
    await call(app, 'deleteWindow', { ...target, windowId: created.id }, { revision: 1 });
    const timeOff = (await (await call(app, 'createTimeOff', target)).json()).data.timeOff;
    await call(app, 'deleteTimeOff', { ...target, timeOffId: timeOff.id }, { revision: 1 });
    const rows = await audits(f);
    expect(rows.map(row => row.action)).toEqual(['privates.window.created', 'privates.window.updated', 'privates.window.deleted',
      'privates.time_off.created', 'privates.time_off.deleted']);
    expect(rows.every(row => row.actorKind === 'user' && row.actorUserId === f.users.coach.id)).toBe(true);
    expect(rows[1]).toMatchObject({ targetId: f.x.window.id, before: { endTime: '12:00', revision: 1 }, after: { endTime: '13:00', revision: 2 } });
    expect(rows[2]).toMatchObject({ targetId: created.id, before: { weekday: 2, startTime: '09:00' }, after: null });
  });
  it('saves time off over a confirmed booking, names it in conflicts and leaves the booking as it was', async () => {
    const f = await fixture(), app = server(f, staff(f, 'coach'));
    const booking = await factory('privateBookings', f.gymId, { instructorId: f.x.id,
      startsAt: new Date('2027-03-20T15:00:00Z'), endsAt: new Date('2027-03-20T16:00:00Z') });
    const home = await factory('households', f.gymId), member = await factory('members', f.gymId, { householdId: home.id });
    const invoice = await factory('invoices', f.gymId, { householdId: home.id });
    const held = await factory('privateBookings', f.gymId, { instructorId: f.x.id, status: 'held', payment: 'checkout',
      holdExpiresAt: new Date('2027-03-01T13:00:00Z'), invoiceId: invoice.id, householdId: home.id, memberId: member.id,
      startsAt: new Date('2027-03-20T17:00:00Z'), endsAt: new Date('2027-03-20T18:00:00Z') });
    await factory('privateBookings', f.gymId, { instructorId: f.x.id, status: 'cancelled', cancelledAt: new Date('2027-03-01T00:00:00Z'),
      startsAt: new Date('2027-03-20T19:00:00Z'), endsAt: new Date('2027-03-20T20:00:00Z') });
    await factory('privateBookings', f.gymId, { instructorId: f.y.id,
      startsAt: new Date('2027-03-20T15:00:00Z'), endsAt: new Date('2027-03-20T16:00:00Z') });
    const before = await db.forGym(f.gymId, tx => tx.select().from(privateBookings).orderBy(privateBookings.id));
    const response = await call(app, 'createTimeOff', targetOf(f.x), { date: '2027-03-20', wholeDay: true });
    expect(response.status).toBe(201);
    const { data } = contracts.createTimeOff.response.parse(await response.json());
    expect(data.conflicts).toEqual([booking.id, held.id]);
    expect(data.timeOff).toMatchObject({ instructorId: f.x.id, startsAt: '2027-03-20T04:00:00.000Z', endsAt: '2027-03-21T04:00:00.000Z' });
    expect(await db.forGym(f.gymId, tx => tx.select().from(privateBookings).orderBy(privateBookings.id))).toEqual(before);
    const range = contracts.createTimeOff.response.parse(await (await call(app, 'createTimeOff', targetOf(f.x),
      { date: '2027-03-20', startTime: '13:00', endTime: '14:00' })).json()).data;
    expect(range.conflicts).toEqual([held.id]);
  });
  it('a whole day off spans 23 hours when clocks go forward and 25 when they go back', async () => {
    const f = await fixture(), app = server(f, staff(f, 'coach'));
    const span = async (body: unknown) => {
      const { timeOff } = contracts.createTimeOff.response.parse(await (await call(app, 'createTimeOff', targetOf(f.x), body)).json()).data;
      return [timeOff.startsAt, (Date.parse(timeOff.endsAt) - Date.parse(timeOff.startsAt)) / 3_600_000];
    };
    expect(await span({ date: '2027-03-14', wholeDay: true })).toEqual(['2027-03-14T05:00:00.000Z', 23]);
    expect(await span({ date: '2027-11-07', wholeDay: true })).toEqual(['2027-11-07T04:00:00.000Z', 25]);
    expect(await span({ date: '2027-06-01', wholeDay: true })).toEqual(['2027-06-01T04:00:00.000Z', 24]);
    // A range starting in the skipped hour moves past it; an end of 24:00 is the next midnight.
    expect(await span({ date: '2027-03-14', startTime: '02:30', endTime: '04:00' })).toEqual(['2027-03-14T07:30:00.000Z', 0.5]);
    expect(await span({ date: '2027-03-15', startTime: '22:00', endTime: '24:00' })).toEqual(['2027-03-16T02:00:00.000Z', 2]);
    const empty = await call(app, 'createTimeOff', targetOf(f.x), { date: '2027-03-14', startTime: '02:00', endTime: '03:00' });
    expect(empty.status).toBe(400);
    expect((await empty.json()).error.details.reason).toEqual(['range_skipped']);
  });
  it('words each refusal: end_before_start, range_skipped and ended, saving nothing', async () => {
    const f = await fixture(), app = server(f, staff(f, 'coach')), target = targetOf(f.x);
    const reason = async (operation: Operation, body: unknown) => {
      const response = await call(app, operation, target, body);
      expect(response.status).toBe(400);
      return (await response.json()).error.details.reason;
    };
    expect(await reason('createWindow', { weekday: 3, startTime: '12:00', endTime: '11:00' })).toEqual(['end_before_start']);
    expect(await reason('updateWindow', { endTime: '08:00', revision: 1 })).toEqual(['end_before_start']);
    expect(await reason('createTimeOff', { date: '2027-03-20', startTime: '15:00', endTime: '14:00' })).toEqual(['end_before_start']);
    // On the day clocks go forward, 02:00 and 03:00 are the same instant; a backwards range is still end_before_start.
    expect(await reason('createTimeOff', { date: '2027-03-14', startTime: '02:00', endTime: '03:00' })).toEqual(['range_skipped']);
    expect(await reason('createTimeOff', { date: '2027-03-14', startTime: '03:00', endTime: '02:00' })).toEqual(['end_before_start']);
    // Now is 07:00 in New York on 2027-03-01: a range or day that has ended is refused, one ending exactly now too.
    expect(await reason('createTimeOff', { date: '2027-02-28', wholeDay: true })).toEqual(['ended']);
    expect(await reason('createTimeOff', { date: '2027-03-01', startTime: '05:00', endTime: '06:00' })).toEqual(['ended']);
    expect(await reason('createTimeOff', { date: '2027-03-01', startTime: '06:00', endTime: '07:00' })).toEqual(['ended']);
    expect(await db.forGym(f.gymId, tx => tx.select().from(privateTimeOff).where(eq(privateTimeOff.instructorId, f.x.id))))
      .toHaveLength(1);
    expect(await audits(f)).toEqual([]);
    // Time off that has started but not ended, and today's whole day, are saved.
    expect((await call(app, 'createTimeOff', target, { date: '2027-03-01', startTime: '06:00', endTime: '08:00' })).status).toBe(201);
    expect((await call(app, 'createTimeOff', target, { date: '2027-03-01', wholeDay: true })).status).toBe(201);
  });
});
