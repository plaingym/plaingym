// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { gyms as gymsTable, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { demoEntryResponse } from '@plaingym/shared/contracts';
import { startRuntime, type Runtime } from '../core/runtime.js';
import { demoFlavoursResponse } from './demo.routes.js';

vi.mock('./seed/flavours/flavours.gen.js', async original => (await import('./flavours.test-helper.js')).withFixtureFlavours(original));
const database = useTestDatabase(), factory = createFactories(database);
const demoOrigin = 'https://demo.example.test', expiresAt = '2099-10-24T12:00:00.000Z';
let runtime: Runtime;
const get = (origin: string, path = '/api/demo') => runtime.app.request(origin + path, { headers: { host: new URL(origin).host } });
const gyms = new Map<string, string>();
async function gym(hostname: string, demo: Record<string, unknown>) {
  const gymId = uuidv7();
  await factory('gyms', gymId, { settings: { demo: { sandbox: true, ready: true, expiresAt, ...demo } } });
  await factory('gymDomains', gymId, { hostname, kind: 'default', verifiedAt: new Date() });
  gyms.set(hostname, gymId);
  return gymId;
}
beforeAll(async () => {
  runtime = await startRuntime({ DATABASE_URL: database.appUrl, APP_ENCRYPTION_KEY: 'ab'.repeat(32),
    AUTH_SECRET: 'discovery-secret-with-at-least-32-characters', NODE_ENV: 'production', PUBLIC_ORIGIN: demoOrigin, TENANCY: 'multi',
    DEMO_MODE: 'true', DEMO_DOMAIN: 'demo.example.test', DEMO_FLAVOURS: 'bjj,judo,fixture-rankless', DEMO_POOL_SIZE: '0', DEMO_FLAVOUR_POOL_SIZE: '0',
    UPLOADS_S3_BUCKET: 'demo-uploads', UPLOADS_S3_ENDPOINT: 'http://127.0.0.1:1', UPLOADS_S3_ACCESS_KEY_ID: 'test', UPLOADS_S3_SECRET_ACCESS_KEY: 'test' });
  await gym('showcase.demo.example.test', { kind: 'showcase' });
  await gym('showcase-judo.demo.example.test', { kind: 'showcase', flavour: 'judo' });
  await gym('copy.demo.example.test', { kind: 'private', flavour: 'fixture-rankless' });
});
afterAll(async () => { await runtime?.stop(); });
const kiosk = (hostname: string) => createHmac('sha256', Buffer.from('ab'.repeat(32), 'hex')).update('demo-kiosk-v1:' + gyms.get(hostname)!).digest('base64url');

it('names each showcase host\'s own flavour in discovery, and a copy\'s', async () => {
  expect(demoEntryResponse.parse(await (await get('https://showcase-judo.demo.example.test')).json()))
    .toEqual({ data: { mode: 'showcase', expiresAt, join: false, flavour: 'judo' } });
  expect(demoEntryResponse.parse(await (await get('https://showcase.demo.example.test')).json()))
    .toEqual({ data: { mode: 'showcase', expiresAt, join: false, flavour: 'bjj' } });
  expect(demoEntryResponse.parse(await (await get('https://copy.demo.example.test')).json()))
    .toEqual({ data: { mode: 'sandbox', expiresAt, join: false, flavour: 'fixture-rankless' } });
});
it('offers the showcase ?flavour= names on the entry host, and the default for one the install does not run', async () => {
  const judo = `https://showcase-judo.demo.example.test/demo#kioskToken=${kiosk('showcase-judo.demo.example.test')}`;
  const bjj = `https://showcase.demo.example.test/demo#kioskToken=${kiosk('showcase.demo.example.test')}`;
  expect(await (await get(demoOrigin, '/api/demo?flavour=judo')).json()).toEqual({ data: { mode: 'entry', showcase: judo, flavour: 'judo' } });
  for (const query of ['', '?flavour=curling', '?flavour=JUDO'])
    expect(await (await get(demoOrigin, '/api/demo' + query)).json()).toEqual({ data: { mode: 'entry', showcase: bjj, flavour: 'bjj' } });
  // A flavour whose showcase is starting offers none yet.
  expect(await (await get(demoOrigin, '/api/demo?flavour=fixture-rankless')).json()).toEqual({ data: { mode: 'entry', flavour: 'fixture-rankless' } });
  const page = await (await get(demoOrigin, '/?flavour=judo')).text();
  expect(page).toContain(`href="${judo}"`);
  expect(page).toContain('Jiu-jitsu academy');
});
it('lists the install\'s flavours with their showcases, and whether the gym has ranks', async () => {
  const showcases = [{ id: 'bjj', showcase: `https://showcase.demo.example.test/demo#kioskToken=${kiosk('showcase.demo.example.test')}` },
    { id: 'judo', showcase: `https://showcase-judo.demo.example.test/demo#kioskToken=${kiosk('showcase-judo.demo.example.test')}` },
    { id: 'fixture-rankless', showcase: null }];
  const judo = await get('https://showcase-judo.demo.example.test', '/api/demo/flavours');
  expect(judo.status).toBe(200);
  expect(judo.headers.get('cache-control')).toBe('no-store');
  expect(demoFlavoursResponse.parse(await judo.json())).toEqual({ data: { flavour: 'judo', ranks: true, flavours: showcases } });
  expect(demoFlavoursResponse.parse(await (await get('https://copy.demo.example.test', '/api/demo/flavours')).json()))
    .toEqual({ data: { flavour: 'fixture-rankless', ranks: false, flavours: showcases } });
  // Only a live sandbox or showcase answers.
  expect((await get(demoOrigin, '/api/demo/flavours')).status).toBe(404);
  expect((await get('https://unknown.demo.example.test', '/api/demo/flavours')).status).toBe(404);
});
it('takes a copy request on every flavour\'s showcase host, from that host only, as a copy of that showcase\'s flavour', async () => {
  // A browser with a cookie for the host: the origin check applies.
  const post = (hostname: string, origin: string) => runtime.app.request(`https://${hostname}/api/demo/sandboxes`, { method: 'POST',
    headers: { host: hostname, origin, cookie: 'theme=light', 'content-type': 'application/json' }, body: JSON.stringify({}) });
  expect((await post('showcase-judo.demo.example.test', 'https://showcase.demo.example.test')).status).toBe(403);
  expect((await post('copy.demo.example.test', 'https://copy.demo.example.test')).status).toBe(404);
  // With no ready gym, the copy waits in the judo line for a judo gym of its own.
  const response = await post('showcase-judo.demo.example.test', 'https://showcase-judo.demo.example.test');
  expect(response.status).toBe(201);
  expect((await response.json() as { data: { pending?: boolean } }).data.pending).toBe(true);
  const queued = (await database.forSystem(tx => tx.select().from(gymsTable))).filter(row => (row.settings as { demo?: { kind?: string } }).demo?.kind === 'queued');
  expect(queued.map(row => [row.name, (row.settings as { demo: { flavour?: string } }).demo.flavour])).toEqual([['Riverside Judo Club', 'judo']]);
});
