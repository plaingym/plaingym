// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { plans, uuidv7, writeAudit } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { canStaff, type StaffRole } from '@plaingym/shared';
import { billingContracts } from '@plaingym/shared/contracts';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { TestClock } from '../../core/clock.js';
import { authorize } from '../staff/auth.permissions.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createCatalogService } from './catalog.js';
import { createCatalogRoutes } from './catalog.routes.js';
import { createMembershipService } from './memberships.js';
import { createMembershipRoutes } from './memberships.routes.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2028-01-15T12:00:00Z');
const operations = ['listTaxRates', 'getTaxRate', 'getTaxRateUsage', 'createTaxRate', 'updateTaxRate', 'listPlans', 'getPlan', 'createPlan', 'updatePlan',
  'listChargeTypes', 'getChargeType', 'createChargeType', 'updateChargeType', 'listMemberships', 'getMembership', 'assignMembership',
  'updateMembership', 'activateMembership', 'freezeMembership', 'resumeMembership', 'cancelMembership', 'getMembershipFreezeHistory'] as const;
type Operation = typeof operations[number];
async function fixture(currency = 'CAD') {
  const gymId = uuidv7(); await factory('gyms', gymId, { currency });
  const user = await factory('authUser', gymId), home = await factory('households', gymId, { billingDay: 31 });
  const member = await factory('members', gymId, { householdId: home.id }), plan = await factory('plans', gymId);
  const tax = await factory('taxRates', gymId), charge = await factory('chargeTypes', gymId);
  const base = { householdId: home.id, memberId: member.id, planId: plan.id, startsOn: '2028-01-31', nextDueOn: '2028-01-31' };
  const pending = await factory('memberships', gymId, { ...base, status: 'pending' });
  const active = await factory('memberships', gymId, { ...base, status: 'active' });
  const frozen = await factory('memberships', gymId, { ...base, status: 'frozen', nextDueOn: '2028-02-29', frozenAt: clock.now() });
  const options = { scope: db.forGym, clock, settings: createGymSettingsAccessor({ scope: db.forGym }) };
  return { gymId, user, home, member, plan, tax, charge, pending, active, frozen,
    catalog: createCatalogService(options), memberships: createMembershipService(options) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function server(f: Fixture, principal: Principal) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() }, principal, clock, requestId: 'billing-test' });
    await next();
  });
  app.onError(errorHandler);
  createServerRegistry({ routes: [...createCatalogRoutes(f.catalog), ...createMembershipRoutes(f.memberships)] }).mount(app, authorize, new Set());
  return app;
}
function request(app: ReturnType<typeof server>, name: Operation, f: Fixture, override?: unknown) {
  const contract = billingContracts[name];
  const membershipId = name === 'freezeMembership' ? f.active.id : name === 'resumeMembership' ? f.frozen.id : f.pending.id;
  const path = contract.path.replace('{taxRateId}', f.tax.id).replace('{planId}', f.plan.id).replace('{chargeTypeId}', f.charge.id).replace('{membershipId}', membershipId);
  const bodies: Partial<Record<Operation, unknown>> = {
    createTaxRate: { name: 'Tax', rateMillionths: 50_000, inclusive: false }, updateTaxRate: { revision: 1, name: 'Updated' },
    createPlan: { name: 'Plan', amountCents: 100, currency: 'CAD', interval: 'monthly', taxRateIds: [f.tax.id] }, updatePlan: { revision: 1, name: 'Updated' },
    createChargeType: { name: 'Charge', amountCents: 100, currency: 'CAD', taxRateIds: [f.tax.id] }, updateChargeType: { revision: 1, name: 'Updated' },
    assignMembership: { householdId: f.home.id, memberId: f.member.id, planId: f.plan.id, startsOn: '2028-01-31', nextDueOn: '2028-01-31' },
    updateMembership: { revision: 1, nextDueOn: '2028-02-29' }, activateMembership: { revision: 1 },
    freezeMembership: { revision: 1, resumesOn: null }, resumeMembership: { revision: 1, nextDueOn: '2028-02-29' }, cancelMembership: { revision: 1 },
  };
  // A GET request can't carry a body.
  const body = contract.method === 'get' ? undefined : override ?? bodies[name];
  return app.request(path + (name === 'listMemberships' ? '?memberId=' + f.member.id : ''), { method: contract.method.toUpperCase(),
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
}
const staff = (f: Fixture, role: StaffRole): Principal => ({ kind: 'staff', gymId: f.gymId, userId: f.user.id, roles: [role] });
describe('all billing catalog and membership routes', () => {
  it('skips malformed freeze snapshots while keeping later pages reachable', async () => {
    const f = await fixture(), app = server(f, staff(f, 'front_desk'));
    await f.memberships.freeze({ gymId: f.gymId, actor: { kind: 'system' } }, { membershipId: f.active.id, revision: 1 });
    await db.forGym(f.gymId, async tx => {
      for (const [before, after] of [[null, {}], [{ nextDueOn: 'bad' }, { nextDueOn: '2028-02-29' }],
        [{ nextDueOn: '2028-01-31' }, { nextDueOn: null }]])
        await writeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: 'billing.membership.frozen',
          targetType: 'membership', targetId: f.active.id, before, after, occurredAt: clock.now() });
    });
    const response = await app.request('/api/billing/memberships/' + f.active.id + '/freeze-history');
    expect(response.status).toBe(200);
    const result = billingContracts.getMembershipFreezeHistory.response.parse(await response.json());
    expect(result.data).toHaveLength(1);
    expect(result.data[0]).toMatchObject({ skippedDueOn: '2028-01-31', nextDueOn: '2028-02-29' });
    expect(result.pagination.total).toBe(4);
  });
  it('reads bounded freeze snapshots newest first, preserving skipped dates after resume and edits', async () => {
    const f = await fixture(), other = await fixture(), app = server(f, staff(f, 'front_desk'));
    const context = { gymId: f.gymId, actor: { kind: 'user' as const, userId: f.user.id } };
    const foreignContext = { gymId: other.gymId, actor: { kind: 'user' as const, userId: other.user.id } };
    await other.memberships.freeze(foreignContext, { membershipId: other.active.id, revision: 1 });
    const first = await f.memberships.freeze(context, { membershipId: f.active.id, revision: 1 });
    const resumed = await f.memberships.activate(context, { membershipId: first.id, revision: first.revision });
    const second = await f.memberships.freeze(context, { membershipId: resumed.id, revision: resumed.revision, resumesOn: '2028-06-01' });
    const resumedAgain = await f.memberships.activate(context, { membershipId: second.id, revision: second.revision });
    await f.memberships.update(context, { membershipId: second.id, revision: resumedAgain.revision, nextDueOn: '2029-01-31' });
    const path = '/api/billing/memberships/' + f.active.id + '/freeze-history';
    const load = async (offset: number) => {
      const response = await app.request(path + '?limit=1&offset=' + offset);
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      return billingContracts.getMembershipFreezeHistory.response.parse(await response.json());
    };
    const page = await load(0), older = await load(1);
    expect(page.pagination).toEqual({ limit: 1, offset: 0, total: 2 });
    expect(page.data[0]).toMatchObject({ skippedDueOn: '2028-02-29', nextDueOn: '2028-06-30', occurredAt: clock.now().toISOString() });
    expect(older.data[0]).toMatchObject({ skippedDueOn: '2028-01-31', nextDueOn: '2028-02-29' });
    expect(page.data[0]!.id).not.toBe(older.data[0]!.id);
    expect((await load(2)).data).toEqual([]);
    expect((await app.request(path + '?limit=101')).status).toBe(400);
    expect((await app.request(path + '?offset=-1')).status).toBe(400);
    expect((await app.request('/api/billing/memberships/' + other.active.id + '/freeze-history')).status).toBe(404);
  });
  for (const operation of operations) {
    for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const) {
      it(operation + ' declares and enforces access for ' + role, async () => {
        const f = await fixture(), contract = billingContracts[operation];
        const response = await request(server(f, staff(f, role)), operation, f);
        const allowed = canStaff([role], contract.permission.capability);
        expect(response.status, await response.clone().text()).toBe(allowed ? contract.successStatus : 403);
        if (allowed) { const data = await response.json(); expect(() => contract.response.parse(data)).not.toThrow(); }
      });
    }
    it(operation + ' denies anonymous and kiosk access before validation', async () => {
      const f = await fixture();
      for (const [principal, status] of [[{ kind: 'anonymous' }, 401], [{ kind: 'kiosk', gymId: f.gymId, deviceId: uuidv7() }, 403]] as const) {
        const response = await request(server(f, principal), operation, f, { invalid: 'body' });
        expect(response.status).toBe(status);
      }
    });
  }
  let own: Fixture, other: Fixture;
  beforeAll(async () => { own = await fixture(); other = await fixture(); });
  for (const operation of operations.filter(name => name.startsWith('get') || name.startsWith('update') || name.endsWith('Membership') && name !== 'assignMembership')) {
    it(operation + ' returns 404 for a different gym resource', async () => {
      expect((await request(server(own, staff(own, 'owner')), operation, other)).status).toBe(404);
    });
  }
  it('does not leak a different gym through list filters or catalog results', async () => {
    const app = server(own, staff(own, 'owner'));
    for (const name of ['listPlans', 'listTaxRates', 'listChargeTypes'] as const) {
      const response = await request(app, name, own), parsed = billingContracts[name].response.parse(await response.json());
      const foreign = [other.plan.id, other.tax.id, other.charge.id];
      expect(parsed.data.every(row => !foreign.includes(row.id))).toBe(true);
    }
    expect((await app.request('/api/billing/memberships?householdId=' + other.home.id)).status).toBe(404);
    expect((await app.request('/api/billing/memberships?memberId=' + other.member.id)).status).toBe(404);
  });
  for (const operation of ['createPlan', 'createChargeType', 'assignMembership'] as const) {
    it(operation + ' rejects references to a different gym', async () => {
      expect((await request(server(own, staff(own, 'owner')), operation, other)).status).toBe(404);
    });
  }
  it('answers archiving an attached tax rate with a 409 that lists what carries it, then detaches on confirmation', async () => {
    const f = await fixture(), app = server(f, staff(f, 'owner'));
    await factory('planTaxRates', f.gymId, { planId: f.plan.id, taxRateId: f.tax.id });
    await factory('chargeTypeTaxRates', f.gymId, { chargeTypeId: f.charge.id, taxRateId: f.tax.id });
    const usage = billingContracts.getTaxRateUsage.response.parse(await (await request(app, 'getTaxRateUsage', f)).json()).data;
    expect(usage).toMatchObject({ chargeTypes: [{ id: f.charge.id }], plans: [{ id: f.plan.id, memberships: 3 }], memberships: 3 });
    const refused = await request(app, 'updateTaxRate', f, { revision: 1, active: false });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatchObject({ code: 'conflict',
      details: { reason: ['tax_rate_attached'], chargeTypes: [f.charge.name], plans: [f.plan.name], memberships: ['3'] } });
    expect((await request(app, 'updateTaxRate', f, { revision: 1, name: 'Renamed', detach: true })).status).toBe(400);
    const archived = await request(app, 'updateTaxRate', f, { revision: 1, active: false, detach: true });
    expect(archived.status).toBe(200);
    expect((await archived.json()).data).toMatchObject({ active: false, revision: 2 });
    expect((await (await request(app, 'getTaxRateUsage', f)).json()).data).toEqual({ chargeTypes: [], packs: [], privateLessonTypes: [], privateLessonPacks: [], plans: [], memberships: 0 });
  });
  it('maps stale catalog and membership revisions to 409 and uses private responses', async () => {
    const f = await fixture(), app = server(f, staff(f, 'owner'));
    for (const operation of ['updatePlan', 'updateTaxRate', 'updateChargeType', 'updateMembership'] as const) {
      const response = await request(app, operation, f);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect((await request(app, operation, f)).status).toBe(409);
    }
  });
  it('answers a missing or non-JSON body with 400, not a server error', async () => {
    const f = await fixture(), app = server(f, staff(f, 'owner'));
    for (const operation of operations.filter((name) => billingContracts[name].method !== 'get')) {
      const path = billingContracts[operation].path.replace('{taxRateId}', f.tax.id).replace('{planId}', f.plan.id)
        .replace('{chargeTypeId}', f.charge.id).replace('{membershipId}', f.pending.id);
      for (const init of [{}, { body: 'not json' }]) {
        const response = await app.request(path, { method: billingContracts[operation].method.toUpperCase(), ...init });
        expect(response.status, `${operation} ${JSON.stringify(init)}: ${await response.clone().text()}`).toBe(400);
      }
    }
    expect((await db.forGym(f.gymId, (tx) => tx.select().from(plans).where(eq(plans.id, f.plan.id))))[0]!.revision).toBe(f.plan.revision);
  });
  it('resumes a membership with no next billing date, and still refuses an unknown field', async () => {
    const f = await fixture(), app = server(f, staff(f, 'owner'));
    expect((await request(app, 'resumeMembership', f, { revision: 1, resumesOn: '2028-02-29' })).status).toBe(400);
    const response = await request(app, 'resumeMembership', f, { revision: 1 });
    expect(response.status).toBe(200);
    expect(billingContracts.resumeMembership.response.parse(await response.json()).data).toMatchObject({ status: 'active', revision: 2 });
  });
});

describe('catalog prices on the currency step', () => {
  it.each([['KWD', 1_255, 1_250], ['ISK', 550, 500]] as const)('refuses a %s price of %i through the API and takes %i', async (currency, offStep, onStep) => {
    const f = await fixture(currency), app = server(f, staff(f, 'owner'));
    const plan = { name: 'Plan', currency, interval: 'monthly', amountCents: onStep, signupFeeCents: onStep };
    const charge = { name: 'Charge', currency, amountCents: onStep };
    const refused = async (operation: Operation, body: unknown) => {
      const response = await request(app, operation, f, body);
      expect(response.status, operation + ' ' + JSON.stringify(body)).toBe(400);
      expect(JSON.stringify(await response.json())).toContain('must be a multiple of');
    };
    await refused('createPlan', { ...plan, amountCents: offStep });
    await refused('createPlan', { ...plan, signupFeeCents: offStep });
    await refused('createChargeType', { ...charge, amountCents: offStep });
    // Without a currency in the request, the service checks the amount against the stored one.
    await refused('updatePlan', { revision: 1, amountCents: offStep });
    await refused('updatePlan', { revision: 1, signupFeeCents: offStep });
    await refused('updateChargeType', { revision: 1, amountCents: offStep });
    await refused('updateMembership', { revision: 1, price: { amountCents: offStep, currency } });
    expect((await request(app, 'createPlan', f, plan)).status).toBe(201);
    expect((await request(app, 'createChargeType', f, charge)).status).toBe(201);
    expect((await request(app, 'updatePlan', f, { revision: 1, amountCents: onStep })).status).toBe(200);
    expect((await request(app, 'updateChargeType', f, { revision: 1, amountCents: onStep, currency })).status).toBe(200);
    expect((await request(app, 'updateMembership', f, { revision: 1, price: { amountCents: onStep, currency } })).status).toBe(200);
  });
  it('leaves a stored off-step price alone when an update changes something else', async () => {
    const f = await fixture('KWD'), app = server(f, staff(f, 'owner'));
    await db.forGym(f.gymId, tx => tx.update(plans).set({ amountCents: 1_255 }).where(eq(plans.id, f.plan.id)));
    expect((await request(app, 'updatePlan', f, { revision: 1, name: 'Renamed' })).status).toBe(200);
  });
});
