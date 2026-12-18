// SPDX-License-Identifier: AGPL-3.0-only
import { asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { invoices, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { staffRoles } from '@plaingym/shared';
import { cardChargeIssue, formatMinorUnits, minimumChargeAmount, minorUnitStep } from '@plaingym/shared/money';
import { withLocale } from '../../core/language.js';
import { eligibility } from '../billing/runner/eligibility.js';
import type { StaffRole } from '@plaingym/shared';
import { billingDashboardResponseSchema } from '@plaingym/shared/contracts';
import { createApp } from '../../core/app.js';
import { TestClock } from '../../core/clock.js';
import type { Principal } from '../../core/context.js';
import { authorize } from '../staff/auth.permissions.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createBillingDashboardService, createSkippedCollectionsProvider } from './billing.js';
import { createBillingDashboardRoutes } from './billing.routes.js';

const database = useTestDatabase(), factory = createFactories(database);
const clock = new TestClock('2026-11-01T00:30:00Z'); // Still October 31 in Los Angeles; the seven-day forecast crosses the fall clock change.
const settings = createGymSettingsAccessor({ scope: database.forGym, clock });
const services = { settings,
  scope: database.forGym,
};
const service = createBillingDashboardService(services);
async function fixture(currency = 'CAD') {
  const gymId = uuidv7(); await factory('gyms', gymId, { timezone: 'America/Los_Angeles', currency, billingEnabled: true });
  const user = await factory('authUser', gymId), household = await factory('households', gymId);
  const member = await factory('members', gymId, { householdId: household.id });
  const plan = await factory('plans', gymId);
  const membership = (extra = {}) => factory('memberships', gymId, { householdId: household.id, memberId: member.id,
    planId: plan.id, status: 'active', amountCents: 10000, nextDueOn: '2026-11-01', ...extra });
  let number = 0;
  const invoice = (extra = {}) => factory('invoices', gymId, { householdId: household.id,
    status: 'open', number: ++number, dueOn: '2026-11-01', amountCents: 500, ...extra });
  return { gymId, user, household, member, plan, membership, invoice };
}
function app(f: Awaited<ReturnType<typeof fixture>>, roles: readonly StaffRole[] = ['owner'], principal?: Principal) {
  return createApp({ clock, authorize, skipSetup: true,
    resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: 'America/Los_Angeles', enabledModules: new Set() } }); await next(); },
    session: async (c, next) => { c.set('context', { ...c.get('context'), principal: principal ?? { kind: 'staff', gymId: f.gymId, userId: f.user.id, roles } }); await next(); },
    contributions: { routes: createBillingDashboardRoutes(() => service) },
  });
}
async function read(f: Awaited<ReturnType<typeof fixture>>) {
  const response = await app(f).request('/api/dashboard/billing');
  expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
  return billingDashboardResponseSchema.parse(await response.json()).data;
}
describe('billing dashboard through production route composition and PostgreSQL', () => {
  it.each(['USD', 'GBP', 'JPY', 'KWD', 'ISK', 'UGX'])('pins the skipped shortlist to card and runner rules for %s', async currency => {
    const f = await fixture(currency), gym = await settings.get(f.gymId);
    const minimum = minimumChargeAmount(currency) ?? 0, step = minorUnitStep(currency);
    const expected: string[] = [];
    for (const amountCents of new Set([0, 1, Math.max(0, minimum - 1), minimum, minimum + 1, step, step + 1, step * 100])) {
      const household = await factory('households', f.gymId);
      const invoice = await f.invoice({ householdId: household.id, kind: 'cycle', currency, amountCents, dueOn: '2026-10-31',
        periodStartsOn: '2026-10-01', periodEndsOn: '2026-11-01' });
      const issue = cardChargeIssue(amountCents, currency);
      const decision = await database.forGym(f.gymId, tx => eligibility(tx, gym, clock, invoice.id, 'automatic'));
      if (amountCents > 0 && issue) {
        expected.push(`/admin/billing/invoices/${invoice.id}`);
        expect(decision).toEqual({ status: 'skipped', reason: issue });
      } else if (amountCents === 0) expect(decision).toHaveProperty('status', 'eligible');
      else expect(decision).toEqual({ status: 'skipped', reason: 'no_saved_card' });
    }
    const widget = await createSkippedCollectionsProvider(services).read({ gymId: f.gymId, roles: ['owner'], clock });
    expect(widget?.items?.map(item => item.href).sort() ?? []).toEqual(expected.sort());
    expect(widget?.count ?? 0).toBe(expected.length);
  });
  it('includes a staff-assigned thirty-cent first invoice, excludes charges, and caps the SQL shortlist while counting every match', async () => {
    const f = await fixture('USD'), other = await fixture('USD');
    const membership = await f.membership();
    const assigned = async (home: typeof f, kinds = ['membership', 'signup_fee', 'discount', 'tax']) => {
      const invoice = await home.invoice({ kind: 'one_off', amountCents: 30, currency: 'USD', dueOn: '2026-10-30' });
      for (const kind of kinds) await factory('invoiceLineItems', home.gymId, { householdId: home.household.id,
        invoiceId: invoice.id, membershipId: home === f ? membership.id : null, kind, amountCents: 30,
        ...(kind === 'tax' ? { taxRateMillionths: 10000, taxInclusive: false } : {}) });
      return invoice;
    };
    const first = await assigned(f);
    for (let i = 0; i < 21; i++) await assigned(f, ['membership']);
    await assigned(f, ['membership', 'charge']);
    const foreign = await assigned(other, ['membership']);
    await f.invoice({ amountCents: 30, dueOn: '2026-10-30' }); // No lines is not an assignment.
    const widget = await createSkippedCollectionsProvider(services).read({ gymId: f.gymId, roles: ['owner'], clock });
    expect(widget?.count).toBe(22);
    expect(widget?.items).toHaveLength(20);
    expect(widget?.items?.[0]?.href).toBe(`/admin/billing/invoices/${first.id}`);
    expect(widget?.items?.map(item => item.href)).not.toContain(`/admin/billing/invoices/${foreign.id}`);
  });
  it.each([[32, 'CAD', 'below the card minimum'], [1255, 'KWD', 'amount is off the currency step']] as const)(
    'lists due cycle collections of %s %s, isolates gyms, and denies coaches', async (amountCents, currency, reason) => {
    const f = await fixture(currency), other = await fixture(currency);
    const cycle = { kind: 'cycle', periodStartsOn: '2026-10-01', periodEndsOn: '2026-11-01', dueOn: '2026-10-31' };
    const small = await f.invoice({ ...cycle, amountCents });
    await other.invoice({ ...cycle, amountCents });
    await f.invoice({ ...cycle, amountCents, status: 'paid', dueOn: '2026-10-30' });
    await f.invoice({ ...cycle, amountCents, needsReview: true, dueOn: '2026-10-29' });
    await f.invoice({ ...cycle, amountCents, dueOn: '2026-11-01' });
    await f.invoice({ ...cycle, amountCents: 0, dueOn: '2026-10-28' });
    await f.invoice({ amountCents });
    const provider = createSkippedCollectionsProvider(services), context = { gymId: f.gymId, roles: ['owner'] as const, clock };
    const widget = await provider.read(context);
    expect(widget).toMatchObject({ count: 1, items: [{ href: `/admin/billing/invoices/${small.id}`, label: expect.stringContaining(reason) }] });
    await expect(provider.read({ ...context, roles: ['coach'] })).rejects.toMatchObject({ code: 'forbidden' });
    const disabled = createSkippedCollectionsProvider({ ...services, settings: { async get(gymId) { return { ...await settings.get(gymId), billingEnabled: false }; } } });
    expect(await disabled.read(context)).toBeNull();
  });
  describe('households that pay at the gym', () => {
    const cycle = { kind: 'cycle', currency: 'USD', periodStartsOn: '2026-10-01', periodEndsOn: '2026-11-01', dueOn: '2026-10-31' };
    const context = (f: Awaited<ReturnType<typeof fixture>>) => ({ gymId: f.gymId, roles: ['owner'] as const, clock });
    const noKey = { ...services, paymentsConfigured: async () => false };
    it('writes each line in the request’s language and formats', async () => {
      const f = await fixture('USD'), cash = await factory('households', f.gymId, { collection: 'manual' });
      const owed = await f.invoice({ ...cycle, householdId: cash.id, amountCents: 8050 });
      const widget = await withLocale({ language: 'pt-BR', formattingLocale: 'pt-BR' }, () => createSkippedCollectionsProvider(services).read(context(f)));
      expect(widget?.items?.[0]?.label)
        .toBe(`Fatura ${owed.number}: ${formatMinorUnits(8050, 'USD', 'pt-BR')} — paga na academia. Registre um pagamento manual.`);
    });
    it('lists a due manual invoice, and every due invoice while the gym has no Stripe key', async () => {
      const f = await fixture('USD'), cash = await factory('households', f.gymId, { collection: 'manual' });
      const owed = await f.invoice({ ...cycle, householdId: cash.id, amountCents: 8000 });
      const card = await f.invoice({ ...cycle, amountCents: 8000 });
      await f.invoice({ ...cycle, householdId: cash.id, amountCents: 8000, dueOn: '2026-11-01' }); // Not due yet.
      await f.invoice({ ...cycle, householdId: cash.id, amountCents: 8000, status: 'paid', dueOn: '2026-10-30' });
      await f.invoice({ householdId: cash.id, amountCents: 8000, dueOn: '2026-10-30' }); // A charge, not a cycle or assignment.
      expect(await createSkippedCollectionsProvider(services).read(context(f))).toMatchObject({ count: 1,
        items: [{ href: `/admin/billing/invoices/${owed.id}`, label: expect.stringContaining('— pays at the gym.') }] });
      const all = await createSkippedCollectionsProvider(noKey).read(context(f));
      expect(all?.count).toBe(2);
      expect(all?.items?.map(item => item.href).sort()).toEqual([owed.id, card.id].map(id => `/admin/billing/invoices/${id}`).sort());
      expect(all?.items?.every(item => item.label.includes('— pays at the gym.'))).toBe(true);
      // A resolver that throws counts as a key saved, as it does for the daily run.
      const unreadable = createSkippedCollectionsProvider({ ...services, paymentsConfigured: async () => { throw new Error('unreadable'); } });
      expect((await unreadable.read(context(f)))?.items?.map(item => item.href)).toEqual([`/admin/billing/invoices/${owed.id}`]);
    });
    it('lists a manual invoice below the card minimum once, with that reason', async () => {
      const f = await fixture('USD'), cash = await factory('households', f.gymId, { collection: 'manual' });
      const small = await f.invoice({ ...cycle, householdId: cash.id, amountCents: 30 });
      for (const provider of [createSkippedCollectionsProvider(services), createSkippedCollectionsProvider(noKey)])
        expect(await provider.read(context(f))).toMatchObject({ count: 1,
          items: [{ href: `/admin/billing/invoices/${small.id}`, label: expect.stringContaining('— below the card minimum.') }] });
    });
    it('lists a held invoice of a household that pays at the gym as held for review, changing nothing', async () => {
      const f = await fixture('USD'), cash = await factory('households', f.gymId, { collection: 'manual' });
      const held = { ...cycle, householdId: cash.id, needsReview: true };
      const owed = await f.invoice({ ...held, amountCents: 8000 });
      const small = await f.invoice({ ...held, amountCents: 30, dueOn: '2026-10-30' });
      await f.invoice({ ...held, amountCents: 8000, dueOn: '2026-11-01' }); // Not due yet.
      await f.invoice({ ...held, amountCents: 8000, status: 'paid', dueOn: '2026-10-29' });
      await f.invoice({ ...held, amountCents: 0, dueOn: '2026-10-28' });
      await f.invoice({ householdId: cash.id, needsReview: true, amountCents: 8000, dueOn: '2026-10-27' }); // A charge.
      // Whole rows: status, hold, revision and every other column stay as they were.
      const snapshot = () => database.forGym(f.gymId, tx => tx.select().from(invoices).orderBy(asc(invoices.id)));
      const before = await snapshot();
      const widget = await createSkippedCollectionsProvider(services).read(context(f));
      expect(widget).toMatchObject({ count: 2, items: [
        { href: `/admin/billing/invoices/${small.id}`, label: expect.stringContaining('— held for review.') },
        { href: `/admin/billing/invoices/${owed.id}`, label: expect.stringContaining('— held for review.') }] });
      expect(await snapshot()).toEqual(before);
      // Released, it is listed for its household again.
      await database.forGym(f.gymId, tx => tx.update(invoices).set({ needsReview: false }).where(eq(invoices.id, owed.id)));
      const released = await snapshot();
      const after = await createSkippedCollectionsProvider(services).read(context(f));
      expect(after?.items?.find(item => item.href.endsWith(owed.id))?.label).toContain('— pays at the gym.');
      expect(await snapshot()).toEqual(released);
    });
    it('leaves held invoices of a card household off while a Stripe key is saved, and lists them without one', async () => {
      const f = await fixture('USD');
      const held = await f.invoice({ ...cycle, amountCents: 8000, needsReview: true });
      await f.invoice({ ...cycle, amountCents: 30, needsReview: true, dueOn: '2026-10-30' });
      expect(await createSkippedCollectionsProvider(services).read(context(f))).toBeNull();
      const all = await createSkippedCollectionsProvider(noKey).read(context(f));
      expect(all?.count).toBe(2);
      expect(all?.items?.find(item => item.href.endsWith(held.id))?.label).toContain('— held for review.');
      expect(all?.items?.every(item => item.label.includes('— held for review.'))).toBe(true);
    });
    it('caps the list at 20 while counting all 25, and hides it while billing is off', async () => {
      const f = await fixture('USD'), cash = await factory('households', f.gymId, { collection: 'manual' });
      for (let day = 1; day <= 25; day++)
        await f.invoice({ ...cycle, householdId: cash.id, amountCents: 8000, dueOn: `2026-10-${String(day).padStart(2, '0')}` });
      const widget = await createSkippedCollectionsProvider(services).read(context(f));
      expect(widget?.count).toBe(25); expect(widget?.items).toHaveLength(20);
      const off = { async get(gymId: string) { return { ...await settings.get(gymId), billingEnabled: false }; } };
      expect(await createSkippedCollectionsProvider({ ...services, settings: off }).read(context(f))).toBeNull();
      expect(await createSkippedCollectionsProvider({ ...noKey, settings: off }).read(context(f))).toBeNull();
    });
  });
  it('normalizes annual MRR once, excludes frozen/trial/cancelled dues and estimates household cycles', async () => {
    const f = await fixture();
    await f.membership(); await f.membership({ interval: 'annual', amountCents: 12001 });
    await f.membership({ status: 'frozen', amountCents: 70000 });
    await f.membership({ status: 'trial', amountCents: 3000 });
    await f.membership({ status: 'cancelled', amountCents: 90000 });
    const data = await read(f);
    expect(data.currency).toBe('CAD');
    expect(data.widgets.find(w => w.id === 'mrr')).toMatchObject({ money: { amountCents: 11000 } });
    expect(data.widgets.find(w => w.id === 'upcoming_charges')).toMatchObject({
      from: '2026-10-31', through: '2026-11-06', invoiceCount: 1, money: { amountCents: 25001 },
    });
  });
  it('uses issued cycle totals, suppresses paid cycles, and handles overdue and terminal dispute states', async () => {
    const f = await fixture();
    await f.membership();
    const cycle = { kind: 'cycle', periodStartsOn: '2026-11-01', periodEndsOn: '2026-12-01' };
    await f.invoice({ ...cycle, amountCents: 9500 });
    await f.membership({ nextDueOn: '2026-11-02' });
    await f.invoice({ ...cycle, dueOn: '2026-11-02', status: 'paid' });
    await f.membership({ nextDueOn: '2026-11-03', amountCents: 100 });
    await f.invoice({ ...cycle, dueOn: '2026-11-03', status: 'draft', number: null, amountCents: 100 });
    await f.invoice({ dueOn: '2026-11-06', amountCents: 600 });
    await f.invoice({ dueOn: '2026-11-07', amountCents: 99999 });
    await f.invoice({ dueOn: '2026-10-30', amountCents: 700, needsReview: true });
    await f.invoice({ status: 'past_due', dueOn: '2026-10-01', amountCents: 800 });
    await f.membership({ nextDueOn: '2026-11-04', amountCents: 1000 });
    await f.invoice({ ...cycle, status: 'past_due', dueOn: '2026-11-04', amountCents: 2000 });
    await f.invoice({ status: 'past_due', dueOn: '2026-10-01', amountCents: 0 });
    await f.invoice({ status: 'void', dueOn: '2026-10-01', amountCents: 99999 });
    await f.invoice({ status: 'paid', disputeId: 'dp_open', disputeStatus: 'needs_response', amountCents: 900 });
    for (const disputeStatus of ['won', 'lost', 'closed', 'warning_closed'])
      await f.invoice({ status: 'paid', disputeId: 'dp_' + disputeStatus, disputeStatus, amountCents: 99999 });
    const data = await read(f);
    expect(data.widgets.find(w => w.id === 'upcoming_charges')).toMatchObject({ invoiceCount: 3, money: { amountCents: 10200 } });
    expect(data.widgets.find(w => w.id === 'past_due')).toMatchObject({ invoiceCount: 3, money: { amountCents: 3500 } });
    expect(data.widgets.find(w => w.id === 'disputes')).toMatchObject({ count: 1, money: { amountCents: 900 } });
  });
  it('totals what disputes lost in the last 30 gym days took back, and leaves the tile out without one', async () => {
    const f = await fixture(), foreign = await fixture();
    const lost = async (gym: typeof f, reversedAt: string, reversedAmountCents: number, currency = 'CAD') => {
      const invoice = await gym.invoice({ status: 'paid', disputeId: 'dp_' + uuidv7(), disputeStatus: 'lost' });
      const payment = await factory('payments', gym.gymId, { invoiceId: invoice.id, amountCents: 500, currency });
      await factory('invoiceDisputeRecords', gym.gymId, { invoiceId: invoice.id, disputeId: invoice.disputeId!, paymentId: payment.id, status: 'lost',
        reversedAmountCents, reversedAt: new Date(reversedAt) });
    };
    const tile = async () => (await read(f)).widgets.find(widget => widget.id === 'lost_disputes');
    // Today is October 31 in Los Angeles, so the 30 days start at its midnight on October 2.
    await lost(f, '2026-10-02T06:59:59Z', 100); await lost(f, '2026-10-31T12:00:00Z', 0); await lost(foreign, '2026-10-31T12:00:00Z', 400);
    expect(await tile()).toBeUndefined();
    await lost(f, '2026-10-02T07:00:00Z', 300); await lost(f, '2026-11-01T00:00:00Z', 200);
    expect(await tile()).toEqual({ id: 'lost_disputes', titleKey: 'dashboard/billing:lost_disputes', status: 'ready',
      money: { amountCents: 500, currency: 'CAD' }, count: 2, days: 30 });
    expect((await read(foreign)).widgets.find(widget => widget.id === 'lost_disputes')).toMatchObject({ money: { amountCents: 400 }, count: 1 });
  });
  it('counts invoices and memberships beyond the former page size', async () => {
    const f = await fixture();
    for (let i = 0; i < 101; i++) { await f.membership({ amountCents: 1 }); await f.invoice({ status: 'past_due', amountCents: 1, dueOn: '2026-10-30' }); }
    const data = await read(f);
    expect(data.widgets.find(w => w.id === 'mrr')).toMatchObject({ money: { amountCents: 101 } });
    expect(data.widgets.find(w => w.id === 'past_due')).toMatchObject({ invoiceCount: 101, money: { amountCents: 101 } });
  });
  it('uses an aggregate instead of service pagination and ignores unrelated paid history', async () => {
    const f = await fixture(); await f.membership();
    await f.invoice({ status: 'paid', dueOn: '2020-01-01', amountCents: 99999 });
    const data = await read(f);
    expect(data.widgets.find(w => w.id === 'mrr')).toMatchObject({ money: { amountCents: 10000 } });
  });
  it('shows the metrics as unavailable on a relevant currency mismatch but does not inspect unrelated settled history', async () => {
    const f = await fixture('CAD');
    // Model settings changing between their read and the aggregate, without bypassing the currency FK.
    const staleSettings = { async get(gymId: string) { return { ...await settings.get(gymId), currency: 'USD' }; } };
    const dashboard = createBillingDashboardService({ ...services, settings: staleSettings });
    const context = { gymId: f.gymId, clock, roles: ['owner'] as const };
    await f.invoice({ status: 'paid', dueOn: '2020-01-01' });
    expect((await dashboard.get(context)).data.widgets.find(widget => widget.id === 'mrr')).toHaveProperty('money.amountCents', 0);
    await f.membership();
    const result = await dashboard.get(context);
    expect(billingDashboardResponseSchema.safeParse(result).success).toBe(true);
    expect(result.data.widgets.map(widget => [widget.id, widget.status])).toEqual(
      [['mrr', 'unavailable'], ['past_due', 'unavailable'], ['upcoming_charges', 'unavailable']]);
    expect(result.data).not.toHaveProperty('refundsOwed');
  });
  it.each([
    ['shows open disputes as unavailable on a currency mismatch while one is open', 'needs_response', true],
    ['leaves open disputes out on a currency mismatch while none is open', 'won', false],
  ] as const)('%s', async (_name, disputeStatus, shown) => {
    const f = await fixture('CAD');
    const staleSettings = { async get(gymId: string) { return { ...await settings.get(gymId), currency: 'USD' }; } };
    const dashboard = createBillingDashboardService({ ...services, settings: staleSettings });
    await f.membership();
    await f.invoice({ status: 'paid', disputeId: 'dp_open', disputeStatus, amountCents: 900 });
    const result = await dashboard.get({ gymId: f.gymId, clock, roles: ['owner'] as const });
    expect(billingDashboardResponseSchema.safeParse(result).success).toBe(true);
    // The widget registry answers in id order, as it does without a mismatch; the panel lays them out itself.
    expect(result.data.widgets.map(widget => [widget.id, widget.status])).toEqual([...(shown ? [['disputes', 'unavailable']] : []),
      ['mrr', 'unavailable'], ['past_due', 'unavailable'], ['upcoming_charges', 'unavailable']]);
    if (shown) expect(result.data.widgets.find(widget => widget.id === 'disputes'))
      .toMatchObject({ count: 1, money: { amountCents: 0, currency: 'USD' } });
  });
  for (const role of staffRoles) it(`enforces billing.read for ${role}`, async () => {
    const f = await fixture();
    expect((await app(f, [role]).request('/api/dashboard/billing')).status).toBe(role === 'coach' ? 403 : 200);
  });
  it('isolates gyms and rejects another gym session, portal login, kiosk and anonymous callers', async () => {
    const a = await fixture(), b = await fixture();
    await a.membership({ amountCents: 123 }); await b.membership({ amountCents: 999999 });
    expect((await read(a)).widgets.find(w => w.id === 'mrr')).toMatchObject({ money: { amountCents: 123 } });
    expect((await app(a, [], { kind: 'staff', gymId: b.gymId, userId: b.user.id, roles: ['owner'] }).request('/api/dashboard/billing')).status).toBe(403);
    for (const principal of [{ kind: 'anonymous' }, { kind: 'kiosk', gymId: a.gymId, deviceId: uuidv7() },
      { kind: 'member', userId: a.user.id, scope: { gymId: a.gymId, householdId: uuidv7(), role: 'payer' } }] as const) {
      expect((await app(a, [], principal).request('/api/dashboard/billing')).status).not.toBe(200);
    }
  });
});
