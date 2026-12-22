// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditEvents, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError } from '@plaingym/shared';
import { kioskContracts, portalContracts } from '@plaingym/shared/contracts';
import type { MiddlewareHandler } from 'hono';
import { createKioskDeviceService } from './devices.js';
import { createKioskDeviceRoutes } from './devices.routes.js';
import { createKioskAuthMiddleware, markKioskPinChecked, type KioskAuthOptions } from './devices.auth.js';
import { createPinLimitAudit, pinLimitReachedAction, type PinLimitReached } from './pin-limit.js';
import { createApp } from '../../core/app.js';
import { route } from '../../core/registry.js';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { TestClock } from '../../core/clock.js';
import { authorize } from '../staff/auth.permissions.js';
import { setLogSink } from '../../core/log.js';

const database = useTestDatabase(), factory = createFactories(database);
const clock = new TestClock('2026-10-22T12:00:00Z');
const service = createKioskDeviceService({ scope: database.forGym, clock });
const gymA = uuidv7(), gymB = uuidv7();
/** The hostnames of gyms of their own; every other hostname is gym A, but b.example. */
const gymHosts = new Map([['b.example', gymB]]);
let token: string, deviceId: string, secondToken: string;
beforeAll(async () => {
  await factory('gyms', gymA); await factory('gyms', gymB);
  const first = await service.register({ gymId: gymA, actor: { kind: 'system' } }, { name: 'Check-in device' });
  token = first.token; deviceId = first.device.id;
  secondToken = (await service.register({ gymId: gymA, actor: { kind: 'system' } }, { name: 'Second device' })).token;
});
let verificationGate: Promise<void> | undefined;
let verificationStarted: (() => void) | undefined;
/** Holds 'Verified' and 'SlowWrong' guesses until `release`; `started(count)` settles once that many are waiting. */
function holdVerification() {
  let open!: () => void, waiting = 0;
  const waiters: { count: number; resolve: () => void }[] = [];
  verificationGate = new Promise<void>((resolve) => { open = resolve; });
  verificationStarted = () => { waiting++; for (const waiter of waiters) if (waiting >= waiter.count) waiter.resolve(); };
  return {
    started: (count = 1) => new Promise<void>((resolve) => { waiters.push({ count, resolve }); if (waiting >= count) resolve(); }),
    release: () => { open(); verificationStarted = undefined; verificationGate = undefined; },
  };
}
/**
 * Stands in for the check-in service: 'Verified' matches, 'Nobody' compares no PIN, 'Broken' fails before any check,
 * 'Silent' reports nothing, and any other name is a wrong PIN.
 */
async function checkPin(request: Request, name: string) {
  if (name === 'Nobody') return markKioskPinChecked(request, 'skipped');
  if (name === 'Broken') throw new AppError('unavailable', 'Kiosk PIN check-in is not configured');
  if (name === 'Silent') return;
  // A wrong PIN followed by later reports of other outcomes in the same request.
  if (name === 'Overwritten') { markKioskPinChecked(request, 'compared'); markKioskPinChecked(request, 'skipped'); return markKioskPinChecked(request, 'verified'); }
  if (name === 'SlowWrong') { verificationStarted?.(); await verificationGate; return markKioskPinChecked(request, 'compared'); }
  if (name !== 'Verified') return markKioskPinChecked(request, 'compared');
  verificationStarted?.(); await verificationGate;
  markKioskPinChecked(request, 'verified');
}
const checkinRoutes = [
  route({ ...kioskContracts.lookup, request: { body: { required: true, content: { 'application/json': { schema: kioskContracts.lookup.body } } } },
    responses: { 200: { description: 'Lookup fixture', content: { 'application/json': { schema: kioskContracts.lookup.response } } } } },
  async (c) => {
    await checkPin(c.req.raw, c.req.valid('json').name);
    return c.json({ data: { status: 'see_front_desk' as const } }, 200);
  }),
  route({ ...kioskContracts.checkinNamePin, request: { body: { required: true, content: { 'application/json': { schema: kioskContracts.checkinNamePin.body } } } },
    responses: { 200: { description: 'Check-in fixture', content: { 'application/json': { schema: kioskContracts.checkinNamePin.response } } } } },
  async (c) => {
    await checkPin(c.req.raw, c.req.valid('json').name);
    return c.json({ data: [{ status: 'see_front_desk' as const }] }, 200);
  }),
  route({ ...kioskContracts.checkinQr, request: { body: { required: true, content: { 'application/json': { schema: kioskContracts.checkinQr.body } } } },
    responses: { 200: { description: 'QR fixture', content: { 'application/json': { schema: kioskContracts.checkinQr.response } } } } },
  (c) => c.json({ data: { status: 'see_front_desk' as const } }, 200)),
  route({ ...portalContracts.context, responses: { 200: { description: 'Portal fixture', content: { 'application/json': { schema: portalContracts.context.response } } } } },
  (c) => { const householdId = uuidv7(); return c.json({ data: { role: 'payer' as const, memberId: null }, householdId }, 200); }),
];
function server(options: KioskAuthOptions = {}, principal: Principal = { kind: 'anonymous' }) {
  const session = vi.fn<MiddlewareHandler<RequestEnvironment>>(async (c, next) => {
    c.set('context', { ...c.get('context'), principal }); await next();
  });
  // A test that shrinks the limit to reach it quickly keeps it the same however many kiosks the shared gyms have.
  const middleware = createKioskAuthMiddleware({ service, session, pinLimitReached: createPinLimitAudit({ scope: database.forGym }),
    ...(options.pinLimit === undefined ? {} : { extraKioskPinLimit: 0 }), ...options });
  const app = createApp({
    clock, authorize,
    resolveGym: async (c, next) => {
      const gymId = gymHosts.get(new URL(c.req.url).hostname) ?? gymA;
      c.set('context', { ...c.get('context'), gym: { gymId, timezone: 'UTC', enabledModules: new Set() } }); await next();
    },
    session: middleware, contributions: { routes: [...createKioskDeviceRoutes(service), ...checkinRoutes] },
  });
  return { app, session };
}
const pinBody = { name: 'Alex', pin: '1234' };
const bodies = [
  [kioskContracts.lookup.path, pinBody],
  [kioskContracts.checkinNamePin.path, { ...pinBody, checkins: [{ memberId: uuidv7(), sessionId: null }] }],
  [kioskContracts.checkinQr.path, { code: 'qr-fixture' }],
] as const;
function request(app: ReturnType<typeof server>['app'], path = kioskContracts.lookup.path as string,
  bearer = token, body: unknown = pinBody, headers: Record<string, string> = {}, host = 'a.example') {
  return app.request('https://' + host + path, { method: 'POST',
    headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
describe('kiosk authentication middleware', () => {
  it('authenticates exactly the three check-in contracts and bypasses session replacement', async () => {
    const { app, session } = server();
    for (const [path, body] of bodies) {
      const result = await request(app, path, token, body);
      expect(result.status).toBe(200);
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(JSON.stringify(await result.json())).not.toContain(token);
    }
    expect(session).not.toHaveBeenCalled();
    expect(await service.authenticate(gymA, token)).toEqual({ kind: 'kiosk', gymId: gymA, deviceId, kiosks: 2 });
  });
  it('does not grant any management, portal, auth or unlisted endpoint access, even with a staff cookie', async () => {
    const { app, session } = server({}, { kind: 'staff', gymId: gymA, userId: uuidv7(), roles: ['owner'] });
    for (const path of ['/api/kiosk/devices', '/api/kiosk/devices/' + deviceId + '/revoke',
      '/api/portal/context', '/api/settings', '/api/auth/get-session', '/api/kiosk/lookup/extra', '/api/kiosk/checkin/qr/']) {
      expect((await request(app, path, token, {}, { cookie: 'session=staff' })).status).toBe(404);
      expect((await app.request('https://a.example' + path, { headers: { authorization: 'Bearer ' + token } })).status).toBe(404);
    }
    expect(session).not.toHaveBeenCalled();
  });
  it('keeps normal staff session management working and denies non-kiosk PIN requests', async () => {
    const userId = (await factory('authUser', gymA)).id;
    const { app, session } = server({}, { kind: 'staff', gymId: gymA, userId, roles: ['owner'] });
    expect((await app.request('https://a.example/api/kiosk/devices')).status).toBe(200);
    const result = await app.request('https://a.example/api/kiosk/devices', { method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://a.example', cookie: 'session=staff' }, body: JSON.stringify({ name: 'Staff-created' }) });
    expect(result.status).toBe(200); expect(session).toHaveBeenCalledTimes(2);
    expect((await app.request('https://a.example/api/kiosk/lookup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(pinBody) })).status).toBe(403);
    const anonymous = server().app;
    expect((await anonymous.request('https://a.example/api/kiosk/lookup', { method: 'POST' })).status).toBe(401);
  });
  it('rejects cross-gym tokens, missing, revoked, malformed and unknown tokens before any handler', async () => {
    const { app } = server();
    for (const [path, body] of bodies) {
      expect((await app.request('https://b.example' + path, { method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) })).status).toBe(404);
    }
    for (const value of ['Basic secret', 'Bearer bad', 'Bearer ' + 'X'.repeat(43), 'Bearer ' + token + ' suffix', ''])
      expect((await request(app, kioskContracts.lookup.path, token, {}, { authorization: value })).status).toBe(404);
    const revocable = await service.register({ gymId: gymA, actor: { kind: 'system' } }, { name: 'Revoked now' });
    expect((await request(app, kioskContracts.lookup.path, revocable.token)).status).toBe(200);
    await service.revoke({ gymId: gymA, actor: { kind: 'system' } }, revocable.device.id);
    for (const [path, body] of bodies) expect((await request(app, path, revocable.token, body)).status).toBe(404);
  });
  it('shares the device PIN budget between lookup and check-in across changing client addresses', async () => {
    let peer = '192.0.2.1';
    const { app } = server({ pinLimit: 2, peerAddress: () => peer });
    expect((await request(app)).status).toBe(200);
    peer = '192.0.2.2';
    expect((await request(app, bodies[1][0], token, bodies[1][1])).status).toBe(200);
    peer = '192.0.2.3';
    const limited = await request(app);
    expect(limited.status).toBe(429); expect(limited.headers.get('retry-after')).toBe('60');
    // QR does not spend a PIN attempt.
    expect((await request(app, bodies[2][0], token, bodies[2][1])).status).toBe(200);
    clock.advance(60_000);
    expect((await request(app)).status).toBe(200);
  });
  it('releases verified attempts without resetting earlier failed PINs, even for a neutral standing result', async () => {
    const { app } = server({ pinLimit: 2 });
    expect((await request(app)).status).toBe(200);
    for (let i = 0; i < 12; i++) expect((await request(app, bodies[0][0], token, { ...pinBody, name: 'Verified' })).status).toBe(200);
    expect((await request(app)).status).toBe(200);
    expect((await request(app)).status).toBe(429);
  });
  it.each([['matching no household or too many', 'Nobody'], ['with a wrong PIN', 'Alex']])('counts guesses %s at the same rate, with the same neutral answer', async (_kind, name) => {
    const pinLimitReached = vi.fn(async () => {});
    const { app } = server({ pinLimit: 4, pinLimitReached });
    const family = { name, pin: '1234', checkins: [{ memberId: uuidv7(), sessionId: null }] };
    for (let i = 0; i < 2; i++) {
      expect(pinLimitReached).not.toHaveBeenCalled();
      const lookup = await request(app, kioskContracts.lookup.path, token, { ...pinBody, name });
      expect(lookup.status).toBe(200); expect(await lookup.json()).toEqual({ data: { status: 'see_front_desk' } });
      const checkin = await request(app, kioskContracts.checkinNamePin.path, token, family);
      expect(checkin.status).toBe(200); expect(await checkin.json()).toEqual({ data: [{ status: 'see_front_desk' }] });
    }
    expect(pinLimitReached).toHaveBeenCalledTimes(1);
    for (const next of ['Nobody', 'Alex', 'Verified'])
      expect((await request(app, kioskContracts.lookup.path, token, { ...pinBody, name: next })).status).toBe(429);
    clock.advance(60_000);
    expect((await request(app, kioskContracts.lookup.path, token, { ...pinBody, name })).status).toBe(200);
  });
  it('releases attempts answered with an error before any PIN check', async () => {
    const pinLimitReached = vi.fn(async () => {});
    const { app } = server({ pinLimit: 2, pinLimitReached });
    const checkin = (name: string) => ({ name, pin: '1234', checkins: [{ memberId: uuidv7(), sessionId: null }] });
    for (let i = 0; i < 5; i++) {
      expect((await request(app, kioskContracts.lookup.path, token, { name: 'Alex', pin: '12' })).status).toBe(400);
      expect((await request(app, kioskContracts.checkinNamePin.path, token, {})).status).toBe(400);
      expect((await request(app, kioskContracts.lookup.path, token, { ...pinBody, name: 'Broken' })).status).toBe(503);
      expect((await request(app, kioskContracts.checkinNamePin.path, token, checkin('Broken'))).status).toBe(503);
    }
    expect(pinLimitReached).not.toHaveBeenCalled();
    // The whole budget is still there for wrong PINs, on the device and on its address.
    expect((await request(app)).status).toBe(200);
    expect((await request(app, kioskContracts.checkinNamePin.path, token, checkin('Alex'))).status).toBe(200);
    expect(pinLimitReached).toHaveBeenCalledTimes(1);
    expect((await request(app, kioskContracts.lookup.path, token, { ...pinBody, name: 'Nobody' })).status).toBe(429);
  });
  it('counts an answered attempt the check-in service never reported, so a missing report fails closed', async () => {
    const pinLimitReached = vi.fn(async () => {});
    const { app } = server({ pinLimit: 2, pinLimitReached });
    for (let i = 0; i < 2; i++) expect((await request(app, kioskContracts.lookup.path, token, { ...pinBody, name: 'Silent' })).status).toBe(200);
    expect(pinLimitReached).toHaveBeenCalledTimes(1);
    expect((await request(app)).status).toBe(429);
  });
  it('keeps a wrong PIN counted when a later report in the same request says skipped or verified', async () => {
    const pinLimitReached = vi.fn(async () => {});
    const { app } = server({ pinLimit: 1, pinLimitReached });
    expect((await request(app, kioskContracts.lookup.path, token, { ...pinBody, name: 'Overwritten' })).status).toBe(200);
    expect(pinLimitReached).toHaveBeenCalledTimes(1);
    expect((await request(app)).status).toBe(429);
  });
  it('reports a used-up budget once when its wrong PIN settles after its bucket was evicted', async () => {
    const pinLimitReached = vi.fn(async (_event: PinLimitReached) => {});
    let peer = '192.0.2.70';
    const { app } = server({ pinLimit: 1, maxBuckets: 2, pinLimitReached, peerAddress: () => peer });
    const windowEndsAt = new Date(clock.now().getTime() + 60_000), held = holdVerification();
    const slow = request(app, bodies[0][0], token, { ...pinBody, name: 'SlowWrong' });
    try {
      await held.started();
      // Another device at another address needs room in the full table, so it evicts the slow request's buckets. Its own
      // attempt fails before any check, so it uses up no budget.
      peer = '192.0.2.71';
      expect((await request(app, bodies[0][0], secondToken, { ...pinBody, name: 'Broken' })).status).toBe(503);
      expect(pinLimitReached).not.toHaveBeenCalled();
    } finally { held.release(); }
    expect((await slow).status).toBe(200);
    expect(pinLimitReached.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ deviceId, budgets: ['device', 'address'], windowEndsAt, occurredAt: clock.now() })]);
  });
  it('reports a used-up budget once when its wrong PIN settles after its window ended', async () => {
    const pinLimitReached = vi.fn(async (_event: PinLimitReached) => {});
    const { app } = server({ pinLimit: 1, pinLimitReached, peerAddress: () => '192.0.2.80' });
    const windowEndsAt = new Date(clock.now().getTime() + 60_000), held = holdVerification();
    const slow = request(app, bodies[0][0], token, { ...pinBody, name: 'SlowWrong' });
    try { await held.started(); clock.advance(60_000); } finally { held.release(); }
    expect((await slow).status).toBe(200);
    expect(pinLimitReached.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ deviceId, budgets: ['device', 'address'], windowEndsAt, occurredAt: windowEndsAt })]);
    // The next guess starts a window of its own.
    expect((await request(app)).status).toBe(200);
    expect(pinLimitReached).toHaveBeenCalledTimes(2);
    expect(pinLimitReached.mock.calls[1]![0].windowEndsAt).toEqual(new Date(windowEndsAt.getTime() + 60_000));
  });
  it('counts wrong PINs that settle after their buckets were replaced against the window they reserved in', async () => {
    const pinLimitReached = vi.fn(async (_event: PinLimitReached) => {});
    const { app } = server({ pinLimit: 2, pinLimitReached, peerAddress: () => '192.0.2.90' });
    const firstEnds = new Date(clock.now().getTime() + 60_000), held = holdVerification();
    const slow = [0, 1].map(() => request(app, bodies[0][0], token, { ...pinBody, name: 'SlowWrong' }));
    try {
      await held.started(2);
      clock.advance(60_000);
      // A new guess replaces both ended buckets with a new window, which the late wrong PINs leave alone.
      expect((await request(app)).status).toBe(200);
    } finally { held.release(); }
    for (const response of await Promise.all(slow)) expect(response.status).toBe(200);
    expect(pinLimitReached.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ budgets: ['device', 'address'], windowEndsAt: firstEnds })]);
    // The new window still has one wrong PIN left, and reports itself when it runs out.
    expect((await request(app)).status).toBe(200);
    expect(pinLimitReached.mock.calls.map(([event]) => event.windowEndsAt))
      .toEqual([firstEnds, new Date(firstEnds.getTime() + 60_000)]);
    expect((await request(app)).status).toBe(429);
  });
  it('never reports a used-up budget twice in one window, however its wrong PINs settle', async () => {
    const pinLimitReached = vi.fn(async (_event: PinLimitReached) => {});
    let peer = '192.0.2.100';
    const { app } = server({ pinLimit: 3, maxBuckets: 2, pinLimitReached, peerAddress: () => peer });
    const windowEndsAt = new Date(clock.now().getTime() + 60_000);
    expect((await request(app)).status).toBe(200);
    const held = holdVerification();
    const slow = [0, 1].map(() => request(app, bodies[0][0], token, { ...pinBody, name: 'SlowWrong' }));
    try {
      await held.started(2);
      expect((await request(app)).status).toBe(429);
      // The window ends and another kiosk's guesses evict and refill the table before the late wrong PINs settle.
      clock.advance(60_000);
      peer = '192.0.2.101';
      expect((await request(app, bodies[0][0], secondToken, { ...pinBody, name: 'Nobody' })).status).toBe(200);
    } finally { held.release(); }
    for (const response of await Promise.all(slow)) expect(response.status).toBe(200);
    expect(pinLimitReached.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ budgets: ['device', 'address'], windowEndsAt })]);
  });
  it('reports a device and an address budget that run out together with their own window ends', async () => {
    const register = (name: string) => service.register({ gymId: gymA, actor: { kind: 'system' } }, { name });
    const first = await register('Early device'), second = await register('Late device');
    const pinLimitReached = vi.fn(async (_event: PinLimitReached) => {});
    let peer = '203.0.113.1';
    const { app } = server({ pinLimit: 2, pinLimitReached, peerAddress: () => peer });
    const start = clock.now().getTime();
    expect((await request(app, bodies[0][0], first.token)).status).toBe(200);
    clock.advance(30_000);
    peer = '203.0.113.2';
    expect((await request(app, bodies[0][0], second.token)).status).toBe(200);
    // The first device's window ends 60 s after its first guess, the new address's 30 s later.
    expect((await request(app, bodies[0][0], first.token)).status).toBe(200);
    expect(pinLimitReached.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ budgets: ['device'], windowEndsAt: new Date(start + 60_000) }),
      expect.objectContaining({ budgets: ['address'], windowEndsAt: new Date(start + 90_000) })]);
    clock.advance(60_000);
  });
  it('reserves in-flight attempts so concurrent requests cannot bypass the PIN limit', async () => {
    const { app } = server({ pinLimit: 1 });
    let release!: () => void;
    verificationGate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { verificationStarted = resolve; });
    const first = request(app, bodies[0][0], token, { ...pinBody, name: 'Verified' });
    try {
      await started;
      expect((await request(app)).status).toBe(429);
    } finally { release(); verificationStarted = undefined; verificationGate = undefined; }
    expect((await first).status).toBe(200);
    expect((await request(app, bodies[0][0], token, { ...pinBody, name: 'Verified' })).status).toBe(200);
  });
  it('shares the client address budget across devices and ignores untrusted forwarding headers', async () => {
    const { app } = server({ pinLimit: 2, peerAddress: () => '192.0.2.1' });
    expect((await request(app)).status).toBe(200);
    expect((await request(app, kioskContracts.lookup.path, secondToken)).status).toBe(200);
    expect((await request(app, kioskContracts.lookup.path, secondToken, pinBody, { 'x-forwarded-for': '192.0.2.99' })).status).toBe(429);
  });
  it('takes the nearest trusted proxy address, never the attacker-supplied first address', async () => {
    const { app } = server({ pinLimit: 1, peerAddress: () => '127.0.0.1', trustedProxy: (ip) => ip === '127.0.0.1' });
    expect((await request(app, bodies[0][0], token, pinBody, { 'x-forwarded-for': '192.0.2.99, 192.0.2.1' })).status).toBe(200);
    expect((await request(app, bodies[0][0], secondToken, pinBody, { 'x-forwarded-for': '192.0.2.55, 192.0.2.1' })).status).toBe(429);
    expect((await request(app, bodies[0][0], secondToken, pinBody, { 'x-forwarded-for': '192.0.2.55, 192.0.2.2' })).status).toBe(200);
  });
  it('evicts the oldest buckets at capacity instead of refusing new devices, keeping real refusals', async () => {
    let peer = '192.0.2.1';
    const { app } = server({ pinLimit: 1, maxBuckets: 2, peerAddress: () => peer });
    expect((await request(app)).status).toBe(200);
    peer = '192.0.2.2';
    const refused = await request(app);
    expect(refused.status).toBe(429); expect(refused.headers.get('retry-after')).toBe('60');
    // The second device and a new address make room by evicting the oldest buckets rather than refusing.
    expect((await request(app, bodies[0][0], secondToken)).status).toBe(200);
  });
  it('shares the address budget across a /64 and counts IPv4-mapped addresses as IPv4', async () => {
    const third = (await service.register({ gymId: gymA, actor: { kind: 'system' } }, { name: 'Third device' })).token;
    let peer = '2001:db8:a:b::1';
    const { app } = server({ pinLimit: 1, peerAddress: () => peer });
    expect((await request(app)).status).toBe(200);
    peer = '2001:db8:a:b:ffff::2';
    expect((await request(app, bodies[0][0], secondToken)).status).toBe(429);
    peer = '2001:db8:a:c::1';
    expect((await request(app, bodies[0][0], secondToken)).status).toBe(200);
    peer = '::ffff:192.0.2.9';
    expect((await request(app, bodies[0][0], third)).status).toBe(200);
    peer = '192.0.2.9';
    const other = (await service.register({ gymId: gymA, actor: { kind: 'system' } }, { name: 'Fourth device' })).token;
    expect((await request(app, bodies[0][0], other)).status).toBe(429);
  });
  it('audits a device using up its PIN budget once per window, with the device as the actor', async () => {
    const device = await service.register({ gymId: gymA, actor: { kind: 'system' } }, { name: 'Guessed device' });
    const audits = () => database.forGym(gymA, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, pinLimitReachedAction), eq(auditEvents.targetId, device.device.id))));
    let peer = '192.0.2.40';
    const { app } = server({ pinLimit: 2, peerAddress: () => peer });
    const guess = (body: unknown = pinBody) => request(app, bodies[0][0], device.token, body);
    // Verified attempts don't spend the budget, so they never count as using it up.
    for (let i = 0; i < 3; i++) expect((await guess({ ...pinBody, name: 'Verified' })).status).toBe(200);
    expect((await guess()).status).toBe(200);
    expect(await audits()).toEqual([]);
    expect((await guess()).status).toBe(200);
    for (let i = 0; i < 3; i++) { peer = '192.0.2.' + (41 + i); expect((await guess()).status).toBe(429); }
    expect(await audits()).toEqual([expect.objectContaining({ gymId: gymA, actorKind: 'device', actorDeviceId: device.device.id,
      actorUserId: null, targetType: 'kiosk_device',
      after: { limit: 2, budgets: ['device', 'address'], windowEndsAt: new Date(clock.now().getTime() + 60_000).toISOString() } })]);
    clock.advance(60_000);
    for (let i = 0; i < 2; i++) expect((await guess()).status).toBe(200);
    expect(await audits()).toHaveLength(2);
    expect(await database.forGym(gymB, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, pinLimitReachedAction)))).toEqual([]);
  });
  it('audits kiosks sharing an address that use up its budget together, apart from other gyms', async () => {
    const register = async (gymId: string, name: string) => service.register({ gymId, actor: { kind: 'system' } }, { name });
    const first = await register(gymA, 'Front tablet'), second = await register(gymA, 'Mat tablet'), foreign = await register(gymB, 'Next door');
    const audits = (gymId: string) => database.forGym(gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, pinLimitReachedAction)));
    const before = await audits(gymA);
    let peer = '198.51.100.7';
    const { app } = server({ pinLimit: 2, peerAddress: () => peer });
    expect((await request(app, kioskContracts.lookup.path, first.token)).status).toBe(200);
    // Another gym's kiosk behind the same address has its own budget there.
    for (let i = 0; i < 2; i++)
      expect((await request(app, kioskContracts.lookup.path, foreign.token, pinBody, {}, 'b.example')).status).toBe(200);
    expect((await request(app, kioskContracts.lookup.path, second.token)).status).toBe(200);
    // Neither device used up its own budget, but together they used up their address's, which locks both out.
    for (const device of [first, second]) expect((await request(app, kioskContracts.lookup.path, device.token)).status).toBe(429);
    const added = (await audits(gymA)).filter((row) => !before.some((old) => old.id === row.id));
    expect(added).toEqual([expect.objectContaining({ actorKind: 'device', actorDeviceId: second.device.id, targetId: second.device.id,
      after: { limit: 2, budgets: ['address'], windowEndsAt: new Date(clock.now().getTime() + 60_000).toISOString() } })]);
    expect(await audits(gymB)).toEqual([expect.objectContaining({ actorDeviceId: foreign.device.id,
      after: expect.objectContaining({ budgets: ['device', 'address'] }) })]);
    // The first device still has budget of its own at another address.
    peer = '198.51.100.8';
    expect((await request(app, kioskContracts.lookup.path, first.token)).status).toBe(200);
  });
  it('reports a used-up budget from settled failures, not from in-flight attempts that later verify', async () => {
    const device = await service.register({ gymId: gymA, actor: { kind: 'system' } }, { name: 'Busy device' });
    const pinLimitReached = vi.fn(async () => {});
    const { app } = server({ pinLimit: 2, pinLimitReached });
    let release!: () => void;
    verificationGate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { verificationStarted = resolve; });
    const verified = request(app, bodies[0][0], device.token, { ...pinBody, name: 'Verified' });
    try {
      await started;
      expect((await request(app, bodies[0][0], device.token)).status).toBe(200);
      expect(pinLimitReached).not.toHaveBeenCalled();
    } finally { release(); verificationStarted = undefined; verificationGate = undefined; }
    expect((await verified).status).toBe(200);
    expect((await request(app, bodies[0][0], device.token)).status).toBe(200);
    expect(pinLimitReached).toHaveBeenCalledTimes(1);
    expect((await request(app, bodies[0][0], device.token)).status).toBe(429);
  });
  it('answers the kiosk the same when recording the used-up budget fails', async () => {
    const lines: string[] = [], previous = setLogSink((line) => { lines.push(line); });
    try {
      const pinLimitReached = vi.fn(async () => { throw new Error('database unavailable'); });
      const { app } = server({ pinLimit: 1, pinLimitReached });
      expect((await request(app)).status).toBe(200);
      expect((await request(app)).status).toBe(429);
      expect(pinLimitReached).toHaveBeenCalledTimes(1);
      expect(lines.map((line) => JSON.parse(line) as { event: string })).toEqual([expect.objectContaining({ event: 'kiosk.pin_limit.audit_failed' })]);
    } finally { setLogSink(previous); }
  });
  it('keeps real kiosk bearer requests compatible with the CSRF guard', async () => {
    const { app } = server({ pinLimit: 1 });
    const headers = { cookie: 'stale=staff', origin: 'https://unrelated.example', 'sec-fetch-site': 'cross-site' };
    expect((await request(app, bodies[0][0], token, {}, headers)).status).toBe(400);
    expect((await request(app, bodies[0][0], token, pinBody, headers)).status).toBe(200);
    expect((await request(app, bodies[0][0], token, pinBody, headers)).status).toBe(429);
    expect((await request(app, bodies[2][0], token, bodies[2][1], headers)).status).toBe(200);
  });
  it.each([0, -1, 1.5, NaN, Infinity])('rejects invalid rate settings: %s', (value) => {
    for (const key of ['pinLimit', 'windowMs', 'maxBuckets'])
      expect(() => createKioskAuthMiddleware({ [key]: value })).toThrow();
    // Zero is a flat limit, so only the others are refused here.
    if (value !== 0) expect(() => createKioskAuthMiddleware({ extraKioskPinLimit: value })).toThrow();
  });
});

/** A gym of its own with `count` registered kiosks, at its own hostname. */
async function gymWithKiosks(count: number) {
  const gymId = uuidv7(), host = gymId + '.example';
  await factory('gyms', gymId);
  gymHosts.set(host, gymId);
  const kiosks: { token: string; id: string }[] = [];
  for (let i = 0; i < count; i++) {
    const issued = await service.register({ gymId, actor: { kind: 'system' } }, { name: `Kiosk ${i + 1}` });
    kiosks.push({ token: issued.token, id: issued.device.id });
  }
  return { gymId, host, kiosks };
}
type KioskGym = Awaited<ReturnType<typeof gymWithKiosks>>;
/** The statuses of `count` guesses from the gym's kiosk at `index`; every name but 'Verified' is a refused guess. */
async function guesses(app: ReturnType<typeof server>['app'], gym: KioskGym, index: number, count = 1, name = 'Alex') {
  const statuses: number[] = [];
  for (let i = 0; i < count; i++)
    statuses.push((await request(app, bodies[0][0], gym.kiosks[index]!.token, { ...pinBody, name }, {}, gym.host)).status);
  return statuses;
}
const answered = (count: number) => Array<number>(count).fill(200);
const recorder = () => vi.fn(async (_event: PinLimitReached) => {});
const reachedEvents = (reached: ReturnType<typeof recorder>) =>
  reached.mock.calls.map(([event]) => ({ gymId: event.gymId, deviceId: event.deviceId, budgets: event.budgets, limit: event.limit }));

describe('the PIN limit of an address a gym\'s kiosks share', () => {
  const peerAddress = () => '198.51.100.20';

  it('is ten for a gym with one kiosk', async () => {
    const gym = await gymWithKiosks(1), reached = recorder();
    const { app } = server({ pinLimitReached: reached, peerAddress });
    expect(await guesses(app, gym, 0, 9)).toEqual(answered(9));
    expect(reached).not.toHaveBeenCalled();
    expect(await guesses(app, gym, 0, 2)).toEqual([200, 429]);
    expect(reachedEvents(reached)).toEqual([
      { gymId: gym.gymId, deviceId: gym.kiosks[0]!.id, budgets: ['device', 'address'], limit: 10 }]);
  });
  it('is twenty for three kiosks, while each keeps its own limit of ten', async () => {
    const gym = await gymWithKiosks(3), reached = recorder();
    const { app } = server({ pinLimitReached: reached, peerAddress });
    expect(await guesses(app, gym, 0, 11)).toEqual([...answered(10), 429]);
    expect(reachedEvents(reached)).toEqual([
      { gymId: gym.gymId, deviceId: gym.kiosks[0]!.id, budgets: ['device'], limit: 10 }]);
    // The first kiosk is at its own limit while the address has room for the others.
    expect(await guesses(app, gym, 1, 10)).toEqual(answered(10));
    // The second kiosk's last guess used up both budgets, and each event names the limit that was reached.
    expect(reachedEvents(reached).slice(1)).toEqual([
      { gymId: gym.gymId, deviceId: gym.kiosks[1]!.id, budgets: ['device'], limit: 10 },
      { gymId: gym.gymId, deviceId: gym.kiosks[1]!.id, budgets: ['address'], limit: 20 }]);
    expect(await guesses(app, gym, 2)).toEqual([429]);
    expect(reached).toHaveBeenCalledTimes(3);
    clock.advance(60_000);
    expect(await guesses(app, gym, 2)).toEqual([200]);
  });
  it('stops at fifty for twenty kiosks, and records that limit', async () => {
    const gym = await gymWithKiosks(20);
    const { app } = server({ pinLimitReached: createPinLimitAudit({ scope: database.forGym }), peerAddress });
    for (let kiosk = 0; kiosk < 5; kiosk++) expect(await guesses(app, gym, kiosk, 10)).toEqual(answered(10));
    expect(await guesses(app, gym, 5)).toEqual([429]);
    const audits = await database.forGym(gym.gymId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, pinLimitReachedAction), eq(auditEvents.targetId, gym.kiosks[4]!.id))));
    expect(audits.map((row) => row.after)).toEqual(expect.arrayContaining([
      expect.objectContaining({ budgets: ['device'], limit: 10 }), expect.objectContaining({ budgets: ['address'], limit: 50 })]));
    expect(audits).toHaveLength(2);
  });
  it('shrinks when a kiosk is removed within the minute, and records the lockout once', async () => {
    const gym = await gymWithKiosks(3), reached = recorder();
    const { app } = server({ pinLimitReached: reached, peerAddress });
    expect(await guesses(app, gym, 0, 9)).toEqual(answered(9));
    expect(await guesses(app, gym, 1, 6)).toEqual(answered(6));
    expect(reached).not.toHaveBeenCalled();
    await service.revoke({ gymId: gym.gymId, actor: { kind: 'system' } }, gym.kiosks[2]!.id);
    // Two kiosks have a limit of fifteen, which is already used.
    expect(await guesses(app, gym, 1)).toEqual([429]);
    expect(await guesses(app, gym, 0)).toEqual([429]);
    expect(reachedEvents(reached)).toEqual([
      { gymId: gym.gymId, deviceId: gym.kiosks[1]!.id, budgets: ['address'], limit: 15 }]);
  });
  it('is not raised by another gym\'s kiosks behind the same address', async () => {
    const large = await gymWithKiosks(9), small = await gymWithKiosks(2), reached = recorder();
    const { app } = server({ pinLimitReached: reached, peerAddress });
    expect(await guesses(app, large, 0, 10)).toEqual(answered(10));
    expect(await guesses(app, large, 1, 10)).toEqual(answered(10));
    expect(await guesses(app, small, 0, 10)).toEqual(answered(10));
    expect(await guesses(app, small, 1, 6)).toEqual([...answered(5), 429]);
    expect(reachedEvents(reached).filter((event) => event.budgets.includes('address'))).toEqual([
      { gymId: small.gymId, deviceId: small.kiosks[1]!.id, budgets: ['address'], limit: 15 }]);
    // The larger gym has thirty of its fifty left.
    expect(await guesses(app, large, 2, 10)).toEqual(answered(10));
  });
  it('is ten when the kiosks were not counted', async () => {
    const gym = await gymWithKiosks(3), reached = recorder();
    const uncounted: typeof service = { ...service,
      authenticate: async (gymId, bearer) => ({ ...await service.authenticate(gymId, bearer), kiosks: 0 }) };
    const { app } = server({ service: uncounted, pinLimitReached: reached, peerAddress });
    expect(await guesses(app, gym, 0, 5)).toEqual(answered(5));
    expect(await guesses(app, gym, 1, 6)).toEqual([...answered(5), 429]);
    expect(reachedEvents(reached)).toEqual([
      { gymId: gym.gymId, deviceId: gym.kiosks[1]!.id, budgets: ['address'], limit: 10 }]);
  });
  it('cannot be passed by guesses made at the same time', async () => {
    const gym = await gymWithKiosks(3);
    const { app } = server({ pinLimitReached: recorder(), peerAddress });
    const held = holdVerification();
    // Ten from each kiosk, as many as each may make on its own.
    const all = Array.from({ length: 30 }, (_value, i) =>
      request(app, bodies[0][0], gym.kiosks[i % 3]!.token, { ...pinBody, name: 'SlowWrong' }, {}, gym.host));
    try { await held.started(20); } finally { held.release(); }
    const statuses = (await Promise.all(all)).map((response) => response.status).sort((a, b) => a - b);
    expect(statuses).toEqual([...answered(20), ...Array<number>(10).fill(429)]);
  });
});
