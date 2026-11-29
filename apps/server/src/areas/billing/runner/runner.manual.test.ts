// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { households, invoices, memberships, paymentMethods, uuidv7 } from '@plaingym/db';
import { FakeJobs } from '../../../infra/jobs/index.js';
import { createMembershipService } from '../memberships.js';
import { createTransitionEffects } from '../transitions/effects.js';
import type { TransitionNotifications } from '../transitions/notifications.js';
import { effectCreated, type TransitionEffect } from '../transitions/store.js';
import { createChargeRunner } from './index.js';
import { useRunnerFixture, type Fixture } from './runner.fixture.test-helper.js';

const { db, factory, fixture, invoice, assign, addHouseholds } = useRunnerFixture();
const pays = (f: Fixture, collection: 'automatic' | 'manual') =>
  db.forGym(f.gymId, tx => tx.update(households).set({ collection }).where(eq(households.id, f.home.id)));
const staffContext = async (f: Fixture) => ({ gymId: f.gymId, actor: { kind: 'user' as const, userId: (await factory('authUser', f.gymId)).id } });
const held = (rows: Awaited<ReturnType<Fixture['read']>>, id: string) =>
  rows.audits.filter(row => row.action === 'billing.runner.overdue_held' && row.targetId === id);
/** Assigns a $100 monthly plan with a sign-up fee of `fee`, prorating its first period, through the runner's hook. */
async function assignPlan(f: Fixture, startsOn: string, nextDueOn: string, fee = 2500) {
  const plan = await factory('plans', f.gymId, { amountCents: 10000, signupFeeCents: fee });
  const member = await factory('members', f.gymId, { householdId: f.home.id });
  return createMembershipService({ ...f.serviceOptions, onAssigned: f.runner.onAssigned }).assign({ gymId: f.gymId,
    actor: { kind: 'system' } }, { id: uuidv7(), householdId: f.home.id, memberId: member.id, planId: plan.id,
    startsOn, nextDueOn, firstPeriod: 'prorate_now' });
}
/**
 * On 31 March, while the household pays at the gym, membership A is assigned starting 15 March: its first period and
 * sign-up fee fall due on 15 March and are issued that day. The clock then moves to 2 April, with no daily run between.
 */
async function backdated(f: Fixture) {
  await pays(f, 'manual'); f.clock.set('2028-03-31T17:00:00Z');
  const before = new Set((await f.read()).invoices.map(row => row.id));
  const a = await assignPlan(f, '2028-03-15', '2028-04-15');
  expect(await f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: a.id })).toEqual({ attempted: 0, errors: [] });
  const old = (await f.read()).invoices.filter(row => row.kind === 'one_off' && !before.has(row.id));
  expect(old).toHaveLength(2); expect(old.every(row => row.dueOn === '2028-03-15')).toBe(true);
  f.clock.set('2028-04-02T17:00:00Z');
  return { a, old };
}

describe('households that pay at the gym, with PostgreSQL', () => {
  it('never charges one automatically, on a retry or after an assignment, while a staff charge uses its card once', async () => {
    const f = await fixture(); await pays(f, 'manual');
    const create = vi.spyOn(f.provider, 'createCharge');
    expect(await f.runner.daily(f.gymId)).toMatchObject({ generatedPeriods: 1, attempted: 0, errors: [] });
    const cycle = (await f.read()).invoices.find(row => row.kind === 'cycle')!;
    expect(cycle).toMatchObject({ status: 'open', dueOn: '2028-03-01', needsReview: false });
    expect(await f.runner.charge(f.gymId, cycle.id)).toEqual({ status: 'skipped', reason: 'manual_collection' });
    // A retry inside its window reaches the same rule.
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'past_due' }).where(eq(invoices.id, cycle.id)));
    await factory('auditEvents', f.gymId, { action: 'billing.invoice.dunning_started', targetType: 'invoice', targetId: cycle.id,
      occurredAt: new Date('2028-02-20T12:00:00Z'), after: { retryDays: [3] } });
    expect(await f.runner.charge(f.gymId, cycle.id, { mode: 'retry', jobId: uuidv7() }))
      .toEqual({ status: 'skipped', reason: 'manual_collection' });
    await assign(f);
    const assigned = (await f.read()).invoices.filter(row => row.kind === 'one_off');
    expect(assigned.length).toBeGreaterThan(0);
    expect(await f.runner.collectAssigned(f.gymId, f.home.id)).toEqual({ attempted: 0, errors: [] });
    expect((await f.read()).attempts).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    expect(await f.runner.charge(f.gymId, cycle.id, { mode: 'staff', context: await staffContext(f) })).toEqual({ status: 'succeeded' });
    const rows = await f.read();
    expect(rows.attempts).toMatchObject([{ invoiceId: cycle.id, status: 'succeeded', savedPaymentMethod: 'pm_test' }]);
    expect(rows.invoices.find(row => row.id === cycle.id)).toMatchObject({ status: 'paid' });
    expect(rows.payments).toHaveLength(1); expect(create).toHaveBeenCalledTimes(1);
    expect(assigned.every(bill => rows.invoices.find(row => row.id === bill.id)!.status === 'open')).toBe(true);
  });
  it('holds none of its overdue invoices, and holds them once it is switched back to automatic', async () => {
    const f = await fixture(); await pays(f, 'manual');
    const create = vi.spyOn(f.provider, 'createCharge');
    f.clock.set('2028-03-11T17:00:00Z');
    expect(await f.runner.daily(f.gymId)).toMatchObject({ generatedPeriods: 1, attempted: 0, errors: [] });
    let rows = await f.read();
    const cycle = rows.invoices.find(row => row.kind === 'cycle')!;
    expect(cycle).toMatchObject({ status: 'open', dueOn: '2028-03-01', needsReview: false });
    expect(held(rows, cycle.id)).toEqual([]);
    await pays(f, 'automatic');
    expect(await f.runner.daily(f.gymId)).toMatchObject({ generatedPeriods: 0, attempted: 0, errors: [] });
    rows = await f.read();
    expect(rows.invoices.find(row => row.id === cycle.id)).toMatchObject({ status: 'open', needsReview: true });
    expect(held(rows, cycle.id)).toHaveLength(1);
    expect(rows.attempts).toEqual([]); expect(create).not.toHaveBeenCalled();
  });
  it('holds no overdue invoice while the gym has no Stripe key, and holds it as before when the key read throws', async () => {
    const answers = [async () => false, async () => { throw new Error('Stored Stripe settings are unreadable'); }];
    const results = [];
    for (const paymentsConfigured of answers) {
      // An invoice issued in February, and the March cycle the run issues 10 days late.
      const f = await fixture(), bill = await invoice(f);
      await db.forGym(f.gymId, async tx => {
        await tx.update(invoices).set({ dueOn: '2028-02-01', periodStartsOn: '2028-02-01', periodEndsOn: '2028-03-01' })
          .where(eq(invoices.id, bill.id));
        // Without a default card the run can't charge either invoice, so only the hold differs.
        await tx.update(paymentMethods).set({ isDefault: false }).where(eq(paymentMethods.householdId, f.home.id));
      });
      const runner = createChargeRunner({ ...f.serviceOptions, transitions: f.transitions, async payments() { return f.provider; },
        paymentsConfigured: vi.fn(paymentsConfigured) });
      f.clock.set('2028-03-11T17:00:00Z');
      expect(await runner.daily(f.gymId)).toMatchObject({ generatedPeriods: 1, attempted: 0, errors: [] });
      const rows = await f.read();
      const issued = rows.invoices.find(row => row.kind === 'cycle' && row.dueOn === '2028-03-01')!;
      results.push({ earlier: rows.invoices.find(row => row.id === bill.id)!.needsReview, earlierHeld: held(rows, bill.id).length,
        issued: issued.needsReview, attempts: rows.attempts.length });
    }
    expect(results).toEqual([{ earlier: false, earlierHeld: 0, issued: false, attempts: 0 },
      { earlier: true, earlierHeld: 1, issued: true, attempts: 0 }]);
  });
  it('holds its month-old assignment invoices once it is switched back to automatic, and charges a new assignment', async () => {
    const f = await fixture({ dueOn: '2028-04-01' }); await pays(f, 'manual');
    await assign(f);
    expect(await f.runner.collectAssigned(f.gymId, f.home.id)).toEqual({ attempted: 0, errors: [] });
    const old = (await f.read()).invoices.filter(row => row.kind === 'one_off');
    expect(old).toHaveLength(2);
    f.clock.set('2028-03-31T17:00:00Z');
    await pays(f, 'automatic');
    const create = vi.spyOn(f.provider, 'createCharge');
    const plan = await factory('plans', f.gymId, { amountCents: 10000, signupFeeCents: 2500 });
    const member = await factory('members', f.gymId, { householdId: f.home.id });
    await createMembershipService({ ...f.serviceOptions, onAssigned: f.runner.onAssigned }).assign({ gymId: f.gymId,
      actor: { kind: 'system' } }, { id: uuidv7(), householdId: f.home.id, memberId: member.id, planId: plan.id,
      startsOn: '2028-03-31', nextDueOn: '2028-04-30', firstPeriod: 'prorate_now' });
    const fresh = (await f.read()).invoices.filter(row => row.kind === 'one_off' && !old.some(bill => bill.id === row.id));
    expect(fresh.length).toBeGreaterThan(0);
    expect(await f.runner.collectAssigned(f.gymId, f.home.id)).toEqual({ attempted: fresh.length, errors: [] });
    const rows = await f.read();
    for (const bill of old) {
      expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'open', needsReview: true });
      expect(held(rows, bill.id)).toHaveLength(1);
    }
    expect(rows.attempts.map(row => row.invoiceId).sort()).toEqual(fresh.map(row => row.id).sort());
    expect(fresh.every(bill => rows.invoices.find(row => row.id === bill.id)!.status === 'paid')).toBe(true);
    expect(create).toHaveBeenCalledTimes(fresh.length);
    // A second pass holds nothing again and charges nothing twice.
    expect(await f.runner.collectAssigned(f.gymId, f.home.id)).toEqual({ attempted: 0, errors: [] });
    expect((await f.read()).audits.filter(row => row.action === 'billing.runner.overdue_held')).toHaveLength(old.length);
  });
  it('still charges a membership that started over seven days ago when it is assigned', async () => {
    // Named by the assignment, and with nothing named (invoices issued in the last seven days).
    for (const named of [true, false]) {
      const f = await fixture({ dueOn: '2028-04-01', now: '2028-03-31T17:00:00Z' });
      const membership = await assignPlan(f, '2028-03-15', '2028-04-15');
      const fresh = (await f.read()).invoices.filter(row => row.kind === 'one_off');
      expect(fresh).toHaveLength(2);
      expect(fresh.every(row => row.dueOn === '2028-03-15')).toBe(true);
      expect(await (named ? f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: membership.id })
        : f.runner.collectAssigned(f.gymId, f.home.id))).toEqual({ attempted: 2, errors: [] });
      const rows = await f.read();
      for (const bill of fresh) {
        expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'paid', needsReview: false });
      }
      expect(rows.audits.filter(row => row.action === 'billing.runner.overdue_held')).toEqual([]);
    }
  });
  it('holds a backdated membership\'s earlier invoices, issued in the last seven days, when a later assignment collects', async () => {
    const f = await fixture({ dueOn: '2028-05-01' });
    const { old } = await backdated(f);
    await pays(f, 'automatic');
    const create = vi.spyOn(f.provider, 'createCharge');
    const b = await assignPlan(f, '2028-04-02', '2028-05-02');
    const fresh = (await f.read()).invoices.filter(row => row.kind === 'one_off' && !old.some(bill => bill.id === row.id));
    expect(fresh).toHaveLength(2);
    expect(await f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: b.id })).toEqual({ attempted: 2, errors: [] });
    let rows = await f.read();
    for (const bill of old) {
      expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'open', needsReview: true });
      expect(held(rows, bill.id)).toHaveLength(1);
    }
    expect(fresh.every(bill => rows.invoices.find(row => row.id === bill.id)!.status === 'paid')).toBe(true);
    expect(create).toHaveBeenCalledTimes(fresh.length);
    expect(rows.attempts.map(row => row.invoiceId).sort()).toEqual(fresh.map(row => row.id).sort());
    // A second pass holds nothing more and charges nothing.
    expect(await f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: b.id })).toEqual({ attempted: 0, errors: [] });
    rows = await f.read();
    expect(rows.audits.filter(row => row.action === 'billing.runner.overdue_held')).toHaveLength(2);
    expect(create).toHaveBeenCalledTimes(fresh.length);
  });
  it('charges a backdated invoice staff released when a later assignment collects, and holds the other', async () => {
    const f = await fixture({ dueOn: '2028-05-01' });
    const { old } = await backdated(f);
    const [released, other] = old as [typeof old[number], typeof old[number]];
    await factory('auditEvents', f.gymId, { action: 'billing.invoice.review_released', targetType: 'invoice', targetId: released.id,
      occurredAt: new Date('2028-04-01T17:00:00Z') });
    await pays(f, 'automatic');
    const b = await assignPlan(f, '2028-04-02', '2028-05-02');
    expect(await f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: b.id })).toEqual({ attempted: 3, errors: [] });
    const rows = await f.read();
    expect(rows.invoices.find(row => row.id === released.id)).toMatchObject({ status: 'paid', needsReview: false });
    expect(held(rows, released.id)).toEqual([]);
    expect(rows.invoices.find(row => row.id === other.id)).toMatchObject({ status: 'open', needsReview: true });
    expect(held(rows, other.id)).toHaveLength(1);
    expect(rows.attempts.some(row => row.invoiceId === other.id)).toBe(false);
  });
  it('holds a backdated membership\'s earlier invoices when a plan switch\'s invoice is collected', async () => {
    const f = await fixture({ dueOn: '2028-05-01' });
    // A second membership starting 31 March, billed for its first period then, which the switch upgrades.
    await pays(f, 'manual'); f.clock.set('2028-03-31T17:00:00Z');
    const switching = await assignPlan(f, '2028-03-31', '2028-04-30', 0);
    expect((await f.read()).invoices.filter(row => row.kind === 'one_off')).toHaveLength(1);
    // Paying its first period would activate it; only an active membership switches plans now.
    await db.forGym(f.gymId, tx => tx.update(memberships).set({ status: 'active' }).where(eq(memberships.id, switching.id)));
    const { old: earlier } = await backdated(f);
    await pays(f, 'automatic');
    const upgrade = await factory('plans', f.gymId, { amountCents: 20000 });
    const lifecycle = createMembershipService({ ...f.serviceOptions, onAssigned: f.runner.onAssigned });
    const [row] = await db.forGym(f.gymId, tx => tx.select().from(memberships).where(eq(memberships.id, switching.id)));
    const switched = await lifecycle.switchPlan(await staffContext(f), { membershipId: switching.id, revision: row!.revision,
      requestId: uuidv7(), planId: upgrade.id, timing: 'now' });
    expect(switched.invoiceId).toEqual(expect.any(String));
    const result = await f.runner.collectAssigned(f.gymId, f.home.id, { invoiceId: switched.invoiceId! });
    expect(result.errors).toEqual([]);
    const rows = await f.read();
    expect(rows.invoices.find(bill => bill.id === switched.invoiceId)).toMatchObject({ status: 'paid', needsReview: false });
    for (const bill of earlier) {
      expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'open', needsReview: true });
      expect(held(rows, bill.id)).toHaveLength(1);
    }
    expect(rows.attempts.some(attempt => earlier.some(bill => bill.id === attempt.invoiceId))).toBe(false);
  });
  it('leaves its invoices out of the daily run, which still charges a household paying by card', async () => {
    const f = await fixture(); await pays(f, 'manual');
    // Every charge reads the gym's settings first, as the run itself does once: the run's own read is the only one.
    const reads = vi.spyOn(f.settings, 'get');
    expect(await f.runner.daily(f.gymId)).toMatchObject({ generatedPeriods: 1, attempted: 0, errors: [] });
    expect(reads).toHaveBeenCalledTimes(1);
    const mine = (await f.read()).invoices.find(row => row.householdId === f.home.id)!;
    expect(mine).toMatchObject({ kind: 'cycle', status: 'open', dueOn: '2028-03-01', needsReview: false });
    // An automatic household due the same day, without a default card so its charge stops at the same check: the next
    // run tries its invoice, and only it.
    await addHouseholds(f, 1);
    await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ isDefault: false }).where(eq(paymentMethods.processorId, 'pm_more_0')));
    reads.mockClear();
    expect(await f.runner.daily(f.gymId)).toMatchObject({ generatedPeriods: 1, attempted: 0, errors: [] });
    expect(reads).toHaveBeenCalledTimes(2);
    const rows = await f.read();
    expect(rows.invoices.find(row => row.id === mine.id)).toMatchObject({ status: 'open' });
    expect(rows.invoices.find(row => row.householdId !== f.home.id)).toMatchObject({ status: 'open' });
    expect(rows.attempts).toEqual([]);
  });
  it('still settles its $0 invoice in the daily run', async () => {
    const f = await fixture({ status: 'pending' }); await pays(f, 'manual');
    const bill = await invoice(f);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ amountCents: 0 }).where(eq(invoices.id, bill.id)));
    // A $0 settlement counts as attempted, though no charge reaches the provider.
    expect(await f.runner.daily(f.gymId)).toMatchObject({ attempted: 1, errors: [] });
    const rows = await f.read();
    expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'paid' });
    expect(rows.attempts).toEqual([]);
  });
  it('still settles its $0 cycle invoice and activates its pending membership', async () => {
    const f = await fixture({ status: 'pending' }); await pays(f, 'manual');
    const bill = await invoice(f);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ amountCents: 0 }).where(eq(invoices.id, bill.id)));
    await factory('invoiceLineItems', f.gymId, { householdId: f.home.id, invoiceId: bill.id, kind: 'membership',
      membershipId: f.membership.id, amountCents: 0 });
    expect(await f.runner.charge(f.gymId, bill.id)).toEqual({ status: 'settled_zero' });
    const rows = await f.read();
    expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'paid' });
    expect(rows.attempts).toEqual([]); expect(rows.payments).toEqual([]);
    const effect = rows.audits.find(row => row.action === effectCreated
      && (row.after as TransitionEffect).kind === 'activate_memberships' && (row.after as TransitionEffect).invoiceId === bill.id)!;
    const effects = createTransitionEffects({ ...f.serviceOptions, jobs: new FakeJobs(f.clock), transitions: f.transitions,
      memberships: createMembershipService(f.serviceOptions), async payments() { return f.provider; },
      notifications: {} as TransitionNotifications, retry: vi.fn() });
    await effects.run(effect.targetId, f.context);
    const [membership] = await db.forGym(f.gymId, tx => tx.select().from(memberships).where(eq(memberships.id, f.membership.id)));
    expect(membership).toMatchObject({ status: 'active' });
  });
});

describe('two assignments to one household at once, with PostgreSQL', () => {
  /** On 31 March, A starts 15 March and B 16 March: four one-off invoices, each due over seven days ago. */
  async function two(f: Fixture) {
    f.clock.set('2028-03-31T17:00:00Z');
    const a = await assignPlan(f, '2028-03-15', '2028-04-15');
    const ofA = (await f.read()).invoices.filter(row => row.kind === 'one_off');
    const b = await assignPlan(f, '2028-03-16', '2028-04-16');
    const ofB = (await f.read()).invoices.filter(row => row.kind === 'one_off' && !ofA.some(bill => bill.id === row.id));
    expect(ofA).toHaveLength(2); expect(ofB).toHaveLength(2);
    return { a, b, ofA, ofB };
  }
  async function allPaid(f: Fixture, bills: readonly { id: string }[], create: { mock: { calls: unknown[] } }) {
    const rows = await f.read();
    for (const bill of bills) {
      expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'paid', needsReview: false });
      expect(rows.attempts.filter(row => row.invoiceId === bill.id)).toHaveLength(1);
    }
    expect(rows.audits.filter(row => row.action === 'billing.runner.overdue_held')).toEqual([]);
    expect(create.mock.calls).toHaveLength(bills.length);
  }
  it('each charges its own invoices when the later one collects first', async () => {
    const f = await fixture({ dueOn: '2028-05-01' });
    const { a, b, ofA, ofB } = await two(f);
    const create = vi.spyOn(f.provider, 'createCharge');
    expect(await f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: b.id })).toEqual({ attempted: 2, errors: [] });
    const rows = await f.read();
    for (const bill of ofA) {
      expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'open', needsReview: false });
      expect(rows.attempts.some(row => row.invoiceId === bill.id)).toBe(false);
    }
    expect(await f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: a.id })).toEqual({ attempted: 2, errors: [] });
    await allPaid(f, [...ofA, ...ofB], create);
  });
  it('each charges its own invoices when both collect at the same time', async () => {
    const f = await fixture({ dueOn: '2028-05-01' });
    const { a, b, ofA, ofB } = await two(f);
    const create = vi.spyOn(f.provider, 'createCharge');
    expect(await Promise.all([f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: a.id }),
      f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: b.id })]))
      .toEqual([{ attempted: 2, errors: [] }, { attempted: 2, errors: [] }]);
    await allPaid(f, [...ofA, ...ofB], create);
  });
  it('leaves another assignment\'s invoices alone for 15 minutes, and holds them after', async () => {
    for (const [at, kept] of [['2028-03-31T17:15:00.000Z', true], ['2028-03-31T17:15:00.001Z', false]] as const) {
      const f = await fixture({ dueOn: '2028-05-01' });
      f.clock.set('2028-03-31T17:00:00Z');
      await assignPlan(f, '2028-03-15', '2028-04-15');
      const ofA = (await f.read()).invoices.filter(row => row.kind === 'one_off');
      expect(ofA).toHaveLength(2);
      f.clock.set(at);
      const b = await assignPlan(f, '2028-03-16', '2028-04-16');
      expect(await f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: b.id })).toEqual({ attempted: 2, errors: [] });
      const rows = await f.read();
      for (const bill of ofA) {
        expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'open', needsReview: !kept });
        expect(held(rows, bill.id)).toHaveLength(kept ? 0 : 1);
        expect(rows.attempts.some(row => row.invoiceId === bill.id)).toBe(false);
      }
    }
  });
  /** On 31 March at 17:00, A starts 15 March: two one-off invoices, each due over seven days ago. */
  async function one() {
    const f = await fixture({ dueOn: '2028-05-01' });
    f.clock.set('2028-03-31T17:00:00Z');
    const a = await assignPlan(f, '2028-03-15', '2028-04-15');
    const ofA = (await f.read()).invoices.filter(row => row.kind === 'one_off');
    expect(ofA).toHaveLength(2); expect(ofA.every(row => row.dueOn === '2028-03-15')).toBe(true);
    return { f, a, ofA, create: vi.spyOn(f.provider, 'createCharge') };
  }
  it('leaves an assignment\'s new invoices to be charged when a daily run comes between its commit and its collection', async () => {
    const { f, a, ofA, create } = await one();
    expect(await f.runner.daily(f.gymId)).toMatchObject({ generatedPeriods: 0, attempted: 0, errors: [], stopped: false });
    expect((await f.read()).invoices.filter(row => ofA.some(bill => bill.id === row.id)).every(row => !row.needsReview)).toBe(true);
    expect(await f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: a.id })).toEqual({ attempted: 2, errors: [] });
    await allPaid(f, ofA, create);
  });
  it('charges none of an assignment\'s overdue invoices its collection skipped, and holds them the next day', async () => {
    const f = await fixture({ dueOn: '2028-05-01' }); await pays(f, 'manual');
    f.clock.set('2028-03-31T17:00:00Z');
    const a = await assignPlan(f, '2028-03-15', '2028-04-15');
    const ofA = (await f.read()).invoices.filter(row => row.kind === 'one_off');
    expect(ofA).toHaveLength(2); expect(ofA.every(row => row.dueOn === '2028-03-15')).toBe(true);
    expect(await f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: a.id })).toEqual({ attempted: 0, errors: [] });
    const create = vi.spyOn(f.provider, 'createCharge');
    await pays(f, 'automatic');
    f.clock.set('2028-03-31T17:10:00Z');
    expect(await f.runner.daily(f.gymId)).toMatchObject({ attempted: 0, errors: [] });
    expect(create).not.toHaveBeenCalled();
    f.clock.set('2028-04-01T17:00:00Z');
    expect(await f.runner.daily(f.gymId)).toMatchObject({ attempted: 0, errors: [] });
    const rows = await f.read();
    for (const bill of ofA) {
      expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'open', needsReview: true });
      expect(held(rows, bill.id)).toHaveLength(1);
    }
    expect(rows.attempts).toEqual([]); expect(create).not.toHaveBeenCalled();
  });
  it('charges an assignment\'s new invoices once when a daily run and its collection run at the same time', async () => {
    const { f, a, ofA, create } = await one();
    const [run, assigned] = await Promise.all([f.runner.daily(f.gymId),
      f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: a.id })]);
    expect(run.errors).toEqual([]); expect(assigned.errors).toEqual([]);
    expect(run.attempted + assigned.attempted).toBe(2);
    await allPaid(f, ofA, create);
  });
  it('charges an assignment\'s invoices due today once when a daily run and its collection both read them', async () => {
    const f = await fixture({ dueOn: '2028-05-01' });
    f.clock.set('2028-03-31T17:00:00Z');
    const a = await assignPlan(f, '2028-03-31', '2028-04-30');
    const ofA = (await f.read()).invoices.filter(row => row.kind === 'one_off');
    expect(ofA.length).toBeGreaterThan(0); expect(ofA.every(row => row.dueOn === '2028-03-31')).toBe(true);
    const create = vi.spyOn(f.provider, 'createCharge');
    const [run, assigned] = await Promise.all([f.runner.daily(f.gymId),
      f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: a.id })]);
    expect(run.errors).toEqual([]); expect(assigned.errors).toEqual([]);
    expect(run.attempted + assigned.attempted).toBe(ofA.length);
    await allPaid(f, ofA, create);
  });
  it('lets a daily run hold an assignment\'s invoices once they are over 15 minutes old', async () => {
    // At exactly 15 minutes they are still the assignment's collection's.
    const kept = await one();
    kept.f.clock.set('2028-03-31T17:15:00.000Z');
    expect(await kept.f.runner.daily(kept.f.gymId)).toMatchObject({ attempted: 0 });
    expect(await kept.f.runner.collectAssigned(kept.f.gymId, kept.f.home.id, { membershipId: kept.a.id }))
      .toEqual({ attempted: 2, errors: [] });
    await allPaid(kept.f, kept.ofA, kept.create);
    const { f, a, ofA, create } = await one();
    f.clock.set('2028-03-31T17:15:00.001Z');
    expect(await f.runner.daily(f.gymId)).toMatchObject({ attempted: 0 });
    const rows = await f.read();
    for (const bill of ofA) {
      expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'open', needsReview: true });
      expect(held(rows, bill.id)).toHaveLength(1);
      expect(rows.attempts.some(row => row.invoiceId === bill.id)).toBe(false);
    }
    expect(await f.runner.collectAssigned(f.gymId, f.home.id, { membershipId: a.id })).toEqual({ attempted: 0, errors: [] });
    expect(create).not.toHaveBeenCalled();
  });
  it('holds an overdue cycle invoice created in the last 15 minutes', async () => {
    const f = await fixture({ dueOn: '2028-05-01', now: '2028-03-20T17:00:00Z' });
    const bill = await invoice(f);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ createdAt: f.clock.now() }).where(eq(invoices.id, bill.id)));
    const create = vi.spyOn(f.provider, 'createCharge');
    expect(await f.runner.daily(f.gymId)).toMatchObject({ attempted: 0 });
    const rows = await f.read();
    expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'open', needsReview: true });
    expect(held(rows, bill.id)).toHaveLength(1);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('a gym with no Stripe key, with PostgreSQL', () => {
  const keyless = (f: Fixture) => createChargeRunner({ ...f.serviceOptions, transitions: f.transitions,
    async payments() { return f.provider; }, paymentsConfigured: async () => false });
  it('charges no priced invoice when an assignment collects, named or not', async () => {
    for (const named of [true, false]) {
      const f = await fixture({ dueOn: '2028-04-01', now: '2028-03-31T17:00:00Z' });
      const m = await assignPlan(f, '2028-03-31', '2028-04-30');
      const create = vi.spyOn(f.provider, 'createCharge');
      const runner = keyless(f);
      expect(await (named ? runner.collectAssigned(f.gymId, f.home.id, { membershipId: m.id })
        : runner.collectAssigned(f.gymId, f.home.id))).toEqual({ attempted: 0, errors: [] });
      expect(create).not.toHaveBeenCalled();
      const rows = await f.read();
      const fresh = rows.invoices.filter(row => row.kind === 'one_off');
      expect(fresh).toHaveLength(2);
      expect(fresh.every(row => row.status === 'open' && !row.needsReview)).toBe(true);
      expect(rows.attempts).toEqual([]);
      expect(rows.audits.filter(row => row.action === 'billing.runner.overdue_held')).toEqual([]);
    }
  });
  it('still settles an assignment\'s $0 invoice when it collects', async () => {
    const f = await fixture({ dueOn: '2028-04-01', now: '2028-03-31T17:00:00Z' });
    const m = await assignPlan(f, '2028-03-31', '2028-04-30');
    const fresh = (await f.read()).invoices.filter(row => row.kind === 'one_off');
    expect(fresh).toHaveLength(2);
    const [free, priced] = fresh;
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ amountCents: 0 }).where(eq(invoices.id, free!.id)));
    expect(await keyless(f).collectAssigned(f.gymId, f.home.id, { membershipId: m.id })).toEqual({ attempted: 1, errors: [] });
    const rows = await f.read();
    expect(rows.invoices.find(row => row.id === free!.id)).toMatchObject({ status: 'paid' });
    expect(rows.invoices.find(row => row.id === priced!.id)).toMatchObject({ status: 'open' });
    expect(rows.attempts).toEqual([]);
  });
  it('reads none of its households\' card invoices in the daily run', async () => {
    const f = await fixture();
    await addHouseholds(f, 200);
    const runner = keyless(f), reads = vi.spyOn(f.settings, 'get');
    expect(await runner.daily(f.gymId)).toMatchObject({ generatedPeriods: 201, attempted: 0, errors: [] });
    // Each charge would read the gym's settings once more: the run's own read is the only one.
    expect(reads).toHaveBeenCalledTimes(1);
    const rows = await f.read();
    expect(rows.invoices).toHaveLength(201);
    expect(rows.invoices.every(row => row.status === 'open' && !row.needsReview)).toBe(true);
    expect(rows.audits.filter(row => row.action === 'billing.runner.overdue_held')).toEqual([]);
    expect(rows.attempts).toEqual([]);
  }, 60_000);
  it('still settles a card household\'s $0 invoice in the daily run', async () => {
    const f = await fixture({ status: 'pending' });
    const bill = await invoice(f);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ amountCents: 0 }).where(eq(invoices.id, bill.id)));
    expect(await keyless(f).daily(f.gymId)).toMatchObject({ attempted: 1, errors: [] });
    const rows = await f.read();
    expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'paid' });
    expect(rows.attempts).toEqual([]);
  });
});
