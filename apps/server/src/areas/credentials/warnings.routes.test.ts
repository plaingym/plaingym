// SPDX-License-Identifier: AGPL-3.0-only
import { OpenAPIHono } from '@hono/zod-openapi';
import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, credentialTypes } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { canStaff, staffRoles, type StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { errorHandler, respondError } from '../../core/errors.js';
import { createServerRegistry } from '../../core/registry.js';
import { authorize } from '../staff/auth.permissions.js';
import { credentialGyms, send, timezone, type CredentialGyms } from './fixture.test-helper.js';
import { createCredentialWarningsRoutes } from './warnings.routes.js';
import { createCredentialWarningsService, typeApplies } from './warnings.js';

const db = useTestDatabase();
let gyms: CredentialGyms;
// Today is 2026-03-09 in New York.
beforeAll(async () => { gyms = await credentialGyms(db); });

function app(role: StaffRole = 'owner', gym = gyms.a) {
  const server = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
  server.use('*', async (ctx, next) => {
    ctx.set('context', { principal: { kind: 'staff', userId: gym.users[role], gymId: gym.gymId, roles: [role] },
      gym: { gymId: gym.gymId, timezone, enabledModules: new Set() }, requestId: 'credential-warnings-test', clock: gyms.clock });
    await next();
  });
  server.onError(errorHandler);
  createServerRegistry({ routes: createCredentialWarningsRoutes(createCredentialWarningsService({ scope: db.forGym, clock: gyms.clock })) })
    .mount(server, authorize, new Set());
  return server;
}
const type = async (values: Record<string, unknown>, gymId = gyms.a.gymId) => gyms.factory('credentialTypes', gymId, { expires: true, ...values });
const member = (gymId = gyms.a.gymId) => gyms.factory('members', gymId, { firstName: 'Kim', lastName: 'Lee', status: 'active' });
const profile = (memberId?: string, gymId = gyms.a.gymId) =>
  gyms.factory('staffProfiles', gymId, { displayName: 'Coach Sam', ...(memberId ? { memberId } : {}) });
const record = (values: Record<string, unknown>, gymId = gyms.a.gymId) => gyms.factory('credentialRecords', gymId, values);
async function warnings(body: c.CredentialWarningsRequest, role: StaffRole = 'owner', gym = gyms.a) {
  const response = await send(app(role, gym), 'POST', '/api/credentials/warnings', body);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return c.credentialWarningsResponseSchema.parse(await response.json()).data;
}
const states = (data: c.CredentialWarnings, typeId: string) =>
  data.warnings.filter(item => item.typeId === typeId).map(item => [item.holder, item.holderId, item.state, item.expiresOn]);

describe('credential warnings against PostgreSQL and forced RLS', () => {
  it('lets owners and admins turn warnings on, audited with the revision, and every role read them', async () => {
    const probe = await type({ name: 'Warn probe', holders: 'members' });
    for (const role of staffRoles) {
      const set = await send(app(role), 'PUT', `/api/credentials/types/${probe.id}/warn`, { revision: 99, warn: true });
      expect(set.status, role).toBe(canStaff([role], 'settings.manage') ? 409 : 403);
      expect((await send(app(role), 'POST', '/api/credentials/warnings', { memberIds: [] })).status, role).toBe(200);
    }
    const response = await send(app('admin'), 'PUT', `/api/credentials/types/${probe.id}/warn`, { revision: 1, warn: true });
    expect(response.status).toBe(200);
    expect(c.credentialTypeResponseSchema.parse(await response.json()).data).toMatchObject({ id: probe.id, warn: true, revision: 2 });
    const audits = await db.forGym(gyms.a.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, probe.id)));
    expect(audits.map(event => [event.action, event.actorUserId, (event.before as { warn: boolean }).warn, (event.after as { warn: boolean; revision: number })]))
      .toEqual([['credential.type.updated', gyms.a.users.admin, false, expect.objectContaining({ warn: true, revision: 2 })]]);
    await db.forGym(gyms.a.gymId, tx => tx.update(credentialTypes).set({ archivedAt: new Date() }).where(eq(credentialTypes.id, probe.id)));
  });

  it('warns of expiring, expired, pending and missing on a type with warn on, and of nothing with it off', async () => {
    const national = await type({ name: 'National governing body', holders: 'members', reminderDays: [30] });
    const quiet = await type({ name: 'Quiet type', holders: 'members' });
    const [held, expiring, expired, pending, missing] = await Promise.all([member(), member(), member(), member(), member()]);
    await record({ typeId: national.id, memberId: held.id, expiresOn: '2027-01-01' });
    await record({ typeId: national.id, memberId: expiring.id, expiresOn: '2026-03-20' });
    await record({ typeId: national.id, memberId: expired.id, expiresOn: '2026-03-08' });
    await record({ typeId: national.id, memberId: pending.id, status: 'pending' });
    const memberIds = [held, expiring, expired, pending, missing].map(row => row.id);
    expect(states(await warnings({ memberIds }), national.id)).toEqual([]);
    await db.forGym(gyms.a.gymId, tx => tx.update(credentialTypes).set({ warn: true }).where(eq(credentialTypes.id, national.id)));
    const data = await warnings({ memberIds });
    expect(data.today).toBe('2026-03-09');
    expect(states(data, national.id)).toEqual([['member', expiring.id, 'expiring', '2026-03-20'], ['member', expired.id, 'expired', '2026-03-08'],
      ['member', pending.id, 'pending', null], ['member', missing.id, 'missing', null]]);
    expect(data.warnings.find(item => item.typeId === national.id)?.typeName).toBe('National governing body');
    expect(states(data, quiet.id)).toEqual([]);
    // An archived type warns of nothing.
    await db.forGym(gyms.a.gymId, tx => tx.update(credentialTypes).set({ archivedAt: new Date() }).where(eq(credentialTypes.id, national.id)));
    expect(states(await warnings({ memberIds }), national.id)).toEqual([]);
  });

  it('warns staff of staff types, a linked member of both, and keeps restricted types to owners and admins', async () => {
    const coaching = await type({ name: 'Coaching certificate', holders: 'staff', warn: true });
    const check = await type({ name: 'Background check', holders: 'staff', restricted: true, warn: true });
    const both = await type({ name: 'Regional association', holders: 'both', warn: true });
    const membersOnly = await type({ name: 'Members only', holders: 'members', warn: true });
    const kim = await member(), linked = await member(), sam = await profile(), lee = await profile(linked.id);
    await record({ typeId: coaching.id, staffProfileId: sam.id, expiresOn: '2026-03-01' });
    await record({ typeId: both.id, memberId: linked.id, expiresOn: '2027-01-01' });
    const body = { memberIds: [kim.id, linked.id], staffProfileIds: [sam.id, lee.id] };
    for (const role of staffRoles) {
      const data = await warnings(body, role), sees = canStaff([role], 'credentials.restricted');
      expect(states(data, coaching.id), role).toEqual([['member', linked.id, 'missing', null], ['staff', sam.id, 'expired', '2026-03-01'],
        ['staff', lee.id, 'missing', null]]);
      expect(states(data, check.id), role).toEqual(sees
        ? [['member', linked.id, 'missing', null], ['staff', sam.id, 'missing', null], ['staff', lee.id, 'missing', null]] : []);
      expect(data.warnings.some(item => item.typeId === check.id || item.typeName === 'Background check'), role).toBe(sees);
      // The linked profile reads the member's record.
      expect(states(data, both.id), role).toEqual([['member', kim.id, 'missing', null], ['staff', sam.id, 'missing', null]]);
      expect(states(data, membersOnly.id), role).toEqual([['member', kim.id, 'missing', null], ['member', linked.id, 'missing', null],
        ['staff', lee.id, 'missing', null]]);
    }
  });

  it('answers 404 for a holder of another gym, nothing for an erased member, and finds no type of another gym', async () => {
    await type({ name: 'Gym B type', holders: 'both', warn: true }, gyms.b.gymId);
    await type({ name: 'Gym A type', holders: 'both', warn: true });
    const own = await member(), foreign = await member(gyms.b.gymId), foreignCoach = await profile(undefined, gyms.b.gymId);
    const erased = await gyms.factory('members', gyms.a.gymId, { firstName: 'Gone', lastName: 'Away', anonymizedAt: new Date() });
    for (const body of [{ memberIds: [own.id, foreign.id] }, { memberIds: [own.id], staffProfileIds: [foreignCoach.id] }]) {
      const response = await send(app('owner'), 'POST', '/api/credentials/warnings', body);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('Gym A type');
    }
    const data = await warnings({ memberIds: [own.id, erased.id] });
    expect(data.warnings.map(item => item.holderId)).not.toContain(erased.id);
    expect(data.warnings.some(item => item.holderId === own.id && item.typeName === 'Gym A type')).toBe(true);
    expect(JSON.stringify(data)).not.toContain('Gym B type');
    const typeOfB = await type({ name: 'Another gym type', holders: 'members' }, gyms.b.gymId);
    expect((await send(app('owner'), 'PUT', `/api/credentials/types/${typeOfB.id}/warn`, { revision: 1, warn: true })).status).toBe(404);
    expect((await send(app('owner', gyms.b), 'PUT', `/api/credentials/types/${typeOfB.id}/warn`, { revision: 1, warn: true })).status).toBe(200);
  });

  it('refuses a stale revision and too many holders', async () => {
    const probe = await type({ name: 'Stale probe', holders: 'members' });
    expect((await send(app(), 'PUT', `/api/credentials/types/${probe.id}/warn`, { revision: 2, warn: true })).status).toBe(409);
    const ids = Array.from({ length: c.credentialWarningHolderLimit + 1 }, () => crypto.randomUUID());
    expect((await send(app(), 'POST', '/api/credentials/warnings', { memberIds: ids })).status).toBe(400);
  });
});

describe('typeApplies', () => {
  it('follows who a type is for, and a link between a member and a staff profile', () => {
    expect(typeApplies({ holders: 'members' }, { kind: 'member', linked: false })).toBe(true);
    expect(typeApplies({ holders: 'members' }, { kind: 'staff', linked: false })).toBe(false);
    expect(typeApplies({ holders: 'members' }, { kind: 'staff', linked: true })).toBe(true);
    expect(typeApplies({ holders: 'staff' }, { kind: 'member', linked: false })).toBe(false);
    expect(typeApplies({ holders: 'staff' }, { kind: 'member', linked: true })).toBe(true);
    expect(typeApplies({ holders: 'both' }, { kind: 'staff', linked: false })).toBe(true);
  });
});
