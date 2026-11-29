// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, addressAllocator, type Program, type Schema } from '../support.js';
import { fakeStripe, stripeSecret } from '../portal.js';
import { clearGymSteps, contextOf, createGym, gyms, stripeAs, stripeKeyOf } from './support.js';
import { bodiesOf, passedOverCoverRequests, pathFor, queryOf, snapshotQuery, type Route } from './probe.js';

test('client address blocks are disjoint and never wrap', () => {
  const main = addressAllocator(), worker = addressAllocator('0');
  const mainAddresses = new Set(Array.from({ length: 4096 }, main));
  const workerAddresses = Array.from({ length: 4096 }, worker);
  expect(mainAddresses.size).toBe(4096);
  expect(new Set(workerAddresses).size).toBe(4096);
  expect(workerAddresses.some(address => mainAddresses.has(address))).toBe(false);
  expect(main).toThrow('exhausted');
  expect(worker).toThrow('exhausted');
  expect(addressAllocator('30')).not.toThrow();
  expect(addressAllocator('31')).toThrow('No client address block');
  expect(addressAllocator('-1')).toThrow('No client address block');
});

test('a query built at a fixed instant carries that instant\'s dates', () => {
  const parameter = (name: string, format: string, required = true) => ({ name, in: 'query', required, schema: { type: 'string', format } });
  const route: Route = { method: 'GET', path: '/api/example', kind: 'staff', operation: { permission: { kind: 'staff' }, parameters: [
    ...['from', 'until', 'to'].map(name => parameter(name, 'date-time')), parameter('through', 'date'), parameter('at', 'date-time'),
    { name: 'limit', in: 'query', required: false, schema: { type: 'integer' } },
  ] } };
  const target = { ids: {}, secrets: [], checkinCode: '' }, now = Date.parse('2026-11-29T12:00:00Z');
  const queryAt = (instant: number) => Object.fromEntries(new URLSearchParams(queryOf(route, { target, optionalIds: false, now: instant }).slice(1)));
  expect(queryAt(now)).toEqual({ from: '2026-11-22T12:00:00.000Z', until: '2026-12-13T12:00:00.000Z', to: '2026-12-13T12:00:00.000Z',
    through: '2026-12-01', at: '2026-12-01T12:00:00.000Z' });
  expect(queryAt(now + 60_000)).toMatchObject({ from: '2026-11-22T12:01:00.000Z', at: '2026-12-01T12:01:00.000Z' });
});

test('the sweep aims the cover actions at the cover class and a coach at a staff profile', () => {
  const target = { ids: { sessionId: 'main-class', coverSessionId: 'cover-class', coverRequestId: 'cover-request', staffProfileId: 'staff-profile', userId: 'staff-user' },
    secrets: [], checkinCode: '' };
  const route = (method: string, path: string, schema?: Schema): Route => ({ method, path, kind: 'staff',
    operation: { permission: { kind: 'staff' }, ...(schema ? { requestBody: { content: { 'application/json': { schema } } } } : {}) } });
  const uuid: Schema = { type: 'string', format: 'uuid' };
  expect(pathFor(route('POST', '/api/schedule/sessions/{id}/cover'), target)).toBe('/api/schedule/sessions/cover-class/cover');
  expect(pathFor(route('POST', '/api/schedule/sessions/{id}/cover-request/withdraw'), target)).toBe('/api/schedule/sessions/cover-class/cover-request/withdraw');
  expect(pathFor(route('POST', '/api/schedule/sessions/{id}/cover-request'), target)).toBe('/api/schedule/sessions/main-class/cover-request');
  expect(pathFor(route('POST', '/api/schedule/sessions/{id}/coach'), target)).toBe('/api/schedule/sessions/main-class/coach');
  expect(bodiesOf(route('POST', '/api/schedule/sessions/{id}/coach', { type: 'object', required: ['coachId', 'revision'],
    properties: { coachId: uuid, revision: { type: 'integer' } } }), { target, optionalIds: true })).toEqual([{ coachId: 'staff-profile', revision: 1 }]);
  expect(bodiesOf(route('POST', '/api/schedule/sessions/{id}/cover', { type: 'object', required: ['requestId'], properties: { requestId: uuid } }),
    { target, optionalIds: true })).toEqual([{ requestId: 'cover-request' }]);
  expect(queryOf({ ...route('GET', '/api/schedule/templates'), operation: { permission: { kind: 'staff' },
    parameters: [{ name: 'coachId', in: 'query', required: false, schema: uuid }] } }, { target, optionalIds: true })).toBe('?coachId=staff-profile');
});

test('the sweep withdraws the cover classes it passes over, and a snapshot reads up to 100 classes', () => {
  const now = Date.parse('2026-11-29T12:00:00Z'), name = 'Gym A cover class', at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  const rows = [
    { id: 'soon', name, startsAt: at(30), coverRequest: { id: 'soon-request' } },
    { id: 'edge', name, startsAt: at(60), coverRequest: { id: 'edge-request' } },
    { id: 'later', name, startsAt: at(61), coverRequest: { id: 'later-request' } },
    { id: 'closed', name, startsAt: at(20), coverRequest: null },
    { id: 'other', name: 'Gym A class', startsAt: at(10), coverRequest: { id: 'other-request' } },
  ];
  expect(passedOverCoverRequests(rows, name, now)).toEqual([{ sessionId: 'soon', requestId: 'soon-request' }, { sessionId: 'edge', requestId: 'edge-request' }]);
  expect(passedOverCoverRequests([], name, now)).toEqual([]);

  const parameter = (name: string, format: string, required = true) => ({ name, in: 'query', required, schema: { type: 'string', format } });
  const target = { ids: {}, secrets: [], checkinCode: '' };
  const route = (path: string): Route => ({ method: 'GET', path, kind: 'staff', operation: { permission: { kind: 'staff' }, parameters: [
    parameter('from', 'date-time'), parameter('until', 'date-time'), { name: 'limit', in: 'query', required: false, schema: { type: 'integer' } },
  ] } });
  const queryAt = (path: string) => Object.fromEntries(new URLSearchParams(snapshotQuery(route(path), { target, optionalIds: false, now }).slice(1)));
  const range = { from: '2026-11-22T12:00:00.000Z', until: '2026-12-13T12:00:00.000Z' };
  expect(queryAt('/api/schedule/sessions')).toEqual({ ...range, limit: '100' });
  expect(queryAt('/api/members')).toEqual(range);
  expect(snapshotQuery({ method: 'GET', path: '/api/programs', kind: 'staff', operation: { permission: { kind: 'staff' } } },
    { target, optionalIds: false, now })).toBe('');
});

test('the fake Stripe rejects unissued keys without creating an account', async () => {
  const madeUp = 'rk_test_0123456789abcdef0123456789abcdef';
  const rejected = await stripeAs(madeUp).request('/v1/customers');
  expect(rejected.status).toBe(401);
  expect(rejected.text).toContain('Fake Stripe key mismatch');
  expect((await fakeStripe().request('/test/sign-webhook', 'POST', { key: madeUp, body: '{}' })).status).toBe(404);
  expect((await stripeAs(madeUp).request('/v1/customers')).status).toBe(401);
  for (const key of [stripeSecret('E2E_STRIPE_KEY'), stripeSecret('E2E_STRIPE_RESTRICTED_KEY'), ...gyms.map(gym => stripeKeyOf(gym.slug))]) {
    expect((await stripeAs(key).request('/v1/customers')).status).toBe(200);
  }
});

for (const pass of [1, 2]) test(`fixture resumes after coach acceptance and program creation without duplicate writes (pass ${pass})`, async () => {
  test.setTimeout(180_000);
  await clearGymSteps(gyms[0], ['coach', 'ranks']);
  for (const failAt of ['coach', 'ranks'] as const) {
    await expect(createGym(gyms[0], step => {
      if (step === failAt) throw new Error('Injected failure after ' + step);
    })).rejects.toThrow('Injected failure after ' + failAt);
  }
  const gym = contextOf(await createGym(gyms[0]));
  const roles = await gym.owner.json<{ data: { role: string }[] }>('/api/staff/roles?limit=100');
  expect(roles.data.filter(role => role.role === 'coach')).toHaveLength(1);
  const programs = await gym.owner.json<{ data: Program[] }>('/api/programs?limit=100');
  expect(programs.data.filter(program => program.name === gym.program.name)).toEqual([gym.program]);
  const systems = await gym.owner.json<{ data: { id: string; name: string }[] }>('/api/rank-systems?limit=100');
  expect(systems.data.filter(system => system.name === gym.name + ' belts')).toHaveLength(1);
});
