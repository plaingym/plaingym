// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, errorResponse, staffRoles, type StaffRole } from '@plaingym/shared';
import { matDashboardResponseSchema } from '@plaingym/shared/contracts';
import { createServerRegistry } from '../../core/registry.js';
import type { RequestEnvironment } from '../../core/context.js';
import { TestClock } from '../../core/clock.js';
import { createMembersService } from '../members/members.js';
import { authorize } from '../staff/auth.permissions.js';
import { createDashboardService } from './dashboard.js';
import { createDashboardRoutes } from './dashboard.routes.js';

const database = useTestDatabase(), factory = createFactories(database);
const ranks = { dashboardEligibility: async () => [], hasRankedPrograms: async () => false };
const notSeen = Object.assign(async () => ({ id: 'not_seen' as const, titleKey: 'dashboard/dashboard:widget.not_seen', status: 'ready' as const,
  days: 14 as const, count: 0, members: [] }), { lastSeen: async () => new Map<string, string | null>() });

async function gym(timezone: string) {
  const gymId = uuidv7(); await factory('gyms', gymId, { timezone });
  return { gymId, user: await factory('authUser', gymId) };
}
/** The dashboard as the route reads it, at `now`, for a gym in `timezone`. */
async function widgets(gymId: string, userId: string, timezone: string, now: string, roles: readonly StaffRole[] = ['owner']) {
  const clock = new TestClock(now), service = createDashboardService({ members: createMembersService({ scope: database.forGym, clock }), ranks, notSeen });
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => {
    c.set('context', { requestId: 'birthdays', gym: { gymId, timezone, enabledModules: new Set() }, clock,
      principal: { kind: 'staff', gymId, userId, roles } });
    await next();
  });
  app.onError((error, c) => c.json(errorResponse(error, 'birthdays'), error instanceof AppError ? error.status : 500));
  createServerRegistry({ routes: createDashboardRoutes(() => service) }).mount(app, authorize, new Set());
  const response = await app.request('/api/dashboard');
  expect(response.status).toBe(200);
  return matDashboardResponseSchema.parse(await response.json()).data.widgets;
}
const birthdays = (list: Awaited<ReturnType<typeof widgets>>) => list.find(widget => widget.id === 'birthdays_today');

describe('the dashboard\'s birthdays today', () => {
  it('follows the gym\'s date across its midnight, for every staff role', async () => {
    const timezone = 'America/Chicago', { gymId, user } = await gym(timezone);
    const ana = await factory('members', gymId, { firstName: 'Ana', lastName: 'Diaz', status: 'active', dateOfBirth: '1990-12-12' });
    await factory('members', gymId, { firstName: 'Ben', lastName: 'Diaz', status: 'cancelled', dateOfBirth: '1991-12-12' });
    await factory('members', gymId, { firstName: 'Cy', lastName: 'Diaz', status: 'active', dateOfBirth: '1992-12-13' });
    // Another gym's member with the same birthday never shows.
    const other = await gym(timezone);
    await factory('members', other.gymId, { firstName: 'Other', lastName: 'Gym', status: 'active', dateOfBirth: '1990-12-12' });
    // 05:59 UTC on 13 December is still 12 December, 23:59, in Chicago.
    for (const role of staffRoles) {
      expect(birthdays(await widgets(gymId, user.id, timezone, '2026-12-13T05:59:00Z', [role]))).toEqual({ id: 'birthdays_today',
        titleKey: 'dashboard/dashboard:widget.birthdays_today', status: 'ready', count: 1,
        members: [{ memberId: ana.id, firstName: 'Ana', lastName: 'Diaz', age: 36 }] });
    }
    // Midnight in Chicago: Cy's birthday.
    expect(birthdays(await widgets(gymId, user.id, timezone, '2026-12-13T06:00:00Z'))).toMatchObject({ count: 1, members: [{ firstName: 'Cy', age: 34 }] });
  });
  it('counts a 29 February birthday on 28 February in a year without that day, and shows nothing on a day without birthdays', async () => {
    const { gymId, user } = await gym('UTC');
    await factory('members', gymId, { firstName: 'Leap', lastName: 'Day', status: 'active', dateOfBirth: '2008-02-29' });
    expect(birthdays(await widgets(gymId, user.id, 'UTC', '2027-02-28T09:00:00Z'))).toMatchObject({ count: 1, members: [{ firstName: 'Leap', age: 19 }] });
    expect(birthdays(await widgets(gymId, user.id, 'UTC', '2028-02-28T09:00:00Z'))).toBeUndefined();
    expect(birthdays(await widgets(gymId, user.id, 'UTC', '2028-02-29T09:00:00Z'))).toMatchObject({ count: 1, members: [{ firstName: 'Leap', age: 20 }] });
    expect(birthdays(await widgets(gymId, user.id, 'UTC', '2027-03-01T09:00:00Z'))).toBeUndefined();
  });
  it('names at most 100 members while counting them all', async () => {
    const { gymId, user } = await gym('UTC'), household = await factory('households', gymId);
    for (let index = 0; index < 101; index++)
      await factory('members', gymId, { householdId: household.id, firstName: `M${String(index).padStart(3, '0')}`, lastName: 'Many', status: 'active', dateOfBirth: '2000-06-01' });
    const widget = birthdays(await widgets(gymId, user.id, 'UTC', '2026-06-01T12:00:00Z'));
    expect(widget).toMatchObject({ count: 101 });
    expect(widget && 'members' in widget && widget.members).toHaveLength(100);
  });
});
