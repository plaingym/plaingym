// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { autoUpdateSettingsResponseSchema, type AutoUpdateOffer, type Updater } from '@plaingym/shared/contracts';
import { createApp } from '../../core/app.js';
import { TestClock } from '../../core/clock.js';
import type { TenancyMode } from '../../core/tenancy.js';
import { createStaffDirectory } from '../../infra/auth/staff-directory.js';
import { authorize } from '../staff/auth.permissions.js';
import { createAutoUpdateSettings } from '../settings/auto-update.js';
import { createAutoUpdateRoutes } from './auto-update.routes.js';
import { createAutoUpdateHealthProvider } from './auto-update.js';

const db = useTestDatabase(), factory = createFactories(db);
const roles = ['owner', 'admin', 'coach', 'front_desk'] as const;
type Role = (typeof roles)[number];
/** What an app without a pending request and with the server's own update.sh answers beside the switch. */
const host = { updater: 'host', offer: null, request: null, lapsedRequest: null, lastRequest: null, requestRevision: 1 } as const;
const offered: AutoUpdateOffer = { version: '1.3.0', releaseUrl: 'https://github.com/plaingym/plaingym/releases/tag/v1.3.0' };
async function fixture(tenancy: TenancyMode = 'single', env: NodeJS.ProcessEnv = {}, extra: { updater?: Updater; offer?: AutoUpdateOffer | null } = {}) {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const clock = new TestClock('2026-11-03T12:00:00Z'), user = await factory('authUser', gymId);
  const settings = createAutoUpdateSettings({ scope: db.forGym, clock, staffNames: createStaffDirectory(() => db.system.db, tenancy).names });
  const offers: { now: Date[]; value: AutoUpdateOffer | null } = { now: [], value: extra.offer === undefined ? offered : extra.offer };
  const routes = createAutoUpdateRoutes({ settings, tenancy, env, ...extra.updater ? { updater: extra.updater } : {},
    offer: async (now) => { offers.now.push(now); return offers.value; } });
  /** A request as one staff role whose session belongs to `sessionGym`, sent to this gym's host. */
  const request = (role: Role, method: 'GET' | 'PUT' | 'POST' = 'GET', body?: unknown, sessionGym = gymId, path = '/api/health/auto-update') => createApp({ clock, authorize, skipSetup: true,
    resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
    session: async (c, next) => { c.set('context', { ...c.get('context'), principal: { kind: 'staff', gymId: sessionGym, userId: user.id, roles: [role] } }); await next(); },
    contributions: { routes },
  }).request(path, body === undefined ? { method } : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const ask = (role: Role, body: unknown, sessionGym = gymId) => request(role, 'POST', body, sessionGym, '/api/health/auto-update/request');
  const cancel = (role: Role, body: unknown, sessionGym = gymId) => request(role, 'POST', body, sessionGym, '/api/health/auto-update/request/cancel');
  const read = async (response: Response) => autoUpdateSettingsResponseSchema.parse(await response.json()).data;
  return { gymId, user, clock, settings, request, ask, cancel, read, offers };
}

describe('automatic update setting routes', () => {
  it('shows and changes the switch for owners only', async () => {
    const f = await fixture();
    for (const role of roles) {
      expect((await f.request(role)).status, role).toBe(role === 'owner' ? 200 : 403);
      expect((await f.request(role, 'PUT', { enabled: false, revision: 1 })).status, role).toBe(role === 'owner' ? 200 : 403);
    }
    expect(await f.settings.get(f.gymId)).toMatchObject({ enabled: false, revision: 2 });
    const response = await f.request('owner');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await f.read(response)).toEqual({ enabled: false, available: true, revision: 2, windowStart: 2, channel: 'stable', ...host });
  });
  it('answers a stale revision 409 and an invalid body 400, changing nothing', async () => {
    const f = await fixture();
    expect(await f.read(await f.request('owner', 'PUT', { enabled: false, revision: 1 }))).toEqual({ enabled: false, available: true, revision: 2, windowStart: 2, channel: 'stable', ...host });
    expect((await f.request('owner', 'PUT', { enabled: true, revision: 1 })).status).toBe(409);
    for (const body of [{ enabled: true }, { enabled: 'yes', revision: 2 }, { enabled: true, revision: 2, available: true }, 'invalid',
      { enabled: true, revision: 2, windowStart: 22 }, { enabled: true, revision: 2, windowStart: -1 }])
      expect((await f.request('owner', 'PUT', body)).status, JSON.stringify(body)).toBe(400);
    expect(await f.settings.get(f.gymId)).toMatchObject({ enabled: false, revision: 2, windowStart: 2 });
  });
  it('saves the window start hour the owner picks', async () => {
    const f = await fixture();
    expect(await f.read(await f.request('owner', 'PUT', { enabled: true, windowStart: 21, revision: 1 }))).toEqual({ enabled: true, available: true, revision: 2, windowStart: 21, channel: 'stable', ...host });
    expect(await f.read(await f.request('owner'))).toEqual({ enabled: true, available: true, revision: 2, windowStart: 21, channel: 'stable', ...host });
    expect((await f.request('owner', 'PUT', { enabled: false, windowStart: 3, revision: 1 })).status).toBe(409);
    expect(await f.settings.get(f.gymId)).toMatchObject({ enabled: true, revision: 2, windowStart: 21 });
  });
  it('denies another gym\'s owner and leaves both gyms alone', async () => {
    const a = await fixture(), b = await fixture();
    // The session's gym isn't the host's: authorization refuses before the handler, as for the other owner settings.
    expect((await b.request('owner', 'GET', undefined, a.gymId)).status).toBe(403);
    expect((await b.request('owner', 'PUT', { enabled: false, revision: 1 }, a.gymId)).status).toBe(403);
    expect(await b.settings.get(b.gymId)).toMatchObject({ enabled: true, revision: 1 });
    expect(await a.settings.get(a.gymId)).toMatchObject({ enabled: true, revision: 1 });
  });
  it('reads unavailable and refuses changes on an install that serves several gyms', async () => {
    const f = await fixture('multi');
    expect(await f.read(await f.request('owner'))).toEqual({ enabled: true, available: false, revision: 1, windowStart: 2, channel: 'stable', ...host });
    expect((await f.request('owner', 'PUT', { enabled: false, revision: 1 })).status).toBe(409);
    expect(await f.settings.get(f.gymId)).toMatchObject({ enabled: true, revision: 1 });
  });
  it('names the channel the install follows, which only its .env changes', async () => {
    const f = await fixture('single', { UPDATE_CHANNEL: 'nightly' });
    expect(await f.read(await f.request('owner'))).toMatchObject({ channel: 'nightly' });
    expect(await f.read(await f.request('owner', 'PUT', { enabled: false, revision: 1 }))).toMatchObject({ enabled: false, channel: 'nightly' });
    expect((await f.request('owner', 'PUT', { enabled: true, revision: 2, channel: 'stable' })).status).toBe(400);
    expect(await f.read(await (await fixture('single', { UPDATE_CHANNEL: 'weekly' })).request('owner'))).toMatchObject({ channel: 'stable' });
  });
});

describe('update now routes', () => {
  const sidecar = { UPDATER: 'sidecar' };
  it('lets an owner request the offered version and cancel it, and nobody else', async () => {
    const f = await fixture('single', sidecar);
    const shown = await f.read(await f.request('owner'));
    expect(shown).toMatchObject({ updater: 'sidecar', offer: offered, request: null, requestRevision: 1 });
    for (const role of roles.filter(role => role !== 'owner')) {
      expect((await f.ask(role, { version: '1.3.0', revision: 1, confirmed: true })).status, role).toBe(403);
      expect((await f.cancel(role, { revision: 1 })).status, role).toBe(403);
    }
    expect(await f.settings.request(f.gymId)).toMatchObject({ revision: 1, request: null });
    const response = await f.ask('owner', { version: '1.3.0', revision: 1, confirmed: true });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    // The read names who asked; the asking user isn't on this gym's staff yet, so it names no one.
    const pending = { version: '1.3.0', requestedAt: '2026-11-03T12:00:00.000Z', requestedBy: f.user.id };
    expect(await f.read(response)).toMatchObject({ enabled: true, revision: 1, updater: 'sidecar', offer: offered,
      request: { ...pending, requestedByName: null }, lastRequest: null, requestRevision: 2 });
    await factory('staffRoles', f.gymId, { userId: f.user.id, role: 'owner' });
    await factory('staffProfiles', f.gymId, { userId: f.user.id, displayName: 'Ana Owner' });
    expect(await f.read(await f.request('owner'))).toMatchObject({ request: { ...pending, requestedByName: 'Ana Owner' }, requestRevision: 2 });
    expect((await f.settings.request(f.gymId)).request).toEqual(pending);
    expect(await f.read(await f.cancel('owner', { revision: 2 }))).toMatchObject({ request: null, requestRevision: 3 });
    expect(await f.settings.request(f.gymId)).toMatchObject({ revision: 3, request: null });
    const audits = await db.forGym(f.gymId, tx => tx.select({ action: auditEvents.action }).from(auditEvents).where(eq(auditEvents.targetId, f.gymId)));
    expect(audits.map(row => row.action).filter(action => action.includes('update_request'))).toEqual(expect.arrayContaining([
      'settings.automatic_updates.update_requested', 'settings.automatic_updates.update_request_cancelled']));
  });
  it('answers a stale request revision 409 and a body without confirmation 400, changing nothing', async () => {
    const f = await fixture('single', sidecar);
    expect((await f.ask('owner', { version: '1.3.0', revision: 1, confirmed: true })).status).toBe(200);
    expect((await f.ask('owner', { version: '1.3.0', revision: 1, confirmed: true })).status).toBe(409);
    expect((await f.cancel('owner', { revision: 1 })).status).toBe(409);
    for (const body of [{ version: '1.3.0', revision: 2 }, { version: '1.3.0', revision: 2, confirmed: false }, { version: 'v1.3.0', revision: 2, confirmed: true },
      { version: '1.3.0', revision: 2, confirmed: true, by: 'x' }, 'invalid'])
      expect((await f.ask('owner', body)).status, JSON.stringify(body)).toBe(400);
    expect((await f.cancel('owner', {})).status).toBe(400);
    expect(await f.settings.request(f.gymId)).toMatchObject({ revision: 2, request: { version: '1.3.0' } });
  });
  it('shows a request that lapsed as lapsed, not pending, so the owner can ask again', async () => {
    const f = await fixture('single', sidecar);
    await f.ask('owner', { version: '1.3.0', revision: 1, confirmed: true });
    f.clock.advance(24 * 3_600_000 - 1);
    expect(await f.read(await f.request('owner'))).toMatchObject({ request: { version: '1.3.0' }, lapsedRequest: null, requestRevision: 2 });
    f.clock.advance(1);
    expect(await f.read(await f.request('owner'))).toMatchObject({ offer: offered, request: null, lastRequest: null, requestRevision: 2,
      lapsedRequest: { version: '1.3.0', requestedAt: '2026-11-03T12:00:00.000Z', requestedBy: f.user.id, requestedByName: null } });
    expect(await f.read(await f.ask('owner', { version: '1.3.0', revision: 2, confirmed: true }))).toMatchObject({ request: { version: '1.3.0' }, lapsedRequest: null, requestRevision: 3 });
  });
  it('lets an owner dismiss a lapsed request, which Settings and Health then no longer name', async () => {
    const f = await fixture('single', sidecar), other = await fixture('single', sidecar);
    const health = async () => (await createAutoUpdateHealthProvider({ scope: db.forGym, settings: f.settings, tenancy: 'single', env: { APP_VERSION: '1.2.3', ...sidecar } })
      .read({ gymId: f.gymId, roles: ['owner'], clock: f.clock })).message;
    await f.ask('owner', { version: '1.3.0', revision: 1, confirmed: true });
    f.clock.advance(24 * 3_600_000);
    expect(await f.read(await f.request('owner'))).toMatchObject({ lapsedRequest: { version: '1.3.0' }, requestRevision: 2 });
    expect(await health()).toContain('the request for version 1.3.0');
    // Not another role's or another gym's to dismiss, nor from a page that read an older request.
    for (const role of roles.filter(role => role !== 'owner')) expect((await f.cancel(role, { revision: 2 })).status, role).toBe(403);
    expect((await f.cancel('owner', { revision: 2 }, other.gymId)).status).toBe(403);
    expect((await f.cancel('owner', { revision: 1 })).status).toBe(409);
    expect(await health()).toContain('the request for version 1.3.0');
    expect(await f.read(await f.cancel('owner', { revision: 2 }))).toMatchObject({ offer: offered, request: null, lapsedRequest: null, requestRevision: 3 });
    expect(await f.read(await f.request('owner'))).toMatchObject({ request: null, lapsedRequest: null, requestRevision: 3 });
    expect(await f.settings.request(f.gymId)).toMatchObject({ revision: 3, request: null });
    expect(await health()).not.toContain('1.3.0');
  });
  it('names no lapsed request the server reached, nor on a server without the updater container, as on Health', async () => {
    const reached = await fixture('single', { ...sidecar, APP_VERSION: '1.3.0' }), onHost = await fixture('single', { APP_VERSION: '1.2.9' });
    for (const f of [reached, onHost]) {
      await f.settings.requestUpdate({ gymId: f.gymId, actor: { kind: 'user', userId: f.user.id } }, { version: '1.3.0', revision: 1 });
      f.clock.advance(24 * 3_600_000);
      expect(await f.read(await f.request('owner'))).toMatchObject({ request: null, lapsedRequest: null, requestRevision: 2 });
    }
  });
  it('refuses a version the update check doesn\'t offer', async () => {
    const f = await fixture('single', sidecar);
    for (const version of ['1.2.9', '1.3.1', '2.0.0'])
      expect((await f.ask('owner', { version, revision: 1, confirmed: true })).status, version).toBe(409);
    f.offers.value = null;
    expect(await f.read(await f.request('owner'))).toMatchObject({ offer: null });
    expect((await f.ask('owner', { version: '1.3.0', revision: 1, confirmed: true })).status).toBe(409);
    expect(await f.settings.request(f.gymId)).toMatchObject({ revision: 1, request: null });
  });
  it('refuses a request where update.sh installs updates, and shows no offer there', async () => {
    for (const env of [{}, { UPDATER: 'host' }, { UPDATER: 'Sidecar' }]) {
      const f = await fixture('single', env);
      expect(await f.read(await f.request('owner')), JSON.stringify(env)).toMatchObject({ updater: 'host', offer: null });
      expect((await f.ask('owner', { version: '1.3.0', revision: 1, confirmed: true })).status, JSON.stringify(env)).toBe(409);
      expect(f.offers.now).toEqual([]);
    }
    // The routes' own option wins over the environment, as the runtime passes it.
    const passed = await fixture('single', {}, { updater: 'sidecar' });
    expect((await passed.ask('owner', { version: '1.3.0', revision: 1, confirmed: true })).status).toBe(200);
  });
  it('answers 409 on an install that serves several gyms, as the switch does', async () => {
    const f = await fixture('multi', sidecar);
    expect(await f.read(await f.request('owner'))).toMatchObject({ available: false, offer: null });
    expect((await f.ask('owner', { version: '1.3.0', revision: 1, confirmed: true })).status).toBe(409);
    expect((await f.cancel('owner', { revision: 1 })).status).toBe(409);
    expect(await f.settings.request(f.gymId)).toMatchObject({ revision: 1, request: null });
  });
  it('denies another gym\'s owner and leaves both gyms\' requests alone', async () => {
    const a = await fixture('single', sidecar), b = await fixture('single', sidecar);
    expect((await a.ask('owner', { version: '1.3.0', revision: 1, confirmed: true })).status).toBe(200);
    expect((await b.ask('owner', { version: '1.3.0', revision: 1, confirmed: true }, a.gymId)).status).toBe(403);
    expect((await b.cancel('owner', { revision: 2 }, a.gymId)).status).toBe(403);
    expect(await b.settings.request(b.gymId)).toMatchObject({ revision: 1, request: null });
    expect(await a.settings.request(a.gymId)).toMatchObject({ revision: 2, request: { version: '1.3.0' } });
  });
  it('leaves out a pending request the running version already reached', async () => {
    const f = await fixture('single', { ...sidecar, APP_VERSION: '1.2.9' });
    expect((await f.ask('owner', { version: '1.3.0', revision: 1, confirmed: true })).status).toBe(200);
    expect(await f.read(await f.request('owner'))).toMatchObject({ request: { version: '1.3.0' }, requestRevision: 2 });
    const atVersion = await fixture('single', { ...sidecar, APP_VERSION: '1.3.0' });
    await atVersion.settings.requestUpdate({ gymId: atVersion.gymId, actor: { kind: 'user', userId: atVersion.user.id } }, { version: '1.3.0', revision: 1 });
    expect(await atVersion.read(await atVersion.request('owner'))).toMatchObject({ request: null, requestRevision: 2 });
    const pastVersion = await fixture('single', { ...sidecar, APP_VERSION: '1.3.1' });
    await pastVersion.settings.requestUpdate({ gymId: pastVersion.gymId, actor: { kind: 'user', userId: pastVersion.user.id } }, { version: '1.3.0', revision: 1 });
    expect(await pastVersion.read(await pastVersion.request('owner'))).toMatchObject({ request: null, requestRevision: 2 });
  });
  it('leaves out the earlier result too while a reached request is still pending', async () => {
    const f = await fixture('single', { ...sidecar, APP_VERSION: '1.3.0' });
    const context = { gymId: f.gymId, actor: { kind: 'user', userId: f.user.id } } as const;
    await f.settings.requestUpdate(context, { version: '1.2.1', revision: 1 });
    await f.settings.finishRequest(f.gymId, { result: 'failed', fromVersion: '1.2.0', toVersion: '1.2.1', attemptedAt: '2026-11-03T12:00:01Z' });
    expect(await f.read(await f.request('owner'))).toMatchObject({ request: null, lastRequest: { version: '1.2.1', result: 'failed' } });
    await f.settings.requestUpdate(context, { version: '1.3.0', revision: 3 });
    expect(await f.read(await f.request('owner'))).toMatchObject({ request: null, lastRequest: null, requestRevision: 4 });
  });
});
