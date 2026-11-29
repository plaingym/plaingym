// SPDX-License-Identifier: AGPL-3.0-only
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { auditEvents, gyms, privateAvailabilityWindows, privateBookingRefunds, privateBookings, privateCreditEntries, privateInstructorRates,
  privateInstructors, privateLessonPacks, privateLessonPackSales, privateLessonPackTaxRates, privateLessonTypes, privateLessonTypeTaxRates,
  privateTimeOff, RevisionConflictError, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, canStaff, errorResponse, staffRoles, type StaffRole } from '@plaingym/shared';
import { privateLessonSettingsResponseSchema } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { createGymSettingsAccessor, createSettingsService } from './settings.js';
import { createSettingsRoutes } from './settings.routes.js';
import { createPrivateLessonSettingsService, readPrivateLessonRules } from './private-lessons.js';
import { createPrivateLessonSettingsRoutes } from './private-lessons.routes.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2027-03-01T12:00:00Z');
const service = createPrivateLessonSettingsService({ scope: database.forGym, clock });
const defaults = { enabled: false, audience: 'anyone', paymentMode: 'online', waiversRequired: true, lateCancelKeeps: true,
  windowDays: 30, minNoticeHours: 12, cutoffHours: 24, stepMinutes: 30 } as const;
const changed = { enabled: true, audience: 'members', paymentMode: 'online_or_gym', waiversRequired: false, lateCancelKeeps: false,
  windowDays: 60, minNoticeHours: 0, cutoffHours: 2, stepMinutes: 15 } as const;
const path = '/api/settings/private-lessons';

async function gym(values: Parameters<typeof factory<'gyms'>>[2] = {}) {
  const gymId = uuidv7(); await factory('gyms', gymId, values);
  return { gymId, userId: (await factory('authUser', gymId)).id };
}
const row = (gymId: string) => database.forGym(gymId, async tx => (await tx.select().from(gyms).where(eq(gyms.id, gymId)))[0]!);
const audits = (gymId: string) => database.forGym(gymId, tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.targetId, gymId), eq(auditEvents.action, 'settings.private_lessons.updated'))).orderBy(asc(auditEvents.id)));

/** The routes as one signed-in staff member reaches them; `principalGym` differs from the host's gym for a cross-gym request. */
function server(role: StaffRole, { gymId, userId }: { gymId: string; userId: string }, principalGym = gymId) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => {
    c.set('context', { gym: { gymId, timezone: 'UTC', enabledModules: new Set() },
      principal: { kind: 'staff', gymId: principalGym, userId, roles: [role] }, clock, requestId: 'test' }); await next();
  });
  app.onError((error, c) => {
    const known = error instanceof RevisionConflictError ? new AppError('conflict', 'The record changed') : error;
    return c.json(errorResponse(known, 'test'), known instanceof AppError ? known.status : 500);
  });
  createServerRegistry({ routes: [...createPrivateLessonSettingsRoutes(service),
    ...createSettingsRoutes(createSettingsService({ scope: database.forGym, clock }))] })
    .mount(app, (permission) => async (c, next) => {
      const principal = c.get('context').principal;
      if (principal.kind !== 'staff' || principal.gymId !== c.get('context').gym.gymId) return c.notFound();
      if (permission.kind !== 'staff' || !canStaff(principal.roles, permission.capability)) return c.json({ error: 'forbidden' }, 403);
      await next();
    }, new Set());
  return app;
}
const patch = (app: ReturnType<typeof server>, body: unknown, to = path) => app.request(to, {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const read = async (response: Response) => privateLessonSettingsResponseSchema.parse(await response.json()).data;

it('reads the private lesson defaults, then each stored rule, from the gym row in the caller\'s transaction', async () => {
  const gymId = uuidv7(); await factory('gyms', gymId, { timezone: 'America/Chicago', billingEnabled: true });
  const rules = () => database.forGym(gymId, tx => readPrivateLessonRules(tx, gymId));
  expect(await rules()).toEqual({ ...defaults, timezone: 'America/Chicago', billingEnabled: true });
  const settings = createGymSettingsAccessor({ scope: database.forGym });
  expect((await settings.get(gymId)).privateLessonsEnabled).toBe(false);
  await database.forGym(gymId, tx => tx.update(gyms).set({ privateLessonsEnabled: true, privateBookingAudience: 'members',
    privatePaymentMode: 'online_or_gym', privateWaiversRequired: false, privateLateCancelKeeps: false, privateBookingWindowDays: 60,
    privateMinNoticeHours: 0, privateCancelCutoffHours: 2, privateStartStepMinutes: 15 }).where(eq(gyms.id, gymId)));
  expect(await rules()).toEqual({ ...changed, timezone: 'America/Chicago', billingEnabled: true });
  expect((await settings.get(gymId)).privateLessonsEnabled).toBe(true);
  const other = uuidv7(); await factory('gyms', other);
  await expect(database.forGym(other, tx => readPrivateLessonRules(tx, gymId))).rejects.toMatchObject({ code: 'not_found' });
});

describe('private lesson settings routes', () => {
  it.each(staffRoles)('lets owners and admins read and change them, and no one else (%s)', async (role) => {
    const a = await gym(), app = server(role, a), allowed = role === 'owner' || role === 'admin';
    const got = await app.request(path);
    expect(got.status).toBe(allowed ? 200 : 403);
    if (allowed) expect(await read(got)).toEqual({ ...defaults, revision: 1 });
    const saved = await patch(app, { revision: 1, ...changed });
    expect(saved.status).toBe(allowed ? 200 : 403);
    if (allowed) expect(await read(saved)).toEqual({ ...changed, revision: 2 });
    // Permission is checked before the body.
    expect((await patch(app, {})).status).toBe(allowed ? 400 : 403);
    expect(await service.get(a.gymId)).toEqual(allowed ? { ...changed, revision: 2 } : { ...defaults, revision: 1 });
  });

  it('never reads or changes another gym\'s settings', async () => {
    const a = await gym(), b = await gym({ privateLessonsEnabled: true, privateBookingWindowDays: 90 });
    const before = await row(b.gymId);
    expect(await read(await server('owner', a).request(path))).toEqual({ ...defaults, revision: 1 });
    const forged = server('owner', b, a.gymId);
    expect((await forged.request(path)).status).toBe(404);
    expect((await patch(forged, { revision: 1, enabled: false })).status).toBe(404);
    expect((await patch(server('owner', a), { revision: 1, windowDays: 7 })).status).toBe(200);
    expect(await row(b.gymId)).toEqual(before);
    expect(await audits(b.gymId)).toEqual([]);
    await expect(database.forGym(a.gymId, tx => createPrivateLessonSettingsService({ scope: (_, run) => run(tx) }).get(b.gymId)))
      .rejects.toMatchObject({ code: 'not_found' });
  });

  it.each([{ windowDays: 0 }, { windowDays: 366 }, { windowDays: 1.5 }, { minNoticeHours: 169 }, { minNoticeHours: -1 }, { cutoffHours: -1 },
    { cutoffHours: 169 }, { stepMinutes: 20 }, { audience: 'staff' }, { paymentMode: 'cash' }, { enabled: 'yes' }, { windowDays: null },
    { bookingWindowDays: 3 }, {}])('refuses %o with 400 and writes nothing', async (change) => {
    const a = await gym(), before = await row(a.gymId);
    expect((await patch(server('owner', a), { revision: 1, ...change })).status).toBe(400);
    expect(await row(a.gymId)).toEqual(before);
    expect(await audits(a.gymId)).toEqual([]);
  });

  it('accepts both ends of every range', async () => {
    const a = await gym(), app = server('owner', a);
    const low = { windowDays: 1, minNoticeHours: 0, cutoffHours: 0, stepMinutes: 15 };
    const high = { windowDays: 365, minNoticeHours: 168, cutoffHours: 168, stepMinutes: 60 };
    expect(await read(await patch(app, { revision: 1, ...low }))).toMatchObject(low);
    expect(await read(await patch(app, { revision: 2, ...high }))).toMatchObject(high);
  });

  it('answers a stale revision with 409 and leaves the newer values', async () => {
    const a = await gym(), app = server('admin', a);
    expect((await patch(app, { revision: 1, windowDays: 45 })).status).toBe(200);
    const stale = await patch(app, { revision: 1, windowDays: 50 });
    expect(stale.status).toBe(409);
    expect(await service.get(a.gymId)).toEqual({ ...defaults, windowDays: 45, revision: 2 });
    expect(await audits(a.gymId)).toHaveLength(1);
  });

  it('writes one audit row per save with the settings before and after', async () => {
    const a = await gym(), app = server('owner', a);
    await patch(app, { revision: 1, enabled: true });
    clock.advance(60_000);
    await patch(app, { revision: 2, cutoffHours: 48 });
    const rows = await audits(a.gymId);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ actorKind: 'user', actorUserId: a.userId, targetType: 'gym', targetId: a.gymId,
      before: { ...defaults, revision: 1 }, after: { ...defaults, enabled: true, revision: 2 } });
    expect(rows[1]).toMatchObject({ before: { ...defaults, enabled: true, revision: 2 },
      after: { ...defaults, enabled: true, cutoffHours: 48, revision: 3 }, occurredAt: clock.now() });
  });

  it('changes only the private lesson columns and the revision, apart from the class booking rules', async () => {
    const a = await gym({ bookingWindowDays: 21, cancellationCutoffMinutes: 90 }), app = server('owner', a);
    const privateColumns = (value: Awaited<ReturnType<typeof row>>) => Object.fromEntries(Object.entries(value).filter(([key]) => key.startsWith('private')));
    const otherColumns = (value: Awaited<ReturnType<typeof row>>) => Object.fromEntries(Object.entries(value)
      .filter(([key]) => !key.startsWith('private') && key !== 'revision'));
    const first = await row(a.gymId);
    expect((await patch(app, { revision: 1, ...changed })).status).toBe(200);
    const second = await row(a.gymId);
    expect(otherColumns(second)).toEqual(otherColumns(first));
    expect(second).toMatchObject({ bookingWindowDays: 21, cancellationCutoffMinutes: 90, revision: 2 });
    expect((await patch(app, { revision: 2, bookingWindowDays: 7, cancellationCutoffMinutes: 15 }, '/api/settings/booking')).status).toBe(200);
    const third = await row(a.gymId);
    expect(privateColumns(third)).toEqual(privateColumns(second));
    expect(third).toMatchObject({ bookingWindowDays: 7, cancellationCutoffMinutes: 15, revision: 3 });
  });

  it('keeps every private lesson row, and the rules each booking kept, when turned off and on again', async () => {
    const a = await gym({ privateLessonsEnabled: true });
    const tables = [privateLessonTypes, privateLessonTypeTaxRates, privateInstructors, privateInstructorRates, privateAvailabilityWindows,
      privateTimeOff, privateBookings, privateBookingRefunds, privateLessonPacks, privateLessonPackTaxRates, privateLessonPackSales,
      privateCreditEntries];
    for (const name of ['privateLessonTypes', 'privateLessonTypeTaxRates', 'privateInstructors', 'privateInstructorRates',
      'privateAvailabilityWindows', 'privateTimeOff', 'privateBookingRefunds', 'privateLessonPacks', 'privateLessonPackTaxRates',
      'privateLessonPackSales', 'privateCreditEntries'] as const) await factory(name, a.gymId);
    await factory('privateBookings', a.gymId, { rulePaymentMode: 'gym', ruleCutoffHours: 6, ruleLateCancelKeeps: false });
    const snapshot = () => database.forGym(a.gymId, async tx => {
      const found = [];
      for (const table of tables) found.push(await tx.select().from(table).orderBy(asc(table.id)));
      return found;
    });
    const before = await snapshot();
    for (const rows of before) expect(rows.length).toBeGreaterThan(0);
    const app = server('owner', a);
    expect((await patch(app, { revision: 1, enabled: false, ...{ paymentMode: 'online', cutoffHours: 72, lateCancelKeeps: true } })).status).toBe(200);
    expect(await snapshot()).toEqual(before);
    expect((await patch(app, { revision: 2, enabled: true })).status).toBe(200);
    expect(await snapshot()).toEqual(before);
    expect(before[6]).toContainEqual(expect.objectContaining({ rulePaymentMode: 'gym', ruleCutoffHours: 6, ruleLateCancelKeeps: false }));
  });
});
