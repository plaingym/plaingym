// SPDX-License-Identifier: AGPL-3.0-only
import { OpenAPIHono } from '@hono/zod-openapi';
import { beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditEvents, credentialTypes } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { canStaff, staffRoles, type StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { errorHandler, respondError } from '../../core/errors.js';
import { createServerRegistry } from '../../core/registry.js';
import { authorize } from '../staff/auth.permissions.js';
import { credentialGyms, send, timezone, type CredentialGyms } from './fixture.test-helper.js';
import { createCredentialRequirementsRoutes } from './requirements.routes.js';
import { createCredentialRequirementsService } from './requirements.js';

const db = useTestDatabase();
let gyms: CredentialGyms;
// Today is 2026-03-09 in New York (15:00 UTC is 11:00 there).
beforeAll(async () => { gyms = await credentialGyms(db); });

function app(role: StaffRole = 'owner', gym = gyms.a) {
  const server = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
  server.use('*', async (ctx, next) => {
    ctx.set('context', { principal: { kind: 'staff', userId: gym.users[role], gymId: gym.gymId, roles: [role] },
      gym: { gymId: gym.gymId, timezone, enabledModules: new Set() }, requestId: 'credential-requirements-test', clock: gyms.clock });
    await next();
  });
  server.onError(errorHandler);
  createServerRegistry({ routes: createCredentialRequirementsRoutes(createCredentialRequirementsService({ scope: db.forGym, clock: gyms.clock })) })
    .mount(server, authorize, new Set());
  return server;
}
const type = (values: Record<string, unknown>, gymId = gyms.a.gymId) => gyms.factory('credentialTypes', gymId, { expires: true, ...values });
const tag = (gymId = gyms.a.gymId) => gyms.factory('classTags', gymId, {});
const profile = (gymId = gyms.a.gymId) => gyms.factory('staffProfiles', gymId, { displayName: 'Coach Sam' });
const set = (typeId: string, body: unknown, role: StaffRole = 'owner', gym = gyms.a) =>
  send(app(role, gym), 'PUT', `/api/credentials/types/${typeId}/requirements`, body);
const archive = (id: string) => db.forGym(gyms.a.gymId, tx => tx.update(credentialTypes).set({ archivedAt: new Date('2026-03-01Z') }).where(eq(credentialTypes.id, id)));
async function session(values: Record<string, unknown>, tagIds: string[] = [], gymId = gyms.a.gymId) {
  const row = await gyms.factory('classSessions', gymId, { startsAt: new Date('2026-03-10T23:00:00Z'), endsAt: new Date('2026-03-11T00:00:00Z'), ...values });
  for (const tagId of tagIds) await gyms.factory('classSessionTags', gymId, { sessionId: row.id, tagId });
  return row;
}
async function lapses(sessionIds: string[], role: StaffRole = 'owner') {
  const response = await send(app(role), 'POST', '/api/credentials/coach-lapses', { sessionIds });
  expect(response.status, role).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return c.coachLapsesResponseSchema.parse(await response.json()).data.lapses;
}

describe('credential requirements against PostgreSQL and forced RLS', () => {
  it('lets owners and admins set a type\'s requirements, audited, with the class tags replaced', async () => {
    const both = await type({ name: 'Requirement probe', holders: 'both' });
    const [first, second] = await Promise.all([tag(), tag()]);
    for (const role of staffRoles) expect((await set(both.id, { revision: 99, requiredForPromotion: true, requiredToCoach: 'off' }, role)).status, role)
      .toBe(canStaff([role], 'settings.manage') ? 409 : 403);
    const response = await set(both.id, { revision: 1, requiredForPromotion: true, requiredToCoach: 'tags', classTagIds: [second!.id, first!.id] }, 'admin');
    expect(response.status).toBe(200);
    expect(c.credentialTypeResponseSchema.parse(await response.json()).data).toMatchObject({ requiredForPromotion: true, requiredToCoach: 'tags',
      classTagIds: [first!.id, second!.id].sort(), revision: 2 });
    const changed = c.credentialTypeResponseSchema.parse(await (await set(both.id, { revision: 2, requiredForPromotion: false, requiredToCoach: 'all' })).json()).data;
    expect(changed).toMatchObject({ requiredForPromotion: false, requiredToCoach: 'all', classTagIds: [], revision: 3 });
    const audits = await db.forGym(gyms.a.gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, both.id),
      eq(auditEvents.action, 'credential.type.updated'))));
    expect(audits.map(event => [(event.before as { classTagIds: string[] }).classTagIds, event.after])).toEqual([
      [[], expect.objectContaining({ requiredForPromotion: true, requiredToCoach: 'tags', classTagIds: [first!.id, second!.id].sort() })],
      [[first!.id, second!.id].sort(), expect.objectContaining({ requiredForPromotion: false, requiredToCoach: 'all', classTagIds: [] })]]);
    await archive(both.id);
  });

  it('refuses a requirement the type\'s holders can\'t meet, a missing or another gym\'s tag, and tags without the tags option', async () => {
    const members = await type({ name: 'Members probe', holders: 'members' }), staff = await type({ name: 'Staff probe', holders: 'staff' });
    expect((await set(members.id, { revision: 1, requiredForPromotion: false, requiredToCoach: 'all' })).status).toBe(400);
    expect((await set(staff.id, { revision: 1, requiredForPromotion: true, requiredToCoach: 'off' })).status).toBe(400);
    expect((await set(staff.id, { revision: 1, requiredForPromotion: false, requiredToCoach: 'tags', classTagIds: [] })).status).toBe(400);
    const own = await tag();
    expect((await set(staff.id, { revision: 1, requiredForPromotion: false, requiredToCoach: 'all', classTagIds: [own!.id] })).status).toBe(400);
    const foreign = await tag(gyms.b.gymId);
    expect((await set(staff.id, { revision: 1, requiredForPromotion: false, requiredToCoach: 'tags', classTagIds: [foreign!.id] })).status).toBe(404);
    // Another gym's tag is not found whatever else the request gets wrong.
    expect((await set(members.id, { revision: 1, requiredForPromotion: false, requiredToCoach: 'off', classTagIds: [foreign!.id] })).status).toBe(404);
    expect((await set(staff.id, { revision: 1, requiredForPromotion: false, requiredToCoach: 'tags', classTagIds: [own!.id] })).status).toBe(200);
    // Another gym's type is not found, and so is a restricted type for anyone who may not read it.
    const other = await type({ name: 'Other gym', holders: 'staff' }, gyms.b.gymId);
    expect((await set(other.id, { revision: 1, requiredForPromotion: false, requiredToCoach: 'all' })).status).toBe(404);
    for (const id of [members.id, staff.id]) await archive(id);
  });

  it('lists the classes whose coach lapsed after assignment, on each class\'s own day, never removing the coach', async () => {
    const certificate = await type({ name: 'Coaching certificate', holders: 'staff', requiredToCoach: 'tags' });
    const kids = await tag();
    await gyms.factory('credentialTypeClassTags', gyms.a.gymId, { typeId: certificate.id, tagId: kids!.id });
    const [held, lapsing, lacking, lapsed] = await Promise.all([profile(), profile(), profile(), profile()]);
    // Expired on 2026-03-05, before today (the 9th): a class held on the 3rd keeps the standing it had then.
    await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: certificate.id, staffProfileId: lapsed.id, expiresOn: '2026-03-05' });
    const past = await session({ coachId: lapsed.id, startsAt: new Date('2026-03-03T23:00:00Z'), endsAt: new Date('2026-03-04T00:00:00Z') }, [kids!.id]);
    await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: certificate.id, staffProfileId: held.id, expiresOn: null });
    // Held through 2026-03-12 in New York: a class on the 12th is covered, one on the 13th isn't.
    await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: certificate.id, staffProfileId: lapsing.id, expiresOn: '2026-03-12' });
    const fine = await session({ coachId: held.id }, [kids!.id]);
    const onTheDay = await session({ coachId: lapsing.id, startsAt: new Date('2026-03-13T03:59:00Z'), endsAt: new Date('2026-03-13T04:59:00Z') }, [kids!.id]);
    const after = await session({ coachId: lapsing.id, startsAt: new Date('2026-03-13T04:00:00Z'), endsAt: new Date('2026-03-13T05:00:00Z') }, [kids!.id]);
    const lacked = await session({ coachId: lacking.id }, [kids!.id]);
    const untagged = await session({ coachId: lacking.id });
    const cancelled = await session({ coachId: lacking.id, status: 'cancelled' }, [kids!.id]);
    const uncoached = await session({ coachId: null }, [kids!.id]);
    const ids = [fine.id, onTheDay.id, after.id, lacked.id, untagged.id, cancelled.id, uncoached.id, past.id];
    expect(await lapses(ids)).toEqual([
      { sessionId: after.id, coachId: lapsing.id, unnamed: false, types: [{ typeId: certificate.id, typeName: 'Coaching certificate', state: 'expired' }] },
      { sessionId: lacked.id, coachId: lacking.id, unnamed: false, types: [{ typeId: certificate.id, typeName: 'Coaching certificate', state: 'missing' }] },
    ]);
    await archive(certificate.id);
    expect(await lapses(ids)).toEqual([]);
  });

  it('names a restricted type\'s lapse only to owners and admins; every role reads; another gym\'s session is not found', async () => {
    const check = await type({ name: 'Background check', holders: 'staff', restricted: true, requiredToCoach: 'all' });
    const coach = await profile();
    const row = await session({ coachId: coach.id });
    for (const role of staffRoles) {
      const [lapse] = await lapses([row.id], role);
      expect(lapse, role).toEqual(canStaff([role], 'credentials.restricted')
        ? { sessionId: row.id, coachId: coach.id, unnamed: false, types: [{ typeId: check.id, typeName: 'Background check', state: 'missing' }] }
        : { sessionId: row.id, coachId: coach.id, unnamed: true, types: [] });
    }
    const response = await send(app('front_desk'), 'POST', '/api/credentials/coach-lapses', { sessionIds: [row.id] });
    expect(await response.text()).not.toContain('Background check');
    const foreign = await session({ coachId: (await profile(gyms.b.gymId)).id }, [], gyms.b.gymId);
    expect((await send(app(), 'POST', '/api/credentials/coach-lapses', { sessionIds: [row.id, foreign.id] })).status).toBe(404);
    await archive(check.id);
  });
});
