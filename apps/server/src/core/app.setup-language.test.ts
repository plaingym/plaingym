// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MiddlewareHandler } from 'hono';
import { createApp, type AppOptions } from './app.js';
import type { GymContext, RequestEnvironment } from './context.js';
import { createSetupRoutes } from '../areas/setup/setup.routes.js';
import { RestoreGate } from '../areas/health/restore.gate.js';

// Before an owner exists, core's own refusals of the wizard's requests (origin check, rate limit, body size and
// validation, restore hold) read in the language the wizard sends; nothing else about them changes.
const setupToken = 'private-first-boot-token-at-least-32-characters';
const pass: MiddlewareHandler<RequestEnvironment> = async (_context, next) => { await next(); };
// The owner's steps run after gym resolution; the registry reads the gym's modules.
const withGym: MiddlewareHandler<RequestEnvironment> = async (context, next) => {
  context.set('context', { ...context.get('context'), gym: { gymId: 'gym', enabledModules: new Set<string>() } as unknown as GymContext });
  await next();
};
const build = (options: Partial<AppOptions> = {}) => createApp({
  setupToken, installOrigin: 'https://gym.example', origin: 'https://gym.example', tenancy: 'single',
  resolveGym: pass, session: pass, authorize: () => pass, rateLimit: { limit: 100 },
  contributions: { routes: createSetupRoutes() }, ...options,
});
const fine = { origin: 'https://gym.example', 'x-setup-token': setupToken, 'content-type': 'application/json' };
const start = (app: ReturnType<typeof build>, headers: Record<string, string>, body = '{"choice":"fresh"}') =>
  app.request('/api/setup/start', { method: 'POST', headers: { ...fine, ...headers }, body });
const languages = [
  { name: 'Portuguese with the header', header: { 'x-setup-language': 'pt-BR' }, portuguese: true },
  { name: 'English without it', header: {}, portuguese: false },
  { name: 'English with an unlisted tag', header: { 'x-setup-language': 'xx-YY' }, portuguese: false },
  { name: 'English when the header asks for it', header: { 'x-setup-language': 'en' }, portuguese: false },
];
const read = async (response: Response) => ({ status: response.status, ...(await response.json() as { error: { code: string; message: string; details?: unknown } }).error });

let directory: string;
beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), 'plaingym-setup-language-')); });
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

describe.each(languages)('core refusals of a setup request before an owner exists, $name', ({ header, portuguese }) => {
  it('refuses another origin', async () => {
    const answer = await read(await start(build(), { ...header, cookie: 'session=old', origin: 'https://evil.example' }));
    expect(answer).toEqual({ status: 403, code: 'forbidden',
      message: portuguese ? 'A origem do pedido não é permitida.' : 'The request origin is not allowed.' });
  });

  it('refuses a request over the install rate limit, with its Retry-After', async () => {
    const app = build({ rateLimit: { limit: 1 } });
    await start(app, header);
    const response = await start(app, header);
    expect(response.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(await read(response)).toEqual({ status: 429, code: 'rate_limited', message: portuguese ? 'Pedidos demais.' : 'Too many requests.' });
  });

  it('refuses an invalid body and one that is not JSON', async () => {
    const message = portuguese ? 'O pedido é inválido.' : 'The request is invalid.';
    for (const body of ['{"choice":"restore"}', '{']) {
      expect(await read(await start(build(), header, body))).toEqual({ status: 400, code: 'invalid_request', message });
    }
  });

  it('refuses a body over the size limit, declared or streamed', async () => {
    const body = JSON.stringify({ choice: 'fresh', padding: 'x'.repeat(1024 * 1024) });
    for (const declared of [{ 'content-length': String(body.length) }, {}]) {
      expect(await read(await start(build(), { ...header, ...declared }, body))).toEqual({ status: 400, code: 'invalid_request',
        message: portuguese ? 'O pedido é grande demais.' : 'Request too large' });
    }
  });

  // Only a route allowed more than the default asks for a declared length, so this one is given a larger limit.
  it('refuses a large route\'s body without a declared length', async () => {
    const app = build({ bodyLimits: { default: 1024 * 1024, routes: { '/api/setup/start': 2 * 1024 * 1024 } } });
    expect(await read(await start(app, header))).toEqual({ status: 400, code: 'invalid_request',
      message: portuguese ? 'O cabeçalho Content-Length é obrigatório.' : 'Content-Length required' });
  });

  it('refuses while a restore holds the install', async () => {
    const data = await mkdtemp(join(directory, 'gate-'));
    const gate = new RestoreGate(data);
    await writeFile(gate.statePath, JSON.stringify({ phase: 'verified' }));
    const answer = await read(await start(build({ restoreGate: gate.middleware() }), header));
    expect(answer).toEqual({ status: 503, code: 'unavailable', message: portuguese ? 'Restauração em andamento' : 'Restore in progress' });
  });
});

describe('the setup language header outside the routes before an owner exists', () => {
  it('leaves the refusals of the owner steps and other routes as they are', async () => {
    const pt = { 'x-setup-language': 'pt-BR' };
    // An owner step: core's body validation and origin check keep their refusals.
    const owner = { resolveGym: withGym };
    expect(await read(await build(owner).request('/api/setup/gym', { method: 'PUT', headers: { ...fine, ...pt }, body: '{"name":1}' })))
      .toEqual({ status: 400, code: 'invalid_request', message: 'The request is invalid.' });
    expect(await read(await build(owner).request('/api/setup/gym', { method: 'PUT',
      headers: { ...fine, ...pt, cookie: 'session=old', origin: 'https://evil.example' }, body: '{}' })))
      .toEqual({ status: 403, code: 'forbidden', message: 'The request origin is not allowed.' });
    // The size limit too.
    expect(await read(await build(owner).request('/api/setup/gym', { method: 'PUT', headers: { ...fine, ...pt },
      body: 'x'.repeat(1024 * 1024 + 1) }))).toEqual({ status: 400, code: 'invalid_request', message: 'Request too large' });
    // Any other route: the flood limit keeps its refusal.
    const app = build({ rateLimit: { limit: 1 } });
    await app.request('/api/settings', { headers: pt });
    expect(await read(await app.request('/api/settings', { headers: pt })))
      .toEqual({ status: 429, code: 'rate_limited', message: 'Too many requests.' });
  });

  it('keeps each request in its own language when they overlap', async () => {
    // The restore hold reads its journal from disk before it refuses, so these requests interleave inside their languages.
    const data = await mkdtemp(join(directory, 'overlap-'));
    const gate = new RestoreGate(data);
    await writeFile(gate.statePath, JSON.stringify({ phase: 'verified' }));
    const app = build({ restoreGate: gate.middleware() });
    const asks = Array.from({ length: 6 }, (_, index) => index % 2 === 0);
    const answers = await Promise.all(asks.map(async (portuguese) =>
      read(await start(app, portuguese ? { 'x-setup-language': 'pt-BR' } : {}))));
    expect(answers.map((answer) => answer.message)).toEqual(asks.map((portuguese) =>
      portuguese ? 'Restauração em andamento' : 'Restore in progress'));
  });
});
