// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { roundTimers, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { timerPresetListResponseSchema } from '@plaingym/shared/contracts';
import { contentPackSchema, type ContentPack, type StaffRole } from '@plaingym/shared';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { createLanguageMiddleware } from '../../core/language.js';
import { TestClock } from '../../core/clock.js';
import { authorize } from '../staff/auth.permissions.js';
import { createContentPackService } from '../ranks/packs.js';
import { loadContentPacks } from '../ranks/packs.loader.js';
import { createTimerPresetService } from './presets.js';
import { createTimerRoutes } from './routes.js';
import { createTimerService } from './service.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-02T18:00:00Z');
const preset = { id: 'rounds', name: 'Rounds', rounds: 5, roundSeconds: 300, restSeconds: 60, prepSeconds: 10, warningSeconds: 30 };
const pack = (id: string, name: string, presets = true): ContentPack => contentPackSchema.parse({ version: 1, id, name,
  rankSystems: [], programs: [], classTags: [], ...presets ? { timerPresets: [preset] } : {} });
const catalog = [pack('mike', 'Mike'), pack('bare', 'Bare', false), pack('zulu', 'Zulu'), pack('alpha', 'Alpha'), pack('yankee', 'Yankee')];
const presets = createTimerPresetService({ scope: db.forGym, load: async () => catalog });
async function gym() {
  const gymId = uuidv7(); await factory('gyms', gymId, { name: 'Harbour Gym' });
  return { gymId, user: await factory('authUser', gymId) };
}
type Gym = Awaited<ReturnType<typeof gym>>;
const apply = (g: Gym, id: string) => createContentPackService({ scope: db.forGym, clock })
  .apply({ gymId: g.gymId, actor: { kind: 'user', userId: g.user.id } }, catalog.find((entry) => entry.id === id)!);
const staff = (g: Gym, role: StaffRole): Principal => ({ kind: 'staff', gymId: g.gymId, userId: g.user.id, roles: [role] });
function server(g: Gym, principal: Principal, service = presets, language?: string) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: g.gymId, timezone: 'UTC', enabledModules: new Set(), ...language ? { language } : {} }, principal, clock, requestId: 'preset-test' });
    await next();
  });
  app.use('*', createLanguageMiddleware({ ownLanguage: async () => null }));
  app.onError(errorHandler);
  createServerRegistry({ routes: createTimerRoutes(createTimerService({ scope: db.forGym, clock }), service) }).mount(app, authorize, () => new Set());
  return app;
}
const read = async (app: ReturnType<typeof server>) => timerPresetListResponseSchema.parse(await (await app.request('/api/timer-presets')).json()).data;
const order = (groups: Awaited<ReturnType<typeof read>>) => groups.map((group) => [group.packId, group.applied]);

describe('timer presets', () => {
  it('lists each pack that has presets by pack name, and applying a pack creates no timer', async () => {
    const g = await gym(), app = server(g, staff(g, 'coach'));
    const before = await read(app);
    expect(order(before)).toEqual([['alpha', false], ['mike', false], ['yankee', false], ['zulu', false]]);
    expect(before[0]).toEqual({ packId: 'alpha', packName: 'Alpha', applied: false, presets: [preset] });
    await apply(g, 'zulu'); await apply(g, 'yankee');
    expect(order(await read(app))).toEqual([['yankee', true], ['zulu', true], ['alpha', false], ['mike', false]]);
    expect(await db.forGym(g.gymId, (tx) => tx.select().from(roundTimers))).toEqual([]);
  });
  it('names and sorts the packs in the request\'s language, keeping a pack without a translation in English', async () => {
    const translated = (id: string, name: string, portuguese: string) => contentPackSchema.parse({ ...pack(id, name),
      translations: { 'pt-BR': { name: portuguese, summary: portuguese } } });
    // The Portuguese names sort the other way round from the English ones.
    const service = createTimerPresetService({ scope: db.forGym,
      load: async () => [translated('first', 'Alpha', 'Zebra'), translated('last', 'Zulu', 'Água'), pack('mike', 'Mike')] });
    const g = await gym();
    const names = async (language?: string) => (await read(server(g, staff(g, 'coach'), service, language))).map((group) => group.packName);
    expect(await names('pt-BR')).toEqual(['Água', 'Mike', 'Zebra']);
    expect(await names()).toEqual(['Alpha', 'Mike', 'Zulu']);
  });
  it('puts only this gym\'s applied packs first', async () => {
    const a = await gym(), b = await gym();
    await apply(b, 'zulu');
    expect((await read(server(a, staff(a, 'owner')))).some((group) => group.applied)).toBe(false);
    expect(order(await read(server(b, staff(b, 'admin'))))[0]).toEqual(['zulu', true]);
    // Another gym's staff are refused here.
    expect((await server(a, staff(b, 'owner')).request('/api/timer-presets')).status).toBe(403);
  });
  it('refuses front desk, and answers 401 with no sign-in', async () => {
    const g = await gym();
    expect((await server(g, staff(g, 'front_desk')).request('/api/timer-presets')).status).toBe(403);
    expect((await server(g, { kind: 'anonymous' }).request('/api/timer-presets')).status).toBe(401);
  });
  it('serves the shipped catalog, and a preset\'s settings make a timer as they are', async () => {
    const g = await gym(), app = server(g, staff(g, 'coach'), createTimerPresetService({ scope: db.forGym, load: () => loadContentPacks() }));
    const groups = await read(app);
    expect(groups.map((group) => group.packId).sort()).toEqual(['bjj', 'functional-fitness', 'judo', 'karate', 'muay-thai', 'taekwondo']);
    for (const { id, ...settings } of groups.flatMap((group) => group.presets)) {
      const created = await app.request('/api/timers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings) });
      expect(created.status, id).toBe(201);
    }
  });
});
