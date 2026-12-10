// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, credentialTypeClassTags, credentialTypes } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { canStaff, staffRoles } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { credentialApp, credentialGyms, send, type CredentialGyms } from './fixture.test-helper.js';

const db = useTestDatabase();
let gyms: CredentialGyms;
beforeAll(async () => { gyms = await credentialGyms(db); });
const owner = () => credentialApp(db, gyms, 'owner');
const membership = { name: 'Governing body membership', holders: 'members', hasNumber: true, expires: true, validityMonths: 12, restricted: false };
const check = { name: 'Background check', holders: 'staff', hasNumber: false, expires: true, validityMonths: 36, restricted: true };
async function created(body: Record<string, unknown>, app = owner()) {
  const response = await send(app, 'POST', '/api/credentials/types', body);
  expect(response.status).toBe(200);
  return c.credentialTypeResponseSchema.parse(await response.json()).data;
}
const audits = (gymId: string, targetId: string) => db.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, targetId)));

describe('credential types against PostgreSQL and forced RLS', () => {
  it('lets owners and admins set types up, and every role read the list', async () => {
    const type = await created({ ...membership, name: 'Role probe' });
    const probes = [['GET', '/api/credentials/types', undefined, 'credentials.read'], ['GET', '/api/credentials/settings', undefined, 'settings.manage'],
      ['POST', '/api/credentials/types', { ...membership, name: 'Probe type' }, 'settings.manage'],
      ['PATCH', `/api/credentials/types/${type.id}`, { revision: 99, name: 'Renamed' }, 'settings.manage'],
      ['POST', `/api/credentials/types/${type.id}/archive`, { revision: 99 }, 'settings.manage'],
      ['POST', `/api/credentials/types/${type.id}/restore`, { revision: 99 }, 'settings.manage'],
      ['DELETE', `/api/credentials/types/${type.id}`, { revision: 99 }, 'settings.manage']] as const;
    for (const role of staffRoles) for (const [method, path, body, capability] of probes) {
      const response = await send(credentialApp(db, gyms, role), method, path, body);
      if (!canStaff([role], capability)) expect(response.status, `${role} ${method} ${path}`).toBe(403);
      else expect([200, 409], `${role} ${method} ${path}`).toContain(response.status);
    }
    await db.forGym(gyms.a.gymId, tx => tx.delete(credentialTypes).where(eq(credentialTypes.name, 'Probe type')));
  });
  it('creates, renames, archives, restores and deletes a type, each audited with its revision', async () => {
    const app = owner(), type = await created({ ...membership, name: 'Lifecycle' }, app);
    expect(type).toMatchObject({ name: 'Lifecycle', holders: 'members', hasNumber: true, expires: true, validityMonths: 12, restricted: false,
      allowsProof: false, allowsSelfSubmission: false, proofRetention: 'keep', reminderDays: [], remindOnDay: false, warn: false,
      requiredToCheckIn: false, checkInGraceDays: 14, checkInRequiredSince: null, requiredForPromotion: false, requiredToCoach: 'off',
      classTagIds: [], archivedAt: null, revision: 1, inUse: false });
    const renamed = c.credentialTypeResponseSchema.parse(await (await send(app, 'PATCH', `/api/credentials/types/${type.id}`,
      { revision: 1, name: ' Lifecycle renamed ', expires: false })).json()).data;
    expect(renamed).toMatchObject({ name: 'Lifecycle renamed', expires: false, validityMonths: null, revision: 2 });
    expect((await send(app, 'PATCH', `/api/credentials/types/${type.id}`, { revision: 1, name: 'Stale' })).status).toBe(409);
    const archived = c.credentialTypeResponseSchema.parse(await (await send(app, 'POST', `/api/credentials/types/${type.id}/archive`, { revision: 2 })).json()).data;
    expect(archived.archivedAt).toBe(gyms.clock.now().toISOString());
    const listed = async (query = '') => c.credentialTypeListResponseSchema.parse(await (await send(app, 'GET', `/api/credentials/types${query}`)).json()).data;
    expect((await listed()).map(item => item.id)).not.toContain(type.id);
    expect((await listed('?includeArchived=true')).map(item => item.id)).toContain(type.id);
    const restored = c.credentialTypeResponseSchema.parse(await (await send(app, 'POST', `/api/credentials/types/${type.id}/restore`, { revision: 3 })).json()).data;
    expect(restored).toMatchObject({ archivedAt: null, revision: 4 });
    expect((await send(app, 'DELETE', `/api/credentials/types/${type.id}`, { revision: 4 })).status).toBe(200);
    expect(await db.forGym(gyms.a.gymId, tx => tx.select().from(credentialTypes).where(eq(credentialTypes.id, type.id)))).toEqual([]);
    expect((await audits(gyms.a.gymId, type.id)).map(event => [event.action, event.actorUserId, (event.after as { revision?: number } | null)?.revision ?? null]))
      .toEqual([['credential.type.created', gyms.a.users.owner, 1], ['credential.type.updated', gyms.a.users.owner, 2],
        ['credential.type.archived', gyms.a.users.owner, 3], ['credential.type.restored', gyms.a.users.owner, 4],
        ['credential.type.deleted', gyms.a.users.owner, null]]);
  });
  it('archives a type in use instead of deleting it, and keeps names unique among active types', async () => {
    const app = owner(), type = await created({ ...membership, name: 'In use' }, app);
    await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: type.id, expiresOn: '2027-01-01' });
    const refused = await send(app, 'DELETE', `/api/credentials/types/${type.id}`, { revision: 1 });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { details: { reason: ['in_use'] } } });
    expect((c.credentialTypeListResponseSchema.parse(await (await send(app, 'GET', '/api/credentials/types')).json()).data
      .find(item => item.id === type.id))?.inUse).toBe(true);
    const duplicate = await send(app, 'POST', '/api/credentials/types', { ...membership, name: 'In use' });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ error: { details: { reason: ['name_taken'] } } });
    await send(app, 'POST', `/api/credentials/types/${type.id}/archive`, { revision: 1 });
    const again = await created({ ...membership, name: 'In use' }, app);
    const restore = await send(app, 'POST', `/api/credentials/types/${type.id}/restore`, { revision: 2 });
    expect(restore.status).toBe(409);
    expect(await restore.json()).toMatchObject({ error: { details: { reason: ['name_taken'] } } });
    expect(again.id).not.toBe(type.id);
  });
  it('fixes restricted at creation: no number then or later, and only owners and admins see the type', async () => {
    const app = owner(), type = await created({ ...check, name: 'Restricted check' }, app);
    expect(type.restricted).toBe(true);
    expect((await send(app, 'POST', '/api/credentials/types', { ...check, name: 'Numbered check', hasNumber: true })).status).toBe(400);
    expect((await send(app, 'PATCH', `/api/credentials/types/${type.id}`, { revision: 1, hasNumber: true })).status).toBe(400);
    expect((await send(app, 'PATCH', `/api/credentials/types/${type.id}`, { revision: 1, restricted: false })).status).toBe(400);
    await expect(db.forGym(gyms.a.gymId, tx => tx.update(credentialTypes).set({ hasNumber: true }).where(eq(credentialTypes.id, type.id))))
      .rejects.toMatchObject({ cause: { code: '23514' } });
    for (const role of staffRoles) {
      const listed = c.credentialTypeListResponseSchema.parse(await (await send(credentialApp(db, gyms, role), 'GET', '/api/credentials/types')).json()).data;
      expect(listed.some(item => item.id === type.id), role).toBe(canStaff([role], 'credentials.restricted'));
    }
  });
  it('returns class tags in the type read and drops a tag\'s link when the tag goes', async () => {
    const type = await created({ ...membership, name: 'Coaching tag type', holders: 'both' });
    const tag = await gyms.factory('classTags', gyms.a.gymId);
    await gyms.factory('credentialTypeClassTags', gyms.a.gymId, { typeId: type.id, tagId: tag.id });
    const read = async () => c.credentialTypeListResponseSchema.parse(await (await send(owner(), 'GET', '/api/credentials/types')).json()).data
      .find(item => item.id === type.id)!;
    expect((await read()).classTagIds).toEqual([tag.id]);
    await gyms.factory('credentialTypeClassTags', gyms.b.gymId);
    expect(await db.forGym(gyms.a.gymId, tx => tx.select().from(credentialTypeClassTags))).toHaveLength(1);
  });
  it('reads every option off until the gym saves one', async () => {
    const response = await send(owner(), 'GET', '/api/credentials/settings');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(c.credentialSettingsResponseSchema.parse(await response.json()).data).toEqual({ dashboardTile: false, staffDigest: false, revision: 0 });
    await gyms.factory('credentialSettings', gyms.b.gymId, { dashboardTile: true });
    expect(c.credentialSettingsResponseSchema.parse(await (await send(owner(), 'GET', '/api/credentials/settings')).json()).data.dashboardTile).toBe(false);
  });
  it('never reads or changes another gym\'s types', async () => {
    const foreign = await created({ ...membership, name: 'Other gym type' }, credentialApp(db, gyms, 'owner', gyms.b));
    const app = owner();
    expect(c.credentialTypeListResponseSchema.parse(await (await send(app, 'GET', '/api/credentials/types?includeArchived=true')).json()).data
      .map(item => item.id)).not.toContain(foreign.id);
    for (const [method, path, body] of [['PATCH', `/api/credentials/types/${foreign.id}`, { revision: 1, name: 'Taken over' }],
      ['POST', `/api/credentials/types/${foreign.id}/archive`, { revision: 1 }], ['POST', `/api/credentials/types/${foreign.id}/restore`, { revision: 1 }],
      ['DELETE', `/api/credentials/types/${foreign.id}`, { revision: 1 }]] as const)
      expect((await send(app, method, path, body)).status, `${method} ${path}`).toBe(404);
    expect((await db.forGym(gyms.b.gymId, tx => tx.select().from(credentialTypes).where(eq(credentialTypes.id, foreign.id))))[0])
      .toMatchObject({ name: 'Other gym type', revision: 1, archivedAt: null });
  });
});
