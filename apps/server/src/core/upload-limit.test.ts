// SPDX-License-Identifier: AGPL-3.0-only
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import { credentialSubmissionContracts, portalCredentialContracts, waiverContracts } from '@plaingym/shared/contracts';
import { createCredentialProofsRoutes } from '../areas/credentials/proofs.routes.js';
import { proofTooLarge, type CredentialProofsService } from '../areas/credentials/proofs.js';
import { createCredentialSubmissionsRoutes } from '../areas/credentials/submissions.routes.js';
import type { CredentialSubmissionsService } from '../areas/credentials/submissions.js';
import { createDocumentRoutes } from '../areas/displays/documents.routes.js';
import type { DisplayDocumentService } from '../areas/displays/documents.js';
import { createPortalCredentialRoutes } from '../areas/portal/credentials.routes.js';
import type { PortalCredentialService } from '../areas/portal/credentials.js';
import type { WaiversService } from '../areas/waivers/waivers.js';
import { createWaiverRoutes } from '../areas/waivers/waivers.routes.js';
import { listen } from '../listen.js';
import { createApp } from './app.js';
import { TestClock } from './clock.js';
import type { Principal, RequestContext, RequestEnvironment } from './context.js';
import { errorHandler } from './errors.js';
import { setLogSink } from './log.js';
import { createUploadLimit, smallUploadBytes, uploadLimits, uploadPace, type UploadPace } from './upload-limit.js';

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const typeId = id(1), memberId = id(2), householdId = id(3), recordId = id(4);
const paths = { proof: `/api/credentials/proofs/${recordId}`, own: credentialSubmissionContracts.submitOwn.path,
  portal: portalCredentialContracts.submit.path, display: '/api/displays/document-files', waiver: waiverContracts.uploadDocument.path };
type Route = keyof typeof paths;
/** Every route that shares the limit, with the uploads a minute its own budget allows. */
const budgets: Record<Route, number> = { proof: 20, own: 10, portal: 10, display: 10, waiver: 10 };
const allRoutes = Object.keys(budgets) as Route[];
const submitted = { data: { id: memberId, typeId, number: null, issuedOn: null, expiresOn: null, status: 'pending' as const, state: 'pending' as const,
  hasProof: true, rejectionReason: null, verifiedAt: null, createdAt: '2026-01-01T00:00:00.000Z' } };

/**
 * The five upload routes in the app, their services held open until released. The shared limit counts for the whole
 * process, so every test releases what it holds. `X-Gym` names the request's gym, and `X-User` its login (a new one
 * for each request without it). Each request comes from an address of its own, so no budget per address answers before
 * the upload limit, unless `oneAddress` is set.
 */
function fixture({ oneAddress = false } = {}) {
  const held: { finish: () => void; fail: (error: Error) => void }[] = [];
  const hold = <T>(value: T) => new Promise<T>((resolve, reject) => { held.push({ finish: () => resolve(value), fail: reject }); });
  let holding = true;
  const answer = <T>(value: T) => holding ? hold(value) : Promise.resolve(value);
  const proofs = { exists: () => Promise.resolve(), attach: () => answer({ data: {} }) } as unknown as CredentialProofsService;
  const own = { submitOwn: () => answer(submitted) } as unknown as CredentialSubmissionsService;
  const portal = { submit: () => answer(submitted) } as unknown as PortalCredentialService;
  const display = { uploadFile: () => answer({ key: 'gym/file.pdf', hash: 'a'.repeat(64), pages: 1, bytes: 1 }) } as unknown as DisplayDocumentService;
  const waivers = { uploadDocument: () => answer({ key: 'gym/file.pdf', hash: 'a'.repeat(64), pages: 1, bytes: 1 }) } as unknown as WaiversService;
  let address = 0, users = 0;
  const app = createApp({ clock: new TestClock('2026-01-01T00:00:00Z'),
    contributions: { routes: [...createCredentialProofsRoutes(proofs), ...createCredentialSubmissionsRoutes(own), ...createPortalCredentialRoutes(portal),
      ...createDocumentRoutes({ service: () => display, access: async (_context, next) => { await next(); } }), ...createWaiverRoutes(waivers)] },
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
    rateLimit: { peerAddress: () => `198.51.100.${oneAddress ? 1 : ++address % 250}` },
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
  return { app, held, sent, send, start, answerAtOnce: () => { holding = false; } };
}
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function form(route: Route, size: number) {
  if (route === 'waiver') return { body: new Uint8Array(size), type: 'application/pdf' };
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
    'content-type': route === 'waiver' ? 'application/pdf' : 'multipart/form-data; boundary=x', 'content-length': String(10 * 1024 * 1024), 'x-portal-household': householdId } } as RequestInit);
  return { reply: Promise.resolve(reply), pulled: () => pulled };
}
async function expectBusy(reply: Response) {
  expect(reply.status).toBe(429);
  expect(reply.headers.get('Retry-After')).toBe('1');
  expect(await reply.json()).toMatchObject({ error: { code: 'rate_limited', message: 'The server is busy with other files. Wait a moment, then try again.',
    details: { reason: ['busy'] } } });
}

it.each(allRoutes)('refuses an upload over the gym\'s limit before its body is read (%s)', async route => {
  const f = fixture();
  for (let index = 0; index < uploadLimits.perGym; index++) await f.start(route);
  const extra = unread(f.app, route);
  await expectBusy(await extra.reply);
  expect(extra.pulled()).toBe(0);
});
it.each(allRoutes)('leaves the route\'s budget alone when it answers busy, and still ends it with a plain 429 (%s)', async route => {
  const f = fixture({ oneAddress: true }), gym = 'budget-' + route;
  // Two uploads on another route fill the gym, so this route's whole budget is left.
  for (let index = 0; index < uploadLimits.perGym; index++) await f.start(route === 'display' ? 'waiver' : 'display', gym);
  for (let index = 0; index < budgets[route] + 1; index++) await expectBusy(await unread(f.app, route, gym).reply);
  f.answerAtOnce();
  f.held.splice(0).forEach(({ finish }) => finish());
  await Promise.all(f.sent);
  // The large one took a slot again; the service's stand-in answer for a proof isn't a whole record, hence not 200.
  for (let index = 0; index < budgets[route]; index++)
    expect((await f.send(route, { gym, ...(index ? { size: 1000 } : {}) })).status).toBe(route === 'proof' ? 400 : 200);
  const over = await f.send(route, { gym });
  expect(over.status).toBe(429);
  expect((await over.json() as { error: { details?: unknown } }).error.details).toBeUndefined();
});
it('shares one limit between the routes, leaves a second gym its uploads and holds the install to its own limit', async () => {
  const f = fixture(), routes = allRoutes;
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
/** The server as the process starts it, with one slot for each gym. `/form` reads a multipart body, `/raw` the bytes; both answer the file's size. */
async function realServer(pace?: UploadPace) {
  let reading = () => {};
  const started = new Promise<void>(resolve => { reading = resolve; });
  const app = new Hono<RequestEnvironment>();
  app.onError(errorHandler);
  app.use(async (context, next) => {
    context.set('context', { gym: { gymId: 'a' }, principal: { kind: 'anonymous' }, clock: new TestClock('2026-01-01T00:00:00Z'),
      requestId: 'upload-test' } as unknown as RequestContext);
    await next();
  }, createUploadLimit({ install: 2, perGym: 1 }, pace));
  app.post('/form', async context => {
    reading();
    return context.text(String(((await context.req.formData()).get('file') as File).size));
  });
  app.post('/raw', async context => { reading(); return context.text(String((await context.req.arrayBuffer()).byteLength)); });
  const server = listen({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => undefined);
  cleanups.push(() => new Promise(resolve => { server.close(resolve); }));
  if (!server.listening) await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  cleanups.push(async () => { vi.restoreAllMocks(); });
  /** Starts a 10 MiB upload and leaves sending its body to the test. */
  const begin = (path: '/form' | '/raw', type: string, length = 10 * 1024 * 1024) => {
    const client = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': type, 'content-length': String(length) } });
    client.on('error', () => undefined);
    cleanups.push(async () => { client.destroy(); });
    const answer = new Promise<{ status: number; body: string }>(resolve => {
      client.on('response', async response => {
        let body = '';
        for await (const chunk of response.setEncoding('utf8')) body += chunk;
        resolve({ status: response.statusCode!, body });
      });
    });
    return { client, answer };
  };
  const { body, type } = await form('own', smallUploadBytes + 1);
  const upload = () => fetch(`http://127.0.0.1:${port}/form`, { method: 'POST', body, headers: { 'content-type': type } });
  return { started, begin, upload };
}
it('frees the slot when the client drops the connection halfway through its body', async () => {
  const { started, begin, upload } = await realServer();
  const { client } = begin('/form', 'multipart/form-data; boundary=x');
  client.write(new Uint8Array(64 * 1024));
  await started;
  // The half-sent upload holds the gym's only slot until its connection is gone.
  await expectBusy(await upload());
  client.destroy();
  await vi.waitFor(async () => { expect((await upload()).status).toBe(200); }, { timeout: 5000 });
});
it.each([['/form', 'multipart/form-data; boundary=x'], ['/raw', 'application/pdf']] as const)(
  'ends an upload that sends a few bytes at a time, says why and frees its slot at once (%s)', async (path, type) => {
    const { started, begin, upload } = await realServer({ graceMs: 500, bytesPerSecond: 1024 * 1024 });
    const { client, answer } = begin(path, type), from = performance.now();
    client.write(new Uint8Array(64 * 1024));
    const trickle = setInterval(() => { client.write('abc'); }, 20);
    cleanups.push(async () => { clearInterval(trickle); });
    await started;
    await expectBusy(await upload());
    const { status, body } = await answer;
    // The client is still sending: the slot is free because the upload was ended, not because it left.
    expect((await upload()).status).toBe(200);
    expect(performance.now() - from).toBeGreaterThan(450);
    // Browsers send an upload again on a 408.
    expect(status).toBe(400);
    expect(JSON.parse(body)).toEqual({ requestId: 'upload-test', error: { code: 'invalid_request', details: { reason: ['too_slow'] },
      message: 'The file was arriving too slowly, so the upload was stopped. Try again on a faster connection, or send a smaller file.' } });
  });
it('ends an upload that starts fast and then stalls once its average is too low', async () => {
  const { begin } = await realServer({ graceMs: 100, bytesPerSecond: 4 * 1024 * 1024 });
  const { client, answer } = begin('/raw', 'application/pdf'), from = performance.now();
  client.write(new Uint8Array(4 * 1024 * 1024));
  expect(JSON.parse((await answer).body)).toMatchObject({ error: { details: { reason: ['too_slow'] } } });
  // Four MiB sent at once buy it a second.
  expect(performance.now() - from).toBeGreaterThan(900);
});
it('takes a slow but steady 10 MiB upload', async () => {
  const { begin } = await realServer({ graceMs: 500, bytesPerSecond: 1024 * 1024 });
  const { client, answer } = begin('/raw', 'application/pdf'), from = performance.now();
  // 40 pieces of 256 KiB, 75 ms apart: about 3 MiB a second, for six times the grace period.
  for (let piece = 0; piece < 40; piece++) { client.write(new Uint8Array(256 * 1024)); await sleep(75); }
  expect(await answer).toEqual({ status: 200, body: String(10 * 1024 * 1024) });
  expect(performance.now() - from).toBeGreaterThan(2000);
}, 15_000);
/**
 * The limit alone, with the shipped limits, a clock the test moves and a short grace period. `slow` never sends its body,
 * so its upload is ended; `hold` is read and keeps its place until released; `quick` is answered at once.
 */
function limiter() {
  const clock = new TestClock('2026-01-01T00:00:00Z'), held: (() => void)[] = [];
  const app = new Hono<RequestEnvironment>();
  app.onError(errorHandler);
  app.use(async (context, next) => {
    const gymId = context.req.header('x-gym')!;
    context.set('context', { gym: { gymId }, principal: { kind: 'staff', userId: context.req.header('x-user')!, gymId, roles: ['owner'] },
      clock, requestId: 'upload-test' } as unknown as RequestContext);
    await next();
  }, createUploadLimit(uploadLimits, { graceMs: 200, bytesPerSecond: 1024 * 1024 * 1024 }));
  app.post('/', async context => {
    await context.req.arrayBuffer();
    if (context.req.header('x-hold')) await new Promise<void>(resolve => { held.push(resolve); });
    return context.text('taken');
  });
  const body = new Uint8Array(smallUploadBytes + 1);
  const send = (user: string, gym: string, sent: BodyInit, hold = false) => Promise.resolve(app.request('/', { method: 'POST', body: sent, duplex: 'half',
    headers: { 'content-length': String(body.byteLength), 'x-user': user, 'x-gym': gym, ...(hold ? { 'x-hold': '1' } : {}) } } as RequestInit));
  const quick = (user: string, gym = 'a') => send(user, gym, body);
  const slow = (user: string, gym = 'a') => send(user, gym, new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}) }, { highWaterMark: 0 }));
  const hold = async (user: string, gym = 'a') => {
    const before = held.length, reply = send(user, gym, body, true);
    await vi.waitFor(() => { expect(held).toHaveLength(before + 1); });
    cleanups.push(async () => { held[before]!(); await reply; });
    return { reply, finish: held[before]! };
  };
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  cleanups.push(async () => { vi.restoreAllMocks(); });
  return { clock, quick, slow, hold };
}
/** The log lines written from now until the test ends. */
function captureLog() {
  const lines: string[] = [], previous = setLogSink(line => { lines.push(line); });
  cleanups.push(async () => { setLogSink(previous); });
  return lines;
}
async function expectTooSlow(...replies: Promise<Response>[]) {
  for (const reply of replies) expect(await (await reply).json()).toMatchObject({ error: { details: { reason: ['too_slow'] } } });
}

it('keeps two logins that send slowly from holding both of a gym\'s places, so a third gets in', async () => {
  const { slow, hold, quick } = limiter();
  // Before either has been ended, they take both places.
  const first = [slow('first'), slow('second')];
  await expectBusy(await quick('third'));
  await expectTooSlow(...first);
  // Both start again: the one that comes first gets a place, the other can't have the last one.
  const again = slow('first');
  await expectBusy(await slow('second'));
  const third = await hold('third');
  third.finish();
  expect((await third.reply).status).toBe(200);
  await expectTooSlow(again);
});
it('lets a login whose upload was too slow upload as before while both places are free', async () => {
  const { slow, hold, quick } = limiter();
  await expectTooSlow(slow('slow'));
  for (let index = 0; index < 3; index++) expect((await quick('slow')).status).toBe(200);
  // With one place taken it can't have the other; a login that was never too slow can.
  await hold('other');
  await expectBusy(await quick('slow'));
  expect((await quick('third')).status).toBe(200);
});
it('forgets a too-slow upload after two minutes, counted from when it was ended', async () => {
  const { clock, slow, hold, quick } = limiter();
  await expectTooSlow(slow('first'));
  clock.advance(60_000);
  await expectTooSlow(slow('second'));
  await hold('other');
  clock.advance(60_000 - 1);
  await expectBusy(await quick('first'));
  clock.advance(1);
  expect((await quick('first')).status).toBe(200);
  await expectBusy(await quick('second'));
  clock.advance(60_000);
  expect((await quick('second')).status).toBe(200);
});
it('keeps a slow login of one gym from affecting another gym', async () => {
  const { slow, hold, quick } = limiter();
  await expectTooSlow(slow('same', 'a'));
  await hold('other', 'b');
  // The same login, in the gym where none of its uploads was too slow, takes the last place.
  expect((await quick('same', 'b')).status).toBe(200);
  await hold('other', 'a');
  await expectBusy(await quick('same', 'a'));
});
it('keeps the process\'s last place from slow logins of several gyms, for two minutes', async () => {
  const { clock, slow, hold, quick } = limiter();
  const logins = [['one', 'a'], ['two', 'b'], ['three', 'c'], ['four', 'd']] as const;
  await expectTooSlow(...logins.map(([user, gym]) => slow(user, gym)));
  // Each starts again with nothing running in its own gym: three get places, and the fourth would leave none.
  for (const [user, gym] of logins.slice(0, 3)) await hold(user, gym);
  await expectBusy(await quick('four', 'd'));
  // A login that was never too slow takes it, in that gym or another.
  expect((await quick('other', 'd')).status).toBe(200);
  expect((await quick('other', 'e')).status).toBe(200);
  clock.advance(2 * 60_000 - 1);
  await expectBusy(await quick('four', 'd'));
  clock.advance(1);
  expect((await quick('four', 'd')).status).toBe(200);
});
it('keeps the process\'s last place from a login that was too slow in another gym', async () => {
  const { clock, slow, hold, quick } = limiter();
  await expectTooSlow(slow('same', 'a'));
  for (const gym of ['a', 'b', 'c']) await hold('other', gym);
  // The person signs in with the same login at every gym of the install.
  await expectBusy(await quick('same', 'd'));
  expect((await quick('third', 'd')).status).toBe(200);
  clock.advance(2 * 60_000);
  expect((await quick('same', 'd')).status).toBe(200);
});
it('logs an upload ended as too slow as a refusal, not as an error', async () => {
  const { begin } = await realServer({ graceMs: 100, bytesPerSecond: 1024 * 1024 });
  const lines = captureLog();
  // A route that reads the bytes, then one that reads a form: each in turn has the gym's only place.
  for (const [path, type] of [['/raw', 'application/pdf'], ['/form', 'multipart/form-data; boundary=x']] as const) {
    const { client, answer } = begin(path, type);
    client.write(new Uint8Array(1024));
    expect(JSON.parse((await answer).body)).toMatchObject({ error: { details: { reason: ['too_slow'] } } });
  }
  expect(lines.map(line => JSON.parse(line) as Record<string, unknown>)).toEqual(['/raw', '/form'].map(route =>
    ({ time: expect.any(String), level: 'info', event: 'upload.too_slow', requestId: 'upload-test', method: 'POST', route })));
});
it('still logs another failed body read as an error', async () => {
  const { started, begin } = await realServer();
  const lines = captureLog(), { client } = begin('/raw', 'application/pdf');
  client.write(new Uint8Array(64 * 1024));
  await started;
  client.destroy();
  await vi.waitFor(() => { expect(lines).toHaveLength(1); }, { timeout: 5000 });
  expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'error', event: 'http.unhandled', route: '/raw', error: { frames: expect.any(Array) } });
});
it('lets a 10 MiB file take a little over four minutes', () => {
  const seconds = 10 * 1024 * 1024 / uploadPace.bytesPerSecond;
  expect(uploadPace.graceMs).toBe(30_000);
  // Node ends any request after five minutes.
  expect(seconds).toBeGreaterThan(240);
  expect(seconds).toBeLessThan(300);
});
it('refuses limits that would let one gym take every slot', () => {
  expect(() => createUploadLimit({ install: 2, perGym: 2 })).toThrow('below the install');
  expect(() => createUploadLimit({ install: 2, perGym: 0 })).toThrow('positive integer');
  expect(() => createUploadLimit(uploadLimits, { graceMs: 1000, bytesPerSecond: 0 })).toThrow('pace must be positive');
  expect(uploadLimits.perGym).toBeLessThan(uploadLimits.install);
});
