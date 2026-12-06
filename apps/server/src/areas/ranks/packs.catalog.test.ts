// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { AppError, contentPackSchema, errorResponse, englishLanguage } from '@plaingym/shared';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { personLocale, withLocale } from '../../core/language.js';
import { createServerRegistry } from '../../core/registry.js';
import { createContentPackRoutes } from './packs.routes.js';
import { loadContentPacks } from './packs.loader.js';

const base = { version: 1, rankSystems: [], programs: [], classTags: [] };
const packs = [
  contentPackSchema.parse({ ...base, id: 'translated', name: 'Judo', summary: 'Kyu ranks.',
    translations: { 'pt-BR': { name: 'Judô', summary: 'Graduações kyu.' } } }),
  contentPackSchema.parse({ ...base, id: 'plain', name: 'Plain' }),
];

/** The catalog route, answering in `language` the way the language middleware sets it for a request. */
function server(language: string) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => {
    c.set('context', { gym: { gymId: 'unused', timezone: 'UTC', enabledModules: new Set() },
      principal: { kind: 'anonymous' }, clock: new TestClock('2026-12-06T12:00:00Z'), requestId: 'catalog-test', language });
    await withLocale(personLocale(language, { language: englishLanguage, region: null }), next);
  });
  app.onError((error, c) => c.json(errorResponse(error, 'catalog-test'), error instanceof AppError ? error.status : 500));
  createServerRegistry({ routes: createContentPackRoutes(undefined, async () => packs) }).mount(app,
    () => async (_c, next) => { await next(); }, new Set());
  return app;
}
const catalog = async (language: string, headers: Record<string, string> = {}) => {
  const response = await server(language).request('/api/content-packs/catalog', { headers });
  expect(response.status).toBe(200);
  return (await response.json() as { data: { id: string; name: string; summary: string }[] }).data;
};

describe('content pack catalog language', () => {
  it('answers a pack\'s pt-BR text when the wizard names pt-BR, and English text for a pack without it', async () => {
    expect(await catalog('en', { 'X-Setup-Language': 'pt-BR' })).toEqual([
      { id: 'translated', version: 1, name: 'Judô', summary: 'Graduações kyu.' },
      { id: 'plain', version: 1, name: 'Plain', summary: 'Plain' },
    ]);
  });
  it('falls back to the locale the request runs in when no header is sent (the real app mounts the catalog before it is set, so English)', async () => {
    expect((await catalog('pt-BR'))[0]!.name).toBe('Judô');
  });
  it('answers English for an English request', async () => {
    expect(await catalog('en')).toEqual([
      { id: 'translated', version: 1, name: 'Judo', summary: 'Kyu ranks.' },
      { id: 'plain', version: 1, name: 'Plain', summary: 'Plain' },
    ]);
  });
  it('lets the setup wizard\'s language header choose, and ignores one that is not a listed language', async () => {
    expect((await catalog('en', { 'X-Setup-Language': 'pt-BR' }))[0]!.name).toBe('Judô');
    expect((await catalog('pt-BR', { 'X-Setup-Language': 'xx' }))[0]!.name).toBe('Judô');
    expect((await catalog('en', { 'X-Setup-Language': 'xx' }))[0]!.name).toBe('Judo');
  });
  it('ships pt-BR text for every pack', async () => {
    for (const pack of await loadContentPacks()) expect(pack.translations?.['pt-BR'], pack.id).toBeDefined();
  });
});
