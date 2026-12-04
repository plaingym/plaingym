// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { asc, eq } from 'drizzle-orm';
import { auditEvents, gyms, households } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { operatorContracts } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { setLogSink } from '../../core/log.js';
import { createTenantResolver } from '../../core/tenancy.js';
import { createUploadPrefixCleaner } from '../../demo/storage.js';
import { FakeBackupObjectStore } from '../../infra/storage/index.js';
import { createDeleteSubcommand } from '../../cli/gyms-delete.js';
import { createGymDeleteService } from '../settings/gym-delete.js';
import { createOperatorGymDelete } from './delete.js';
import { createGymStatusService } from './status.js';
import { createTwoGyms, gymRows, operatorTestApi, type TestGym } from './fixture.test-helper.js';

const database = useTestDatabase(), factory = createFactories(database);
const clock = new TestClock('2026-12-01T12:00:00Z');
let a: TestGym, b: TestGym, store: FakeBackupObjectStore, removeUploads: ReturnType<typeof vi.fn<(gymId: string) => Promise<void>>>;
let restoreLog: () => void;

const keys = (gym: TestGym) => [`${gym.id}/photo.png`, `${gym.id}/waivers/signed.pdf`];
beforeEach(async () => {
  ({ a, b } = await createTwoGyms(database, clock));
  store = new FakeBackupObjectStore(clock);
  for (const key of [...keys(a), ...keys(b)]) await store.putObject(key, new Response(new Uint8Array([1, 2, 3])).body!);
  for (const gym of [a, b]) await factory('households', gym.id);
  // The runtime's S3 removal, on an in-memory bucket holding both gyms' uploads.
  const clean = createUploadPrefixCleaner(store);
  removeUploads = vi.fn((gymId: string) => clean(gymId));
  const previous = setLogSink(() => {});
  restoreLog = () => { setLogSink(previous); };
});
afterEach(() => { restoreLog(); vi.unstubAllEnvs(); });

const gymDelete = () => createGymDeleteService({ clock, scope: database.forGym, system: database.forSystem, removeUploads });
const api = () => operatorTestApi(database, { clock, gymDelete: gymDelete() });
const path = (gymId: string) => operatorContracts.deleteGym.path.replace('{gymId}', gymId);
const del = (gymId: string, body: unknown) => api().request(path(gymId),
  { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
/** Every row and upload of a gym this action may touch: `gymRows`, its households and its upload keys. */
async function everything(gym: TestGym) {
  return { ...await gymRows(database, gym.id),
    households: await database.forGym(gym.id, (tx) => tx.select().from(households).orderBy(asc(households.id))),
    uploads: (await store.listObjects(gym.id + '/')).map((object) => object.key).sort() };
}
async function reachable(gym: TestGym) {
  const resolver = new Hono<RequestEnvironment>();
  resolver.use('*', createTenantResolver({ mode: 'multi', system: database.forSystem }));
  resolver.get('/', (context) => context.text(context.get('context').gym.gymId));
  const response = await resolver.request(`https://${gym.hostname}/`);
  return response.status === 200 && await response.text() === gym.id;
}
const deletionAudits = (gymId: string) => database.forGym(gymId, (tx) => tx.select({ action: auditEvents.action,
  actorKind: auditEvents.actorKind, actorUserId: auditEvents.actorUserId }).from(auditEvents).where(eq(auditEvents.action, 'gym.deletion_started')));

describe('DELETE /api/operator/gyms/{gymId}', () => {
  it("deletes gym A's rows and every upload under its prefix, after marking it deleting as the operator, and leaves B as it was", async () => {
    const before = await everything(b);
    expect((await everything(a)).uploads).toEqual(keys(a).sort());
    removeUploads.mockImplementationOnce(async (gymId) => {
      expect(await database.forGym(a.id, (tx) => tx.select({ status: gyms.status }).from(gyms))).toEqual([{ status: 'deleting' }]);
      expect(await deletionAudits(a.id)).toEqual([{ action: 'gym.deletion_started', actorKind: 'operator', actorUserId: null }]);
      expect(await reachable(a)).toBe(false);
      await createUploadPrefixCleaner(store)(gymId);
    });
    const response = await del(a.id, { slug: a.slug });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { deleted: true } });
    expect(removeUploads).toHaveBeenCalledExactlyOnceWith(a.id);
    expect(await everything(a)).toEqual({ gym: [], hostnames: [], audits: [], households: [], uploads: [] });
    expect(await database.forSystem((tx) => tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, a.id)))).toEqual([]);
    expect(await everything(b)).toEqual(before);
    expect(await reachable(b)).toBe(true);
    // A deleted gym is gone: the same call again is 404.
    expect((await del(a.id, { slug: a.slug })).status).toBe(404);
  });

  it('leaves A deleting and unreachable when its upload removal fails, and the same call finishes it from the drain', async () => {
    const before = await everything(b);
    removeUploads.mockRejectedValueOnce(new Error('storage down'));
    const failed = await del(a.id, { slug: a.slug });
    expect(failed.status).toBe(500);
    const left = await everything(a);
    expect(left.gym).toMatchObject([{ status: 'deleting' }]);
    expect(left.households).toHaveLength(1);
    expect(left.uploads).toEqual(keys(a).sort());
    expect(await deletionAudits(a.id)).toEqual([{ action: 'gym.deletion_started', actorKind: 'operator', actorUserId: null }]);
    expect(await reachable(a)).toBe(false);
    expect(await everything(b)).toEqual(before);

    removeUploads.mockImplementationOnce(async (gymId) => {
      // The retry neither marks the gym again nor audits a second start.
      expect((await everything(a)).gym).toEqual(left.gym);
      expect(await deletionAudits(a.id)).toHaveLength(1);
      await createUploadPrefixCleaner(store)(gymId);
    });
    const retried = await del(a.id, { slug: a.slug });
    expect(retried.status).toBe(200);
    expect(await everything(a)).toEqual({ gym: [], hostnames: [], audits: [], households: [], uploads: [] });
    expect(await everything(b)).toEqual(before);
  });

  it("answers 409 for a slug that isn't the gym's, and 404 for no such gym, changing nothing", async () => {
    const beforeA = await everything(a), beforeB = await everything(b);
    for (const slug of [b.slug, `${a.slug}-x`, a.slug.toUpperCase()]) {
      const response = await del(a.id, { slug });
      // An uppercase slug isn't a slug at all.
      expect(response.status, slug).toBe(slug === a.slug.toUpperCase() ? 400 : 409);
      expect(await response.json()).toMatchObject({ error: { code: slug === a.slug.toUpperCase() ? 'invalid_request' : 'conflict' } });
    }
    expect((await del('00000000-0000-7000-8000-00000000dead', { slug: a.slug })).status).toBe(404);
    expect((await del(a.id, {})).status).toBe(400);
    expect(removeUploads).not.toHaveBeenCalled();
    expect(await everything(a)).toEqual(beforeA);
    expect(await everything(b)).toEqual(beforeB);
  });

  it('deletes a suspended gym', async () => {
    await database.forSystem((tx) => tx.update(gyms).set({ status: 'suspended' }).where(eq(gyms.id, a.id)));
    expect((await del(a.id, { slug: a.slug })).status).toBe(200);
    expect(await everything(a)).toEqual({ gym: [], hostnames: [], audits: [], households: [], uploads: [] });
    expect((await everything(b)).gym).toMatchObject([{ status: 'active' }]);
  });
});

describe('overlapping deletions of one gym', () => {
  function latch() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
  }
  /** The delete service, holding the first calls until `count` of them have arrived: each has read the gym by then. */
  function meeting(count: number) {
    const service = gymDelete(), all = latch();
    let arrived = 0;
    return { remove: async (...args: Parameters<typeof service.remove>) => {
      if (++arrived === count) all.resolve();
      await all.promise;
      return service.remove(...args);
    } };
  }
  const send = (target: ReturnType<typeof api>) => target.request(path(a.id),
    { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug: a.slug }) });
  const deleted = { gym: [], hostnames: [], audits: [], households: [], uploads: [] };

  /**
   * Two calls that both read the gym before either goes on. Whichever reaches the upload removal first waits there until
   * the other has answered, so it finds the gym's rows already gone; `afterwards` is what it then does.
   */
  async function race(afterwards: (gymId: string) => Promise<void>) {
    const released = latch(), clean = createUploadPrefixCleaner(store);
    const marks: Array<{ gym: Array<{ status: string }>; audits: number }> = [];
    const note = async () => { marks.push({ gym: await database.forGym(a.id, (tx) => tx.select({ status: gyms.status }).from(gyms)),
      audits: (await deletionAudits(a.id)).length }); };
    removeUploads.mockImplementationOnce(async (gymId) => { await note(); await released.promise; await afterwards(gymId); });
    removeUploads.mockImplementationOnce(async (gymId) => { await note(); await clean(gymId); });
    const target = operatorTestApi(database, { clock, gymDelete: meeting(2) });
    const calls = [send(target), send(target)];
    let first: Response;
    try {
      first = await Promise.race(calls);
      expect(await database.forSystem((tx) => tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, a.id)))).toEqual([]);
    } finally { released.resolve(); }
    const responses = await Promise.all(calls);
    expect(first.status).toBe(200);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    // Both calls reached the upload removal under one mark, audited once.
    expect(marks).toEqual([{ gym: [{ status: 'deleting' }], audits: 1 }, { gym: [{ status: 'deleting' }], audits: 1 }]);
  }

  it('deletes an active gym once for two calls at once, both answering success, and leaves B as it was', async () => {
    const before = await everything(b);
    await race((gymId) => createUploadPrefixCleaner(store)(gymId));
    expect(await everything(a)).toEqual(deleted);
    expect(await everything(b)).toEqual(before);
  });

  it('finishes a deleting gym once for two calls at once, even if one then fails after the gym is gone', async () => {
    removeUploads.mockRejectedValueOnce(new Error('storage down'));
    expect((await del(a.id, { slug: a.slug })).status).toBe(500);
    const before = await everything(b);
    await race(async () => { throw new Error('storage down'); });
    expect(await everything(a)).toEqual(deleted);
    expect(await everything(b)).toEqual(before);
  });

  it('answers success to a call that read the gym before another call deleted it', async () => {
    const before = await everything(b), service = gymDelete(), arrived = latch(), released = latch();
    const late = operatorTestApi(database, { clock, gymDelete: { remove: async (...args: Parameters<typeof service.remove>) => {
      arrived.resolve(); await released.promise; return service.remove(...args);
    } } });
    const waiting = send(late);
    try {
      await arrived.promise;
      expect((await del(a.id, { slug: a.slug })).status).toBe(200);
    } finally { released.resolve(); }
    expect((await waiting).status).toBe(200);
    expect(await everything(a)).toEqual(deleted);
    expect(await everything(b)).toEqual(before);
  });

  it('still answers 409 when something other than a deletion changed the gym after the call read it', async () => {
    const service = gymDelete(), beforeB = await everything(b);
    const changed = operatorTestApi(database, { clock, gymDelete: { remove: async (...args: Parameters<typeof service.remove>) => {
      await createGymStatusService({ scope: database.forGym, clock })(a.id, 'suspend');
      return service.remove(...args);
    } } });
    const response = await send(changed);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'conflict', details: { reason: ['revision_conflict'] } } });
    expect((await everything(a)).gym).toMatchObject([{ status: 'suspended' }]);
    expect(await deletionAudits(a.id)).toEqual([]);
    expect(removeUploads).not.toHaveBeenCalled();
    expect(await everything(b)).toEqual(beforeB);
  });
});

describe('gym-app gyms delete', () => {
  const run = async (args: string[], mode: 'single' | 'multi' = 'multi') => {
    const stdout = vi.fn(), stderr = vi.fn();
    const command = createDeleteSubcommand({ mode, remove: createOperatorGymDelete({ system: database.forSystem, gymDelete: gymDelete() }) });
    return { code: await command.run(args, { stdout, stderr }), stdout, stderr };
  };

  it('gives the API call the same result: A deleted with its uploads, as the operator, B as it was; a failure is retried', async () => {
    const before = await everything(b);
    removeUploads.mockRejectedValueOnce(new Error('storage down'));
    const failed = await run([a.id, a.slug]);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('run the same command again'));
    expect((await everything(a)).gym).toMatchObject([{ status: 'deleting' }]);
    expect(await deletionAudits(a.id)).toEqual([{ action: 'gym.deletion_started', actorKind: 'operator', actorUserId: null }]);
    const retried = await run([a.id, a.slug]);
    expect(retried.code).toBe(0);
    expect(retried.stdout).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ deleted: true }));
    expect(await everything(a)).toEqual({ gym: [], hostnames: [], audits: [], households: [], uploads: [] });
    expect(await everything(b)).toEqual(before);
  });

  it('refuses a wrong slug, a malformed ID, the wrong arguments and a single-gym install, changing nothing', async () => {
    const beforeA = await everything(a), beforeB = await everything(b);
    const wrong = await run([a.id, b.slug]);
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toHaveBeenCalledExactlyOnceWith("The slug doesn't match the gym's slug");
    expect((await run(['not-a-gym', a.slug])).stderr).toHaveBeenCalledExactlyOnceWith('Invalid gym ID');
    expect((await run(['00000000-0000-7000-8000-00000000dead', a.slug])).stderr).toHaveBeenCalledExactlyOnceWith('Gym not found');
    for (const args of [[a.id], [a.id, a.slug, 'extra']]) {
      const usage = await run(args);
      expect(usage.code).toBe(2);
      expect(usage.stderr).toHaveBeenCalledExactlyOnceWith('Usage: gyms delete <gym-id> <slug>');
    }
    // The install's own deletion names a setting it can't read instead of suggesting a retry.
    vi.stubEnv('APP_ENCRYPTION_KEY', '');
    const stderr = vi.fn();
    expect(await createDeleteSubcommand({ mode: 'multi' }).run([a.id, a.slug], { stdout: vi.fn(), stderr })).toBe(1);
    expect(stderr).toHaveBeenCalledExactlyOnceWith("Check the install's settings: APP_ENCRYPTION_KEY must be 64 hex characters");
    vi.stubEnv('TENANCY', 'Multi');
    const tenancy = vi.fn();
    expect(await createDeleteSubcommand().run([a.id, a.slug], { stdout: vi.fn(), stderr: tenancy })).toBe(1);
    expect(tenancy).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^Check the install's settings: TENANCY must be single or multi/));
    const single = await run([a.id, a.slug], 'single');
    expect(single.code).toBe(1);
    expect(single.stderr).toHaveBeenCalledExactlyOnceWith('Gym deletion requires TENANCY=multi');
    expect(removeUploads).not.toHaveBeenCalled();
    expect(await everything(a)).toEqual(beforeA);
    expect(await everything(b)).toEqual(beforeB);
  });
});
