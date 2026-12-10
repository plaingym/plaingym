// SPDX-License-Identifier: AGPL-3.0-only
// Test-only: an app serving every credentials route for one gym and role, and the fixtures the route tests share.
import { OpenAPIHono } from '@hono/zod-openapi';
import { uuidv7 } from '@plaingym/db';
import type { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { StaffRole } from '@plaingym/shared';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { errorHandler, respondError } from '../../core/errors.js';
import { createServerRegistry } from '../../core/registry.js';
import { authorize } from '../staff/auth.permissions.js';
import { createCredentialRecordsRoutes } from './records.routes.js';
import { createCredentialRecordsService } from './records.js';
import { createCredentialTypesRoutes } from './types.routes.js';
import { createCredentialTypesService } from './types.js';

type Database = Pick<ReturnType<typeof useTestDatabase>, 'forGym'>;
export const timezone = 'America/New_York';

/** Two gyms, each with one staff user per role. */
export async function credentialGyms(database: Database, at = '2026-03-09T15:00:00Z') {
  const factory = createFactories(database), clock = new TestClock(at);
  const gym = async () => {
    const gymId = uuidv7(); await factory('gyms', gymId, { timezone });
    const users = {} as Record<StaffRole, string>;
    for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const) {
      users[role] = (await factory('authUser', gymId)).id;
      await factory('staffRoles', gymId, { userId: users[role], role });
      await factory('staffProfiles', gymId, { userId: users[role], displayName: `${role} user` });
    }
    return { gymId, users };
  };
  return { a: await gym(), b: await gym(), clock, factory };
}
export type CredentialGyms = Awaited<ReturnType<typeof credentialGyms>>;

/** The routes of both services for one gym's staff user in `role`. */
export function credentialApp(database: Database, gyms: CredentialGyms, role: StaffRole, gym = gyms.a) {
  const app = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
  app.use('*', async (ctx, next) => {
    ctx.set('context', { principal: { kind: 'staff', userId: gym.users[role], gymId: gym.gymId, roles: [role] },
      gym: { gymId: gym.gymId, timezone, enabledModules: new Set() }, requestId: 'credentials-test', clock: gyms.clock });
    await next();
  });
  app.onError(errorHandler);
  const options = { scope: database.forGym, clock: gyms.clock };
  createServerRegistry({ routes: [...createCredentialTypesRoutes(createCredentialTypesService(options)),
    ...createCredentialRecordsRoutes(createCredentialRecordsService(options))] }).mount(app, authorize, new Set());
  return app;
}
export function send(app: ReturnType<typeof credentialApp>, method: string, path: string, body?: unknown) {
  return app.request(path, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
}
export const actorFor = (gyms: CredentialGyms, role: StaffRole, gym = gyms.a) =>
  ({ gymId: gym.gymId, userId: gym.users[role], roles: [role] as const, timezone });
