// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, households, invoices, members, memberships, uuidv7 } from '@plaingym/db';
import type { StaffRole } from '@plaingym/shared';
import { formatMinorUnits } from '@plaingym/shared/money';
import { createApp } from '../../app.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { authorize } from '../staff/auth.permissions.js';
import { calculatePlanChange } from './invoicing/index.js';
import { createMembershipService } from './memberships.js';
import { pricing } from './runner/store.js';
import { planSwitchedAction } from './memberships.plan-change.js';
import { resumeShift } from './memberships.plan-change.now.js';
import { createMembershipRoutes } from './memberships.routes.js';
import { createTransitionEffects } from './transitions/effects.js';
import { createTransitionJobs } from './transitions/transitions.jobs.js';
import { useRunnerFixture, type FixtureOptions } from './runner/runner.fixture.test-helper.js';

const { db, factory, fixture } = useRunnerFixture();
interface Reply { status: number; body: { data?: Record<string, unknown> & { invoiceId?: string | null; membership?: Record<string, unknown> }; error?: { code: string; details?: { reason?: string[] } } } }
/**
 * The runner fixture (a household billed on the 1st with a saved card and a $100 monthly membership due 1 March) behind
 * the membership routes, with the runner's collection hook. Unless `bill` is false, the daily run bills and charges the
 * March cycle; the clock then moves to `on` (16 March, Vancouver).
 */
async function setup(options: FixtureOptions & { bill?: boolean; on?: string } = {}) {
  const f = await fixture(options);
  const service = createMembershipService({ ...f.serviceOptions, onAssigned: f.runner.onAssigned });
  const user = await factory('authUser', f.gymId);
  const staff = { gymId: f.gymId, actor: { kind: 'user' as const, userId: user.id } };
  // A test can replace the collection, to stand for a process that stopped after the switch committed.
  const hooks: { collect: typeof f.runner.collectAssigned } = { collect: (...args) => f.runner.collectAssigned(...args) };
  function app(role: StaffRole) {
    return createApp({ clock: f.clock, skipSetup: true, authorize,
      contributions: { routes: createMembershipRoutes(service, { assigned: (...args) => hooks.collect(...args) }) },
      resolveGym: async (ctx, next) => { ctx.set('context', { ...ctx.get('context'), gym: { gymId: f.gymId, timezone: 'America/Vancouver', enabledModules: new Set() } }); await next(); },
      session: async (ctx, next) => { ctx.set('context', { ...ctx.get('context'), principal: { kind: 'staff', gymId: f.gymId, userId: user.id, roles: [role] } }); await next(); },
    });
  }
  async function call(method: string, path: string, body?: unknown, role: StaffRole = 'owner'): Promise<Reply> {
    const response = await app(role).request('https://gym.invalid' + path, { method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as Reply['body'] };
  }
  const row = async (id = f.membership.id) => (await f.read()).memberships.find(m => m.id === id)!;
  const path = (id = f.membership.id) => `/api/billing/memberships/${id}`;
  const newPlan = (overrides: Record<string, unknown> = {}) => factory('plans', f.gymId, { name: 'Plan ' + uuidv7(), ...overrides });
  async function switchBody(planId: string, overrides: Record<string, unknown> = {}, id = f.membership.id) {
    return { revision: (await row(id)).revision, requestId: uuidv7(), planId, timing: 'now', ...overrides };
  }
  const switchNow = async (planId: string, overrides: Record<string, unknown> = {}, id = f.membership.id, role: StaffRole = 'owner') =>
    call('POST', path(id) + '/switch', await switchBody(planId, overrides, id), role);
  const preview = (planId: string, timing = 'now', id = f.membership.id, role: StaffRole = 'owner') =>
    call('GET', `${path(id)}/switch/preview?planId=${planId}&timing=${timing}`, undefined, role);
  /** The daily build and collection at 09:00 Vancouver time on `date`. */
  async function dailyOn(date: string) { f.clock.set(date + 'T17:00:00Z'); return f.runner.daily(f.gymId); }
  /** Runs the transitions' effects (receipts, membership activation) for every invoice paid so far. */
  async function effects() {
    const jobs = new FakeJobs(f.clock), notifications = { receipt: vi.fn(async () => {}), dunning: vi.fn(async () => {}), staffNotice: vi.fn(async () => {}) };
    const run = createTransitionEffects({ ...f.serviceOptions, jobs, transitions: f.transitions, memberships: service,
      payments: async () => f.provider, notifications, retry: f.runner.retry });
    for (const job of createTransitionJobs(() => run)) jobs.handle(job.id, job.handler);
    await run.publish(f.gymId); while (await jobs.runNext()) { /* every effect */ }
  }
  const switchInvoices = async () => (await f.read()).invoices.filter(invoice => invoice.kind === 'one_off');
  if (options.bill !== false) await f.runner.daily(f.gymId);
  f.clock.set(options.on ?? '2028-03-16T17:00:00Z');
  return { ...f, service, user, staff, hooks, call, row, path, newPlan, switchBody, switchNow, preview, dailyOn, effects, switchInvoices };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const refused = (reply: Reply, reason: string) => {
  expect(reply.status, JSON.stringify(reply.body)).toBe(409);
  expect(reply.body.error).toMatchObject({ code: 'conflict', details: { reason: [reason] } });
};
/** The upgrade's invoice: one, paid once with one attempt and one provider charge, for the prorated difference. */
async function expectOneCharge(f: Setup, invoiceId: string, amountCents: number, charges: ReturnType<typeof vi.spyOn>) {
  const state = await f.read();
  expect((await f.switchInvoices()).map(invoice => [invoice.id, invoice.amountCents, invoice.status])).toEqual([[invoiceId, amountCents, 'paid']]);
  expect(state.attempts.filter(attempt => attempt.invoiceId === invoiceId)).toHaveLength(1);
  expect(state.payments.filter(payment => payment.invoiceId === invoiceId).map(payment => payment.amountCents)).toEqual([amountCents]);
  expect(charges).toHaveBeenCalledTimes(1);
  expect(charges).toHaveBeenCalledWith(expect.objectContaining({ invoiceId, amount: amountCents }));
}

describe('switch a plan now through the routes', () => {
  it.each(['open', 'paid', 'refunded', 'void', 'draft'] as const)('counts a usable cycle-conflict bill as the period bill: %s', async status => {
    const f = await setup();
    const added = await factory('memberships', f.gymId, { householdId: f.home.id, memberId: f.membership.memberId,
      planId: f.plan.id, status: 'active', currency: 'CAD', amountCents: 10_000, interval: 'monthly',
      startsOn: '2028-01-01', nextDueOn: '2028-03-01' });
    await f.dailyOn('2028-03-01');
    const conflict = (await f.read()).invoices.find(invoice => invoice.kind === 'one_off')!;
    expect(conflict).toMatchObject({ status: 'open', needsReview: true, dueOn: '2028-03-01', amountCents: 10_000 });
    expect((await f.read()).audits).toContainEqual(expect.objectContaining({ action: 'billing.runner.cycle_conflict', targetId: conflict.id }));
    if (status === 'paid' || status === 'refunded') {
      await db.forGym(f.gymId, tx => tx.update(invoices).set({ needsReview: false }).where(eq(invoices.id, conflict.id)));
      await f.runner.charge(f.gymId, conflict.id, { mode: 'staff', context: f.staff });
      expect((await f.read()).invoices.find(invoice => invoice.id === conflict.id)).toMatchObject({ status: 'paid' });
    }
    if (status !== 'paid' && status !== 'open') await db.forGym(f.gymId, tx => tx.update(invoices)
      .set({ status, ...(status === 'draft' ? { number: null } : {}) }).where(eq(invoices.id, conflict.id)));
    f.clock.set('2028-03-16T17:00:00Z');
    const premium = await f.newPlan({ amountCents: 13_000 });
    if (status !== 'paid' && status !== 'open') {
      refused(await f.preview(premium.id, 'now', added.id), 'period_not_billed');
      refused(await f.switchNow(premium.id, {}, added.id), 'period_not_billed');
      expect(await f.switchInvoices()).toHaveLength(1);
      return;
    }
    expect((await f.preview(premium.id, 'now', added.id)).body.data).toMatchObject({
      proration: { periodStartsOn: '2028-03-01', periodEndsOn: '2028-04-01', totalCents: 1_548 } });
    const charges = vi.spyOn(f.provider, 'createCharge');
    const body = await f.switchBody(premium.id, {}, added.id), path = f.path(added.id) + '/switch';
    const switched = await f.call('POST', path, body);
    expect(switched.status, JSON.stringify(switched.body)).toBe(200);
    expect(await f.call('POST', path, body)).toEqual(switched);
    expect((await f.read()).invoices.find(invoice => invoice.id === switched.body.data!.invoiceId)).toMatchObject({ status: 'paid', amountCents: 1_548 });
    expect(charges).toHaveBeenCalledTimes(1);
    expect(charges).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: switched.body.data!.invoiceId, amount: 1_548 }));
  });

  it('uses a conflict bill as the original cycle anchor after a month-end billing-day edit', async () => {
    const f = await setup({ now: '2026-01-31T17:00:00Z', on: '2026-01-31T17:00:00Z', dueOn: '2026-01-31', startsOn: '2026-01-01', bill: false });
    await db.forGym(f.gymId, tx => tx.update(households).set({ billingDay: 31 }).where(eq(households.id, f.home.id)));
    await f.dailyOn('2026-01-31');
    const added = await factory('memberships', f.gymId, { householdId: f.home.id, memberId: f.membership.memberId,
      planId: f.plan.id, status: 'active', currency: 'CAD', amountCents: 10_000, interval: 'monthly',
      startsOn: '2026-01-01', nextDueOn: '2026-01-31' });
    await f.dailyOn('2026-01-31');
    f.clock.set('2026-02-14T17:00:00Z');
    await db.forGym(f.gymId, tx => tx.update(households).set({ billingDay: 15 }).where(eq(households.id, f.home.id)));
    const premium = await f.newPlan({ amountCents: 12_800 });
    expect((await f.preview(premium.id, 'now', added.id)).body.data).toMatchObject({
      proration: { periodStartsOn: '2026-01-31', periodEndsOn: '2026-02-28', periodDays: 28, billedDays: 14, totalCents: 1_400 } });
    const switched = await f.switchNow(premium.id, {}, added.id);
    expect(switched.status, JSON.stringify(switched.body)).toBe(200);
    expect((await f.read()).invoices.find(invoice => invoice.id === switched.body.data!.invoiceId)).toMatchObject({ status: 'paid', amountCents: 1_400 });
  });

  it.each([
    { cycleOn: '2026-01-28', day: 28, nextDueOn: '2026-02-28', changeOn: '2026-02-14', period: 31, days: 14 },
    { cycleOn: '2026-01-29', day: 29, nextDueOn: '2026-02-28', changeOn: '2026-02-14', period: 30, days: 14 },
    { cycleOn: '2026-01-30', day: 30, nextDueOn: '2026-02-28', changeOn: '2026-02-14', period: 29, days: 14 },
    { cycleOn: '2026-01-31', day: 31, nextDueOn: '2026-02-28', changeOn: '2026-02-14', period: 28, days: 14 },
    { cycleOn: '2026-03-30', day: 30, nextDueOn: '2026-04-30', changeOn: '2026-04-29', period: 31, days: 1 },
    { cycleOn: '2026-03-31', day: 31, nextDueOn: '2026-04-30', changeOn: '2026-04-29', period: 30, days: 1 },
    { cycleOn: '2028-01-31', day: 31, nextDueOn: '2028-02-29', changeOn: '2028-02-28', period: 29, days: 1 },
  ])('quotes and charges the cycle billed on $cycleOn after the household changes to day 15', async ({ cycleOn, day, nextDueOn, changeOn, period, days }) => {
    const f = await setup({ bill: false, now: cycleOn + 'T17:00:00Z', on: cycleOn + 'T17:00:00Z', dueOn: cycleOn, startsOn: '2025-01-01' });
    await db.forGym(f.gymId, tx => tx.update(households).set({ billingDay: day }).where(eq(households.id, f.home.id)));
    await f.dailyOn(cycleOn);
    expect(await f.row()).toMatchObject({ nextDueOn });
    await db.forGym(f.gymId, tx => tx.update(households).set({ billingDay: 15 }).where(eq(households.id, f.home.id)));
    f.clock.set(changeOn + 'T17:00:00Z');
    const premium = await f.newPlan({ amountCents: 10_000 + period * 100 }), charges = vi.spyOn(f.provider, 'createCharge');
    expect((await f.preview(premium.id)).body.data).toMatchObject({ proration: {
      periodStartsOn: cycleOn, periodEndsOn: nextDueOn, periodDays: period, billedDays: days, totalCents: days * 100 } });
    const switched = await f.switchNow(premium.id);
    expect(switched.status).toBe(200);
    await expectOneCharge(f, switched.body.data!.invoiceId!, days * 100, charges);
    expect(await f.row()).toMatchObject({ planId: premium.id, nextDueOn });
    // A second upgrade's one-off bill is not the start of a new cycle.
    const higher = await f.newPlan({ amountCents: 10_000 + period * 200 });
    expect((await f.preview(higher.id)).body.data).toMatchObject({ proration: {
      periodStartsOn: cycleOn, periodEndsOn: nextDueOn, periodDays: period, billedDays: days, totalCents: days * 100 } });
    const second = await f.switchNow(higher.id);
    expect(second.status).toBe(200);
    expect((await f.read()).invoices.find(invoice => invoice.id === second.body.data!.invoiceId)).toMatchObject({ amountCents: days * 100, status: 'paid' });
    expect(charges).toHaveBeenCalledTimes(2);
  });
  it('quotes an off-day month-end on its own day when the cycle bill falls inside the due month', async () => {
    const f = await setup({ bill: false, now: '2026-04-10T17:00:00Z', on: '2026-04-10T17:00:00Z', dueOn: '2026-04-10', startsOn: '2025-01-01' });
    await db.forGym(f.gymId, tx => tx.update(households).set({ billingDay: 10 }).where(eq(households.id, f.home.id)));
    await f.dailyOn('2026-04-10');
    expect(await f.row()).toMatchObject({ nextDueOn: '2026-05-10' });
    await db.forGym(f.gymId, tx => tx.update(households).set({ billingDay: 15 }).where(eq(households.id, f.home.id)));
    f.clock.set('2026-04-20T17:00:00Z');
    await f.service.update(f.staff, { membershipId: f.membership.id, revision: (await f.row()).revision, nextDueOn: '2026-04-30' });
    const premium = await f.newPlan({ amountCents: 10_000 + 3_100 }), charges = vi.spyOn(f.provider, 'createCharge');
    expect((await f.preview(premium.id)).body.data).toMatchObject({ proration: {
      periodStartsOn: '2026-03-30', periodEndsOn: '2026-04-30', periodDays: 31, billedDays: 10, totalCents: 1_000 } });
    const switched = await f.switchNow(premium.id);
    expect(switched.status).toBe(200);
    await expectOneCharge(f, switched.body.data!.invoiceId!, 1_000, charges);
  });
  it('charges an upgrade once for the quoted difference, retried in sequence, and the next cycle bills the new price', async () => {
    const f = await setup(), premium = await f.newPlan({ amountCents: 13_000 });
    const before = await f.row(), charges = vi.spyOn(f.provider, 'createCharge');
    // $30 more a month for 16 of March's 31 days.
    const quoted = await f.preview(premium.id);
    expect(quoted).toEqual({ status: 200, body: { data: { planId: premium.id, timing: 'now', kind: 'upgrade', currency: before.currency,
      priceStartsOn: '2028-03-16', commitmentBlocks: false, discount: 'none',
      proration: { periodStartsOn: '2028-03-01', periodEndsOn: '2028-04-01', billedDays: 16, periodDays: 31, totalCents: 1_548 } } } });
    const body = await f.switchBody(premium.id);
    const first = await f.call('POST', f.path() + '/switch', body);
    expect(first.status).toBe(200);
    const invoiceId = first.body.data!.invoiceId!;
    expect(first.body.data!.membership).toMatchObject({ planId: premium.id, amountCents: 13_000, status: 'active', nextDueOn: '2028-04-01',
      scheduledPlanId: null, revision: before.revision + 1 });
    expect(await f.call('POST', f.path() + '/switch', body)).toEqual(first);
    await expectOneCharge(f, invoiceId, 1_548, charges);
    const state = await f.read();
    expect(state.invoices.find(invoice => invoice.id === invoiceId)).toMatchObject({ dueOn: '2028-03-16', periodStartsOn: null, needsReview: false });
    // The line records the new plan, so reports keep it there.
    expect(state.lines.filter(line => line.invoiceId === invoiceId).map(line => [line.kind, line.membershipId, line.planId, line.amountCents]))
      .toEqual([['membership', f.membership.id, premium.id, 1_548]]);
    const audits = state.audits.filter(audit => audit.action === planSwitchedAction);
    expect(audits).toMatchObject([{ actorKind: 'user', actorUserId: f.user.id, targetId: f.membership.id, before: { planId: f.plan.id, amountCents: 10_000 },
      after: { request: { requestId: body.requestId, planId: premium.id, timing: 'now', override: false }, overrideUsed: false, kind: 'upgrade', invoiceId } }]);
    // The paid invoice's effect leaves the active membership as it is.
    await f.effects();
    expect(await f.row()).toMatchObject({ status: 'active', planId: premium.id, amountCents: 13_000, nextDueOn: '2028-04-01', revision: before.revision + 1 });
    await f.dailyOn('2028-04-01');
    const april = (await f.read()).invoices.find(invoice => invoice.kind === 'cycle' && invoice.dueOn === '2028-04-01')!;
    expect((await f.read()).lines.filter(line => line.invoiceId === april.id).map(line => [line.planId, line.amountCents])).toEqual([[premium.id, 13_000]]);
    expect(await f.switchInvoices()).toHaveLength(1);
  });
  it.each([
    ['en', (plan: string) => `${plan} (credits ${formatMinorUnits(10_000, 'CAD', 'en')} per period before proration)`],
    ['pt-BR', (plan: string) => `${plan} (crédito de ${formatMinorUnits(10_000, 'CAD', 'pt-BR')} por período antes do cálculo proporcional)`],
  ] as const)('writes an upgrade\'s credit line in the gym\'s language (%s) from an English request', async (language, credit) => {
    const f = await setup({ language }), premium = await f.newPlan({ amountCents: 13_000 });
    const reply = await f.switchNow(premium.id);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect((await f.read()).lines.filter(line => line.invoiceId === reply.body.data!.invoiceId).map(line => [line.kind, line.description, line.amountCents]))
      .toEqual([['membership', credit(premium.name), 1_548]]);
  });
  it('charges once when the same upgrade is submitted twice at once', async () => {
    const f = await setup(), premium = await f.newPlan({ amountCents: 13_000 }), charges = vi.spyOn(f.provider, 'createCharge');
    const body = await f.switchBody(premium.id);
    const [one, two] = await Promise.all([f.call('POST', f.path() + '/switch', body), f.call('POST', f.path() + '/switch', body)]);
    expect(one.status).toBe(200); expect(two).toEqual(one);
    await expectOneCharge(f, one.body.data!.invoiceId!, 1_548, charges);
    expect((await f.read()).audits.filter(audit => audit.action === planSwitchedAction)).toHaveLength(1);
  });
  it('charges once when a retry follows a lost response, whether or not collection had run', async () => {
    const f = await setup(), premium = await f.newPlan({ amountCents: 13_000 }), charges = vi.spyOn(f.provider, 'createCharge');
    // The process stops after the switch commits, before collecting: the response never arrives.
    f.hooks.collect = async () => ({ attempted: 0, errors: [] });
    const body = await f.switchBody(premium.id);
    const lost = await f.call('POST', f.path() + '/switch', body);
    expect(charges).not.toHaveBeenCalled();
    f.hooks.collect = (...args) => f.runner.collectAssigned(...args);
    // The retry carries the old revision and replays, and its collection charges the invoice.
    const retried = await f.call('POST', f.path() + '/switch', body);
    expect(retried).toEqual(lost);
    await expectOneCharge(f, retried.body.data!.invoiceId!, 1_548, charges);
    // A response lost after the charge: another retry charges nothing more, and the daily run leaves it paid.
    expect(await f.call('POST', f.path() + '/switch', body)).toEqual(lost);
    await f.dailyOn('2028-03-17');
    await expectOneCharge(f, retried.body.data!.invoiceId!, 1_548, charges);
    // The same request ID with other parameters, or a new request on the old revision, is a conflict.
    const other = await f.newPlan({ amountCents: 14_000 });
    expect((await f.call('POST', f.path() + '/switch', { ...body, planId: other.id })).status).toBe(409);
    expect((await f.call('POST', f.path() + '/switch', { ...body, timing: 'next_billing_date' })).status).toBe(409);
    expect((await f.call('POST', f.path() + '/switch', { ...body, requestId: uuidv7(), planId: other.id })).status).toBe(409);
    expect(await f.switchInvoices()).toHaveLength(1);
  });
  it('moves no money on a downgrade now, keeping the price until the next cycle bills the new one', async () => {
    const f = await setup(), basic = await f.newPlan({ amountCents: 8_000 }), charges = vi.spyOn(f.provider, 'createCharge');
    const before = await f.read();
    expect((await f.preview(basic.id)).body.data).toEqual({ planId: basic.id, timing: 'now', kind: 'downgrade', currency: 'CAD',
      priceStartsOn: '2028-04-01', commitmentBlocks: false, discount: 'none', proration: null });
    const switched = await f.switchNow(basic.id);
    expect(switched.status).toBe(200);
    expect(switched.body.data).toMatchObject({ invoiceId: null, membership: { planId: basic.id, amountCents: 10_000,
      scheduledPlanId: basic.id, scheduledAmountCents: 8_000, scheduledInterval: 'monthly', scheduledOn: '2028-04-01' } });
    const after = await f.read();
    expect([after.invoices.length, after.attempts.length, after.payments.length, after.refunds.length])
      .toEqual([before.invoices.length, before.attempts.length, before.payments.length, 0]);
    expect(charges).not.toHaveBeenCalled();
    await f.dailyOn('2028-04-01');
    const state = await f.read(), april = state.invoices.find(invoice => invoice.dueOn === '2028-04-01')!;
    expect(state.lines.filter(line => line.invoiceId === april.id).map(line => [line.planId, line.amountCents])).toEqual([[basic.id, 8_000]]);
    expect(await f.row()).toMatchObject({ planId: basic.id, amountCents: 8_000, scheduledPlanId: null });
    expect(state.refunds).toEqual([]);
  });
  it('switches an equal plan now with nothing charged or scheduled', async () => {
    const f = await setup(), same = await f.newPlan({ amountCents: 10_000 }), charges = vi.spyOn(f.provider, 'createCharge');
    expect((await f.preview(same.id)).body.data).toMatchObject({ kind: 'equal', priceStartsOn: '2028-04-01', proration: null });
    const switched = await f.switchNow(same.id);
    expect(switched.body.data).toMatchObject({ invoiceId: null, membership: { planId: same.id, amountCents: 10_000, scheduledPlanId: null } });
    expect(await f.switchInvoices()).toEqual([]); expect(charges).not.toHaveBeenCalled();
  });
  it('switches an upgrade on its due date, before the cycle runs, with no invoice', async () => {
    const f = await setup({ bill: false, on: '2028-03-01T16:00:00Z' }), premium = await f.newPlan({ amountCents: 13_000 });
    expect((await f.preview(premium.id)).body.data).toMatchObject({ kind: 'upgrade', priceStartsOn: '2028-03-01', proration: null });
    expect((await f.switchNow(premium.id)).body.data).toMatchObject({ invoiceId: null, membership: { planId: premium.id, amountCents: 13_000 } });
    await f.dailyOn('2028-03-01');
    expect((await f.read()).invoices.map(invoice => [invoice.kind, invoice.amountCents])).toEqual([['cycle', 13_000]]);
  });
  it('issues no invoice for a proration rounded to zero or a household discounted to zero', async () => {
    const f = await setup({ on: '2028-03-31T17:00:00Z' }), cent = await f.newPlan({ amountCents: 10_001 });
    expect((await f.preview(cent.id)).body.data!.proration).toEqual({ periodStartsOn: '2028-03-01', periodEndsOn: '2028-04-01',
      billedDays: 0, periodDays: 31, totalCents: 0 });
    expect((await f.switchNow(cent.id)).body.data).toMatchObject({ invoiceId: null, membership: { planId: cent.id, amountCents: 10_001 } });
    const higher = await f.newPlan({ amountCents: 13_101 });
    expect((await f.preview(higher.id)).body.data!.proration).toMatchObject({ totalCents: 100 });
    expect((await f.switchNow(higher.id)).status).toBe(200);
    const g = await setup({ bill: false });
    await db.forGym(g.gymId, tx => tx.update(households).set({ familyDiscountBasisPoints: 10_000 }).where(eq(households.id, g.home.id)));
    await g.dailyOn('2028-03-01'); g.clock.set('2028-03-16T17:00:00Z');
    const premium = await g.newPlan({ amountCents: 13_000 });
    expect((await g.preview(premium.id)).body.data!.proration).toEqual({ periodStartsOn: '2028-03-01', periodEndsOn: '2028-04-01',
      billedDays: 16, periodDays: 31, totalCents: 0 });
    expect((await g.switchNow(premium.id)).body.data).toMatchObject({ invoiceId: null, membership: { planId: premium.id, amountCents: 13_000 } });
    const highest = await g.newPlan({ amountCents: 16_000 });
    expect((await g.preview(highest.id)).body.data!.proration).toMatchObject({ totalCents: 0 });
    expect((await g.switchNow(highest.id)).body.data).toMatchObject({ invoiceId: null, membership: { amountCents: 16_000 } });
    expect(await g.switchInvoices()).toEqual([]);
  });
});

describe('switch now refusals', () => {
  it.each(['void', 'refunded'] as const)('refuses another upgrade when the cycle is %s but a switch invoice remains', async status => {
    const f = await setup(), premium = await f.newPlan({ amountCents: 13_000 }), higher = await f.newPlan({ amountCents: 16_000 });
    expect((await f.switchNow(premium.id)).status).toBe(200);
    const cycle = (await f.read()).invoices.find(invoice => invoice.kind === 'cycle')!;
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status }).where(eq(invoices.id, cycle.id)));
    refused(await f.preview(higher.id), 'period_not_billed');
    refused(await f.switchNow(higher.id), 'period_not_billed');
    expect(await f.switchInvoices()).toHaveLength(1);
  });

  it('does not mistake a switch on the start date for a refunded first-period bill', async () => {
    const f = await setup({ bill: false, on: '2028-03-01T17:00:00Z' });
    const assigned = await f.service.assign(f.staff, { id: uuidv7(), householdId: f.home.id, memberId: f.membership.memberId,
      planId: f.plan.id, startsOn: '2028-03-01', nextDueOn: '2028-04-01', firstPeriod: 'prorate_now', initialStatus: 'active' });
    const premium = await f.newPlan({ amountCents: 13_000 }), higher = await f.newPlan({ amountCents: 16_000 });
    expect((await f.switchNow(premium.id, {}, assigned.id)).status).toBe(200);
    const first = (await f.read()).lines.find(line => line.kind === 'membership' && line.membershipId === assigned.id && line.planId === f.plan.id)!;
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'refunded' }).where(eq(invoices.id, first.invoiceId)));
    refused(await f.preview(higher.id, 'now', assigned.id), 'period_not_billed');
    refused(await f.switchNow(higher.id, {}, assigned.id), 'period_not_billed');
  });

  it('does not use a previous-period switch invoice when a refunded off-day cycle leaves a month-end ambiguous', async () => {
    const f = await setup({ bill: false, dueOn: '2026-01-31', startsOn: '2026-01-01', now: '2026-01-31T17:00:00Z' });
    await db.forGym(f.gymId, tx => tx.update(households).set({ billingDay: 31 }).where(eq(households.id, f.home.id)));
    await f.dailyOn('2026-01-31'); f.clock.set('2026-02-15T17:00:00Z');
    await db.forGym(f.gymId, tx => tx.update(households).set({ billingDay: 15 }).where(eq(households.id, f.home.id)));
    const premium = await f.newPlan({ amountCents: 13_000 });
    const cycle = (await f.read()).invoices.find(invoice => invoice.kind === 'cycle')!;
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'refunded' }).where(eq(invoices.id, cycle.id)));
    const previous = await factory('invoices', f.gymId, { householdId: f.home.id, kind: 'one_off', dueOn: '2026-01-29',
      periodStartsOn: null, periodEndsOn: null, status: 'paid', number: 999 });
    await factory('invoiceLineItems', f.gymId, { householdId: f.home.id, invoiceId: previous.id, membershipId: f.membership.id,
      kind: 'membership', planId: f.plan.id, billedUnitAmountCents: 10_000 });
    refused(await f.preview(premium.id), 'period_not_billed');
    refused(await f.switchNow(premium.id), 'period_not_billed');
  });
  it.each(['cancelled', 'erased', 'active'] as const)('keeps preview and switch refusal order for an archived target and %s membership', async state => {
    const f = await setup(), archived = await f.newPlan({ active: false, amountCents: 13_000 });
    if (state === 'cancelled') await f.service.cancel(f.staff, { membershipId: f.membership.id, revision: (await f.row()).revision });
    if (state === 'erased') await db.forGym(f.gymId, tx => tx.update(members).set({ anonymizedAt: f.clock.now() }).where(eq(members.id, f.member.id)));
    const reason = state === 'active' ? 'plan_inactive' : state;
    const before = await f.row(), auditCount = (await f.read()).audits.length;
    for (const timing of ['now', 'next_billing_date']) {
      refused(await f.preview(archived.id, timing), reason);
      refused(await f.switchNow(archived.id, { timing }), reason);
    }
    expect(await f.row()).toEqual(before);
    expect((await f.read()).audits).toHaveLength(auditCount);
    expect(await f.switchInvoices()).toEqual([]);
  });
  it('surfaces an invoice engine invariant failure as 500 without changing or charging the membership', async () => {
    const f = await setup({ on: '2028-03-02T17:00:00Z' }), premium = await f.newPlan({ amountCents: 2_147_483_647 });
    const tax = await factory('taxRates', f.gymId, { rateMillionths: 1_000_000 });
    for (const planId of [f.plan.id, premium.id]) await factory('planTaxRates', f.gymId, { planId, taxRateId: tax.id });
    const before = await f.row(), audits = (await f.read()).audits.length;
    expect((await f.preview(premium.id)).status).toBe(500);
    expect((await f.switchNow(premium.id)).status).toBe(500);
    expect(await f.row()).toEqual(before);
    expect((await f.read()).audits).toHaveLength(audits);
    expect(await f.switchInvoices()).toEqual([]);
  });
  it('refuses an interval change, and pending, trial and frozen memberships, in the preview too', async () => {
    const f = await setup(), annual = await f.newPlan({ interval: 'annual', amountCents: 130_000 }), premium = await f.newPlan({ amountCents: 13_000 });
    refused(await f.switchNow(annual.id), 'interval_change');
    refused(await f.preview(annual.id), 'interval_change');
    // On the next billing date the interval change is fine.
    expect((await f.preview(annual.id, 'next_billing_date')).body.data).toMatchObject({ kind: 'upgrade', priceStartsOn: '2028-04-01', proration: null });
    for (const overrides of [{ status: 'pending' }, { status: 'trial', trialEndsOn: '2028-03-20' }, { status: 'frozen', frozenAt: f.clock.now() }]) {
      const member = await factory('members', f.gymId, { householdId: f.home.id });
      const other = await factory('memberships', f.gymId, { householdId: f.home.id, memberId: member.id, planId: f.plan.id,
        startsOn: '2028-03-01', nextDueOn: '2028-04-01', ...overrides });
      refused(await f.switchNow(premium.id, {}, other.id), 'not_active');
      refused(await f.preview(premium.id, 'now', other.id), 'not_active');
      // This is the scheduled lower bound; billing waits until the membership is active.
      expect((await f.preview(premium.id, 'next_billing_date', other.id)).body.data)
        .toMatchObject({ priceStartsOn: other.nextDueOn, proration: null });
    }
    expect(await f.switchInvoices()).toEqual([]);
    expect(await f.row()).toMatchObject({ planId: f.plan.id, amountCents: 10_000 });
  });
  it('refuses an upgrade now when the current period wasn\'t billed at the membership\'s price', async () => {
    const premium = (f: Setup) => f.newPlan({ amountCents: 13_000 });
    // Overdue: the cycle due on 1 March hasn't run.
    const overdue = await setup({ bill: false, on: '2028-03-02T17:00:00Z' });
    refused(await overdue.switchNow((await premium(overdue)).id), 'period_not_billed');
    refused(await overdue.switchNow((await overdue.newPlan({ amountCents: 8_000 })).id), 'period_not_billed');
    // A freeze resumed early keeps its skipped cycle's due date: the days to it were never billed.
    const resumed = await setup({ on: '2028-03-10T17:00:00Z' });
    const frozen = await resumed.service.freeze(resumed.staff, { membershipId: resumed.membership.id, revision: (await resumed.row()).revision, resumesOn: null });
    resumed.clock.set('2028-03-15T17:00:00Z');
    await resumed.service.activate(resumed.staff, { membershipId: frozen.id, revision: frozen.revision });
    expect(await resumed.row()).toMatchObject({ status: 'active', nextDueOn: '2028-05-01' });
    const plan = await premium(resumed);
    resumed.clock.set('2028-03-20T17:00:00Z');
    refused(await resumed.preview(plan.id), 'period_not_billed');
    refused(await resumed.switchNow(plan.id), 'period_not_billed');
    resumed.clock.set('2028-04-05T17:00:00Z');
    refused(await resumed.switchNow(plan.id), 'period_not_billed');
    // A trial activated early, and a first period left to the next billing date.
    const early = await setup({ on: '2028-03-10T17:00:00Z' });
    const member = await factory('members', early.gymId, { householdId: early.home.id });
    const trial = await factory('memberships', early.gymId, { householdId: early.home.id, memberId: member.id, planId: early.plan.id,
      status: 'trial', startsOn: '2028-02-20', trialEndsOn: '2028-03-20', nextDueOn: '2028-03-20' });
    await early.service.activate(early.staff, { membershipId: trial.id, revision: trial.revision });
    const later = await early.service.assign(early.staff, { id: uuidv7(), householdId: early.home.id, memberId: (await factory('members', early.gymId,
      { householdId: early.home.id })).id, planId: early.plan.id, startsOn: '2028-03-10', nextDueOn: '2028-04-01', initialStatus: 'active', firstPeriod: 'next_billing_date' });
    early.clock.set('2028-03-12T17:00:00Z');
    const upgrade = await premium(early);
    refused(await early.switchNow(upgrade.id, {}, trial.id), 'period_not_billed');
    refused(await early.switchNow(upgrade.id, {}, later.id), 'period_not_billed');
    // The membership billed for March can still upgrade.
    expect((await early.switchNow(upgrade.id)).status).toBe(200);
    for (const f of [overdue, resumed, early]) expect((await f.switchInvoices()).length).toBe(f === early ? 1 : 0);
  });
  /**
   * An annual membership billed on 1 March 2026 (due 1 March 2027), frozen on 10 February 2027 and resumed on 24 February:
   * the resume moves its date and its paid year by the 14 days frozen, to 15 March.
   */
  async function resumedAnnual() {
    const f = await setup({ interval: 'annual', amount: 120_000, now: '2026-03-01T17:00:00Z', dueOn: '2026-03-01',
      startsOn: '2025-03-01', anniversaryOn: '2026-03-01', on: '2027-02-10T20:00:00Z' });
    const cycle = (await f.read()).invoices.find(invoice => invoice.kind === 'cycle' && invoice.dueOn === '2026-03-01')!;
    expect(cycle.status).not.toBe('void');
    const frozen = await f.service.freeze(f.staff, { membershipId: f.membership.id, revision: (await f.row()).revision, resumesOn: null });
    f.clock.set('2027-02-24T20:00:00Z');
    await f.service.activate(f.staff, { membershipId: frozen.id, revision: frozen.revision });
    expect(await f.row()).toMatchObject({ status: 'active', nextDueOn: '2027-03-15', anniversaryOn: '2027-03-15' });
    f.clock.set('2027-02-25T20:00:00Z');
    return { f, cycle, premium: await f.newPlan({ interval: 'annual', amountCents: 130_000 }) };
  }
  it('prorates an annual upgrade after a resume over the moved period against the cycle bill before it', async () => {
    const { f, premium } = await resumedAnnual();
    const row = await f.row(), membership = await f.service.get(f.gymId, f.membership.id);
    const home = (await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, f.home.id))))[0]!;
    const terms = await db.forGym(f.gymId, tx => pricing(tx, home, row.currency));
    const expected = calculatePlanChange({ ...terms, membership, changeOn: '2027-02-25', annualAnchorOn: '2027-03-15',
      newPlan: { id: premium.id, amountCents: 130_000, currency: row.currency, interval: 'annual', description: premium.name, taxRates: [] } });
    expect(expected).toMatchObject({ periodStartsOn: '2026-03-15', periodEndsOn: '2027-03-15', billedDays: 18, periodDays: 365 });
    expect(expected.invoice!.amountCents).toBeGreaterThan(0);
    expect((await f.preview(premium.id)).body.data).toMatchObject({ kind: 'upgrade', proration: { periodStartsOn: '2026-03-15',
      periodEndsOn: '2027-03-15', billedDays: 18, periodDays: 365, totalCents: expected.invoice!.amountCents } });
    const switched = await f.switchNow(premium.id);
    expect(switched.status, JSON.stringify(switched.body)).toBe(200);
    expect((await f.switchInvoices()).map(invoice => invoice.amountCents)).toEqual([expected.invoice!.amountCents]);
    expect(await f.row()).toMatchObject({ planId: premium.id, amountCents: 130_000, nextDueOn: '2027-03-15' });
  });
  it('still refuses an annual upgrade after a resume when the date was edited since or the cycle bill is void', async () => {
    const edited = await resumedAnnual();
    const patched = await edited.f.call('PATCH', edited.f.path(), { revision: (await edited.f.row()).revision, nextDueOn: '2027-03-20' });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    refused(await edited.f.preview(edited.premium.id), 'period_not_billed');
    refused(await edited.f.switchNow(edited.premium.id), 'period_not_billed');
    const voided = await resumedAnnual();
    await db.forGym(voided.f.gymId, tx => tx.update(invoices).set({ status: 'void' }).where(eq(invoices.id, voided.cycle.id)));
    refused(await voided.f.switchNow(voided.premium.id), 'period_not_billed');
    for (const { f } of [edited, voided]) expect(await f.switchInvoices()).toEqual([]);
  });
  /**
   * An annual membership billed on 15 March 2026 (due 15 March 2027), frozen on 1 March 2027 to resume on 20 March, and
   * resumed on `resumedAt` with an optional staff-chosen due date.
   */
  async function frozenAnnual(resumedAt: string, resumesOn: string, nextDueOn?: string) {
    const f = await setup({ interval: 'annual', amount: 120_000, now: '2026-03-15T17:00:00Z', dueOn: '2026-03-15',
      startsOn: '2025-03-15', anniversaryOn: '2026-03-15', on: '2027-03-01T20:00:00Z' });
    expect((await f.read()).invoices.some(invoice => invoice.kind === 'cycle' && invoice.dueOn === '2026-03-15')).toBe(true);
    const frozen = await f.service.freeze(f.staff, { membershipId: f.membership.id, revision: (await f.row()).revision, resumesOn });
    f.clock.set(resumedAt);
    await f.service.activate(f.staff, { membershipId: frozen.id, revision: frozen.revision, ...(nextDueOn ? { nextDueOn } : {}) });
    const resumed = await f.row();
    const shift = await db.forGym(f.gymId, tx => resumeShift(tx, resumed, 'America/Vancouver'));
    return { f, shift, premium: await f.newPlan({ interval: 'annual', amountCents: 130_000 }) };
  }
  it('counts only the calendar days frozen when staff chose a later date on resume, and refuses the unbilled days', async () => {
    // Resumed on 10 March (Vancouver) with the date the 20 March resume would have set: moved 19 days, frozen 9.
    const { f, shift, premium } = await frozenAnnual('2027-03-11T06:00:00Z', '2027-03-20', '2027-04-03');
    expect(await f.row()).toMatchObject({ status: 'active', nextDueOn: '2027-04-03' });
    expect(shift).toBe(9);
    f.clock.set('2027-03-12T20:00:00Z');
    // The bill due 15 March 2026 covers 24 March 2026 to 24 March 2027, not the moved period from 3 April 2026.
    refused(await f.preview(premium.id), 'period_not_billed');
    refused(await f.switchNow(premium.id), 'period_not_billed');
    expect(await f.switchInvoices()).toEqual([]);
  });
  it('counts the days frozen up to the scheduled resume date when the resume ran late, and still prorates the moved period', async () => {
    // Scheduled for 8 March, resumed on 10 March: owed from 8 March, so moved and frozen 7 days.
    const { f, shift, premium } = await frozenAnnual('2027-03-10T20:00:00Z', '2027-03-08');
    expect(await f.row()).toMatchObject({ status: 'active', nextDueOn: '2027-03-22' });
    expect(shift).toBe(7);
    expect((await f.preview(premium.id)).body.data).toMatchObject({ kind: 'upgrade', proration: { periodStartsOn: '2026-03-22',
      periodEndsOn: '2027-03-22' } });
  });
  it('keeps the days frozen the resume counted when the gym changes time zone before the switch', async () => {
    // Frozen at noon on 1 March in Vancouver, already 2 March on Kiritimati (UTC+14): counted there, 6 days, not the 7 moved.
    const later = 'Pacific/Kiritimati';
    const recorded = await frozenAnnual('2027-03-10T20:00:00Z', '2027-03-08');
    const older = await frozenAnnual('2027-03-10T20:00:00Z', '2027-03-08');
    const resumeAudit = async (f: Setup) => (await f.read()).audits.filter(audit => audit.action === 'billing.membership.activated')
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime()).at(-1)!;
    expect((await resumeAudit(recorded.f)).after).toMatchObject({ nextDueOn: '2027-03-22', daysFrozen: 7 });
    // A resume recorded before the audit held the days frozen: audits are append-only, so the same resume again without them.
    const audit = await resumeAudit(older.f);
    const { daysFrozen, ...unrecorded } = audit.after as Record<string, unknown>;
    expect(daysFrozen).toBe(7);
    await db.forGym(older.f.gymId, tx => tx.insert(auditEvents).values({ ...audit, id: uuidv7(), after: unrecorded,
      occurredAt: new Date(audit.occurredAt.getTime() + 1) }));
    expect((await resumeAudit(older.f)).after).not.toHaveProperty('daysFrozen');
    const shiftIn = async (f: Setup, timezone: string) => { const row = await f.row(); return db.forGym(f.gymId, tx => resumeShift(tx, row, timezone)); };
    expect(older.shift).toBe(7);
    expect(await shiftIn(older.f, 'America/Vancouver')).toBe(7);
    expect((await older.f.preview(older.premium.id)).body.data).toMatchObject({ kind: 'upgrade', proration: { periodStartsOn: '2026-03-22' } });
    for (const { f } of [recorded, older]) await f.settings.set({ ...await f.settings.get(f.gymId), timezone: later });
    expect([await shiftIn(recorded.f, later), await shiftIn(older.f, later)]).toEqual([7, 6]);
    const { f, premium } = recorded;
    expect((await f.preview(premium.id)).body.data).toMatchObject({ kind: 'upgrade', proration: { periodStartsOn: '2026-03-22',
      periodEndsOn: '2027-03-22' } });
    const switched = await f.switchNow(premium.id);
    expect(switched.status, JSON.stringify(switched.body)).toBe(200);
    expect(await f.switchInvoices()).toHaveLength(1);
    // Counted again on Kiritimati, the older audit's shift misses the bill due 15 March 2026, as before.
    refused(await older.f.preview(older.premium.id), 'period_not_billed');
  });
  it('blocks a downgrade before the commitment ends unless the request carries an override reason, which no response or audit holds', async () => {
    const f = await setup(), basic = await f.newPlan({ amountCents: 8_000 });
    await db.forGym(f.gymId, tx => tx.update(memberships).set({ commitmentEndsOn: '2028-06-01' }).where(eq(memberships.id, f.membership.id)));
    expect((await f.preview(basic.id)).body.data).toMatchObject({ kind: 'downgrade', commitmentBlocks: true });
    refused(await f.switchNow(basic.id), 'commitment');
    const reason = 'Approved hardship case';
    const switched = await f.switchNow(basic.id, { override: { reason } });
    expect(switched.status).toBe(200);
    expect(switched.body.data!.membership).toMatchObject({ planId: basic.id, amountCents: 10_000, scheduledAmountCents: 8_000 });
    expect(JSON.stringify(switched.body)).not.toContain('hardship');
    expect((await f.row()).switchOverrideReason).toBe(reason);
    expect(JSON.stringify((await f.read()).audits)).not.toContain('hardship');
    expect((await f.read()).audits.filter(audit => audit.action === planSwitchedAction)).toMatchObject([{ after: { request: { override: true }, overrideUsed: true, kind: 'downgrade' } }]);
    // The price change it leaves isn't cancelled (that would keep Basic at the old price); a price edit replaces it and
    // keeps the reason of the switch that applied.
    refused(await f.call('POST', f.path() + '/switch/cancel', { revision: (await f.row()).revision }), 'price_change');
    const repriced = await f.call('PATCH', f.path(), { revision: (await f.row()).revision, price: { amountCents: 9_000, currency: 'CAD' } });
    expect(repriced.body.data).toMatchObject({ planId: basic.id, amountCents: 9_000, scheduledPlanId: null });
    expect((await f.row()).switchOverrideReason).toBe(reason);
  });
  it('refuses an upgrade now after a mid-period price edit or a full refund of the period', async () => {
    const premium = (f: Setup) => f.newPlan({ amountCents: 13_000 });
    // Billed 100 for March, then edited to 50: the days left were paid at 100, not 50.
    const edited = await setup();
    const plan = await premium(edited);
    expect((await edited.call('PATCH', edited.path(), { revision: (await edited.row()).revision, price: { amountCents: 5_000, currency: 'CAD' } })).status).toBe(200);
    refused(await edited.preview(plan.id), 'period_not_billed');
    refused(await edited.switchNow(plan.id), 'period_not_billed');
    // On the next billing date it still works.
    expect((await edited.switchNow(plan.id, { timing: 'next_billing_date' })).status).toBe(200);
    // March's cycle refunded in full: nothing paid for the days left.
    const refunded = await setup(), refundedPlan = await premium(refunded);
    const march = (await refunded.read()).invoices.find(invoice => invoice.kind === 'cycle' && invoice.dueOn === '2028-03-01')!;
    await db.forGym(refunded.gymId, tx => tx.update(invoices).set({ status: 'refunded' }).where(eq(invoices.id, march.id)));
    refused(await refunded.switchNow(refundedPlan.id), 'period_not_billed');
    for (const f of [edited, refunded]) expect(await f.switchInvoices()).toEqual([]);
  });
  it('refuses an upgrade now between plans that carry different tax rates, and allows it on the next billing date', async () => {
    const f = await setup(), tax = await factory('taxRates', f.gymId), taxed = await f.newPlan({ amountCents: 13_000 });
    await factory('planTaxRates', f.gymId, { planId: taxed.id, taxRateId: tax.id });
    refused(await f.preview(taxed.id), 'tax_change');
    refused(await f.switchNow(taxed.id), 'tax_change');
    expect((await f.preview(taxed.id, 'next_billing_date')).status).toBe(200);
    // The same rates on both plans upgrade now as before.
    await factory('planTaxRates', f.gymId, { planId: f.plan.id, taxRateId: tax.id });
    expect((await f.switchNow(taxed.id)).status).toBe(200);
    expect(await f.switchInvoices()).toHaveLength(1);
  });
});

describe('switch routes', () => {
  it('schedules and cancels a switch for the next billing date', async () => {
    const f = await setup(), premium = await f.newPlan({ amountCents: 13_000 });
    const scheduled = await f.switchNow(premium.id, { timing: undefined });
    expect(scheduled.body.data).toMatchObject({ invoiceId: null, membership: { planId: f.plan.id, scheduledPlanId: premium.id, scheduledOn: '2028-04-01' } });
    expect((await f.preview(premium.id, 'next_billing_date')).body.data).toEqual({ planId: premium.id, timing: 'next_billing_date', kind: 'upgrade',
      currency: 'CAD', priceStartsOn: '2028-04-01', commitmentBlocks: false, discount: 'none', proration: null });
    const revision = (await f.row()).revision;
    expect((await f.call('POST', f.path() + '/switch/cancel', { revision: revision - 1 })).status).toBe(409);
    const cancelled = await f.call('POST', f.path() + '/switch/cancel', { revision });
    expect(cancelled).toMatchObject({ status: 200, body: { data: { scheduledPlanId: null, revision: revision + 1 } } });
    refused(await f.call('POST', f.path() + '/switch/cancel', { revision: revision + 1 }), 'none_scheduled');
    expect(await f.switchInvoices()).toEqual([]);
  });
  it('refuses a PATCH with a plan or interval and still saves a custom price', async () => {
    const f = await setup(), premium = await f.newPlan({ amountCents: 13_000 }), revision = (await f.row()).revision;
    for (const change of [{ planId: premium.id }, { interval: 'annual' }, { planId: premium.id, price: { amountCents: 9_000, currency: 'CAD' } }])
      expect((await f.call('PATCH', f.path(), { revision, ...change })).status).toBe(400);
    const saved = await f.call('PATCH', f.path(), { revision, price: { amountCents: 9_000, currency: 'CAD' } });
    expect(saved).toMatchObject({ status: 200, body: { data: { planId: f.plan.id, amountCents: 9_000, revision: revision + 1 } } });
  });
  it('allows owners and admins and refuses coaches and front desk', async () => {
    const f = await setup(), premium = await f.newPlan({ amountCents: 13_000 });
    for (const role of ['coach', 'front_desk'] as const) {
      expect((await f.call('POST', f.path() + '/switch', await f.switchBody(premium.id), role)).status).toBe(403);
      expect((await f.preview(premium.id, 'now', f.membership.id, role)).status).toBe(403);
      expect((await f.call('POST', f.path() + '/switch/cancel', { revision: (await f.row()).revision }, role)).status).toBe(403);
    }
    expect(await f.switchInvoices()).toEqual([]);
    for (const role of ['owner', 'admin'] as const) {
      expect((await f.preview(premium.id, 'next_billing_date', f.membership.id, role)).status).toBe(200);
      expect((await f.switchNow(premium.id, { timing: 'next_billing_date' }, f.membership.id, role)).status).toBe(200);
      expect((await f.call('POST', f.path() + '/switch/cancel', { revision: (await f.row()).revision }, role)).status).toBe(200);
    }
  });
  it('keeps gyms apart: gym A can\'t switch, preview or cancel gym B\'s membership, or use gym B\'s plan', async () => {
    const a = await setup(), b = await setup(), planA = await a.newPlan({ amountCents: 13_000 }), planB = await b.newPlan({ amountCents: 13_000 });
    const foreign = a.path(b.membership.id);
    expect((await a.call('POST', foreign + '/switch', { revision: 1, requestId: uuidv7(), planId: planA.id, timing: 'now' })).status).toBe(404);
    expect((await a.call('GET', `${foreign}/switch/preview?planId=${planA.id}&timing=now`)).status).toBe(404);
    expect((await a.call('POST', foreign + '/switch/cancel', { revision: 1 })).status).toBe(404);
    expect((await a.switchNow(planB.id)).status).toBe(404);
    expect((await a.preview(planB.id)).status).toBe(404);
    for (const f of [a, b]) {
      expect(await f.row()).toMatchObject({ planId: f.plan.id, scheduledPlanId: null });
      expect(await f.switchInvoices()).toEqual([]);
    }
  });
});
