// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Hono, type MiddlewareHandler } from 'hono';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { operatorApiPrefix, operatorContracts, operatorDocumentContract } from '@plaingym/shared/contracts';
import { createApp } from '../../core/app.js';
import type { RequestContext, RequestEnvironment } from '../../core/context.js';
import { setLogSink } from '../../core/log.js';
import type { SharedRateLimitStore } from '../../core/rate-limit.js';
import { createIntakeRateLimitStore } from '../../core/rate-limit-store.js';
import { createServerRegistry, route, type PermissionMiddleware } from '../../core/registry.js';
import { areaContributions } from '../../core/registry-areas.js';
import { createOperatorApi, operatorRoute } from './operator.js';
import { operatorFailureLimit, operatorTokenMinLength } from './token.js';
import { createTwoGyms, gymRows, operatorTestApi, operatorTestToken, type TestGym } from './fixture.test-helper.js';

const database = useTestDatabase();
let a: TestGym, b: TestGym;
beforeAll(async () => { ({ a, b } = await createTwoGyms(database)); });
afterEach(() => { vi.unstubAllEnvs(); });

const services = { createGym: vi.fn(), gymDelete: { remove: vi.fn() } };
/** Every operator contract and the document, with gym A's ID and hostname in its path. */
const operatorRequests = () => [...Object.values(operatorContracts), operatorDocumentContract].map((contract) => ({
  method: contract.method.toUpperCase(), path: contract.path.replace('{gymId}', a.id).replace('{hostname}', a.hostname),
}));
const allow: PermissionMiddleware = () => async (_context, next) => { await next(); };
const pass: MiddlewareHandler<RequestEnvironment> = async (_context, next) => { await next(); };
/** The gym app with every area's routes; its one gym is A. */
function gymApp(tenancy: 'single' | 'multi') {
  return createApp({ tenancy, contributions: areaContributions, session: pass, authorize: allow,
    resolveGym: async (context, next) => {
      context.set('context', { ...context.get('context'), gym: { gymId: a.id, timezone: 'UTC', enabledModules: new Set() } });
      await next();
    } });
}
const operations = (document: { paths: Record<string, Record<string, unknown>> }) =>
  Object.entries(document.paths).flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`)).sort();

describe('an install without the operator API', () => {
  it('has none in a single-gym install, with or without a token, nor in a multi-gym install without one', () => {
    expect(createOperatorApi({ ...services, mode: 'single', token: operatorTestToken })).toBeUndefined();
    // A single-gym install ignores the token, even one too short for a multi-gym install.
    expect(createOperatorApi({ ...services, mode: 'single', token: 'short' })).toBeUndefined();
    expect(createOperatorApi({ ...services, mode: 'multi', token: '' })).toBeUndefined();
    vi.stubEnv('TENANCY', 'multi'); vi.stubEnv('OPERATOR_API_TOKEN', '');
    expect(createOperatorApi(services)).toBeUndefined();
    vi.stubEnv('OPERATOR_API_TOKEN', operatorTestToken);
    expect(createOperatorApi(services)).toBeDefined();
    vi.stubEnv('TENANCY', 'single');
    expect(createOperatorApi(services)).toBeUndefined();
  });

  it.each(['single', 'multi'] as const)('answers 404 for every operator path and the document in a %s-gym install, token or not', async (tenancy) => {
    const app = gymApp(tenancy);
    for (const { method, path } of operatorRequests()) for (const authorization of [undefined, `Bearer ${operatorTestToken}`]) {
      const response = await app.request(path, { method, headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
        ...(method === 'GET' ? {} : { body: '{}' }) });
      expect(response.status, `${method} ${path}`).toBe(404);
    }
  });
});

describe('the operator token', () => {
  it('stops a multi-gym install from starting with a token shorter than 32 characters, without repeating it', () => {
    const short = 'k'.repeat(operatorTokenMinLength - 1);
    let refusal: unknown;
    try { createOperatorApi({ ...services, mode: 'multi', token: short }); } catch (error) { refusal = error; }
    expect(String(refusal)).toContain('OPERATOR_API_TOKEN must be at least 32 characters');
    expect(String(refusal)).not.toContain(short);
    expect(() => createOperatorApi({ ...services, mode: 'multi', token: `${'k'.repeat(20)} ${'k'.repeat(20)}` })).toThrow('visible ASCII');
    expect(createOperatorApi({ ...services, mode: 'multi', token: 'k'.repeat(operatorTokenMinLength) })).toBeDefined();
  });

  it('answers 401 for a missing or wrong token on every operator path, changes no row and never repeats a sent token', async () => {
    const api = operatorTestApi(database), lines: string[] = [];
    const before = [await gymRows(database, a.id), await gymRows(database, b.id)];
    const previous = setLogSink((line) => { lines.push(line); });
    try {
      const attempts: { token: string | null; peer: string }[] = [
        { token: null, peer: '192.0.2.21' }, { token: `${operatorTestToken}x`, peer: '192.0.2.22' },
        { token: operatorTestToken.slice(0, -1), peer: '192.0.2.23' }, { token: 'guess-'.repeat(8), peer: '192.0.2.24' },
      ];
      for (const attempt of attempts) for (const { method, path } of [...operatorRequests(), { method: 'GET', path: '/api/operator/unknown' }]) {
        const response = await api.request(path, { method, token: attempt.token, peer: attempt.peer,
          headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify({ slug: a.slug }) }) });
        expect(response.status, `${method} ${path}`).toBe(401);
        expect(response.headers.get('www-authenticate')).toBe('Bearer');
        expect(response.headers.get('cache-control')).toBe('no-store');
        const body = await response.text();
        expect(JSON.parse(body)).toMatchObject({ error: { code: 'unauthenticated' } });
        for (const secret of [operatorTestToken, attempt.token ?? operatorTestToken]) expect(body).not.toContain(secret);
      }
      // Another scheme, or the token without the scheme, is no token.
      for (const authorization of [`Basic ${operatorTestToken}`, operatorTestToken, `Bearer  ${operatorTestToken} extra`]) {
        const response = await api.app.request(operatorDocumentContract.path, { headers: { authorization, 'x-test-peer': '192.0.2.25' } });
        expect(response.status, authorization).toBe(401);
      }
    } finally { setLogSink(previous); }
    expect(lines.join('\n')).not.toContain(operatorTestToken.slice(0, -1));
    expect([await gymRows(database, a.id), await gymRows(database, b.id)]).toEqual(before);
  });

  it.each([['in the app process', false], ['in the shared rate-limit store', true]] as const)(
    'refuses the 11th failure in a minute from one address, and then its right token too until the window ends (%s)', async (_where, shared) => {
      const store = shared ? createIntakeRateLimitStore(database.forSystem) : undefined;
      const api = operatorTestApi(database, store ? { rateLimitStore: store } : {}), peer = shared ? '198.51.100.31' : '198.51.100.30';
      const document = (init: Parameters<typeof api.request>[1] = {}) => api.request(operatorDocumentContract.path, { peer, ...init });
      // Right tokens cost nothing.
      for (let index = 0; index < operatorFailureLimit + 5; index++) expect((await document()).status).toBe(200);
      for (let index = 0; index < operatorFailureLimit; index++) expect((await document({ token: 'wrong' })).status).toBe(401);
      const refused = await document({ token: 'wrong' });
      expect(refused.status).toBe(429);
      expect(refused.headers.get('retry-after')).toBe('60');
      expect((await document()).status).toBe(429);
      // Another address keeps its own budget.
      expect((await document({ peer: '198.51.100.99' })).status).toBe(200);
      if (store) {
        // Another app process sharing the database refuses the address as well.
        const other = operatorTestApi(database, { rateLimitStore: createIntakeRateLimitStore(database.forSystem), clock: api.clock });
        expect((await other.request(operatorDocumentContract.path, { peer })).status).toBe(429);
      }
      api.clock.advance(30_000);
      expect((await document()).headers.get('retry-after')).toBe('30');
      api.clock.advance(30_000);
      expect((await document()).status).toBe(200);
      expect((await document({ token: 'wrong' })).status).toBe(401);
    });

  it('refuses only the request whose shared counter could not be read, not the rest of the window', async () => {
    const count = vi.fn<NonNullable<SharedRateLimitStore['count']>>().mockResolvedValueOnce(Infinity).mockResolvedValue(0);
    const store: SharedRateLimitStore = { reserve: vi.fn(), consume: vi.fn(), count };
    const api = operatorTestApi(database, { rateLimitStore: store }), peer = '198.51.100.32';
    const refused = await api.request(operatorDocumentContract.path, { peer });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('1');
    expect((await api.request(operatorDocumentContract.path, { peer })).status).toBe(200);
    expect(count).toHaveBeenCalledTimes(2);
  });
});

describe('the operator document', () => {
  it('lists exactly the mounted operator routes, each behind the operator token, and the gym API lists none of them', async () => {
    const api = operatorTestApi(database);
    const response = await api.request(operatorDocumentContract.path);
    expect(response.status).toBe(200);
    const document = await response.json() as { paths: Record<string, Record<string, { security?: unknown }>>; components: Record<string, unknown> };
    expect(operations(document)).toEqual(api.routes.map((entry) => entry.id).sort());
    expect(api.routes.map((entry) => entry.id)).toContain(`GET ${operatorDocumentContract.path}`);
    // Each mounted route is an operator contract.
    const contracts = [...Object.values(operatorContracts), operatorDocumentContract].map((contract) => `${contract.method.toUpperCase()} ${contract.path}`);
    for (const entry of api.routes) expect(contracts).toContain(entry.id);
    for (const methods of Object.values(document.paths)) for (const operation of Object.values(methods))
      expect(operation.security).toEqual([{ operatorToken: [] }]);
    expect(document.components).toMatchObject({ securitySchemes: { operatorToken: { type: 'http', scheme: 'bearer' } } });

    const gymRoutes = createServerRegistry(areaContributions).routes.all().map((entry) => entry.id);
    expect(gymRoutes.filter((id) => id.split(' ')[1]!.startsWith(operatorApiPrefix))).toEqual([]);
    for (const tenancy of ['single', 'multi'] as const) {
      const gymDocument = await (await gymApp(tenancy).request('/api/openapi.json')).json() as { paths: Record<string, unknown> };
      expect(Object.keys(gymDocument.paths).length).toBeGreaterThan(100);
      expect(Object.keys(gymDocument.paths).filter((path) => path.startsWith(operatorApiPrefix))).toEqual([]);
    }
  });

  it('takes only routes under the operator prefix, and an operator contract never makes a gym route', () => {
    const handler = () => new Response('{}');
    expect(() => operatorRoute({ ...operatorDocumentContract, path: '/api/openapi.json' },
      (context) => context.json({ openapi: '3.0.3', info: { title: 'Gym API', version: '0' } }, 200)))
      .toThrow('An operator route must be under /api/operator/');
    // Without a gym permission, the gym API's route() refuses every operator contract (the types refuse it first).
    for (const contract of Object.values(operatorContracts))
      expect(() => route({ ...contract, responses: { 200: { description: 'Operator' } } } as never, handler as never)).toThrow('valid permission');
  });
});

describe('the gym app hand-off', () => {
  function handOff(clientIp: string) {
    const api = operatorTestApi(database), outer = new Hono<RequestEnvironment>();
    outer.use('*', async (context, next) => {
      // The gym app's own context before tenant resolution: no gym yet.
      context.set('context', { requestId: 'gym-app-request', principal: { kind: 'anonymous' }, clock: api.clock, clientIp } as unknown as RequestContext);
      await next();
    });
    outer.use('*', api.middleware);
    outer.all('*', (context) => context.text('gym app'));
    return outer;
  }

  it('answers operator paths at any hostname without resolving a gym, and passes every other path to the gym app', async () => {
    const outer = handOff('203.0.113.5'), authorization = `Bearer ${operatorTestToken}`;
    for (const host of [a.hostname, 'unknown.example.test']) {
      const response = await outer.request(`https://${host}${operatorDocumentContract.path}`, { headers: { authorization } });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-request-id')).toBe('gym-app-request');
    }
    expect((await outer.request('/api/operator')).status).toBe(401);
    expect((await outer.request('/api/operator/unknown', { headers: { authorization } })).status).toBe(404);
    for (const path of ['/api/operatorx', '/api/openapi.json', '/api', '/admin/api/operator'])
      expect(await (await outer.request(path, { headers: { authorization } })).text(), path).toBe('gym app');
  });

  it('limits failures by the client address the gym app resolved', async () => {
    const outer = handOff('203.0.113.6');
    for (let index = 0; index < operatorFailureLimit; index++) expect((await outer.request(operatorDocumentContract.path)).status).toBe(401);
    // The peer header the operator app would read alone doesn't matter: the gym app's resolved address does.
    expect((await outer.request(operatorDocumentContract.path, { headers: { authorization: `Bearer ${operatorTestToken}`, 'x-test-peer': '192.0.2.99' } })).status)
      .toBe(429);
  });
});
