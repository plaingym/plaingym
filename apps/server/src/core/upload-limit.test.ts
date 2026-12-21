// SPDX-License-Identifier: AGPL-3.0-only
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import { credentialSubmissionContracts, portalCredentialContracts } from '@plaingym/shared/contracts';
import { createCredentialProofsRoutes } from '../areas/credentials/proofs.routes.js';
import { proofTooLarge, type CredentialProofsService } from '../areas/credentials/proofs.js';
import { createCredentialSubmissionsRoutes } from '../areas/credentials/submissions.routes.js';
import type { CredentialSubmissionsService } from '../areas/credentials/submissions.js';
import { createDocumentRoutes } from '../areas/displays/documents.routes.js';
import type { DisplayDocumentService } from '../areas/displays/documents.js';
import { createPortalCredentialRoutes } from '../areas/portal/credentials.routes.js';
import type { PortalCredentialService } from '../areas/portal/credentials.js';
import { createApp } from './app.js';
import { TestClock } from './clock.js';
import type { Principal, RequestContext, RequestEnvironment } from './context.js';
import { errorHandler } from './errors.js';
import { createUploadLimit, smallUploadBytes, uploadLimits } from './upload-limit.js';

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const typeId = id(1), memberId = id(2), householdId = id(3), recordId = id(4);
const paths = { proof: `/api/credentials/proofs/${recordId}`, own: credentialSubmissionContracts.submitOwn.path,
  portal: portalCredentialContracts.submit.path, display: '/api/displays/document-files' };
type Route = keyof typeof paths;
const submitted = { data: { id: memberId, typeId, number: null, issuedOn: null, expiresOn: null, status: 'pending' as const, state: 'pending' as const,
  hasProof: true, rejectionReason: null, verifiedAt: null, createdAt: '2026-01-01T00:00:00.000Z' } };

/**
 * The four upload routes in the app, their services held open until released. The shared limit counts for the whole
 * process, so every test releases what it holds. `X-Gym` names the request's gym, and `X-User` its login (a new one
 * for each request without it).
 */
function fixture() {
  const held: { finish: () => void; fail: (error: Error) => void }[] = [];
  const hold = <T>(value: T) => new Promise<T>((resolve, reject) => { held.push({ finish: () => resolve(value), fail: reject }); });
  let holding = true;
  const answer = <T>(value: T) => holding ? hold(value) : Promise.resolve(value);
  const proofs = { exists: () => Promise.resolve(), attach: () => answer({ data: {} }) } as unknown as CredentialProofsService;
  const own = { submitOwn: () => answer(submitted) } as unknown as CredentialSubmissionsService;
  const portal = { submit: () => answer(submitted) } as unknown as PortalCredentialService;
  const display = { uploadFile: () => answer({ key: 'gym/file.pdf', hash: 'a'.repeat(64), pages: 1, bytes: 1 }) } as unknown as DisplayDocumentService;
  let address = 0, users = 0;
  const app = createApp({ clock: new TestClock('2026-01-01T00:00:00Z'),
    contributions: { routes: [...createCredentialProofsRoutes(proofs), ...createCredentialSubmissionsRoutes(own), ...createPortalCredentialRoutes(portal),
      ...createDocumentRoutes({ service: () => display, access: async (_context, next) => { await next(); } })] },
    resolveGym: async (context, next) => {
      context.set('context', { ...context.get('context'), gym: { gymId: context.req.header('x-gym') ?? 'a', timezone: 'UTC', enabledModules: new Set() } });
      await next();
    },
    session: async (context, next) => {
      const { gymId } = context.get('context').gym, userId = context.req.header('x-user') ?? `user${++users}`;
      const principal: Principal = context.req.path === paths.portal
        ? { kind: 'member', userId, scope: { gymId, householdId, role: 'member', memberId } } : { kind: 'staff', userId, gymId, roles: ['owner'] };
      context.set('context', { ...context.get('context'), principal });
      await next();
    },
    authorize: () => async (_context, next) => { await next(); },
    // Each request comes from an address of its own, so no budget per address answers before the upload limit.
    rateLimit: { peerAddress: () => `198.51.100.${++address % 250}` },
  });
  const release = async () => { holding = false; held.splice(0).forEach(({ finish }) => finish()); await Promise.all(sent.map(reply => reply.catch(() => undefined))); };
  const sent: Promise<Response>[] = [];
  const send = async (route: Route, options: { gym?: string; size?: number; user?: string } = {}) => {
    const { body, type } = await form(route, options.size ?? smallUploadBytes + 1);
    const reply = Promise.resolve(app.request(paths[route], { method: route === 'proof' ? 'PUT' : 'POST', body,
      headers: { 'content-type': type, 'content-length': String(body.byteLength), 'x-gym': options.gym ?? 'a', 'x-portal-household': householdId,
        ...(options.user ? { 'x-user': options.user } : {}) } }));
    sent.push(reply);
    return reply;
  };
  /** Starts an upload and waits until its service holds it. */
  const start = async (route: Route, gym = 'a', user?: string) => {
    const before = held.length, reply = send(route, { gym, ...(user ? { user } : {}) });
    reply.catch(() => undefined);
    await vi.waitFor(() => { expect(held).toHaveLength(before + 1); });
    return { reply, ...held[before]! };
  };
  cleanups.push(release);
  return { app, held, send, start, answerAtOnce: () => { holding = false; } };
}
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function form(route: Route, size: number) {
  const data = new FormData();
  if (route === 'proof') data.set('revision', '1');
  if (route === 'own' || route === 'portal') data.set('typeId', typeId);
  if (route === 'portal') data.set('memberId', memberId);
  data.set('file', new Blob([new Uint8Array(size)]), 'card.jpg');
  const encoded = new Request('http://localhost/', { method: 'POST', body: data });
  return { body: new Uint8Array(await encoded.arrayBuffer()), type: encoded.headers.get('content-type')! };
}
/** An upload whose body is never sent: `pulled` stays 0 while nothing reads it. */
function unread(app: ReturnType<typeof fixture>['app'], route: Route, gym = 'a') {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({ pull() { pulled++; } }, { highWaterMark: 0 });
  const reply = app.request(paths[route], { method: route === 'proof' ? 'PUT' : 'POST', body, duplex: 'half', headers: { 'x-gym': gym,
    'content-type': 'multipart/form-data; boundary=x', 'content-length': String(10 * 1024 * 1024), 'x-portal-household': householdId } } as RequestInit);
  return { reply: Promise.resolve(reply), pulled: () => pulled };
}
async function expectBusy(reply: Response) {
  expect(reply.status).toBe(429);
  expect(reply.headers.get('Retry-After')).toBe('1');
  expect(await reply.json()).toMatchObject({ error: { code: 'rate_limited', message: 'The server is busy with other files. Wait a moment, then try again.',
    details: { reason: ['busy'] } } });
}

it.each(['proof', 'own', 'portal', 'display'] as const)('refuses an upload over the gym\'s limit before its body is read (%s)', async route => {
  const f = fixture();
  for (let index = 0; index < uploadLimits.perGym; index++) await f.start('own');
  const extra = unread(f.app, route);
  await expectBusy(await extra.reply);
  expect(extra.pulled()).toBe(0);
});
it('shares one limit between the routes, leaves a second gym its uploads and holds the install to its own limit', async () => {
  const f = fixture(), routes = ['proof', 'own', 'portal', 'display'] as const;
  const gyms = Array.from({ length: uploadLimits.install }, (_, index) => 'gym' + Math.floor(index / uploadLimits.perGym));
  for (const [index, gym] of gyms.entries()) await f.start(routes[index % routes.length]!, gym);
  // The first gym is at its limit and the rest fill the install's: neither it nor a gym with none running gets another.
  for (const gym of ['gym0', 'another']) {
    const extra = unread(f.app, 'own', gym);
    await expectBusy(await extra.reply);
    expect(extra.pulled()).toBe(0);
  }
  f.held[0]!.finish();
  await vi.waitFor(async () => { await f.start('own', 'another'); });
});
it('lets a second gym upload while the first is at its limit', async () => {
  const f = fixture();
  for (let index = 0; index < uploadLimits.perGym; index++) await f.start('own', 'a');
  await expectBusy(await f.send('own', { gym: 'a' }));
  f.answerAtOnce();
  expect((await f.send('own', { gym: 'b' })).status).toBe(200);
});
it('gives a login one large upload at a time, so it can\'t hold every slot of its gym', async () => {
  const f = fixture(), first = await f.start('own', 'a', 'slow');
  await expectBusy(await f.send('display', { user: 'slow' }));
  const other = await f.start('own', 'a', 'other');
  first.finish(); other.finish();
  expect([(await first.reply).status, (await other.reply).status]).toEqual([200, 200]);
  f.answerAtOnce();
  expect((await f.send('own', { user: 'slow' })).status).toBe(200);
});
it('takes a small submission while the gym is at its limit', async () => {
  const f = fixture();
  for (let index = 0; index < uploadLimits.perGym; index++) await f.start('own');
  f.answerAtOnce();
  expect((await f.send('own', { size: 1000 })).status).toBe(200);
  await expectBusy(await f.send('own'));
});
it('frees the slot after a success, a refusal by the service, a thrown error, an unusable form and an oversized body', async () => {
  const f = fixture();
  // The gym keeps one slot free throughout, so any end that kept its slot refuses the next upload.
  for (let index = 1; index < uploadLimits.perGym; index++) await f.start('own');
  const success = await f.start('own');
  success.finish();
  expect((await success.reply).status).toBe(200);
  const refused = await f.start('own');
  refused.fail(proofTooLarge());
  expect((await refused.reply).status).toBe(400);
  const thrown = await f.start('own');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  thrown.fail(new Error('storage is down'));
  expect((await thrown.reply).status).toBe(500);
  vi.restoreAllMocks();
  const unusable = await f.app.request(paths.own, { method: 'POST', body: new Uint8Array(smallUploadBytes + 1),
    headers: { 'content-type': 'multipart/form-data; boundary=x', 'content-length': String(smallUploadBytes + 1), 'x-gym': 'a' } });
  expect(unusable.status).toBe(400);
  expect((await f.send('own', { size: 11 * 1024 * 1024 })).status).toBe(400);
  const last = await f.start('own');
  await expectBusy(await f.send('own'));
  last.finish();
  expect((await last.reply).status).toBe(200);
});
it('frees the slot when the client drops the connection halfway through its body', async () => {
  let reading = () => {};
  const started = new Promise<void>(resolve => { reading = resolve; });
  const app = new Hono<RequestEnvironment>();
  app.onError(errorHandler);
  app.post('/upload', async (context, next) => {
    context.set('context', { gym: { gymId: 'a' }, principal: { kind: 'anonymous' }, requestId: 'upload-test' } as RequestContext);
    await next();
  }, createUploadLimit({ install: 2, perGym: 1 }), async context => {
    reading();
    await context.req.formData();
    return context.body(null, 204);
  });
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  cleanups.push(() => new Promise(resolve => { server.close(resolve); }));
  if (!server.listening) await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  cleanups.push(async () => { vi.restoreAllMocks(); });
  const client = httpRequest({ host: '127.0.0.1', port, path: '/upload', method: 'POST', headers: {
    'content-type': 'multipart/form-data; boundary=x', 'content-length': String(10 * 1024 * 1024) } });
  client.on('error', () => undefined);
  client.write(new Uint8Array(64 * 1024));
  await started;
  const { body, type } = await form('own', smallUploadBytes + 1);
  const upload = () => fetch(`http://127.0.0.1:${port}/upload`, { method: 'POST', body, headers: { 'content-type': type } });
  // The half-sent upload holds the gym's only slot until its connection is gone.
  await expectBusy(await upload());
  client.destroy();
  await vi.waitFor(async () => { expect((await upload()).status).toBe(204); }, { timeout: 5000 });
});
it('refuses limits that would let one gym take every slot', () => {
  expect(() => createUploadLimit({ install: 2, perGym: 2 })).toThrow('below the install');
  expect(() => createUploadLimit({ install: 2, perGym: 0 })).toThrow('positive integer');
  expect(uploadLimits.perGym).toBeLessThan(uploadLimits.install);
});
