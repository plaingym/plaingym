// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { gyms, gymDomains, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createTenantResolver, defaultHostname, gymForHostname, listGyms, normalizeHostname, reportHostnameSnapshot, singleGymId,
  tenancyMode } from './tenancy.js';
import type { RequestEnvironment } from './context.js';
const database = useTestDatabase(), factory = createFactories(database);
const gymA = uuidv7(), gymB = uuidv7();
/** Only a verified hostname resolves, so every hostname here is verified unless a test says otherwise. */
const verifiedAt = new Date('2026-12-01T12:00:00Z');
beforeAll(async () => {
  await factory('gyms', gymA, { timezone: 'America/Vancouver', websiteEnabled: true });
  await factory('gyms', gymB, { timezone: 'Asia/Tokyo', language: 'pt-BR', region: 'BR', languageSwitcher: false });
  await factory('gymDomains', gymA, { hostname: 'a.example.test', kind: 'default', verifiedAt });
  await factory('gymDomains', gymB, { hostname: 'b.example.test', kind: 'default', verifiedAt });
});
function app(mode: 'single' | 'multi') {
  const app = new Hono<RequestEnvironment>();
  app.use('*', createTenantResolver({ mode, system: database.forSystem }));
  app.get('/', (c) => c.json({ ...c.get('context').gym, enabledModules: [...c.get('context').gym.enabledModules] }));
  return app;
}
describe('tenant resolution', () => {
  it('supplies the default hostname when resolving an alias and snapshots both under the same gym', async () => {
    await factory('gymDomains', gymA, { hostname: 'alias.example.test', kind: 'custom', verifiedAt });
    const response = await app('multi').request('https://alias.example.test/');
    expect(await response.json()).toMatchObject({ gymId: gymA, defaultHostname: 'a.example.test' });
    const hosts = await reportHostnameSnapshot(database.forSystem);
    expect(hosts.get('alias.example.test')).toBe(gymA);
    expect(hosts.get('a.example.test')).toBe(gymA);
    expect(hosts.get('unknown.example.test')).toBeUndefined();
  });
  it('neither resolves nor snapshots an unverified hostname, of an active gym, until it is verified', async () => {
    await factory('gymDomains', gymA, { hostname: 'pending.example.test', kind: 'custom', verificationToken: 'check-token' });
    expect((await app('multi').request('https://pending.example.test/')).status).toBe(404);
    expect(await gymForHostname('pending.example.test', { mode: 'multi', system: database.forSystem })).toBeUndefined();
    expect((await reportHostnameSnapshot(database.forSystem)).has('pending.example.test')).toBe(false);
    await database.forSystem((tx) => tx.update(gymDomains).set({ verifiedAt, verificationToken: null }).where(eq(gymDomains.hostname, 'pending.example.test')));
    expect((await (await app('multi').request('https://pending.example.test/')).json()).gymId).toBe(gymA);
    expect((await reportHostnameSnapshot(database.forSystem)).get('pending.example.test')).toBe(gymA);
  });
  it('resolves normalized hosts concurrently and ignores forwarded host headers', async () => {
    const server = app('multi');
    const [a, b] = await Promise.all([
      server.request('https://unused/', { headers: { host: 'A.Example.Test.:443', 'x-forwarded-host': 'b.example.test' } }),
      server.request('https://b.example.test/'),
    ]);
    expect(await a.json()).toEqual({ gymId: gymA, timezone: 'America/Vancouver', enabledModules: ['website'], defaultHostname: 'a.example.test',
      language: 'en', region: null, languageSwitcher: true });
    expect(await b.json()).toEqual({ gymId: gymB, timezone: 'Asia/Tokyo', enabledModules: [], defaultHostname: 'b.example.test',
      language: 'pt-BR', region: 'BR', languageSwitcher: false });
    expect((await server.request('https://unknown.example.test/')).status).toBe(404);
    expect((await server.request('https://a.example.test/', { headers: { host: 'a.example.test@b.example.test' } })).status).toBe(404);
  });
  it('applies module toggles and suspension on the next request', async () => {
    await database.forGym(gymA, (tx) => tx.update(gyms).set({ privateLessonsEnabled: true }).where(eq(gyms.id, gymA)));
    expect((await (await app('multi').request('https://a.example.test/')).json()).enabledModules).toEqual(['website', 'privates']);
    await database.forGym(gymA, (tx) => tx.update(gyms).set({ websiteEnabled: false, privateLessonsEnabled: false }).where(eq(gyms.id, gymA)));
    expect((await (await app('multi').request('https://a.example.test/')).json()).enabledModules).toEqual([]);
    await database.forSystem((tx) => tx.update(gyms).set({ status: 'suspended' }).where(eq(gyms.id, gymB)));
    expect((await reportHostnameSnapshot(database.forSystem)).has('b.example.test')).toBe(false);
    expect((await app('multi').request('https://b.example.test/')).status).toBe(404);
  });
  it('fails closed on multiple gyms in single mode and resolves the sole gym independently of its domain', async () => {
    const server = app('single');
    expect((await server.request('https://a.example.test/')).status).toBe(404);
    await database.forSystem(async (tx) => { await tx.delete(gymDomains).where(eq(gymDomains.gymId, gymB)); await tx.delete(gyms).where(eq(gyms.id, gymB)); });
    expect((await (await server.request('https://other.example.test/')).json()).gymId).toBe(gymA);
    await database.forSystem(async (tx) => { await tx.delete(gymDomains); await tx.delete(gyms); });
    expect((await server.request('https://other.example.test/')).status).toBe(404);
  });
  it.each(['', 'a/b', 'a@b', 'a b', '-bad.test', 'a.test:99999', 'a.test:foo', 'a..test', 'a.test?x'])('rejects invalid host %s', (host) => {
    expect(normalizeHostname(host)).toBeNull();
  });
  it('normalizes IDN hosts and validates modes', () => {
    expect(normalizeHostname('BÜCHER.example:443')).toBe('xn--bcher-kva.example');
    expect(tenancyMode('single')).toBe('single'); expect(() => tenancyMode('typo')).toThrow('TENANCY');
  });
});
describe('runtime tenancy helpers', () => {
  it('lists active gyms with their timezones for scheduled jobs', async () => {
    // Earlier tests remove the shared fixtures, so this one creates its own gyms.
    const active = uuidv7(), suspended = uuidv7();
    await factory('gyms', active, { timezone: 'Europe/Paris' }); await factory('gyms', suspended, { status: 'suspended' });
    const listed = await listGyms(database.forSystem);
    expect(listed).toContainEqual({ gymId: active, timezone: 'Europe/Paris' });
    expect(listed.some((gym) => gym.gymId === suspended)).toBe(false);
  });
  it('finds a gym\'s default hostname and refuses an ambiguous single gym', async () => {
    const gymC = uuidv7(); await factory('gyms', gymC);
    await factory('gymDomains', gymC, { hostname: 'custom.example.test', kind: 'custom' });
    await factory('gymDomains', gymC, { hostname: 'c.example.test', kind: 'default' });
    expect(await defaultHostname(gymC, database.forSystem)).toBe('c.example.test');
    expect(await defaultHostname(uuidv7(), database.forSystem)).toBeNull();
    await expect(singleGymId(database.forSystem)).rejects.toThrow('exactly one gym');
  });
  it('finds the gym a hostname names whatever its status, while tenant resolution serves only an active one', async () => {
    const gymD = uuidv7();
    await factory('gyms', gymD, { name: 'Gym D', timezone: 'Europe/Oslo' });
    await factory('gymDomains', gymD, { hostname: 'd.example.test', kind: 'default', verifiedAt });
    await factory('gymDomains', gymD, { hostname: 'alias-d.example.test', kind: 'custom', verifiedAt });
    const found = { id: gymD, name: 'Gym D', status: 'active', timezone: 'Europe/Oslo', websiteEnabled: false, privateLessonsEnabled: false,
      language: 'en', region: null, languageSwitcher: true, defaultHostname: 'd.example.test' };
    expect(await gymForHostname('alias-d.example.test', { mode: 'multi', system: database.forSystem })).toEqual(found);
    expect(await gymForHostname('d.example.test', { mode: 'multi', system: database.forSystem })).toEqual(found);
    expect(await gymForHostname('nobody.example.test', { mode: 'multi', system: database.forSystem })).toBeUndefined();
    for (const status of ['suspended', 'deleting', 'active']) {
      await database.forSystem((tx) => tx.update(gyms).set({ status }).where(eq(gyms.id, gymD)));
      expect(await gymForHostname('alias-d.example.test', { mode: 'multi', system: database.forSystem })).toEqual({ ...found, status });
      expect((await app('multi').request('https://alias-d.example.test/')).status).toBe(status === 'active' ? 200 : 404);
    }
  });
});
