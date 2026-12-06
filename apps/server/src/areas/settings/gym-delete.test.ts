// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { auditEvents, gymMarkers, gyms, RevisionConflictError, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, errorResponse } from '@plaingym/shared';
import { createServerRegistry } from '../../core/registry.js';
import type { RequestEnvironment } from '../../core/context.js';
import { TestClock } from '../../core/clock.js';
import { routes } from './gym-delete.routes.js';
import { createGymDeleteService } from './gym-delete.js';
import { createGymJobPolicy } from '../../core/tenancy-jobs.js';
import { createTenantResolver } from '../../core/tenancy.js';
import { PostgresJobs } from '../../infra/jobs/postgres.js';
import { FakeUploads } from '../../infra/storage/index.js';

const database = useTestDatabase(), factory = createFactories(database);
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const gymId = '00000000-0000-7000-8000-000000000001';
// Only demo mode configures deletion; every other install keeps the route closed.
it('fails closed for an owner until demo mode configures gym deletion', async () => {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => {
    c.set('context', { gym: { gymId, timezone: 'UTC', enabledModules: new Set() }, clock: new TestClock('2026-10-22T12:00:00Z'),
      principal: { kind: 'staff', gymId, userId: '00000000-0000-7000-8000-000000000002', roles: ['owner'] }, requestId: 'test' });
    await next();
  });
  app.onError((error, c) => c.json(errorResponse(error, 'test'), error instanceof AppError ? error.status : 500));
  createServerRegistry({ routes }).mount(app, () => async (_c, next) => { await next(); }, () => new Set());
  const response = await app.request('/api/settings/gym', { method: 'DELETE', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ revision: 1, confirmation: 'DELETE' }) });
  expect(response.status).toBe(404);
});

it('waits for a running gym job to store its upload before removing the prefix and gym', async () => {
  const gym = await factory('gyms', uuidv7());
  const clock = new TestClock('2026-01-01T00:00:00Z'), uploads = new FakeUploads(gym.id, clock);
  const started = latch(), store = latch(), draining = latch();
  const queue = new PostgresJobs({ database, clock, eligibleGym: createGymJobPolicy({ system: database.forSystem }) });
  queue.handle('deletion.upload', async () => {
    started.resolve(); await store.promise;
    await uploads.put(`${gym.id}/late.pdf`, new Uint8Array([1, 2, 3]), 'application/pdf');
  });
  await queue.enqueue('deletion.upload', {}, { gymId: gym.id, timezone: 'UTC' });
  const running = queue.runNext(); await started.promise;
  let scopes = 0;
  const scope: typeof database.forGym = async (gymId, fn) => {
    const result = await database.forGym(gymId, fn);
    if (++scopes === 2) draining.resolve();
    return result;
  };
  const removeUploads = vi.fn(async () => {
    const objects = await uploads.list();
    expect(objects.map(object => object.key)).toEqual([`${gym.id}/late.pdf`]);
    for (const object of objects) await uploads.markDeleted(object.key);
    await uploads.sweep({ before: clock.now() });
  });
  const deletion = createGymDeleteService({ clock, scope, system: database.forSystem, removeUploads });
  const deleting = deletion.remove(gym.id, gym.revision);
  try {
    await draining.promise;
    expect(removeUploads).not.toHaveBeenCalled();
    expect((await database.forGym(gym.id, tx => tx.select().from(gyms)))[0]!.status).toBe('deleting');
  } finally { store.resolve(); await running; await deleting; }
  expect(removeUploads).toHaveBeenCalledOnce();
  expect(await uploads.list()).toEqual([]);
  expect(await database.forGym(gym.id, tx => tx.select().from(gyms))).toEqual([]);
});

it('marks a gym deleting before its uploads go: unreachable at its hostname and claiming no job; a failure leaves it deleting', async () => {
  const gym = await factory('gyms', uuidv7()), other = await factory('gyms', uuidv7());
  for (const [id, hostname] of [[gym.id, 'deleting.example.test'], [other.id, 'staying.example.test']] as const)
    await factory('gymDomains', id, { hostname, kind: 'default', verifiedAt: new Date() });
  const clock = new TestClock('2026-01-01T00:00:00Z'), handler = vi.fn(async () => {});
  const queue = new PostgresJobs({ database, clock, eligibleGym: createGymJobPolicy({ system: database.forSystem }) });
  queue.handle('deletion.waiting', handler);
  await queue.enqueue('deletion.waiting', {}, { gymId: gym.id, timezone: 'UTC', maxAttempts: 1, idempotencyKey: 'waiting' });
  const resolver = new Hono<RequestEnvironment>();
  resolver.use('*', createTenantResolver({ mode: 'multi', system: database.forSystem }));
  resolver.get('/', (c) => c.text(c.get('context').gym.gymId));
  const removeUploads = vi.fn(async () => {
    expect((await database.forGym(gym.id, tx => tx.select().from(gyms)))[0]).toMatchObject({ status: 'deleting', revision: gym.revision + 1 });
    expect((await resolver.request('https://deleting.example.test/')).status).toBe(404);
    expect(await (await resolver.request('https://staying.example.test/')).text()).toBe(other.id);
    await queue.runNext();
    expect(handler).not.toHaveBeenCalled();
    expect(await queue.unfinishedJobs('deletion.waiting', ['waiting'], { gymId: gym.id })).toEqual(['waiting']);
    throw new Error('storage down');
  });
  const deletion = createGymDeleteService({ clock, scope: database.forGym, system: database.forSystem, removeUploads });
  await expect(deletion.remove(gym.id, gym.revision)).rejects.toThrow('storage down');
  expect(removeUploads).toHaveBeenCalledOnce();
  expect((await database.forGym(gym.id, tx => tx.select().from(gyms)))[0]).toMatchObject({ status: 'deleting' });
  expect((await database.forGym(gym.id, tx => tx.select({ action: auditEvents.action, actorKind: auditEvents.actorKind }).from(auditEvents))))
    .toEqual([{ action: 'gym.deletion_started', actorKind: 'system' }]);
  expect((await database.forGym(other.id, tx => tx.select().from(gyms)))[0]).toMatchObject({ status: 'active', revision: other.revision });
});

it('audits the operator as the actor, and a retry takes a deleting gym on from the drain without marking it again', async () => {
  const gym = await factory('gyms', uuidv7()), clock = new TestClock('2026-01-01T00:00:00Z');
  const removeUploads = vi.fn<(gymId: string) => Promise<void>>().mockRejectedValueOnce(new Error('storage down'));
  const deletion = createGymDeleteService({ clock, scope: database.forGym, system: database.forSystem, removeUploads });
  const audits = () => database.forGym(gym.id, tx => tx.select({ actorKind: auditEvents.actorKind, actorUserId: auditEvents.actorUserId })
    .from(auditEvents).where(eq(auditEvents.action, 'gym.deletion_started')));
  await expect(deletion.remove(gym.id, gym.revision, undefined, { actor: 'operator', retry: true })).rejects.toThrow('storage down');
  const [deleting] = await database.forGym(gym.id, tx => tx.select().from(gyms));
  expect(deleting).toMatchObject({ status: 'deleting', revision: gym.revision + 1 });
  expect(await audits()).toEqual([{ actorKind: 'operator', actorUserId: null }]);
  // The start is also the gym's marker, which the operator's resume reads (`operator/status.ts`).
  const started = () => database.forGym(gym.id, tx => tx.select({ key: gymMarkers.key, subjectId: gymMarkers.subjectId, setAt: gymMarkers.setAt })
    .from(gymMarkers));
  expect(await started()).toEqual([{ key: 'gym.deletion_started', subjectId: gym.id, setAt: clock.now() }]);
  // Without a retry, the staff and demo deletes keep their revision check: the revision they read before the mark is stale.
  await expect(deletion.remove(gym.id, gym.revision)).rejects.toBeInstanceOf(RevisionConflictError);
  await expect(deletion.remove(gym.id, gym.revision, undefined, { actor: 'operator', retry: true })).rejects.toBeInstanceOf(RevisionConflictError);
  expect(removeUploads).toHaveBeenCalledOnce();
  removeUploads.mockImplementationOnce(async () => {
    expect((await database.forGym(gym.id, tx => tx.select().from(gyms)))[0]).toEqual(deleting);
    expect(await audits()).toHaveLength(1);
    expect(await started()).toHaveLength(1);
  });
  expect(await deletion.remove(gym.id, deleting!.revision, undefined, { actor: 'operator', retry: true })).toBe('removed');
  expect(removeUploads).toHaveBeenCalledTimes(2);
  expect(await database.forGym(gym.id, tx => tx.select().from(gyms))).toEqual([]);
});
