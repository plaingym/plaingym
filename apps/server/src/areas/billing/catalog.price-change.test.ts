// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { households, members, memberships, plans, RevisionConflictError, uuidv7 } from '@plaingym/db';
import type { ApplyPlanPriceChangeRequest, ImportPlanRequest } from '@plaingym/shared/contracts';
import { billingContracts } from '@plaingym/shared/contracts';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { errorHandler } from '../../core/errors.js';
import { createLanguageMiddleware, withLocale } from '../../core/language.js';
import { setLogSink } from '../../core/log.js';
import { FakeEmail } from '../../infra/email/index.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { createServerRegistry } from '../../core/registry.js';
import { authorize } from '../staff/auth.permissions.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createGoLiveService } from '../settings/go-live.js';
import { autoMatch, csvLine, parseCsv } from '../imports/pipeline.csv.js';
import { createImportPipeline } from '../imports/pipeline.js';
import { createCatalogService } from './catalog.js';
import { createPriceChangeService, priceChanges, planPriceChangeAppliedAction, planPriceChangedAction, priceChangeScheduledAction,
  type PriceChangeOptions } from './catalog.price-change.js';
import { createCatalogRoutes } from './catalog.routes.js';
import { createDiscountCatalogService } from './discounts/catalog.js';
import { createMembershipService } from './memberships.js';
import { planSwitchedAction, switchedNow } from './memberships.plan-change.js';
import { createPriceNotice, priceNoticeJob, priceNoticePayload, priceNoticeReach } from './memberships.price-notice.js';
import { useRunnerFixture, type FixtureOptions } from './runner/runner.fixture.test-helper.js';

const { db, factory, fixture } = useRunnerFixture();
/**
 * The runner fixture (a gym in Vancouver on 2028-03-01, a household billed on the 1st with a $100 monthly membership and
 * a saved card) with member email on, staff, the price change service and helpers.
 */
async function setup(options: FixtureOptions = {}, more: Partial<PriceChangeOptions> = {}) {
  const f = await fixture(options);
  await f.settings.set({ ...await f.settings.get(f.gymId), memberEmailsEnabled: true });
  await db.forGym(f.gymId, tx => tx.update(households).set({ email: 'home@example.test' }).where(eq(households.id, f.home.id)));
  const jobs = f.serviceOptions.jobs, smtp = { configured: vi.fn(async () => true) };
  const make = (extra: Partial<PriceChangeOptions> = {}) => createPriceChangeService({ ...f.serviceOptions, smtp, ...more, ...extra });
  const service = make(), lifecycle = createMembershipService(f.serviceOptions);
  const user = await factory('authUser', f.gymId);
  const staff = { gymId: f.gymId, actor: { kind: 'user' as const, userId: user.id } };
  let joined = 0;
  /** A member on the plan in a new household (or `home`), active at $100 a month and due on March 1 unless overridden. */
  async function join(overrides: Record<string, unknown> = {}, home?: { id: string }) {
    joined++;
    const household = home ?? await factory('households', f.gymId, { billingDay: 1, email: `family${joined}@example.test` });
    const member = await factory('members', f.gymId, { householdId: household.id, firstName: 'Member', lastName: `M${String(joined).padStart(2, '0')}` });
    return factory('memberships', f.gymId, { householdId: household.id, memberId: member.id, planId: f.plan.id, status: 'active',
      interval: 'monthly', amountCents: 10_000, currency: 'CAD', startsOn: '2028-01-01', nextDueOn: '2028-03-01', ...overrides });
  }
  const row = async (id: string) => (await f.read()).memberships.find(m => m.id === id)!;
  const planRow = async (id = f.plan.id) => db.forGym(f.gymId, async tx => (await tx.select().from(plans).where(eq(plans.id, id)))[0]!);
  const preview = (amountCents: number | string = 12_000, effectiveOn = '2028-04-15') =>
    service.preview(f.gymId, f.plan.id, { amountCents: String(amountCents), effectiveOn });
  async function request(ids: readonly string[], overrides: Partial<ApplyPlanPriceChangeRequest> = {}): Promise<ApplyPlanPriceChangeRequest> {
    const rows = await Promise.all(ids.map(row));
    return { requestKey: uuidv7(), planRevision: (await planRow()).revision, amountCents: 12_000, effectiveOn: '2028-04-15', notify: true,
      memberships: rows.map(item => ({ id: item.id, revision: item.revision })), ...overrides };
  }
  const apply = (input: ApplyPlanPriceChangeRequest, using = service, planId = f.plan.id) => using.apply(staff, planId, input);
  const notices = () => jobs.jobs.filter(job => job.name === priceNoticeJob);
  const audits = async (action: string) => (await f.read()).audits.filter(audit => audit.action === action);
  async function dailyOn(date: string) { f.clock.set(date + 'T17:00:00Z'); return f.runner.daily(f.gymId); }
  async function billed(id: string) {
    const state = await f.read();
    return state.lines.filter(line => line.kind === 'membership' && line.membershipId === id)
      .map(line => [state.invoices.find(invoice => invoice.id === line.invoiceId)!.dueOn, line.amountCents] as const)
      .sort(([a], [b]) => a.localeCompare(b));
  }
  return { ...f, jobs, smtp, make, service, lifecycle, user, staff, join, row, planRow, preview, request, apply, notices, audits, dailyOn, billed };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const scheduled = (amountCents = 12_000, scheduledOn = '2028-04-15') =>
  ({ scheduledAmountCents: amountCents, scheduledInterval: 'monthly', scheduledOn, scheduledOrigin: 'price_change' });
const failure = (code: string, reason?: string) => expect.objectContaining({ code, ...reason ? { details: { reason: [reason] } } : {} });
async function erasedHousehold(f: Setup) {
  const home = await factory('households', f.gymId, { billingDay: 1, email: 'gone@example.test' });
  await factory('members', f.gymId, { householdId: home.id, email: 'gone@example.test', anonymizedAt: new Date('2028-02-01T00:00:00Z') });
  return home;
}

describe('plan price change preview', () => {
  it('keeps many households reachable with a fixed three-query reach read shared with notices', async () => {
    const f = await setup();
    const joined = await Promise.all(Array.from({ length: 40 }, () => f.join()));
    await db.forGym(f.gymId, async tx => {
      const select = vi.spyOn(tx, 'select');
      try {
        const { reach } = await priceNoticeReach(tx, f.gymId, joined.map(row => row.householdId));
        expect(select).toHaveBeenCalledTimes(3);
        expect(reach.size).toBe(40); expect([...reach.values()].every(value => value === 'ok')).toBe(true);
      } finally { select.mockRestore(); }
    });
    expect(await f.preview()).toMatchObject({ total: 41, households: 41, householdsSuppressed: 0,
      householdsPayerErased: 0, householdsWithoutAddress: 0 });
    const result = await f.apply(await f.request(joined.map(row => row.id)));
    expect(result).toMatchObject({ scheduled: joined.map(row => row.id).sort(), householdsNotified: 40, skipped: [] });
  });
  it.each(['opt_out', 'undeliverable', 'erased'] as const)('counts %s households consistently with the notice job in preview and result', async kind => {
    const f = await setup();
    const goLive = createGoLiveService({ scope: db.forGym, clock: f.clock, smtpConfigured: async () => true });
    await goLive.update(f.staff, { revision: (await goLive.checklist(f.gymId)).revision, memberEmailsEnabled: true });
    const home = kind === 'erased' ? await erasedHousehold(f) : await factory('households', f.gymId, { email: 'payer@example.test' });
    if (kind !== 'erased') await factory('members', f.gymId, { householdId: home.id, email: ' PAYER@example.test ',
      emailOptOut: kind === 'opt_out', emailDeliverable: kind !== 'undeliverable' });
    // Erasure takes precedence over suppression, just as it does in the job.
    if (kind === 'erased') await db.forGym(f.gymId, tx => tx.update(members).set({ emailOptOut: true }).where(eq(members.householdId, home.id)));
    const membership = await f.join({}, home), reach = kind === 'erased' ? 'payer_erased' : 'suppressed';
    const preview = await f.preview();
    expect(preview.memberships.find(row => row.id === membership.id)?.householdReach).toBe(reach);
    expect(preview).toMatchObject({ households: 2, householdsSuppressed: kind === 'erased' ? 0 : 1, householdsPayerErased: kind === 'erased' ? 1 : 0 });
    const applied = await f.apply(await f.request([membership.id]));
    expect(applied).toMatchObject({ scheduled: [membership.id], householdsNotified: 0,
      householdsSuppressed: kind === 'erased' ? 0 : 1, householdsPayerErased: kind === 'erased' ? 1 : 0 });
    const email = new FakeEmail(), logs: string[] = [], previous = setLogSink(line => logs.push(line));
    try {
      const job = f.notices()[0]!;
      await createPriceNotice({ scope: db.forGym, clock: f.clock, demoMode: false, mailer: async () => email }).run(job.payload, f.gymId);
    } finally { setLogSink(previous); }
    expect(email.messages).toHaveLength(0);
    expect(logs.map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({ reason: kind === 'erased' ? 'payer_erased' : 'recipient_suppressed' }));
  });
  it('ticks only plain memberships, has "All" leave out commitments and custom prices, and names the skip reasons', async () => {
    const f = await setup();
    const other = await factory('plans', f.gymId, { name: 'Other', amountCents: 15_000 });
    const committed = await f.join({ commitmentEndsOn: '2028-06-01' }), endsOnDate = await f.join({ commitmentEndsOn: '2028-04-15' });
    const custom = await f.join({ amountCents: 9_000 }), frozen = await f.join({ status: 'frozen', frozenAt: new Date(), nextDueOn: '2028-04-01' });
    const trial = await f.join({ status: 'trial', trialEndsOn: '2028-03-15', nextDueOn: '2028-03-15' });
    const switching = await f.join({ scheduledPlanId: other.id, scheduledAmountCents: 15_000, scheduledInterval: 'monthly', scheduledOn: '2028-03-01' });
    const priced = await f.join({ scheduledPlanId: f.plan.id, scheduledAmountCents: 8_000, scheduledInterval: 'monthly', scheduledOn: '2028-03-01' });
    const annual = await f.join({ interval: 'annual', amountCents: 100_000 });
    await f.join({ status: 'cancelled', cancelledAt: new Date() });
    const noAddress = await f.join({}, await factory('households', f.gymId, { billingDay: 1, email: null }));
    const erased = await f.join({}, await erasedHousehold(f));
    await f.join({ planId: other.id, amountCents: 15_000, scheduledPlanId: f.plan.id, scheduledAmountCents: 10_000, scheduledInterval: 'monthly', scheduledOn: '2028-03-01' });
    const preview = await f.preview();
    const item = (id: string) => preview.memberships.find(entry => entry.id === id);
    const plain = { inCommitment: false, customPrice: false, tickedByDefault: true, includedByAll: true, skipReason: null };
    expect(item(f.membership.id)).toMatchObject({ ...plain, revision: f.membership.revision, householdId: f.home.id, scheduled: null, householdReach: 'ok' });
    expect(item(committed.id)).toMatchObject({ ...plain, commitmentEndsOn: '2028-06-01', inCommitment: true, tickedByDefault: false, includedByAll: false });
    expect(item(endsOnDate.id)).toMatchObject(plain);
    expect(item(custom.id)).toMatchObject({ ...plain, customPrice: true, tickedByDefault: false, includedByAll: false });
    expect(item(frozen.id)).toMatchObject({ ...plain, status: 'frozen', tickedByDefault: false, includedByAll: true });
    expect(item(trial.id)).toMatchObject({ ...plain, status: 'trial' });
    expect(item(switching.id)).toMatchObject({ skipReason: 'switch_scheduled', tickedByDefault: false, includedByAll: false,
      scheduled: { planId: other.id, amountCents: 15_000, interval: 'monthly', on: '2028-03-01' } });
    expect(item(priced.id)).toMatchObject({ skipReason: 'price_scheduled', tickedByDefault: false, includedByAll: false });
    expect(item(annual.id)).toMatchObject({ skipReason: 'terms', customPrice: true, tickedByDefault: false, includedByAll: false });
    expect(item(noAddress.id)).toMatchObject({ ...plain, householdReach: 'no_address' });
    expect(item(erased.id)).toMatchObject({ ...plain, householdReach: 'payer_erased' });
    expect(preview).toMatchObject({ plan: { id: f.plan.id, amountCents: 10_000, currency: 'CAD', interval: 'monthly' },
      amountCents: 12_000, effectiveOn: '2028-04-15', today: '2028-03-01', change: 'increase', total: 11,
      households: 8, householdsWithoutAddress: 1, householdsPayerErased: 1, switchesToPlan: 1, canEmail: true });
    expect(preview.memberships).toHaveLength(11);
    const names = preview.memberships.filter(entry => /^Member M\d\d$/.test(entry.memberName)).map(entry => entry.memberName);
    expect(names).toEqual([...names].sort());
    expect((await f.preview(9_000)).change).toBe('decrease');
  });
  it('says whether the gym can send member email now', async () => {
    const f = await setup();
    f.smtp.configured.mockResolvedValueOnce(false);
    expect((await f.preview()).canEmail).toBe(false);
    await f.settings.set({ ...await f.settings.get(f.gymId), memberEmailsEnabled: false });
    expect((await f.preview()).canEmail).toBe(false);
  });
  it('refuses a date before the gym-local today and a price off the currency step', async () => {
    const f = await setup();
    await expect(f.preview(12_000, '2028-02-29')).rejects.toEqual(failure('invalid_request'));
    await expect(f.preview('12.5')).rejects.toEqual(failure('invalid_request'));
    expect(await f.preview(12_000, '2028-03-01')).toMatchObject({ effectiveOn: '2028-03-01' });
    await expect(f.apply(await f.request([f.membership.id], { effectiveOn: '2028-02-29' }))).rejects.toEqual(failure('invalid_request'));
    const gymId = uuidv7();
    await factory('gyms', gymId, { currency: 'ISK', timezone: 'UTC' });
    const plan = await factory('plans', gymId, { currency: 'ISK', amountCents: 100_000 });
    const service = createPriceChangeService({ scope: db.forGym, clock: f.clock, settings: createGymSettingsAccessor({ scope: db.forGym }),
      jobs: f.jobs, smtp: f.smtp });
    await expect(service.preview(gymId, plan.id, { amountCents: '150050', effectiveOn: '2028-04-15' })).rejects.toEqual(failure('invalid_request'));
    expect(await service.preview(gymId, plan.id, { amountCents: '150000', effectiveOn: '2028-04-15' })).toMatchObject({ change: 'increase' });
    expect(await f.planRow()).toMatchObject({ amountCents: 10_000, revision: f.plan.revision });
  });
});

describe('plan price change apply', () => {
  it('leaves memberships alone when the plan is updated with a new price', async () => {
    const f = await setup();
    const before = await f.row(f.membership.id);
    await createCatalogService(f.serviceOptions).updatePlan(f.staff, f.plan.id, { revision: f.plan.revision, amountCents: 12_000 });
    expect(await f.planRow()).toMatchObject({ amountCents: 12_000 });
    expect(await f.row(f.membership.id)).toEqual(before);
    expect(f.notices()).toEqual([]);
  });
  it('changes the plan and schedules exactly the listed memberships, with one notice per household', async () => {
    const f = await setup();
    const second = await f.join(), sibling = await f.join({}, { id: second.householdId }), unlisted = await f.join();
    const untouched = await f.row(unlisted.id), plan = await f.planRow();
    const input = await f.request([f.membership.id, second.id, sibling.id]);
    const result = await f.apply(input);
    expect(result).toEqual({ planId: f.plan.id, amountCents: 12_000, effectiveOn: '2028-04-15',
      scheduled: [f.membership.id, second.id, sibling.id].sort(), skipped: [], householdsNotified: 2, householdsWithoutAddress: 0, householdsPayerErased: 0, householdsSuppressed: 0 });
    expect(await f.planRow()).toMatchObject({ amountCents: 12_000, revision: plan.revision + 1 });
    for (const id of [f.membership.id, second.id, sibling.id]) {
      expect(await f.row(id)).toMatchObject({ planId: f.plan.id, amountCents: 10_000, scheduledPlanId: f.plan.id, ...scheduled(),
        revision: input.memberships.find(item => item.id === id)!.revision + 1 });
    }
    expect(await f.row(unlisted.id)).toEqual(untouched);
    expect(await f.audits(planPriceChangedAction)).toMatchObject([{ targetId: f.plan.id, actorKind: 'user', actorUserId: f.user.id,
      before: { amountCents: 10_000 }, after: { amountCents: 12_000, request: { requestKey: input.requestKey, notify: true, count: 3 } } }]);
    const audited = await f.audits(priceChangeScheduledAction);
    expect(audited.map(audit => audit.targetId).sort()).toEqual(result.scheduled);
    expect(audited.every(audit => (audit.after as { requestKey: string }).requestKey === input.requestKey)).toBe(true);
    const notices = f.notices();
    expect(notices).toHaveLength(2);
    const byHousehold = new Map(notices.map(job => [priceNoticePayload.parse(job.payload).householdId, job]));
    expect(byHousehold.get(second.householdId)).toMatchObject({ options: { idempotencyKey: `plan-price:${input.requestKey}:${second.householdId}` },
      payload: { requestKey: input.requestKey, planId: f.plan.id, membershipIds: [second.id, sibling.id].sort(), amountCents: 12_000,
        currency: 'CAD', effectiveOn: '2028-04-15' } });
    expect(byHousehold.get(f.home.id)).toMatchObject({ payload: { membershipIds: [f.membership.id] } });
  });
  it('schedules without notices when the notice is unticked', async () => {
    const f = await setup();
    const result = await f.apply(await f.request([f.membership.id], { notify: false }));
    expect(result).toMatchObject({ scheduled: [f.membership.id], householdsNotified: 0 });
    expect(f.notices()).toEqual([]);
  });
  it('counts households without an address or with an erased payer, and still queues their notices', async () => {
    const f = await setup();
    const noAddress = await f.join({}, await factory('households', f.gymId, { billingDay: 1, email: '  ' }));
    const erased = await f.join({}, await erasedHousehold(f));
    const result = await f.apply(await f.request([f.membership.id, noAddress.id, erased.id]));
    expect(result).toMatchObject({ householdsNotified: 1, householdsWithoutAddress: 1, householdsPayerErased: 1, householdsSuppressed: 0 });
    expect(f.notices()).toHaveLength(3);
  });
  it('skips what can\'t move and what changed after the preview, leaving those memberships as they were', async () => {
    const f = await setup();
    const other = await factory('plans', f.gymId, { name: 'Other', amountCents: 15_000 });
    const switching = await f.join(), stale = await f.join(), cancelled = await f.join(), moved = await f.join();
    const annual = await f.join({ interval: 'annual', amountCents: 100_000 }), frozen = await f.join({ status: 'frozen', frozenAt: new Date() });
    const committed = await f.join({ commitmentEndsOn: '2028-12-01' }), custom = await f.join({ amountCents: 9_500 });
    await f.lifecycle.switchPlan(f.staff, { membershipId: switching.id, revision: switching.revision, requestId: uuidv7(), planId: other.id,
      timing: 'next_billing_date' });
    const input = await f.request([switching.id, stale.id, cancelled.id, moved.id, annual.id, frozen.id, committed.id, custom.id]);
    await f.lifecycle.update(f.staff, { membershipId: stale.id, revision: stale.revision, nextDueOn: '2028-03-05' });
    await f.lifecycle.cancel(f.staff, { membershipId: cancelled.id, revision: cancelled.revision });
    await db.forGym(f.gymId, tx => tx.update(memberships).set({ planId: other.id }).where(eq(memberships.id, moved.id)));
    const before = await Promise.all([switching, stale, cancelled, moved, annual].map(item => f.row(item.id)));
    const result = await f.apply(input);
    expect(result.skipped).toEqual([{ id: switching.id, reason: 'switch_scheduled' }, { id: stale.id, reason: 'changed' },
      { id: cancelled.id, reason: 'changed' }, { id: moved.id, reason: 'changed' }, { id: annual.id, reason: 'terms' }]
      .sort((a, b) => a.id.localeCompare(b.id)));
    // Frozen, committed and custom-price memberships move when listed: the list is the owner's choice.
    expect(result.scheduled).toEqual([frozen.id, committed.id, custom.id].sort());
    expect(await Promise.all([switching, stale, cancelled, moved, annual].map(item => f.row(item.id)))).toEqual(before);
    expect(await f.row(switching.id)).toMatchObject({ scheduledPlanId: other.id, scheduledOrigin: 'switch' });
    expect(await f.row(custom.id)).toMatchObject({ amountCents: 9_500, scheduledAmountCents: 12_000 });
    // A second price change while the first is pending skips those memberships.
    const again = await f.apply(await f.request([frozen.id], { amountCents: 13_000 }));
    expect(again).toMatchObject({ scheduled: [], skipped: [{ id: frozen.id, reason: 'price_scheduled' }], householdsNotified: 0 });
    expect(await f.row(frozen.id)).toMatchObject(scheduled());
  });
  it('replays a retry with the same key, even after the listed memberships moved on', async () => {
    const f = await setup();
    const second = await f.join(), input = await f.request([f.membership.id, second.id]);
    const first = await f.apply(input);
    const current = await f.row(second.id);
    await f.lifecycle.cancel(f.staff, { membershipId: second.id, revision: current.revision });
    expect(await f.apply(input)).toEqual(first);
    expect(await f.audits(priceChangeScheduledAction)).toHaveLength(2);
    expect(await f.audits(planPriceChangedAction)).toHaveLength(1);
    expect(await f.audits(planPriceChangeAppliedAction)).toHaveLength(1);
    expect(f.notices()).toHaveLength(2);
    expect(await f.planRow()).toMatchObject({ amountCents: 12_000, revision: f.plan.revision + 1 });
  });
  it('schedules and queues once for two concurrent requests with one key', async () => {
    const f = await setup();
    const ids = [f.membership.id, ...(await Promise.all([1, 2, 3].map(() => f.join()))).map(item => item.id)];
    const input = await f.request(ids);
    const service = f.make({ chunk: { households: 1, memberships: 1 } });
    const [a, b] = await Promise.all([f.apply(input, service), f.apply(input, service)]);
    expect(a).toEqual(b);
    expect(a.scheduled).toEqual([...ids].sort());
    expect((await f.audits(priceChangeScheduledAction)).map(audit => audit.targetId).sort()).toEqual([...ids].sort());
    expect(await f.audits(planPriceChangedAction)).toHaveLength(1);
    expect(await f.audits(planPriceChangeAppliedAction)).toHaveLength(1);
    expect(f.notices()).toHaveLength(4);
  });
  it('resumes after a failed chunk, scheduling and queueing each household once', async () => {
    const f = await setup();
    const second = await f.join(), third = await f.join();
    let calls = 0;
    const scope: typeof db.forGym = (gymId, fn) => db.forGym(gymId, async tx => {
      const result = await fn(tx);
      if (++calls === 3) throw new Error('The chunk failed');
      return result;
    });
    const input = await f.request([f.membership.id, second.id, third.id]);
    // The plan's transaction, then one household per chunk: the second chunk rolls back with its notice.
    await expect(f.apply(input, f.make({ scope, chunk: { households: 1, memberships: 10 } }))).rejects.toThrow('The chunk failed');
    expect(await f.audits(priceChangeScheduledAction)).toHaveLength(1);
    expect(f.notices()).toHaveLength(1);
    expect(await f.planRow()).toMatchObject({ amountCents: 12_000 });
    const result = await f.apply(input);
    expect(result).toMatchObject({ scheduled: [f.membership.id, second.id, third.id].sort(), skipped: [], householdsNotified: 3 });
    expect((await f.audits(priceChangeScheduledAction)).map(audit => audit.targetId).sort()).toEqual(result.scheduled);
    expect(new Set(f.notices().map(job => job.options.idempotencyKey)).size).toBe(3);
    expect(f.notices()).toHaveLength(3);
    expect(await f.apply(input)).toEqual(result);
  });
  it('finishes a resume after its date, counting earlier schedules and skipping unscheduled members', async () => {
    const f = await setup();
    const second = await f.join(), input = await f.request([f.membership.id, second.id]);
    let calls = 0;
    const scope: typeof db.forGym = (gymId, fn) => db.forGym(gymId, async tx => {
      const result = await fn(tx); if (++calls === 3) throw new Error('Chunk rolled back'); return result;
    });
    await expect(f.apply(input, f.make({ scope, chunk: { households: 1, memberships: 10 } }))).rejects.toThrow('Chunk rolled back');
    f.clock.set('2028-04-16T17:00:00Z');
    const result = await f.apply(input);
    expect(result).toMatchObject({ scheduled: [f.membership.id], skipped: [{ id: second.id, reason: 'changed' }], householdsNotified: 1 });
    expect(await f.row(second.id)).toMatchObject({ amountCents: 10_000, scheduledPlanId: null });
    expect(await f.audits(priceChangeScheduledAction)).toHaveLength(1); expect(f.notices()).toHaveLength(1);
    expect(await f.audits(planPriceChangeAppliedAction)).toMatchObject([{ after: { requestKey: input.requestKey, result } }]);
    f.clock.set('2028-04-17T17:00:00Z'); expect(await f.apply(input)).toEqual(result);
    expect(await f.audits(planPriceChangeAppliedAction)).toHaveLength(1);
  });
  it.each(['unchanged', 'date', 'repriced', 'restored', 'import_restored'] as const)('recognizes a cycle-applied keyed change only while its terms remain current: %s', async kind => {
    const f = await setup();
    const input = await f.request([f.membership.id]);
    let calls = 0;
    const scope: typeof db.forGym = (gymId, fn) => db.forGym(gymId, async tx => {
      const result = await fn(tx); if (++calls === 3) throw new Error('Result rolled back'); return result;
    });
    await expect(f.apply(input, f.make({ scope }))).rejects.toThrow('Result rolled back');
    await f.dailyOn('2028-05-01');
    expect(await f.row(f.membership.id)).toMatchObject({ amountCents: 12_000, scheduledPlanId: null });
    expect((await f.audits(planSwitchedAction)).at(-1)?.after).toMatchObject({ scheduledOrigin: 'price_change' });
    if (kind === 'date') {
      f.clock.advance(1_000);
      await f.lifecycle.update(f.staff, { membershipId: f.membership.id, revision: (await f.row(f.membership.id)).revision,
        nextDueOn: '2028-06-15' });
    } else if (kind === 'import_restored') {
      const email = 'resume@example.test';
      await db.forGym(f.gymId, tx => tx.update(members).set({ email }).where(eq(members.id, f.member.id)));
      const uploads = new FakeUploads(f.gymId, f.clock);
      const pipeline = createImportPipeline({ ...f.serviceOptions, uploadsFor: async () => uploads });
      // Run the real pipeline twice, including its duplicate policy: import audits differ from staff edit audits.
      for (const amount of [11_000, 12_000]) {
        f.clock.advance(1_000);
        const text = csvLine(['email', 'plan', 'nextDueOn', 'amountCents']) + csvLine([email, f.plan.id, '2028-06-01', String(amount)]);
        const document = parseCsv(text), upload = await pipeline.upload(f.staff, new File([text], 'resume.csv'));
        const plan: ImportPlanRequest = { uploadId: upload.id, mapper: 'memberships', duplicatePolicy: 'update', mapping: autoMatch(document.columns) };
        const job = await pipeline.start(f.staff, { ...plan, dryRun: false }, 'America/Vancouver');
        await pipeline.run(f.gymId, job.id);
        expect(await pipeline.get(f.gymId, job.id)).toMatchObject({ committedRows: 1, errorCount: 0 });
        expect(await f.row(f.membership.id)).toMatchObject({ amountCents: amount });
      }
      expect(await f.audits('billing.membership.import_updated')).toHaveLength(2);
    } else if (kind !== 'unchanged') {
      // Later instants, so the edits' audits never tie with the cycle's application.
      f.clock.advance(1_000);
      await f.lifecycle.update(f.staff, { membershipId: f.membership.id, revision: (await f.row(f.membership.id)).revision,
        price: { amountCents: 11_000, currency: 'CAD' } });
      f.clock.advance(1_000);
      if (kind === 'restored') await f.lifecycle.update(f.staff, { membershipId: f.membership.id,
        revision: (await f.row(f.membership.id)).revision, price: { amountCents: 12_000, currency: 'CAD' } });
    }
    const result = await f.apply(input);
    expect(result).toMatchObject(kind === 'unchanged' || kind === 'date'
      ? { scheduled: [f.membership.id], skipped: [], householdsNotified: 1 }
      : { scheduled: [], skipped: [{ id: f.membership.id, reason: 'changed' }], householdsNotified: 0 });
    expect(await f.audits(priceChangeScheduledAction)).toHaveLength(1); expect(f.notices()).toHaveLength(1);
    expect(await f.apply(input)).toEqual(result);
    expect(await f.audits(planPriceChangeAppliedAction)).toHaveLength(1);
  });
  it('does not count a downgrade back to the plan applied on the request date as its price change', async () => {
    const f = await setup({ amount: 15_000, dueOn: '2028-04-15' });
    const input = await f.request([f.membership.id]);
    let calls = 0;
    const scope: typeof db.forGym = (gymId, fn) => db.forGym(gymId, async tx => {
      const result = await fn(tx); if (++calls === 3) throw new Error('Result rolled back'); return result;
    });
    await expect(f.apply(input, f.make({ scope }))).rejects.toThrow('Result rolled back');
    const other = await factory('plans', f.gymId, { amountCents: 15_000, currency: 'CAD', interval: 'monthly' });
    for (const planId of [other.id, f.plan.id]) {
      f.clock.advance(1_000);
      await f.lifecycle.switchPlan(f.staff, { membershipId: f.membership.id, revision: (await f.row(f.membership.id)).revision,
        requestId: uuidv7(), planId, timing: 'now' });
    }
    expect(await f.row(f.membership.id)).toMatchObject({ scheduledOrigin: 'downgrade', scheduledOn: input.effectiveOn });
    await f.dailyOn(input.effectiveOn);
    expect(await f.row(f.membership.id)).toMatchObject({ amountCents: 12_000, scheduledPlanId: null });
    const applications = (await f.audits(planSwitchedAction)).filter(event =>
      (event.after as { dueOn?: string } | null)?.dueOn === input.effectiveOn);
    expect(applications).toMatchObject([{ after: { scheduledOrigin: 'downgrade', amountCents: 12_000,
      scheduledOn: input.effectiveOn, dueOn: input.effectiveOn } }]);
    const result = await f.apply(input);
    expect(result).toMatchObject({ scheduled: [], skipped: [{ id: f.membership.id, reason: 'changed' }], householdsNotified: 0 });
    expect(f.notices()).toHaveLength(1);
    expect(await f.apply(input)).toEqual(result);
  });
  it.each(['price', 'switch', 'cancel', 'interval', 'date', 'origin'] as const)('does not count a keyed schedule replaced by a %s edit on resume', async kind => {
    const f = await setup();
    const input = await f.request([f.membership.id]);
    let calls = 0;
    const scope: typeof db.forGym = (gymId, fn) => db.forGym(gymId, async tx => {
      const result = await fn(tx); if (++calls === 3) throw new Error('Result rolled back'); return result;
    });
    await expect(f.apply(input, f.make({ scope }))).rejects.toThrow('Result rolled back');
    const other = await factory('plans', f.gymId, { name: 'Replacement' });
    await db.forGym(f.gymId, tx => tx.update(memberships).set({ revision: 3,
      ...(kind === 'price' ? { scheduledAmountCents: 11_000 }
        : kind === 'switch' ? { scheduledPlanId: other.id, scheduledOrigin: 'switch' }
          : kind === 'interval' ? { interval: 'annual', scheduledInterval: 'annual' }
            : kind === 'date' ? { scheduledOn: '2028-04-16' }
              : kind === 'origin' ? { scheduledOrigin: 'downgrade' }
                : { status: 'cancelled', cancelledAt: f.clock.now() }) }).where(eq(memberships.id, f.membership.id)));
    const result = await f.apply(input);
    expect(result).toMatchObject({ scheduled: [], skipped: [{ id: f.membership.id, reason: 'changed' }], householdsNotified: 0 });
    expect(await f.audits(priceChangeScheduledAction)).toHaveLength(1); expect(f.notices()).toHaveLength(1);
  });
  it('serializes a key shared by concurrent requests on different plans before either plan changes', async () => {
    const f = await setup(), other = await factory('plans', f.gymId, { name: 'Other', currency: 'CAD', amountCents: 8000 });
    const second = await f.join({ planId: other.id }), input = await f.request([f.membership.id]);
    const outcomes = await Promise.allSettled([f.apply(input), f.apply({ ...input, planRevision: other.revision,
      memberships: [{ id: second.id, revision: second.revision }] }, f.service, other.id)]);
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find(outcome => outcome.status === 'rejected')).toMatchObject({ reason: failure('conflict', 'request_reused') });
    expect(await f.audits(planPriceChangedAction)).toHaveLength(1);
    expect(await f.audits(priceChangeScheduledAction)).toHaveLength(1);
    const prices = [(await f.planRow()).amountCents, (await f.planRow(other.id)).amountCents];
    expect(prices.filter(price => price === 12000)).toHaveLength(1);
  });
  it('refuses a reused key with other parameters, also on another plan', async () => {
    const f = await setup();
    const second = await f.join(), input = await f.request([f.membership.id, second.id]);
    await f.apply(input);
    const revision = (await f.planRow()).revision;
    for (const changed of [{ amountCents: 13_000 }, { effectiveOn: '2028-04-16' }, { notify: false },
      { memberships: input.memberships.slice(0, 1) }] satisfies Partial<ApplyPlanPriceChangeRequest>[]) {
      await expect(f.apply({ ...input, planRevision: revision, ...changed })).rejects.toEqual(failure('conflict', 'request_reused'));
    }
    const other = await factory('plans', f.gymId, { name: 'Other' });
    const elsewhere = await f.join({ planId: other.id });
    await expect(f.apply({ ...input, planRevision: other.revision, memberships: [{ id: elsewhere.id, revision: elsewhere.revision }] },
      f.service, other.id)).rejects.toEqual(failure('conflict', 'request_reused'));
    expect(await f.planRow(other.id)).toMatchObject({ amountCents: other.amountCents, revision: other.revision });
    expect(await f.audits(priceChangeScheduledAction)).toHaveLength(2);
  });
  it('checks the plan revision for a new request', async () => {
    const f = await setup();
    await expect(f.apply(await f.request([f.membership.id], { planRevision: f.plan.revision + 5 }))).rejects.toBeInstanceOf(RevisionConflictError);
    expect(await f.planRow()).toMatchObject({ amountCents: 10_000 });
    expect(await f.row(f.membership.id)).toMatchObject({ scheduledPlanId: null });
  });
});

describe('plan price change against the charge runner', () => {
  it('bills the old price before the date and the new one from the first cycle on or after it, once, through a missed run day', async () => {
    const f = await setup();
    await f.apply(await f.request([f.membership.id]));
    await f.dailyOn('2028-03-01'); await f.dailyOn('2028-04-01');
    // May 1 has no run; May 3 catches up, twice.
    await f.dailyOn('2028-05-03'); await f.dailyOn('2028-05-03'); await f.dailyOn('2028-06-01');
    expect(await f.billed(f.membership.id)).toEqual([['2028-03-01', 10_000], ['2028-04-01', 10_000], ['2028-05-01', 12_000], ['2028-06-01', 12_000]]);
    expect(await f.row(f.membership.id)).toMatchObject({ planId: f.plan.id, amountCents: 12_000, scheduledPlanId: null, scheduledOrigin: null });
    expect(await f.audits(planSwitchedAction)).toMatchObject([{ targetId: f.membership.id, after: { dueOn: '2028-05-01', scheduledOn: '2028-04-15' } }]);
  });
  it('applies an annual membership\'s change at its next anniversary', async () => {
    const f = await setup({ interval: 'annual', amount: 100_000, anniversaryOn: '2028-03-01' });
    await f.dailyOn('2028-03-01');
    await f.apply(await f.request([f.membership.id], { amountCents: 110_000 }));
    await f.dailyOn('2028-04-15');
    expect(await f.row(f.membership.id)).toMatchObject({ nextDueOn: '2029-03-01', scheduledAmountCents: 110_000, scheduledInterval: 'annual' });
    await f.dailyOn('2029-03-01');
    expect(await f.billed(f.membership.id)).toEqual([['2028-03-01', 100_000], ['2029-03-01', 110_000]]);
    expect(await f.row(f.membership.id)).toMatchObject({ interval: 'annual', amountCents: 110_000, anniversaryOn: '2028-03-01', scheduledPlanId: null });
  });
  it('takes a percentage discount off the new price', async () => {
    const f = await setup();
    const discount = await createDiscountCatalogService(f.serviceOptions).create(f.staff,
      { name: 'Ten off', currency: 'CAD', percentBasisPoints: 1_000, duration: 'forever' });
    const current = await f.row(f.membership.id);
    await f.lifecycle.setDiscount(f.staff, f.membership.id, { revision: current.revision, discount: { discountId: discount.id } });
    await f.apply(await f.request([f.membership.id]));
    await f.dailyOn('2028-03-01'); await f.dailyOn('2028-04-01'); await f.dailyOn('2028-05-01');
    const state = await f.read();
    const totals = Object.fromEntries(state.invoices.map(invoice => [invoice.dueOn, invoice.amountCents]));
    expect(totals).toMatchObject({ '2028-03-01': 9_000, '2028-04-01': 9_000, '2028-05-01': 10_800 });
  });
  it('keeps a plan price change\'s date when the due date moves earlier, and still moves a switch\'s', async () => {
    const f = await setup({ dueOn: '2028-04-01' });
    const switching = await f.join({ nextDueOn: '2028-04-01' }), legacy = await f.join({ nextDueOn: '2028-04-01' });
    await f.apply(await f.request([f.membership.id]));
    const other = await factory('plans', f.gymId, { name: 'Other', amountCents: 15_000 });
    await f.lifecycle.switchPlan(f.staff, { membershipId: switching.id, revision: switching.revision, requestId: uuidv7(),
      planId: other.id, timing: 'next_billing_date' });
    // A price-only change scheduled before the origin column was recorded follows the switch rule.
    await db.forGym(f.gymId, tx => tx.update(memberships).set({ scheduledPlanId: f.plan.id, scheduledAmountCents: 9_000, scheduledInterval: 'monthly',
      scheduledOn: '2028-04-01' }).where(eq(memberships.id, legacy.id)));
    const move = async (id: string, nextDueOn: string) =>
      f.lifecycle.update(f.staff, { membershipId: id, revision: (await f.row(id)).revision, nextDueOn });
    expect(await move(f.membership.id, '2028-03-20')).toMatchObject({ nextDueOn: '2028-03-20', scheduledOn: '2028-04-15' });
    expect(await f.row(f.membership.id)).toMatchObject({ scheduledOrigin: 'price_change' });
    expect(await move(switching.id, '2028-03-20')).toMatchObject({ nextDueOn: '2028-03-20', scheduledPlanId: other.id, scheduledOn: '2028-03-20' });
    expect(await f.row(switching.id)).toMatchObject({ scheduledOrigin: 'switch' });
    expect(await move(legacy.id, '2028-03-20')).toMatchObject({ scheduledOn: '2028-03-20' });
    // A staff price edit replaces a plan price change, with its origin.
    expect(await f.lifecycle.update(f.staff, { membershipId: f.membership.id, revision: (await f.row(f.membership.id)).revision,
      price: { amountCents: 11_000, currency: 'CAD' } })).toMatchObject({ amountCents: 11_000, scheduledPlanId: null });
    expect(await f.row(f.membership.id)).toMatchObject({ scheduledOrigin: null });
  });
  it('marks the price a downgrade now keeps as its own origin', async () => {
    const f = await setup();
    const cheaper = await factory('plans', f.gymId, { name: 'Cheaper', amountCents: 8_000 });
    expect(switchedNow(await f.row(f.membership.id), cheaper, 'downgrade', null))
      .toMatchObject({ planId: cheaper.id, scheduledPlanId: cheaper.id, scheduledAmountCents: 8_000, scheduledOrigin: 'downgrade' });
    expect(switchedNow(await f.row(f.membership.id), { ...cheaper, amountCents: 12_000 }, 'upgrade', null))
      .toMatchObject({ scheduledPlanId: null, scheduledOrigin: null });
  });
});

describe('plan price change isolation and routes', () => {
  it('returns 404 for another gym\'s plan, and for another gym\'s membership in the list before any write', async () => {
    const f = await setup(), other = await setup();
    await expect(f.service.preview(f.gymId, other.plan.id, { amountCents: '12000', effectiveOn: '2028-04-15' })).rejects.toEqual(failure('not_found'));
    await expect(f.apply(await f.request([f.membership.id]), f.service, other.plan.id)).rejects.toEqual(failure('not_found'));
    const input = await f.request([f.membership.id]);
    input.memberships.push({ id: other.membership.id, revision: other.membership.revision });
    await expect(f.apply(input)).rejects.toEqual(failure('not_found'));
    for (const g of [f, other]) {
      expect(await g.planRow()).toMatchObject({ amountCents: 10_000, revision: g.plan.revision });
      expect(await g.row(g.membership.id)).toMatchObject({ scheduledPlanId: null });
      expect(await g.audits(planPriceChangedAction)).toEqual([]);
      expect(g.notices()).toEqual([]);
    }
  });
  function server(f: Setup, principal: Principal) {
    const app = new OpenAPIHono<RequestEnvironment>();
    app.use('*', async (ctx, next) => {
      ctx.set('context', { gym: { gymId: f.gymId, timezone: 'America/Vancouver', enabledModules: new Set() }, principal, clock: f.clock, requestId: 'price-change' });
      await next();
    });
    app.use('*', createLanguageMiddleware({ ownLanguage: async () => null }));
    app.onError(errorHandler);
    createServerRegistry({ routes: createCatalogRoutes(createCatalogService(f.serviceOptions), f.service) }).mount(app, authorize, new Set());
    return app;
  }
  const staff = (f: Setup, role: string): Principal => ({ kind: 'staff', gymId: f.gymId, userId: f.user.id, roles: [role as 'owner'] });
  const path = (planId: string) => billingContracts.applyPlanPriceChange.path.replace('{planId}', planId);
  const post = (app: OpenAPIHono<RequestEnvironment>, planId: string, body: unknown, query = '') =>
    app.request(path(planId) + query, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  for (const role of ['owner', 'admin', 'coach', 'front_desk']) {
    it(`lets ${role} ${['owner', 'admin'].includes(role) ? 'preview and apply' : 'neither preview nor apply'}`, async () => {
      const f = await setup(), app = server(f, staff(f, role)), allowed = ['owner', 'admin'].includes(role);
      const preview = await app.request(path(f.plan.id) + '?amountCents=12000&effectiveOn=2028-04-15');
      expect(preview.status, await preview.clone().text()).toBe(allowed ? 200 : 403);
      if (allowed) expect(billingContracts.previewPlanPriceChange.response.parse(await preview.json()).data.total).toBe(1);
      const applied = await post(app, f.plan.id, await f.request([f.membership.id]));
      expect(applied.status, await applied.clone().text()).toBe(allowed ? 200 : 403);
      if (allowed) expect(billingContracts.applyPlanPriceChange.response.parse(await applied.json()).data.scheduled).toEqual([f.membership.id]);
      else expect(await f.planRow()).toMatchObject({ amountCents: 10_000 });
    });
  }
  it('denies anonymous callers and answers another gym\'s plan or membership with 404', async () => {
    const f = await setup(), other = await setup();
    expect((await post(server(f, { kind: 'anonymous' }), f.plan.id, { invalid: true })).status).toBe(401);
    const app = server(f, staff(f, 'owner'));
    expect((await app.request(path(other.plan.id) + '?amountCents=12000&effectiveOn=2028-04-15')).status).toBe(404);
    expect((await post(app, other.plan.id, await f.request([f.membership.id]))).status).toBe(404);
    const input = await f.request([f.membership.id]);
    expect((await post(app, f.plan.id, { ...input, memberships: [{ id: other.membership.id, revision: 1 }] })).status).toBe(404);
  });
  it('names each refusal in the details and writes it in the request\'s language', async () => {
    const f = await setup();
    const input = await f.request([f.membership.id]);
    const refused = async (g: Setup, planId: string, body: unknown, status: number, reason: string, english: string, portuguese: string) => {
      for (const [query, message] of [['', english], ['?lang=pt-BR', portuguese]]) {
        const response = await post(server(g, staff(g, 'owner')), planId, body, query);
        expect([response.status, (await response.json() as { error: unknown }).error])
          .toEqual([status, { code: status === 404 ? 'not_found' : 'invalid_request', message, details: { reason: [reason] } }]);
      }
    };
    await refused(f, uuidv7(), input, 404, 'plan_not_found', 'Plan not found', 'Plano não encontrado');
    await refused(f, f.plan.id, { ...input, memberships: [{ id: uuidv7(), revision: 1 }] }, 404, 'membership_not_found',
      'Membership not found', 'Matrícula não encontrada');
    await refused(f, f.plan.id, { ...input, effectiveOn: '2028-02-29' }, 400, 'price_change_date_passed',
      'The price change must start on or after today', 'A mudança de preço precisa começar hoje ou depois');
    // A gym whose currency charges in steps of 100 minor units, with one membership on its plan.
    const gymId = uuidv7();
    await factory('gyms', gymId, { currency: 'ISK', timezone: 'UTC' });
    const plan = await factory('plans', gymId, { currency: 'ISK', amountCents: 100_000 });
    const home = await factory('households', gymId);
    const member = await factory('members', gymId, { householdId: home.id });
    const membership = await factory('memberships', gymId, { householdId: home.id, memberId: member.id, planId: plan.id,
      currency: 'ISK', amountCents: 100_000 });
    const stepped = { ...f, gymId, service: createPriceChangeService({ scope: db.forGym, clock: f.clock, settings: createGymSettingsAccessor({ scope: db.forGym }) }) };
    await refused(stepped, plan.id, { ...input, planRevision: plan.revision, amountCents: 150_050, notify: false,
      memberships: [{ id: membership.id, revision: membership.revision }] }, 400, 'price_off_step',
    'Amounts in ISK must be a multiple of 100 minor units.', 'Valores em ISK devem ser múltiplos de 100 unidades menores.');
    // The route's own validation stops a malformed request first, so the service's refusal of one is asked directly.
    for (const [language, message] of [['en', 'Invalid price change request'], ['pt-BR', 'Solicitação de mudança de preço inválida']] as const) {
      await expect(withLocale({ language, formattingLocale: language }, () => f.service.apply(f.staff, f.plan.id, { invalid: true })))
        .rejects.toMatchObject({ code: 'invalid_request', message, details: { reason: ['price_change_invalid'] } });
    }
    expect(await f.audits(planPriceChangedAction)).toEqual([]);
  });
  it('accepts a list of 2,000 memberships and refuses a longer or repeated one', async () => {
    const f = await setup(), app = server(f, staff(f, 'owner'));
    const list = (size: number) => Array.from({ length: size }, () => ({ id: uuidv7(), revision: 1_000_000 }));
    const input = await f.request([f.membership.id]);
    const full = await post(app, f.plan.id, { ...input, memberships: list(2_000) });
    expect(full.status, await full.clone().text()).toBe(404);
    expect((await post(app, f.plan.id, { ...input, memberships: list(2_001) })).status).toBe(400);
    expect((await post(app, f.plan.id, { ...input, memberships: [...input.memberships, ...input.memberships] })).status).toBe(400);
    expect((await post(app, f.plan.id, { ...input, memberships: [] })).status).toBe(400);
  });
  it('previews without the runtime\'s jobs and SMTP, and refuses a notice it can\'t queue before any write', async () => {
    const f = await setup();
    expect(priceChanges()).toBe(priceChanges());
    const bare = createPriceChangeService({ scope: f.serviceOptions.scope, clock: f.clock, settings: f.settings });
    expect(await bare.preview(f.gymId, f.plan.id, { amountCents: '12000', effectiveOn: '2028-04-15' })).toMatchObject({ total: 1, canEmail: false });
    await expect(f.apply(await f.request([f.membership.id]), bare)).rejects.toEqual(failure('unavailable'));
    expect(await f.planRow()).toMatchObject({ amountCents: 10_000, revision: f.plan.revision });
    expect(await f.audits(planPriceChangedAction)).toEqual([]);
    expect(await f.apply(await f.request([f.membership.id], { notify: false }), bare)).toMatchObject({ scheduled: [f.membership.id] });
  });
});
