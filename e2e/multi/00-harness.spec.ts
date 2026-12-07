// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, addressAllocator, type Program, type Schema } from '../support.js';
import { fakeStripe, stripeSecret } from '../portal.js';
import { clearGymSteps, contextOf, createGym, gyms, stripeAs, stripeKeyOf, type Context } from './support.js';
import { bodiesOf, coverRequestOf, passedOverCoverRequests, pathFor, queryOf, snapshot, snapshotQuery, type Route } from './probe.js';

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

test('the sweep picks the cover classes it passes over, and a snapshot asks a paged list for its most rows', () => {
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
  const optional = (name: string) => ({ name, in: 'query', required: false, schema: { type: 'integer' } });
  const route = (...paging: string[]): Route => ({ method: 'GET', path: '/api/schedule/sessions', kind: 'staff', operation: { permission: { kind: 'staff' }, parameters: [
    parameter('from', 'date-time'), parameter('until', 'date-time'), ...paging.map(optional),
  ] } });
  const queryAt = (listed: Route, offset?: number) =>
    Object.fromEntries(new URLSearchParams(snapshotQuery(listed, { target, optionalIds: false, now }, offset).slice(1)));
  const range = { from: '2026-11-22T12:00:00.000Z', until: '2026-12-13T12:00:00.000Z' };
  expect(queryAt(route('limit', 'offset'))).toEqual({ ...range, limit: '100', offset: '0' });
  expect(queryAt(route('limit', 'offset'), 100)).toEqual({ ...range, limit: '100', offset: '100' });
  expect(queryAt(route('limit', 'after'))).toEqual({ ...range, limit: '100' });
  // A list that pages some other way, or not at all, is read as it comes.
  expect(queryAt(route('limit'))).toEqual(range);
  expect(snapshotQuery({ method: 'GET', path: '/api/programs', kind: 'staff', operation: { permission: { kind: 'staff' } } },
    { target, optionalIds: false, now })).toBe('');
});

test('a snapshot reads a list that pages by offset up to its total', async () => {
  const records = Array.from({ length: 205 }, (_, index) => ({ id: 'member-' + String(index).padStart(3, '0'), revision: 1 }));
  const asked: string[] = [];
  const owner = { request: async (path: string) => {
    asked.push(path);
    const query = new URL(path, 'https://gym.invalid').searchParams;
    const offset = Number(query.get('offset') ?? 0), limit = Number(query.get('limit') ?? 50);
    return { status: 200, body: { data: records.slice(offset, offset + limit), pagination: { limit, offset, total: records.length } } };
  } };
  const route: Route = { method: 'GET', path: '/api/members', kind: 'staff', operation: { permission: { kind: 'staff' },
    parameters: ['limit', 'offset'].map((name) => ({ name, in: 'query', required: false, schema: { type: 'integer' } })) } };
  const rows = await snapshot({ owner } as unknown as Context, { ids: {}, secrets: [], checkinCode: '' }, [route], Date.now());
  expect(rows).toEqual({ '/api/members': records.map((record) => [record.id, record.revision]) });
  expect(asked).toEqual([0, 100, 200].map((offset) => `/api/members?limit=100&offset=${offset}`));
});

test('a snapshot follows a list that pages by a cursor to its end', async () => {
  const households = Array.from({ length: 205 }, (_, index) => 'household-' + String(index).padStart(3, '0'));
  const members = households.map((id) => id.replace('household', 'member'));
  // The two such lists, whose rows carry no `id` of their own: a household, or a member and their household.
  const cards = '/api/link-campaign-households/needing-card', waivers = '/api/link-campaign-members/needing-waiver';
  const lists: Record<string, { householdId: string; memberId?: string }[]> = {
    [cards]: households.map((householdId) => ({ householdId })),
    [waivers]: members.map((memberId, index) => ({ memberId, householdId: households[index]! })),
  };
  const asked: string[] = [];
  const owner = { request: async (path: string) => {
    asked.push(path);
    const url = new URL(path, 'https://gym.invalid'), rows = lists[url.pathname]!;
    const after = url.searchParams.get('after'), limit = Number(url.searchParams.get('limit') ?? 50);
    const key = (row: { householdId: string; memberId?: string }) => row.memberId ?? row.householdId;
    const from = after ? rows.findIndex((row) => key(row) === after) + 1 : 0, data = rows.slice(from, from + limit);
    return { status: 200, body: { data, pagination: { limit, nextAfter: from + limit < rows.length ? key(data.at(-1)!) : null } } };
  } };
  const routes = [cards, waivers].map((path): Route => ({ method: 'GET', path, kind: 'staff', operation: { permission: { kind: 'staff' },
    parameters: ['limit', 'after'].map((name) => ({ name, in: 'query', required: false, schema: { type: 'string' } })) } }));
  const rows = await snapshot({ owner } as unknown as Context, { ids: {}, secrets: [], checkinCode: '' }, routes, Date.now());
  expect(rows).toEqual({ [cards]: households.map((id) => [id]), [waivers]: members.map((id) => [id]) });
  const pages = (path: string, ids: string[]) => ['', `&after=${ids[99]}`, `&after=${ids[199]}`].map((after) => `${path}?limit=100${after}`);
  expect(asked).toEqual([...pages(cards, households), ...pages(waivers, members)]);
});

test('the sweep withdraws the request of a cover class within the hour and keeps the one further ahead', async () => {
  const name = 'Gym A cover class', at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  const classes = [
    { id: 'later', name, startsAt: at(120), coverRequest: { id: 'later-request' } },
    { id: 'soon', name, startsAt: at(30), coverRequest: { id: 'soon-request' } },
  ];
  const writes: unknown[][] = [];
  const owner = { json: async (path: string, method = 'GET', body?: unknown) => {
    if (method !== 'GET') writes.push([method, path, body]);
    return { data: method === 'GET' ? classes : {} };
  } };
  expect(await coverRequestOf({ name: 'Gym A', owner } as unknown as Context, 'coach')).toEqual({ sessionId: 'later', requestId: 'later-request' });
  expect(writes).toEqual([['POST', '/api/schedule/sessions/soon/cover-request/withdraw', { requestId: 'soon-request' }]]);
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
