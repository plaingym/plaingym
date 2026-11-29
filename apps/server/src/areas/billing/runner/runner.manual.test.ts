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
    const f = await fixture({ dueOn: '2028-04-01', now: '2028-03-31T17:00:00Z' });
    const plan = await factory('plans', f.gymId, { amountCents: 10000, signupFeeCents: 2500 });
    const member = await factory('members', f.gymId, { householdId: f.home.id });
    await createMembershipService({ ...f.serviceOptions, onAssigned: f.runner.onAssigned }).assign({ gymId: f.gymId,
      actor: { kind: 'system' } }, { id: uuidv7(), householdId: f.home.id, memberId: member.id, planId: plan.id,
      startsOn: '2028-03-15', nextDueOn: '2028-04-15', firstPeriod: 'prorate_now' });
    const fresh = (await f.read()).invoices.filter(row => row.kind === 'one_off');
    expect(fresh).toHaveLength(2);
    expect(fresh.every(row => row.dueOn === '2028-03-15')).toBe(true);
    expect(await f.runner.collectAssigned(f.gymId, f.home.id)).toEqual({ attempted: 2, errors: [] });
    const rows = await f.read();
    for (const bill of fresh) {
      expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'paid', needsReview: false });
    }
    expect(rows.audits.filter(row => row.action === 'billing.runner.overdue_held')).toEqual([]);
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
