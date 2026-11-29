// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auditEvents, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { privatesCatalogContracts } from '@plaingym/shared/contracts';
import type { StaffRole } from '@plaingym/shared';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { TestClock } from '../../core/clock.js';
import { authorize } from '../staff/auth.permissions.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createPrivatesCatalogService } from './catalog.js';
import { createPrivateInstructorService } from './instructors.js';
import { createPrivatesCatalogRoutes } from './catalog.routes.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-11-10T12:00:00Z');
const operations = Object.keys(privatesCatalogContracts) as (keyof typeof privatesCatalogContracts)[];
const reads = new Set(['listLessonTypes', 'getLessonType', 'listInstructors']);
async function fixture() {
  const gymId = uuidv7(); await factory('gyms', gymId, { privateLessonsEnabled: true });
  const user = await factory('authUser', gymId), tax = await factory('taxRates', gymId);
  const profile = await factory('staffProfiles', gymId, { displayName: 'Ana' }), spare = await factory('staffProfiles', gymId, { displayName: 'Sam' });
  const instructor = await factory('privateInstructors', gymId, { staffProfileId: profile.id });
  const type = await factory('privateLessonTypes', gymId, { name: 'One-to-one' });
  await factory('privateInstructorRates', gymId, { instructorId: instructor.id, lessonTypeId: type.id, amountCents: 8000 });
  const service = createPrivatesCatalogService({ scope: db.forGym, clock, settings: createGymSettingsAccessor({ scope: db.forGym }) });
  return { gymId, user, tax, profile, spare, instructor, type, service, staff: createPrivateInstructorService({ scope: db.forGym, clock }) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function server(f: Fixture, principal: Principal, modules: ReadonlySet<string> = new Set(['privates'])) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: modules }, principal, clock, requestId: 'privates-catalog-test' });
    await next();
  });
  app.onError(errorHandler);
  createServerRegistry({ routes: createPrivatesCatalogRoutes(f.service, f.staff) }).mount(app, authorize, () => modules);
  return app;
}
const staff = (f: Fixture, role: StaffRole): Principal => ({ kind: 'staff', gymId: f.gymId, userId: f.user.id, roles: [role] });
const bodies = (target: Fixture, operation: string): unknown => operation === 'createLessonType'
  ? { name: 'Half hour', durationMinutes: 30, taxRateIds: [target.tax.id], instructors: [{ instructorId: target.instructor.id, amountCents: 5000 }] }
  : operation === 'updateLessonType' ? { revision: 1, name: 'Updated' }
    : { active: true };
/** Calls an operation on `target`'s records (paths and body IDs) through `app`. */
function request(app: ReturnType<typeof server>, operation: typeof operations[number], target: Fixture, override?: unknown) {
  const contract = privatesCatalogContracts[operation];
  const staffProfileId = operation === 'setInstructor' ? target.spare.id : target.profile.id;
  const path = contract.path.replace('{lessonTypeId}', target.type.id).replace('{staffProfileId}', staffProfileId);
  return app.request(path, { method: contract.method.toUpperCase(),
    ...(contract.method === 'get' ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(override ?? bodies(target, operation)) }) });
}

describe('private lesson catalog routes', () => {
  for (const operation of operations) {
    for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const) it(operation + ' enforces ' + role, async () => {
      const f = await fixture(), response = await request(server(f, staff(f, role)), operation, f);
      const allowed = role === 'owner' || role === 'admin' || reads.has(operation);
      expect(response.status, await response.clone().text()).toBe(allowed ? privatesCatalogContracts[operation].successStatus : 403);
      if (allowed) {
        const json = await response.json();
        expect(() => privatesCatalogContracts[operation].response.parse(json)).not.toThrow();
        expect(response.headers.get('Cache-Control')).toBe('no-store');
      }
    });
    it(operation + ' denies anonymous, member and device identities before body validation', async () => {
      const f = await fixture();
      for (const [principal, status] of [
        [{ kind: 'anonymous' }, 401], [{ kind: 'kiosk', gymId: f.gymId, deviceId: uuidv7() }, 403],
        [{ kind: 'member', userId: f.user.id, scope: { gymId: f.gymId, householdId: uuidv7(), role: 'payer' } }, 403],
      ] as const) expect((await request(server(f, principal), operation, f, { invalid: true })).status).toBe(status);
    });
    it(operation + ' is not found while private lessons are off', async () => {
      const f = await fixture();
      expect((await request(server(f, staff(f, 'owner'), new Set()), operation, f)).status).toBe(404);
    });
    it(operation + ' isolates another gym\'s types, instructors and staff profiles', async () => {
      const f = await fixture(), other = await fixture(), app = server(f, staff(f, 'owner'));
      const response = await request(app, operation, other);
      if (operation === 'listLessonTypes' || operation === 'listInstructors') {
        expect(response.status).toBe(200);
        const ids = (await response.json()).data.map((row: { id: string }) => row.id);
        expect(ids).toEqual([operation === 'listLessonTypes' ? f.type.id : f.instructor.id]);
      } else expect(response.status, await response.clone().text()).toBe(404);
    });
  }
  it('another gym\'s instructor or tax rate in an own type\'s body is not found', async () => {
    const f = await fixture(), other = await fixture(), app = server(f, staff(f, 'admin'));
    const own = { ...bodies(f, 'createLessonType') as object };
    for (const body of [{ ...own, instructors: [{ instructorId: other.instructor.id, amountCents: 100 }] }, { ...own, taxRateIds: [other.tax.id] }]) {
      expect((await request(app, 'createLessonType', f, body)).status).toBe(404);
      expect((await request(app, 'updateLessonType', f, { revision: 1, ...body })).status).toBe(404);
    }
  });
  it('refuses bad lengths, prices, inactive tax rates and stale revisions', async () => {
    const f = await fixture(), app = server(f, staff(f, 'owner')), body = bodies(f, 'createLessonType') as object;
    for (const durationMinutes of [10, 250, 50]) {
      expect((await request(app, 'createLessonType', f, { ...body, durationMinutes })).status).toBe(400);
      expect((await request(app, 'updateLessonType', f, { revision: 1, durationMinutes })).status).toBe(400);
    }
    expect((await request(app, 'createLessonType', f, { ...body, instructors: [{ instructorId: f.instructor.id, amountCents: -100 }] })).status).toBe(400);
    expect((await request(app, 'createLessonType', f, { ...body, instructors: [{ instructorId: f.instructor.id, amountCents: 1.5 }] })).status).toBe(400);
    const archived = await factory('taxRates', f.gymId, { active: false });
    const refused = await request(app, 'createLessonType', f, { ...body, taxRateIds: [archived.id] });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { details: { reason: ['tax_rate_inactive'] } } });
    expect((await request(app, 'updateLessonType', f, { revision: 1, active: false })).status).toBe(200);
    expect((await request(app, 'updateLessonType', f, { revision: 1, active: true })).status).toBe(409);
    const restored = await request(app, 'updateLessonType', f, { revision: 2, active: true });
    expect((await restored.json()).data).toMatchObject({ active: true, revision: 3 });
    expect((await request(app, 'setInstructor', f, { active: false })).status).toBe(200);
    expect((await request(app, 'setInstructor', f, { active: false })).status).toBe(409);
  });
  it('an off-step price in the gym\'s currency is refused', async () => {
    const f = await fixture();
    const iceland = uuidv7(); await factory('gyms', iceland, { currency: 'ISK', privateLessonsEnabled: true });
    const user = await factory('authUser', iceland), profile = await factory('staffProfiles', iceland);
    const instructor = await factory('privateInstructors', iceland, { staffProfileId: profile.id });
    const g = { ...f, gymId: iceland, user };
    const response = await request(server(g, staff(g, 'owner')), 'createLessonType', g,
      { name: 'Krónur', durationMinutes: 60, instructors: [{ instructorId: instructor.id, amountCents: 150 }] });
    expect(response.status).toBe(400);
    const accepted = await request(server(g, staff(g, 'owner')), 'createLessonType', g,
      { name: 'Krónur', durationMinutes: 60, instructors: [{ instructorId: instructor.id, amountCents: 1500 }] });
    expect(accepted.status).toBe(201);
    const created = (await accepted.json()).data;
    expect(created).toMatchObject({ currency: 'ISK', instructors: [{ instructorId: instructor.id, amountCents: 1500 }] });
    expect(await db.forGym(iceland, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, created.id)))).toHaveLength(1);
  });
});
