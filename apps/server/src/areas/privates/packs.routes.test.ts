// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { invoices, privateLessonPacks, privateLessonTypes, taxRates, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { privatesPacksContracts } from '@plaingym/shared/contracts';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { authorize } from '../staff/auth.permissions.js';
import { packsFixture, type PacksFixture } from './packs.fixture.test-helper.js';
import { createPrivatePackCatalogService } from './packs.js';
import { createPrivatePackRoutes } from './packs.routes.js';

const database = useTestDatabase();
type Role = 'owner' | 'admin' | 'front_desk' | 'coach';

function server(f: PacksFixture, principal: Principal) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() }, principal, clock: f.clock, requestId: 'private-packs-test' });
    await next();
  });
  app.onError(errorHandler);
  const routes = createPrivatePackRoutes({ catalog: createPrivatePackCatalogService(f.base), sales: f.sales, credits: f.credits });
  // Mounted with no module on: these routes stay while the gym has private lessons off.
  createServerRegistry({ routes }).mount(app, authorize, new Set());
  return app;
}
const staff = (f: PacksFixture, role: Role): Principal => ({ kind: 'staff', gymId: f.gymId, userId: f.user.id, roles: [role] });
const send = (app: OpenAPIHono<RequestEnvironment>, method: string, path: string, body?: unknown) => app.request(path, { method,
  ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
const create = (f: PacksFixture, extra: Record<string, unknown> = {}) => ({ lessonTypeId: f.type.id, name: 'Five privates', lessons: 5,
  amountCents: 30000, currency: 'USD', ...extra });

describe('private lesson pack routes', () => {
  for (const role of ['owner', 'admin', 'front_desk', 'coach'] as const) it('answers ' + role + ' on every route', async () => {
    const f = await packsFixture(database), app = server(f, staff(f, role));
    const manager = role === 'owner' || role === 'admin', desk = manager || role === 'front_desk';
    const statuses = [
      (await send(app, 'GET', '/api/privates/packs')).status,
      (await send(app, 'GET', '/api/privates/packs/' + f.pack.id)).status,
      (await send(app, 'POST', '/api/privates/packs', create(f))).status,
      (await send(app, 'PATCH', '/api/privates/packs/' + f.pack.id, { name: 'Renamed', revision: 1 })).status,
      (await send(app, 'PATCH', '/api/privates/packs/' + f.pack.id, { active: false, revision: manager ? 2 : 1 })).status,
      (await send(app, 'GET', '/api/privates/members/' + f.member.id + '/credits')).status,
    ];
    expect(statuses).toEqual(manager ? [200, 200, 201, 200, 200, 200] : desk ? [200, 200, 403, 403, 403, 200] : [403, 403, 403, 403, 403, 403]);
    // An archived pack can't be sold; sell a fresh one.
    const pack = await f.factory('privateLessonPacks', f.gymId, { lessonTypeId: f.type.id });
    const sold = await send(app, 'POST', '/api/privates/packs/' + pack.id + '/sell', { memberId: f.member.id, dueOn: '2027-03-01' });
    expect(sold.status, await sold.clone().text()).toBe(desk ? 201 : 403);
    if (desk) {
      expect(sold.headers.get('Cache-Control')).toBe('no-store');
      expect(privatesPacksContracts.sellPrivatePack.response.parse(await sold.json()).data)
        .toMatchObject({ householdId: f.home.id, kind: 'one_off', status: 'open', amountCents: 35000 });
    }
    const invoice = await f.sales.sell(f.context, pack.id, { memberId: f.member.id, dueOn: '2027-03-01' });
    await f.pay(invoice.id, invoice.amountCents);
    await f.run('activate_memberships');
    const [lot] = await f.ledger(), body = { requestId: uuidv7(), lotId: lot!.id, credits: 2, reason: ' Entered twice ' };
    const removed = await send(app, 'POST', '/api/privates/members/' + f.member.id + '/credits/remove', body);
    expect(removed.status, await removed.clone().text()).toBe(desk ? 200 : 403);
    expect(await f.ledger()).toHaveLength(desk ? 2 : 1);
    if (desk) {
      expect(removed.headers.get('Cache-Control')).toBe('no-store');
      expect(privatesPacksContracts.removePrivateCredits.response.parse(await removed.json()).data)
        .toMatchObject({ id: body.requestId, kind: 'remove', credits: -2, reason: 'Entered twice', createdBy: f.user.id, invoiceId: invoice.id });
    }
  });

  it('refuses a removal of no or added credits, without a reason or with a long one, and words a refusal\'s reason', async () => {
    const f = await packsFixture(database), app = server(f, staff(f, 'front_desk'));
    const invoice = await f.sell();
    await f.pay(invoice.id, invoice.amountCents);
    await f.run('activate_memberships');
    const [lot] = await f.ledger(), path = '/api/privates/members/' + f.member.id + '/credits/remove';
    const body = (changes: Record<string, unknown> = {}) => ({ requestId: uuidv7(), lotId: lot!.id, credits: 1, reason: 'Entered twice', ...changes });
    for (const changes of [{ credits: 0 }, { credits: -1 }, { credits: 1.5 }, { reason: '  ' }, { reason: 'x'.repeat(501) }, { reason: undefined },
      { requestId: undefined }, { memberId: f.member.id }])
      expect((await send(app, 'POST', path, body(changes))).status, JSON.stringify(changes)).toBe(400);
    const short = await send(app, 'POST', path, body({ credits: 6 }));
    expect(short.status).toBe(409);
    expect(await short.json()).toMatchObject({ error: { details: { reason: ['insufficient_credits'] } } });
    expect(await f.ledger()).toHaveLength(1);
  });

  it('answers 404 for a removal from another gym\'s or another member\'s credits, and writes nothing', async () => {
    const f = await packsFixture(database), other = await packsFixture(database), app = server(f, staff(f, 'owner'));
    for (const gym of [f, other]) {
      const invoice = await gym.sell();
      await gym.pay(invoice.id, invoice.amountCents);
      await gym.run('activate_memberships');
    }
    const [own] = await f.ledger(), [foreign] = await other.ledger(), neighbour = await f.factory('members', f.gymId);
    for (const [memberId, lotId] of [[other.member.id, foreign!.id], [other.member.id, own!.id], [f.member.id, foreign!.id], [neighbour.id, own!.id]] as const)
      expect((await send(app, 'POST', '/api/privates/members/' + memberId + '/credits/remove',
        { requestId: uuidv7(), lotId, credits: 1, reason: 'Entered twice' })).status).toBe(404);
    expect(await f.ledger()).toEqual([own]);
    expect(await other.ledger()).toEqual([foreign]);
  });

  it('refuses anonymous, household and kiosk callers before validation', async () => {
    const f = await packsFixture(database);
    for (const [principal, status] of [
      [{ kind: 'anonymous' }, 401], [{ kind: 'kiosk', gymId: f.gymId, deviceId: uuidv7() }, 403],
      [{ kind: 'member', userId: f.user.id, scope: { gymId: f.gymId, householdId: f.home.id, role: 'payer' } }, 403],
    ] as const) {
      const app = server(f, principal);
      for (const [method, path] of [['GET', '/api/privates/packs'], ['POST', '/api/privates/packs'], ['PATCH', '/api/privates/packs/' + f.pack.id],
        ['POST', '/api/privates/packs/' + f.pack.id + '/sell'], ['GET', '/api/privates/members/' + f.member.id + '/credits'],
        ['POST', '/api/privates/members/' + f.member.id + '/credits/remove']] as const)
        expect((await send(app, method, path, method === 'GET' ? undefined : { invalid: true })).status, method + ' ' + path).toBe(status);
    }
  });

  it('answers 404 for another gym\'s pack, lesson type, tax rate or member, and writes nothing', async () => {
    const f = await packsFixture(database), other = await packsFixture(database), app = server(f, staff(f, 'owner'));
    expect((await send(app, 'GET', '/api/privates/packs/' + other.pack.id)).status).toBe(404);
    expect((await send(app, 'PATCH', '/api/privates/packs/' + other.pack.id, { name: 'Taken', revision: 1 })).status).toBe(404);
    expect((await send(app, 'POST', '/api/privates/packs/' + other.pack.id + '/sell', { memberId: f.member.id, dueOn: '2027-03-01' })).status).toBe(404);
    expect((await send(app, 'POST', '/api/privates/packs/' + f.pack.id + '/sell', { memberId: other.member.id, dueOn: '2027-03-01' })).status).toBe(404);
    expect((await send(app, 'GET', '/api/privates/members/' + other.member.id + '/credits')).status).toBe(404);
    expect((await send(app, 'POST', '/api/privates/packs', create(f, { lessonTypeId: other.type.id }))).status).toBe(404);
    const foreignTax = await other.factory('taxRates', other.gymId);
    expect((await send(app, 'POST', '/api/privates/packs', create(f, { taxRateIds: [foreignTax.id] }))).status).toBe(404);
    expect((await send(app, 'PATCH', '/api/privates/packs/' + f.pack.id, { lessonTypeId: other.type.id, revision: 1 })).status).toBe(404);
    const list = privatesPacksContracts.listPrivatePacks.response.parse(await (await send(app, 'GET', '/api/privates/packs')).json());
    expect(list.data.map(row => row.id)).toEqual([f.pack.id]);
    for (const gym of [f, other]) {
      expect(await database.forGym(gym.gymId, tx => tx.select().from(invoices))).toEqual([]);
      expect(await database.forGym(gym.gymId, tx => tx.select({ id: privateLessonPacks.id, revision: privateLessonPacks.revision }).from(privateLessonPacks)))
        .toEqual([{ id: gym.pack.id, revision: 1 }]);
    }
  });

  it('validates pack terms and answers conflicts with their reason', async () => {
    const f = await packsFixture(database), app = server(f, staff(f, 'admin'));
    for (const extra of [{ lessons: 0 }, { lessons: 51 }, { amountCents: -1 }, { expiryDays: 0 }, { expiryDays: 3651 }, { name: ' ' }, { credits: 5 }])
      expect((await send(app, 'POST', '/api/privates/packs', create(f, extra))).status, JSON.stringify(extra)).toBe(400);
    expect((await send(app, 'PATCH', '/api/privates/packs/' + f.pack.id, { revision: 1 })).status).toBe(400);
    const stale = await send(app, 'PATCH', '/api/privates/packs/' + f.pack.id, { name: 'Old', revision: 7 });
    expect(stale.status).toBe(409);
    expect((await send(app, 'POST', '/api/privates/packs', create(f, { currency: 'CAD' }))).status).toBe(409);
    await database.forGym(f.gymId, tx => tx.update(privateLessonTypes).set({ active: false }).where(eq(privateLessonTypes.id, f.type.id)));
    const archived = await send(app, 'POST', '/api/privates/packs', create(f));
    expect(archived.status).toBe(409);
    expect(await archived.json()).toMatchObject({ error: { details: { reason: ['lesson_type_inactive'] } } });
    await database.forGym(f.gymId, tx => tx.update(privateLessonTypes).set({ active: true }).where(eq(privateLessonTypes.id, f.type.id)));
    const tax = await f.factory('taxRates', f.gymId);
    await database.forGym(f.gymId, tx => tx.update(taxRates).set({ active: false }).where(eq(taxRates.id, tax.id)));
    const inactive = await send(app, 'POST', '/api/privates/packs', create(f, { taxRateIds: [tax.id] }));
    expect(inactive.status).toBe(409);
    expect(await inactive.json()).toMatchObject({ error: { details: { reason: ['tax_inactive'] } } });
    await database.forGym(f.gymId, tx => tx.update(privateLessonPacks).set({ active: false }).where(eq(privateLessonPacks.id, f.pack.id)));
    const sale = await send(app, 'POST', '/api/privates/packs/' + f.pack.id + '/sell', { memberId: f.member.id, dueOn: '2027-03-01' });
    expect(sale.status).toBe(409);
    expect(await sale.json()).toMatchObject({ error: { details: { reason: ['pack_inactive'] } } });
    for (const extra of [{ householdId: f.home.id }, { invoiceId: uuidv7() }, { amountCents: 1 }, { lessons: 50 }])
      expect((await send(app, 'POST', '/api/privates/packs/' + f.pack.id + '/sell', { memberId: f.member.id, dueOn: '2027-03-01', ...extra })).status).toBe(400);
  });

  it('reads a member\'s credits per lesson type, their lots and a page of entries with each sale\'s invoice', async () => {
    const f = await packsFixture(database), app = server(f, staff(f, 'front_desk'));
    const invoice = await f.sell();
    await f.pay(invoice.id, invoice.amountCents);
    await f.run('activate_memberships');
    const response = await send(app, 'GET', '/api/privates/members/' + f.member.id + '/credits?limit=1');
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const { data, pagination } = privatesPacksContracts.getPrivateCredits.response.parse(await response.json());
    expect(data.balances).toEqual([{ lessonTypeId: f.type.id, lessonTypeName: f.type.name, balance: 5 }]);
    expect(data.lots).toMatchObject([{ lessonTypeId: f.type.id, remaining: 5, expiresAt: null, invoiceId: invoice.id, invoiceNumber: invoice.number }]);
    expect(data.entries).toMatchObject([{ kind: 'grant', credits: 5, invoiceId: invoice.id, invoiceNumber: invoice.number }]);
    expect(pagination).toEqual({ limit: 1, offset: 0, total: 1 });
  });
});
