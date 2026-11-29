// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { privatesBookingContracts } from '@plaingym/shared/contracts';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { errorHandler } from '../../core/errors.js';
import { createServerRegistry } from '../../core/registry.js';
import { authorize } from '../staff/auth.permissions.js';
import { bookingFixture, clearJobs, type BookingFixture } from './booking.fixture.test-helper.js';
import { createPrivateBookingRoutes } from './booking.routes.js';

const db = useTestDatabase();
beforeEach(() => clearJobs(db));

function server(f: BookingFixture, principal: Principal, modules: readonly string[] = ['privates']) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: f.gymId, timezone: f.timezone, enabledModules: new Set(modules) }, principal, clock: f.clock,
      requestId: 'private-booking-test' });
    await next();
  });
  app.onError(errorHandler);
  createServerRegistry({ routes: createPrivateBookingRoutes(() => f.booking()) }).mount(app, authorize, ctx => ctx.get('context').gym.enabledModules);
  return app;
}
const staff = (f: BookingFixture, role: 'owner' | 'admin' | 'front_desk' | 'coach'): Principal =>
  ({ kind: 'staff', gymId: f.gymId, userId: f.staff.id, roles: [role] });
const post = (app: OpenAPIHono<RequestEnvironment>, body: unknown) => app.request('/api/privates/bookings',
  { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const options = (app: OpenAPIHono<RequestEnvironment>, memberId: string) => app.request('/api/privates/options?memberId=' + memberId);
const openTimes = (app: OpenAPIHono<RequestEnvironment>, lessonTypeId: string, extra = '') =>
  app.request(`/api/privates/open-times?lessonTypeId=${lessonTypeId}&from=2028-03-03&to=2028-03-03${extra}`);

describe('staff booking routes', () => {
  for (const role of ['owner', 'admin', 'front_desk', 'coach'] as const) it('lets ' + role + (role === 'coach' ? ' not book' : ' book'), async () => {
    const f = await bookingFixture(db), app = server(f, staff(f, role));
    const response = await post(app, f.request());
    expect(response.status, await response.clone().text()).toBe(role === 'coach' ? 403 : 201);
    expect((await options(app, f.member.id)).status).toBe(role === 'coach' ? 403 : 200);
    expect((await openTimes(app, f.type.id)).status).toBe(role === 'coach' ? 403 : 200);
    if (role === 'coach') return expect((await f.read()).bookings).toEqual([]);
    const { data } = privatesBookingContracts.book.response.parse(await response.json());
    expect(data).toMatchObject({ status: 'confirmed', payment: 'invoice', amountCents: 8000, memberId: f.member.id });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect((await f.read()).invoices).toMatchObject([{ id: data.invoiceId, status: 'open', amountCents: 8400 }]);
  });

  it('refuses anonymous, household and device identities before validation', async () => {
    const f = await bookingFixture(db);
    for (const [principal, status] of [
      [{ kind: 'anonymous' }, 401], [{ kind: 'kiosk', gymId: f.gymId, deviceId: uuidv7() }, 403],
      [{ kind: 'member', userId: f.staff.id, scope: { gymId: f.gymId, householdId: f.home.id, role: 'payer' } }, 403],
    ] as const) expect((await post(server(f, principal), { invalid: true })).status).toBe(status);
  });

  it('exists only while the gym has private lessons on', async () => {
    const f = await bookingFixture(db), app = server(f, staff(f, 'owner'), []);
    expect((await post(app, f.request())).status).toBe(404);
    expect((await options(app, f.member.id)).status).toBe(404);
    expect((await openTimes(app, f.type.id)).status).toBe(404);
    expect((await f.read()).bookings).toEqual([]);
  });

  it('answers a retried request with 200 and the first booking, and spends one credit', async () => {
    const f = await bookingFixture(db), app = server(f, staff(f, 'front_desk'));
    await f.grantCredits(2);
    const body = f.request({ pay: 'credit' });
    const first = await post(app, body), again = await post(app, body);
    expect([first.status, again.status]).toEqual([201, 200]);
    expect((await again.json()).data).toEqual((await first.json()).data);
    const state = await f.read();
    expect(state.bookings).toHaveLength(1);
    expect(state.credits.filter(row => row.kind === 'use')).toHaveLength(1);
  });

  it('answers 409 with a reason the screen can show (a taken time, an online staff request) and 400 for a malformed one', async () => {
    const f = await bookingFixture(db), app = server(f, staff(f, 'front_desk'));
    expect((await post(app, f.request())).status).toBe(201);
    const taken = await post(app, f.request());
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({ error: { details: { reason: ['time_taken'] } } });
    const online = await post(app, f.request({ pay: 'online', startsAt: f.startsAt(3).toISOString() }));
    expect(online.status).toBe(409);
    expect(await online.json()).toMatchObject({ error: { details: { reason: ['payment_mode'] } } });
    for (const body of [{ ...f.request(), householdId: f.home.id }, { ...f.request(), amountCents: 1 }, { ...f.request(), pay: 'cash' },
      { ...f.request(), requestId: 'not-a-uuid' }]) expect((await post(app, body)).status).toBe(400);
    expect((await app.request('/api/privates/options')).status).toBe(400);
    expect((await app.request(`/api/privates/open-times?lessonTypeId=${f.type.id}&from=2028-03-01&to=2028-05-01`)).status).toBe(400);
  });

  it('lists the options and open times staff book from', async () => {
    const f = await bookingFixture(db), app = server(f, staff(f, 'front_desk'));
    const listed = privatesBookingContracts.options.response.parse(await (await options(app, f.member.id)).json());
    expect(listed.data).toEqual({ memberId: f.member.id, lessonTypes: [{ id: f.type.id, name: 'One-to-one', description: null,
      durationMinutes: 60, currency: 'USD', credits: 0, instructors: [{ instructorId: f.instructor.id, displayName: 'Ana Coach', amountCents: 8000 }] }] });
    const times = privatesBookingContracts.openTimes.response.parse(await (await openTimes(app, f.type.id, '&instructorId=' + f.instructor.id)).json());
    expect(times.data).toContainEqual({ startsAt: f.startsAt().toISOString(),
      instructors: [{ instructorId: f.instructor.id, displayName: 'Ana Coach', amountCents: 8000, currency: 'USD' }] });
  });

  it('answers 404 for another gym\'s member, lesson type or instructor, and lists only its own gym', async () => {
    const f = await bookingFixture(db), other = await bookingFixture(db), app = server(f, staff(f, 'owner'));
    for (const foreign of [{ memberId: other.member.id }, { lessonTypeId: other.type.id }, { instructorId: other.instructor.id }])
      expect((await post(app, f.request(foreign))).status).toBe(404);
    expect((await options(app, other.member.id)).status).toBe(404);
    expect((await openTimes(app, other.type.id)).status).toBe(404);
    // Gym B's staff session is not this gym's staff: the permission check refuses it before the handler.
    expect((await post(server(f, { kind: 'staff', gymId: other.gymId, userId: other.staff.id, roles: ['owner'] }), f.request())).status).toBe(403);
    expect((await f.read()).bookings).toEqual([]);
    expect((await other.read()).bookings).toEqual([]);
    expect((await other.read()).invoices).toEqual([]);
  });
});
