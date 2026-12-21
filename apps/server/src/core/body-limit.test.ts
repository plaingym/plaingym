// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import type { MiddlewareHandler } from 'hono';
import { credentialSubmissionContracts, portalCredentialContracts, waiverContracts, websiteContracts } from '@plaingym/shared/contracts';
import { createApp } from './app.js';
import { areaContributions } from './registry-areas.js';
import type { Principal } from './context.js';
import type { RouteRegistration } from './registry.js';
/* eslint-disable no-restricted-imports -- The feature module's routes have limits of their own, so these tests need them too. */
import { websiteModule } from '../modules/website/index.js';
import { createDesignSettingsRoutes } from '../modules/website/design.routes.js';
import type { DesignService } from '../modules/website/design.service.js';
/* eslint-enable no-restricted-imports */
import { createCredentialSubmissionsRoutes } from '../areas/credentials/submissions.routes.js';
import type { CredentialSubmissionsService } from '../areas/credentials/submissions.js';
import { createPortalCredentialRoutes } from '../areas/portal/credentials.routes.js';
import type { PortalCredentialService } from '../areas/portal/credentials.js';
import { TestClock } from './clock.js';
import { defaultBodyLimits, websiteDesignAssetBytes } from './body-limit.js';
import { proofTooLarge, proofUploadBytes } from '../areas/credentials/proofs.js';
import { documentUploadBytes } from '../areas/displays/documents.js';
import { documentByteLimit } from '../infra/pdf/document.js';

/** Every cap a route sets for itself with `bodyLimit`, found from the middleware it returns. */
const ownCaps = vi.hoisted(() => new WeakMap<object, number>());
vi.mock('hono/body-limit', async (importOriginal) => {
  const original = await importOriginal<typeof import('hono/body-limit')>();
  return { ...original, bodyLimit: (options: Parameters<typeof original.bodyLimit>[0]) => {
    const middleware = original.bodyLimit(options);
    ownCaps.set(middleware, (options as { maxSize: number }).maxSize);
    return middleware;
  } };
});

function fixture(routes: readonly RouteRegistration[] = [], principal: Principal = { kind: 'anonymous' }) {
  let reached = 0;
  const app = createApp({ clock: new TestClock('2026-01-01T00:00:00Z'), contributions: { routes },
    resolveGym: async (context, next) => {
      context.set('context', { ...context.get('context'), gym: { gymId: 'gym', timezone: 'UTC', enabledModules: new Set() } });
      await next();
    },
    // Stands in for the auth dispatch, which parses the body itself.
    session: async (context, next) => {
      if (context.req.path.startsWith('/api/auth/')) { reached++; return context.json({ bytes: (await context.req.arrayBuffer()).byteLength }); }
      context.set('context', { ...context.get('context'), principal });
      await next();
    },
    authorize: () => async (_context, next) => { await next(); },
    rateLimit: { peerAddress: () => '127.0.0.1' },
  });
  app.post('/api/imports/uploads', async (context) => context.json({ bytes: (await context.req.arrayBuffer()).byteLength }));
  app.post('/api/members', async (context) => context.json({ bytes: (await context.req.arrayBuffer()).byteLength }));
  return { app, reached: () => reached };
}
const post = (app: ReturnType<typeof fixture>['app'], path: string, body: BodyInit, headers: Record<string, string> = {}) =>
  app.request(path, { method: 'POST', body, headers: { 'content-type': 'application/json',
    'content-length': String(typeof body === 'string' ? Buffer.byteLength(body) : (body as Uint8Array).byteLength), ...headers } });
/** A chunked body that counts how much of it the server pulled. */
function chunked(chunks: number, size: number) {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({ pull(controller) {
    if (pulled >= chunks) { controller.close(); return; }
    pulled++; controller.enqueue(new Uint8Array(size));
  } });
  return { body, pulled: () => pulled };
}

it('refuses an oversized login body before the auth handler reads it', async () => {
  const { app, reached } = fixture();
  const response = await post(app, '/api/auth/sign-in/email', 'x'.repeat(64 * 1024 + 1));
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
  expect(reached()).toBe(0);
  expect((await post(app, '/api/auth/sign-in/email', '{"email":"a@example.test"}')).status).toBe(200);
  expect(reached()).toBe(1);
});
it('stops reading a chunked body at the limit', async () => {
  const { app, reached } = fixture();
  const stream = chunked(1000, 16 * 1024);
  const response = await app.request('/api/auth/sign-in/email', { method: 'POST', body: stream.body, duplex: 'half' } as RequestInit);
  expect(response.status).toBe(400);
  expect(stream.pulled()).toBeLessThan(10);
  expect(reached()).toBe(0);
});
it.each(['/join', '/join/signatures', '/api/imports/uploads'])('refuses an unframed %s body without pulling it', async (path) => {
  const { app } = fixture();
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({ pull() { pulled++; } }, { highWaterMark: 0 });
  const response = await app.request(path, { method: 'POST', body, duplex: 'half' } as RequestInit);
  expect(response.status).toBe(400);
  expect(await response.text()).toContain('Content-Length required');
  expect(pulled).toBe(0);
});
it('refuses transfer encoding even alongside a declared length before pulling the join body', async () => {
  const { app } = fixture();
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({ pull() { pulled++; } }, { highWaterMark: 0 });
  const response = await app.request('/join', { method: 'POST', body, duplex: 'half',
    headers: { 'transfer-encoding': 'chunked', 'content-length': '1' } } as RequestInit);
  expect(response.status).toBe(400);
  expect(pulled).toBe(0);
});
it('applies the default cap elsewhere and the CSV cap to uploads only', async () => {
  const { app } = fixture();
  const twoMegabytes = new Uint8Array(2 * 1024 * 1024);
  expect((await post(app, '/api/members', twoMegabytes)).status).toBe(400);
  expect((await post(app, '/api/members', new Uint8Array(defaultBodyLimits.default))).status).toBe(200);
  expect(await (await post(app, '/api/imports/uploads', twoMegabytes)).json()).toEqual({ bytes: twoMegabytes.length });
  expect((await post(app, '/api/imports/uploads', new Uint8Array(defaultBodyLimits.routes['/api/imports/uploads']! + 1))).status).toBe(400);
});
it('answers an oversized display document upload with the route\'s own reason, and other routes as before', async () => {
  const { app } = fixture();
  app.post('/api/displays/document-files', async (context) => context.json({ bytes: (await context.req.arrayBuffer()).byteLength }));
  const response = await post(app, '/api/displays/document-files', new Uint8Array(documentUploadBytes + 1));
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: 'invalid_request', message: 'The file must be no larger than 10 MiB.' } });
  expect(await (await post(app, '/api/displays/document-files', new Uint8Array(documentUploadBytes))).json()).toEqual({ bytes: documentUploadBytes });
  // A credential's proof upload answers with its own reason too.
  const proof = await post(app, `/api/credentials/proofs/${crypto.randomUUID()}`, new Uint8Array(proofUploadBytes + 1));
  expect(proof.status).toBe(400);
  expect(await proof.json()).toMatchObject({ error: { code: 'invalid_request', details: { reason: ['too_large'] } } });
  // A waiver's PDF carries a reason the admin words itself, since this limit runs before the language is known.
  const waiver = await post(app, waiverContracts.uploadDocument.path, new Uint8Array(documentByteLimit + 1), { 'content-type': 'application/pdf' });
  expect(waiver.status).toBe(400);
  expect(await waiver.json()).toMatchObject({ error: { code: 'invalid_request', details: { reason: ['too_large'] } } });
  const other = await post(app, '/api/members', new Uint8Array(defaultBodyLimits.default + 1));
  expect(other.status).toBe(400);
  expect(await other.json()).toMatchObject({ error: { code: 'invalid_request', message: 'Request too large' } });
});
const typeId = '00000000-0000-7000-8000-000000000001', memberId = '00000000-0000-7000-8000-000000000002';
const householdId = '00000000-0000-7000-8000-000000000003';
const staff: Principal = { kind: 'staff', userId: 'staff', gymId: 'gym', roles: ['owner'] };
const member: Principal = { kind: 'member', userId: 'member', scope: { gymId: 'gym', householdId, role: 'member', memberId } };
/** The routes as registered, over services that record the file they are given. */
function uploads() {
  const files: number[] = [];
  const submitted = (bytes: Uint8Array | null) => {
    files.push(bytes!.byteLength);
    return Promise.resolve({ data: { id: memberId, typeId, number: null, issuedOn: null, expiresOn: null, status: 'pending' as const, state: 'pending' as const,
      hasProof: true, rejectionReason: null, verifiedAt: null, createdAt: '2026-01-01T00:00:00.000Z' } });
  };
  const own = { submitOwn: (_actor: unknown, _input: unknown, bytes: Uint8Array | null) => submitted(bytes) } as unknown as CredentialSubmissionsService;
  const portal = { submit: (_identity: unknown, _input: unknown, bytes: Uint8Array | null) => submitted(bytes) } as unknown as PortalCredentialService;
  const designs = { uploadAsset: (_context: unknown, input: { base64: string }) => {
    files.push(Buffer.from(input.base64, 'base64').byteLength);
    return Promise.resolve({ draft: null, published: null, previous: null });
  } } as unknown as DesignService;
  const unused = () => Promise.reject(new Error('not used'));
  return { files, routes: [...createCredentialSubmissionsRoutes(own), ...createPortalCredentialRoutes(portal),
    ...createDesignSettingsRoutes({ designs: () => designs, preview: unused, kit: unused })] };
}
async function form(fields: Record<string, string>, size: number) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  data.set('file', new Blob([new Uint8Array(size)]), 'card.jpg');
  const encoded = new Request('http://localhost/', { method: 'POST', body: data });
  return { body: new Uint8Array(await encoded.arrayBuffer()), type: encoded.headers.get('content-type')! };
}
it.each([
  ['a staff member\'s', credentialSubmissionContracts.submitOwn.path, staff, { typeId }],
  ['a member\'s', portalCredentialContracts.submit.path, member, { typeId, memberId }],
] as const)('takes %s own 3 MB proof and refuses one over the proof size with the proof\'s message', async (_who, path, principal, fields) => {
  const { files, routes } = uploads(), { app } = fixture(routes, principal);
  const send = async (size: number) => {
    const { body, type } = await form(fields, size);
    return post(app, path, body, { 'content-type': type, 'x-portal-household': householdId });
  };
  const taken = await send(3_000_000);
  expect(taken.status, await taken.clone().text()).toBe(200);
  expect(files).toEqual([3_000_000]);
  const refused = await send(proofUploadBytes + 1);
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: { code: 'invalid_request', message: proofTooLarge().message, details: { reason: ['too_large'] } } });
  expect(files).toHaveLength(1);
});
it('takes a 1.5 MB website design image and refuses one over the route\'s own limit', async () => {
  const { files, routes } = uploads(), { app } = fixture(routes, staff);
  const send = (size: number) => post(app, websiteContracts.uploadDesignAsset.path,
    JSON.stringify({ revision: null, name: 'hero.jpg', base64: Buffer.alloc(size).toString('base64') }));
  const taken = await send(1_500_000);
  expect(taken.status, await taken.clone().text()).toBe(200);
  expect(files).toEqual([1_500_000]);
  const refused = await send(websiteDesignAssetBytes);
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: { code: 'invalid_request', message: 'Request too large' } });
  expect(files).toHaveLength(1);
});
it('has a body limit entry at least as large as every registered route\'s own limit above the default', () => {
  const routes = [...(areaContributions.routes ?? []), ...websiteModule.routes, ...websiteModule.settingsRoutes];
  const tableFor = (path: string) => Object.entries(defaultBodyLimits.routes).find(([key]) => key.endsWith('/*')
    ? path === key.slice(0, -2) || path.startsWith(key.slice(0, -1)) : path === key)?.[1] ?? defaultBodyLimits.default;
  const missing: string[] = [];
  let seen = 0;
  for (const { definition } of routes) {
    const middleware = ([] as unknown[]).concat(definition.middleware ?? []) as MiddlewareHandler[];
    const own = Math.max(0, ...middleware.map((entry) => ownCaps.get(entry) ?? 0));
    if (own <= defaultBodyLimits.default) continue;
    seen++;
    // A path parameter is any non-empty segment.
    const path = definition.path.replace(/\{[^}]+\}/g, 'x');
    if (tableFor(path) < own) missing.push(`${definition.method} ${definition.path} (${own})`);
  }
  expect(seen).toBeGreaterThan(5);
  expect(missing).toEqual([]);
});
