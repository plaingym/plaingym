// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auditEvents, credentialSettings } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import type { StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { errorHandler, respondError } from '../../core/errors.js';
import { createServerRegistry } from '../../core/registry.js';
import { authorize } from '../staff/auth.permissions.js';
import { createCredentialDigestOptions, createCredentialDigestRoutes } from './digest.routes.js';
import { credentialGyms, send, timezone, type CredentialGyms } from './fixture.test-helper.js';
import { createCredentialReminderOptions, createCredentialReminderRoutes } from './reminders.routes.js';
import { createCredentialTypesRoutes } from './types.routes.js';
import { createCredentialTypesService } from './types.js';

const db = useTestDatabase();
let gyms: CredentialGyms;
let national: string, check: string, lifetime: string, other: string;
beforeAll(async () => {
  gyms = await credentialGyms(db);
  const type = async (values: Record<string, unknown>, gymId = gyms.a.gymId) => (await gyms.factory('credentialTypes', gymId, values)).id;
  national = await type({ name: 'Governing body membership', holders: 'members', expires: true });
  check = await type({ name: 'Background check', holders: 'staff', restricted: true, expires: true });
  lifetime = await type({ name: 'Coaching certificate', holders: 'staff', expires: false });
  other = await type({ name: 'Governing body membership', holders: 'members', expires: true }, gyms.b.gymId);
});

function app(role: StaffRole = 'owner', gym = gyms.a) {
  const app = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
  app.use('*', async (ctx, next) => {
    ctx.set('context', { principal: { kind: 'staff', userId: gym.users[role], gymId: gym.gymId, roles: [role] },
      gym: { gymId: gym.gymId, timezone, enabledModules: new Set() }, requestId: 'credential-options-test', clock: gyms.clock });
    await next();
  });
  app.onError(errorHandler);
  const options = { scope: db.forGym, clock: gyms.clock };
  createServerRegistry({ routes: [...createCredentialTypesRoutes(createCredentialTypesService(options)),
    ...createCredentialReminderRoutes(createCredentialReminderOptions(options)),
    ...createCredentialDigestRoutes(createCredentialDigestOptions(options))] }).mount(app, authorize, new Set());
  return app;
}
async function revisionOf(typeId: string, gym = gyms.a) {
  const response = await send(app('owner', gym), 'GET', '/api/credentials/types');
  return c.credentialTypeListResponseSchema.parse(await response.json()).data.find(type => type.id === typeId)!.revision;
}
const reminders = (typeId: string, body: unknown, role: StaffRole = 'owner', gym = gyms.a) =>
  send(app(role, gym), 'PATCH', `/api/credentials/types/${typeId}/reminders`, body);

describe('a type\'s reminder options', () => {
  it('save the days largest first and the day itself for staff who manage settings, and audit the change', async () => {
    const response = await reminders(national, { revision: await revisionOf(national), reminderDays: [7, 30], remindOnDay: true });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const saved = c.credentialTypeResponseSchema.parse(await response.json()).data;
    expect([saved.reminderDays, saved.remindOnDay]).toEqual([[30, 7], true]);
    const [audit] = await db.forGym(gyms.a.gymId, tx => tx.select().from(auditEvents)
      .where(eq(auditEvents.action, 'credential.type.reminders_updated')));
    expect(audit).toMatchObject({ targetId: national, actorUserId: gyms.a.users.owner,
      before: { reminderDays: [], remindOnDay: false }, after: { reminderDays: [30, 7], remindOnDay: true } });
    const admin = await reminders(national, { revision: saved.revision, reminderDays: [14], remindOnDay: false }, 'admin');
    expect(admin.status).toBe(200);
  });

  it('are refused to coach and front desk, and for a stale revision or invalid days', async () => {
    const revision = await revisionOf(national);
    for (const role of ['coach', 'front_desk'] as const)
      expect((await reminders(national, { revision, reminderDays: [30], remindOnDay: false }, role)).status).toBe(403);
    expect((await reminders(national, { revision: revision + 5, reminderDays: [30], remindOnDay: false })).status).toBe(409);
    for (const reminderDays of [[0], [366], [30, 30], [1, 2, 3, 4, 5, 6]])
      expect((await reminders(national, { revision, reminderDays, remindOnDay: false })).status).toBe(400);
  });

  it('refuse a restricted type and a type that never expires, but turning them off is allowed', async () => {
    const restricted = await reminders(check, { revision: await revisionOf(check), reminderDays: [30], remindOnDay: true });
    expect(restricted.status).toBe(400);
    expect(await restricted.json()).toMatchObject({ error: { details: { reason: ['restricted'] } } });
    const never = await reminders(lifetime, { revision: await revisionOf(lifetime), reminderDays: [], remindOnDay: true });
    expect(never.status).toBe(400);
    expect(await never.json()).toMatchObject({ error: { details: { reason: ['not_expiring'] } } });
    expect((await reminders(check, { revision: await revisionOf(check), reminderDays: [], remindOnDay: false })).status).toBe(200);
  });

  it('answer not found for another gym\'s type', async () => {
    expect((await reminders(other, { revision: 1, reminderDays: [30], remindOnDay: false })).status).toBe(404);
    expect((await reminders(national, { revision: 1, reminderDays: [30], remindOnDay: false }, 'owner', gyms.b)).status).toBe(404);
  });
});

describe('the weekly digest switch', () => {
  const digest = (body: unknown, role: StaffRole = 'owner', gym = gyms.a) => send(app(role, gym), 'PATCH', '/api/credentials/settings/digest', body);
  const settings = async (gym = gyms.a) =>
    c.credentialSettingsResponseSchema.parse(await (await send(app('owner', gym), 'GET', '/api/credentials/settings')).json()).data;

  it('is off until saved on, at its own gym only, and a stale revision is a conflict', async () => {
    expect(await settings()).toEqual({ dashboardTile: false, staffDigest: false, revision: 0 });
    const on = await digest({ revision: 0, staffDigest: true });
    expect(on.status).toBe(200);
    expect(c.credentialSettingsResponseSchema.parse(await on.json()).data).toEqual({ dashboardTile: false, staffDigest: true, revision: 1 });
    expect((await digest({ revision: 0, staffDigest: false })).status).toBe(409);
    expect(await settings(gyms.b)).toEqual({ dashboardTile: false, staffDigest: false, revision: 0 });
    const off = await digest({ revision: 1, staffDigest: false }, 'admin');
    expect(off.status).toBe(200);
    expect(c.credentialSettingsResponseSchema.parse(await off.json()).data.revision).toBe(2);
    const rows = await db.forGym(gyms.a.gymId, tx => tx.select().from(credentialSettings));
    expect(rows).toHaveLength(1);
    const audits = await db.forGym(gyms.a.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'credential.settings.updated')));
    expect(audits.map(audit => audit.after)).toEqual([{ staffDigest: true, revision: 1 }, { staffDigest: false, revision: 2 }]);
  });

  it('is refused to coach and front desk', async () => {
    for (const role of ['coach', 'front_desk'] as const) expect((await digest({ revision: 0, staffDigest: true }, role, gyms.b)).status).toBe(403);
    expect(await settings(gyms.b)).toMatchObject({ staffDigest: false, revision: 0 });
  });
});
