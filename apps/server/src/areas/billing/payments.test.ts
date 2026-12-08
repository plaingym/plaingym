// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line database/system-tables -- One test reads backend PIDs to see a refund wait on the gym row lock; one shifts card times by a microsecond.
import { eq, sql } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- One test holds the gym row the way a settings save does.
import { auditEvents, gyms, households, invoices, paymentAttempts, paymentMethods, payments, refunds, signedLinks, uuidv7, writeAudit } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { canStaff, createTranslator, type StaffRole } from '@plaingym/shared';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { billingContracts, linksContracts, releaseInvoiceHoldContract, stripeTestPaymentReference, type BillingEndpoint } from '@plaingym/shared/contracts';
import { locales } from '@plaingym/shared/locales';
import { createApp } from '../../app.js';
import { TestClock } from '../../core/clock.js';
import type { Principal } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { areaContributions } from '../../core/registry-areas.js';
import { CardCursorRefused, FakePayments, type DetachOptions } from '../../infra/payments/index.js';
import { StripePayments } from '../../infra/payments/stripe.js';
import { StripeFixtures } from '../../infra/payments/stripe-fixtures.js';
import { FakeJobs, PostgresJobs } from '../../infra/jobs/index.js';
import { FakeEmail } from '../../infra/email/index.js';
import { oldMarks, withFailingStep } from '../health/audit-catchup.test-helper.js';
import { authorize } from '../staff/auth.permissions.js';
import { createGoLiveService } from '../settings/go-live.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createSignedLinksService } from '../links/service.js';
import { createSignedLinksRoutes } from '../links/service.routes.js';
import { createInvoiceTransitions } from './transitions/index.js';
import { createTransitionNotifications } from './transitions/notifications.js';
import { refundsCatchup } from './transitions/refunds.catchup.js';
import { createPaymentService } from './payments.js';
import { createDisputeRefundWriter, processorRefundId } from './disputes-refunds.js';
import { createChargeRunner, type ChargeResult } from './runner/index.js';
import { configurePayments, createPaymentRoutes } from './payments.routes.js';
import { createLapsedRefundJobs, createPaymentJobs, lapsedRefundJob } from './payments.jobs.js';
import { detachJob } from './payments.mutations.js';
import { createCustomerCardImportJobs, customerCardImportJob, customerCardRestartLimit } from './customer-card-import.js';
import { stripeTestClearedAction } from './stripe-writes.js';
import { stripeAuditFactory } from './stripe-state.test-helper.js';
import { refundSending, refundSendLeaseMs, refundSent, refundSettleSkewMs } from './transitions/lapsed-refunds.js';
import { readEffectWork } from './transitions/effects.test-helper.js';

const db = useTestDatabase(), factory = createFactories(db), stripeAudit = stripeAuditFactory(db.forGym), origin = 'https://gym.example.test';
async function fixture(currency: 'USD' | 'CAD' | 'GBP' | 'EUR' = 'USD', language = 'en') {
  const gymId = uuidv7(), clock = new TestClock('2026-10-25T12:00:00Z');
  await factory('gyms', gymId, { currency, billingEnabled: true, memberEmailsEnabled: true, language });
  const user = await factory('authUser', gymId), home = await factory('households', gymId, { stripeCustomerId: 'cus_fixture', email: 'payer@example.invalid' });
  const card = await factory('paymentMethods', gymId, { householdId: home.id, processorId: 'pm_4242', isDefault: true });
  const provider = new FakePayments(gymId, clock); provider.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid' });
  const jobs = new FakeJobs(clock), email = new FakeEmail(), settings = createGymSettingsAccessor({ scope: db.forGym });
  const detachCard = vi.fn(async (_gym: string, _id: string, _options?: DetachOptions) => { assertNoTransaction('detachCard'); });
  const context = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  const options = { scope: db.forGym, clock, settings, jobs, detachCard, paymentsFor: async () => provider,
    transitions: createInvoiceTransitions({ scope: db.forGym, clock }) };
  const runner = createChargeRunner({ ...options, payments: async () => provider });
  const service = createPaymentService({ ...options, runner });
  const create = () => service.createOneOff(context, { source: 'custom', householdId: home.id, dueOn: '2026-10-25', description: 'Drop-in', amountCents: 2500, currency });
  const invoice = await create(), paid = await create();
  const payment = await service.manualPayment(context, paid.id, { amountCents: 2500, currency, method: 'cash', paidAt: clock.now().toISOString() });
  const notifications = createTransitionNotifications({ scope: db.forGym, clock, settings,
    prepare: async () => ({ email, origin }), staffRecipients: async () => ['owner@example.invalid'] });
  createServerRegistry({ jobs: [...createPaymentJobs({ scope: db.forGym, detachCard, notifications }),
    ...createCustomerCardImportJobs({ ...options, jobs, paymentsFor: async () => provider })] }).registerJobs(jobs, new Set());
  const links = createSignedLinksService({ scope: db.forGym, clock, delivery: { prepare: async () => ({
    gymId, gymName: 'Gym', origin, email, memberEmailsEnabled: true, t: createTranslator(locales.en ?? {}),
  }) } });
  return { gymId, clock, user, home, card, provider, jobs, email, settings, context, options, runner, service, create, invoice, paid, payment, detachCard, links };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const refundRows = (paymentId: string, f: Fixture) => db.forGym(f.gymId, tx => tx.select().from(refunds).where(eq(refunds.paymentId, paymentId)));
const paymentRow = async (paymentId: string, f: Fixture) => (await db.forGym(f.gymId, tx => tx.select().from(payments).where(eq(payments.id, paymentId))))[0]!;
/** While the app's next refund is waiting to reach the processor, someone refunds the payment in its dashboard and the
 * webhook for that refund is processed. Returns the dashboard refund's ID once it exists. */
function dashboardRefund(f: Fixture, paid: typeof payments.$inferSelect, amount: number) {
  const writer = createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: f.options.transitions });
  const send = f.provider.refund.bind(f.provider), made: { id?: string } = {};
  vi.spyOn(f.provider, 'refund').mockImplementationOnce(async request => {
    const dashboard = await send({ chargeId: request.chargeId, amount, idempotencyKey: 'dashboard' });
    made.id = dashboard.id;
    await writer.refund(f.gymId, paid, dashboard, f.provider);
    return send(request);
  });
  return made;
}
function app(f: Fixture, principal: Principal, realRegistrations = false) {
  if (realRegistrations) configurePayments(f.service);
  return createApp({ clock: f.clock, origin, authorize,
    contributions: realRegistrations ? areaContributions : { routes: [...createPaymentRoutes(f.service), ...createSignedLinksRoutes(f.links)] },
    resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
    session: async (c, next) => { c.set('context', { ...c.get('context'), principal }); await next(); },
  });
}
const staff = (f: Fixture, role: StaffRole): Principal => ({ kind: 'staff', gymId: f.gymId, userId: f.user.id, roles: [role] });

describe('staff import of externally attached cards', () => {
  const rows = (f: Pick<Fixture, 'gymId'>) => db.forGym(f.gymId, tx => tx.select().from(paymentMethods));
  function attached(f: Pick<Fixture, 'provider' | 'clock'>, id: string, createdAt = f.clock.now(), customerId = 'cus_fixture') {
    f.provider.recordPaymentMethod({ id, customerId, createdAt, brand: 'visa', last4: '4242', expiresMonth: 12, expiresYear: 2035 });
  }
  async function empty(f: Fixture) { await db.forGym(f.gymId, tx => tx.delete(paymentMethods)); }
  const actions = (f: Pick<Fixture, 'gymId'>, action: string) =>
    db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, action)));
  /** A Stripe adapter over synthetic API objects: the household's customer with the given metadata, and its cards. */
  function stripeCustomer(f: Pick<Fixture, 'gymId'>, metadata: Record<string, string>) {
    const stripe = new StripeFixtures(f.gymId);
    stripe.objects.clear();
    stripe.objects.set('cus_fixture', { id: 'cus_fixture', object: 'customer', email: 'payer@example.invalid', metadata });
    const card = (id: string, tags: Record<string, string> = {}) => stripe.objects.set(id, { id, object: 'payment_method',
      customer: 'cus_fixture', created: stripe.now, type: 'card', metadata: tags,
      card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2035 } });
    return { stripe, card, provider: new StripePayments(f.gymId, { transport: stripe, webhookSecret: 'fixture-signing-secret' }) };
  }
  it.each([
    ['USD', 'us_bank_account', 'acss_debit'],
    ['CAD', 'acss_debit', 'us_bank_account'],
  ] as const)('imports a card and the compatible bank account in %s and counts the other account as skipped', async (currency, type, otherType) => {
    const f = await fixture(currency); await empty(f);
    attached(f, 'pm_imported_card', new Date('2026-10-01T00:00:00Z'));
    f.provider.recordPaymentMethod({ id: 'pm_matching_bank', customerId: 'cus_fixture', type, bankName: 'Test bank', last4: '1234' });
    f.provider.recordPaymentMethod({ id: 'pm_other_bank', customerId: 'cus_fixture', type: otherType, bankName: 'Other bank', last4: '4321' });
    const mandateId = type === 'acss_debit' ? 'mandate_imported' : null;
    if (mandateId) f.provider.recordSetup({ id: 'seti_imported', customerId: 'cus_fixture', status: 'succeeded',
      paymentMethodId: 'pm_matching_bank', mandateId, metadata: { gymId: f.gymId } });
    const list = vi.spyOn(f.provider, 'listCustomerCards');
    const summary = () => db.forGym(f.gymId, tx => tx.select({ details: auditEvents.after }).from(auditEvents)
      .where(eq(auditEvents.action, 'billing.card.import_finished')));
    await f.service.importCustomerCards(f.context, f.home.id);
    await f.jobs.runNext();
    expect(list).toHaveBeenCalledWith('cus_fixture', expect.objectContaining({ types: ['card', type] }));
    expect(await rows(f)).toEqual(expect.arrayContaining([
      expect.objectContaining({ processorId: 'pm_imported_card', type: 'card', isDefault: false }),
      expect.objectContaining({ processorId: 'pm_matching_bank', type, bankName: 'Test bank', last4: '1234',
        expiryMonth: null, expiryYear: null, mandateId, isDefault: true }),
    ]));
    expect(await rows(f)).toHaveLength(2);
    expect(await summary()).toMatchObject([{ details: { importedCards: 1, importedBankAccounts: 1,
      skippedBankAccounts: 1, summary: '1 card and 1 bank account' } }]);
    await f.service.importCustomerCards(f.context, f.home.id);
    await f.jobs.runNext();
    expect(await rows(f)).toHaveLength(2);
    expect(await summary()).toContainEqual(expect.objectContaining({ details: expect.objectContaining({
      importedCards: 0, importedBankAccounts: 0, skippedBankAccounts: 1,
    }) }));
    const createCharge = vi.spyOn(f.provider, 'createCharge');
    expect(await f.service.charge(f.context, f.invoice.id)).toMatchObject({ status: 'processing' });
    expect(createCharge).toHaveBeenCalledWith(expect.objectContaining({ paymentMethodId: 'pm_matching_bank',
      ...(mandateId ? { mandateId } : {}) }));
  });
  it.each([
    ['pt-BR', null, '1 cartão e 1 conta bancária'], ['pt-BR', 'en', '1 card and 1 bank account'], ['en', 'pt-BR', '1 cartão e 1 conta bancária'],
  ] as const)('writes the summary at a %s gym for a staff member who saved %s: %s', async (language, own, summary) => {
    const f = await fixture('USD', language); await empty(f);
    await factory('staffProfiles', f.gymId, { userId: f.user.id, language: own });
    attached(f, 'pm_imported_card');
    f.provider.recordPaymentMethod({ id: 'pm_bank', customerId: 'cus_fixture', type: 'us_bank_account', bankName: 'Test bank', last4: '1234' });
    await f.service.importCustomerCards(f.context, f.home.id);
    await f.jobs.runNext();
    expect(await actions(f, 'billing.card.import_finished')).toMatchObject([{ after: { outcome: 'finished', summary } }]);
  });
  it('counts a CAD account without a reusable mandate as skipped and charges the imported card', async () => {
    const f = await fixture('CAD'); await empty(f);
    attached(f, 'pm_imported_card', new Date('2026-10-01T00:00:00Z'));
    f.provider.recordPaymentMethod({ id: 'pm_unmandated', customerId: 'cus_fixture', type: 'acss_debit', last4: '1234' });
    await f.service.importCustomerCards(f.context, f.home.id);
    await f.jobs.runNext();
    expect(await rows(f)).toMatchObject([{ processorId: 'pm_imported_card', isDefault: true }]);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.import_finished')));
    expect(audits).toMatchObject([{ after: { importedCards: 1, importedBankAccounts: 0, skippedBankAccounts: 1 } }]);
    expect(await f.service.charge(f.context, f.invoice.id)).toMatchObject({ status: 'succeeded' });
  });
  it('counts a denied mandate read and still imports the household card', async () => {
    const f = await fixture('CAD'); await empty(f);
    const customer = 'cus_fixture', bankId = 'pm_pad', cardId = 'pm_card', mandateId = 'mandate_pad';
    const stripe = new StripeFixtures(f.gymId);
    stripe.objects.clear();
    stripe.objects.set(customer, { id: customer, object: 'customer', metadata: { gym_id: f.gymId, household_id: f.home.id } });
    stripe.objects.set(bankId, { id: bankId, object: 'payment_method', customer, created: stripe.now,
      type: 'acss_debit', acss_debit: { last4: '1234' } });
    stripe.objects.set(cardId, { id: cardId, object: 'payment_method', customer, created: stripe.now,
      type: 'card', card: { last4: '4242', exp_month: 12, exp_year: 2035 } });
    stripe.objects.set('seti_pad', { id: 'seti_pad', object: 'setup_intent', customer, payment_method: bankId,
      status: 'succeeded', usage: 'off_session', mandate: mandateId });
    const request = vi.fn(async (input: Parameters<StripeFixtures['request']>[0]) => {
      if (input.path === '/v1/mandates/' + mandateId) throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
      return stripe.request(input);
    });
    const provider = new StripePayments(f.gymId, { transport: { request }, webhookSecret: 'fixture-signing-secret' });
    vi.spyOn(f.provider, 'listCustomerCards').mockImplementation(provider.listCustomerCards.bind(provider));
    await f.service.importCustomerCards(f.context, f.home.id);
    await f.jobs.runNext();
    expect(request).toHaveBeenCalledWith({ method: 'GET', path: '/v1/mandates/' + mandateId });
    expect(await rows(f)).toMatchObject([{ processorId: cardId, type: 'card', isDefault: true }]);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents));
    expect(audits).toContainEqual(expect.objectContaining({ action: 'billing.card.import_skipped',
      after: expect.objectContaining({ processorId: bankId, reason: 'mandate_read_denied' }) }));
    expect(audits).toContainEqual(expect.objectContaining({ action: 'billing.card.import_finished',
      after: expect.objectContaining({ importedCards: 1, importedBankAccounts: 0, skippedBankAccounts: 1, skippedMandatePermissions: 1,
        summary: '1 card and 0 bank accounts. Skipped 1 — needs Mandates read access on the Stripe key.' }) }));
  });
  it('finishes card-only continuations queued before bank imports at the restart limit', async () => {
    const f = await fixture('CAD'); await empty(f);
    attached(f, 'pm_cursor', new Date('2026-10-30T00:00:00Z'));
    for (let i = 0; i < 101; i++) attached(f, 'pm_legacy_' + i);
    f.provider.recordPaymentMethod({ id: 'pm_unmandated', customerId: 'cus_fixture', type: 'acss_debit',
      createdAt: new Date('2026-10-28T00:00:00Z'), last4: '1234' });
    const list = vi.spyOn(f.provider, 'listCustomerCards');
    await f.jobs.enqueue(customerCardImportJob, { householdId: f.home.id, customerId: 'cus_fixture', requestId: uuidv7(),
      switched: null, cursor: 'pm_cursor', restarts: customerCardRestartLimit, skippedCards: 1 }, { gymId: f.gymId, timezone: 'UTC' });
    await f.jobs.runNext();
    await f.jobs.runNext();
    expect(await rows(f)).toHaveLength(101);
    expect(list.mock.calls.map(([, options]) => options?.types)).toEqual([['card'], ['card']]);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.import_finished')));
    expect(audits).toMatchObject([{ after: { outcome: 'finished', restarts: customerCardRestartLimit, skippedCards: 1 } }]);
  });
  it('continues an eligible listing when the provider cursor belongs to a filtered bank account', async () => {
    const f = await fixture(); await empty(f);
    attached(f, 'pm_new_card', new Date('2026-10-30T00:00:00Z'));
    attached(f, 'pm_old_card', new Date('2026-10-01T00:00:00Z'));
    for (let index = 0; index < 100; index++)
      f.provider.recordPaymentMethod({ id: 'pm_ca_' + index, customerId: 'cus_fixture', type: 'acss_debit', last4: '4321' });
    await f.service.importCustomerCards(f.context, f.home.id);
    await f.jobs.runNext();
    expect((await rows(f)).map(method => method.processorId)).toEqual(['pm_new_card']);
    await f.jobs.runNext();
    expect((await rows(f)).map(method => method.processorId).sort()).toEqual(['pm_new_card', 'pm_old_card']);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.import_finished')));
    expect(audits).toMatchObject([{ after: { importedCards: 2, importedBankAccounts: 0, skippedBankAccounts: 100 } }]);
  });
  it('lists cards only for a gym outside USD and CAD', async () => {
    const f = await fixture('GBP'); await empty(f);
    attached(f, 'pm_card');
    f.provider.recordPaymentMethod({ id: 'pm_bank', customerId: 'cus_fixture', type: 'acss_debit', last4: '4321' });
    const list = vi.spyOn(f.provider, 'listCustomerCards');
    await f.service.importCustomerCards(f.context, f.home.id);
    list.mockClear();
    await f.jobs.runNext();
    expect(list).toHaveBeenCalledExactlyOnceWith('cus_fixture', expect.objectContaining({ types: ['card'] }));
    expect(await rows(f)).toMatchObject([{ processorId: 'pm_card', type: 'card', isDefault: true }]);
  });
  it('imports dashboard-added cards once, safely repeats, and the runner charges the imported default', async () => {
    const f = await fixture(); await empty(f);
    attached(f, 'pm_old', new Date('2026-01-01T00:00:00Z')); attached(f, 'pm_new');
    attached(f, 'pm_foreign', f.clock.now(), 'cus_foreign');
    await f.service.importCustomerCards(f.context, f.home.id);
    expect(await rows(f)).toHaveLength(0);
    await f.jobs.runNext();
    expect((await rows(f)).map(card => card.processorId).sort()).toEqual(['pm_new', 'pm_old']);
    expect((await rows(f)).filter(card => card.isDefault).map(card => card.processorId)).toEqual(['pm_new']);
    const audits = () => db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.imported')));
    expect(await audits()).toHaveLength(2);
    await f.service.importCustomerCards(f.context, f.home.id); await f.jobs.runNext();
    expect(await rows(f)).toHaveLength(2); expect(await audits()).toHaveLength(2);
    expect(await f.service.charge(f.context, f.invoice.id)).toMatchObject({ status: 'succeeded' });
    const [attempt] = await db.forGym(f.gymId, tx => tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, f.invoice.id)));
    expect(attempt?.savedPaymentMethod).toBe('pm_new');
  });
  it('uses bounded jobs, chooses the default after all pages, and deduplicates replayed continuations', async () => {
    const f = await fixture(); await empty(f);
    for (let i = 0; i < 205; i++) attached(f, 'pm_chunk_' + String(i).padStart(3, '0'));
    await f.service.importCustomerCards(f.context, f.home.id);
    expect(f.jobs.batchJobs.has(customerCardImportJob)).toBe(true);
    await f.jobs.runNext(); expect(await rows(f)).toHaveLength(100);
    expect((await rows(f)).some(card => card.isDefault)).toBe(false);
    const next = f.jobs.jobs.find(job => job.name === customerCardImportJob && job.status === 'queued')!;
    await f.jobs.runNext(); expect(await rows(f)).toHaveLength(200);
    await f.jobs.runNext(); expect(await rows(f)).toHaveLength(205);
    const registration = createCustomerCardImportJobs({ ...f.options, paymentsFor: async () => f.provider })[0]!;
    await registration.handler(next.payload, { gymId: f.gymId, timezone: 'UTC', jobId: next.id, attempt: 2, clock: f.clock });
    expect(await rows(f)).toHaveLength(205);
    const newest = (await rows(f)).sort((a, b) => b.id.localeCompare(a.id))[0]!;
    expect((await rows(f)).filter(card => card.isDefault).map(card => card.id)).toEqual([newest.id]);
  });
  it('keeps the selected default when importing newer cards', async () => {
    const f = await fixture(); attached(f, 'pm_newest');
    await f.service.importCustomerCards(f.context, f.home.id); await f.jobs.runNext();
    expect((await rows(f)).filter(card => card.isDefault).map(card => card.id)).toEqual([f.card.id]);
  });
  it('rolls a chunk back if its continuation cannot be committed, then safely retries', async () => {
    const f = await fixture(); await empty(f);
    for (let i = 0; i < 101; i++) attached(f, 'pm_atomic_' + i);
    await f.service.importCustomerCards(f.context, f.home.id);
    const registration = createCustomerCardImportJobs({ ...f.options, paymentsFor: async () => f.provider })[0]!;
    const job = f.jobs.jobs[0]!, context = { gymId: f.gymId, timezone: 'UTC', jobId: job.id, attempt: 1, clock: f.clock };
    vi.spyOn(f.jobs, 'enqueue').mockRejectedValueOnce(new Error('Queue unavailable'));
    await expect(registration.handler(job.payload, context)).rejects.toThrow('Queue unavailable');
    expect(await rows(f)).toHaveLength(0); expect(f.jobs.jobs).toHaveLength(1);
    await registration.handler(job.payload, { ...context, attempt: 2 });
    expect(await rows(f)).toHaveLength(100); expect(f.jobs.jobs).toHaveLength(2);
  });
  it('preserves a staff default chosen during the provider read', async () => {
    const f = await fixture(), chosen = await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_chosen' });
    attached(f, 'pm_newest'); await f.service.importCustomerCards(f.context, f.home.id);
    const original = f.provider.listCustomerCards.bind(f.provider);
    vi.spyOn(f.provider, 'listCustomerCards').mockImplementationOnce(async (...args) => {
      const page = await original(...args); await f.service.setDefault(f.context, f.home.id, chosen.id); return page;
    });
    await f.jobs.runNext();
    expect((await rows(f)).filter(card => card.isDefault).map(card => card.id)).toEqual([chosen.id]);
  });
  it('never reactivates a revoked card or selects it as default', async () => {
    const f = await fixture(); attached(f, f.card.processorId); attached(f, 'pm_active');
    await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ revokedAt: f.clock.now(), isDefault: false }));
    await f.service.importCustomerCards(f.context, f.home.id); await f.jobs.runNext();
    expect((await rows(f)).find(card => card.id === f.card.id)).toMatchObject({ revokedAt: f.clock.now(), isDefault: false });
    expect((await rows(f)).filter(card => card.isDefault).map(card => card.processorId)).toEqual(['pm_active']);
  });
  it('refuses another gym-tagged customer before queueing or writing', async () => {
    const f = await fixture(), provider = new FakePayments(f.gymId, f.clock);
    provider.seedCustomer({ id: 'cus_fixture', email: 'foreign@example.invalid', gymId: uuidv7() });
    const service = createPaymentService({ ...f.options, paymentsFor: async () => provider });
    await expect(service.importCustomerCards(f.context, f.home.id)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['card_import_refused'] } });
    expect(f.jobs.jobs).toHaveLength(0); expect(await rows(f)).toHaveLength(1);
  });
  it('refuses an unlinked household without provider calls', async () => {
    const f = await fixture();
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: null }));
    const list = vi.spyOn(f.provider, 'listCustomerCards');
    await expect(f.service.importCustomerCards(f.context, f.home.id)).rejects.toMatchObject({ details: { reason: ['card_import_no_customer'] } });
    expect(list).not.toHaveBeenCalled(); expect(f.jobs.jobs).toHaveLength(0);
  });
  it('tags an untagged customer a people import linked, audits the adoption and imports its card', async () => {
    const f = await fixture(); await empty(f);
    const { stripe, card, provider } = stripeCustomer(f, {});
    card('pm_csv_card');
    const service = createPaymentService({ ...f.options, paymentsFor: async () => provider });
    vi.spyOn(f.provider, 'listCustomerCards').mockImplementation(provider.listCustomerCards.bind(provider));
    await expect(service.importCustomerCards(f.context, f.home.id)).resolves.toEqual({ queued: true });
    expect(stripe.objects.get('cus_fixture')).toMatchObject({ metadata: { gym_id: f.gymId } });
    const { requestId } = f.jobs.jobs[0]!.payload as { requestId: string };
    const adopted = await actions(f, 'billing.customer.adopted');
    expect(adopted).toMatchObject([{ targetType: 'household', targetId: f.home.id }]);
    expect(adopted.map(row => row.after)).toEqual([{ customerId: 'cus_fixture', requestId, source: 'card_import' }]);
    await f.jobs.runNext();
    expect(await rows(f)).toMatchObject([{ processorId: 'pm_csv_card', householdId: f.home.id, isDefault: true }]);
    expect(await actions(f, 'billing.card.import_finished')).toMatchObject([{ after: { requestId, outcome: 'finished' } }]);
  });
  it.each(['another household', 'deleted'] as const)('refuses a customer of %s without queueing, auditing or tagging it', async kind => {
    const f = await fixture();
    const { stripe, provider } = stripeCustomer(f, { gym_id: f.gymId, household_id: uuidv7() });
    if (kind === 'deleted') stripe.objects.set('cus_fixture', { id: 'cus_fixture', object: 'customer', deleted: true });
    const service = createPaymentService({ ...f.options, paymentsFor: async () => provider });
    await expect(service.importCustomerCards(f.context, f.home.id)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['card_import_refused'] } });
    expect(f.jobs.jobs).toHaveLength(0);
    expect(await actions(f, 'billing.customer.adopted')).toHaveLength(0);
    expect(await actions(f, 'billing.card.import_requested')).toHaveLength(0);
    expect(stripe.requests.filter(input => input.method === 'POST' && input.path === '/v1/customers/cus_fixture')).toHaveLength(0);
  });
  it.each([
    () => Object.assign(new Error('Stripe unavailable'), { statusCode: 503 }),
    () => Object.assign(new Error('Rate limited'), { statusCode: 429 }),
    () => Object.assign(new Error('Connection lost'), { type: 'StripeConnectionError' }),
    () => new TypeError('fetch failed'),
    () => Object.assign(new Error('Key rejected'), { statusCode: 401, type: 'StripeAuthenticationError' }),
    () => Object.assign(new Error('Restricted key'), { statusCode: 403, type: 'StripePermissionError' }),
  ])('rejects with an adoption outage or key failure without queueing or auditing (%#)', async failure => {
    const f = await fixture(), provider = new FakePayments(f.gymId, f.clock);
    provider.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid', gymId: null });
    const error = failure();
    vi.spyOn(provider, 'adoptCustomer').mockRejectedValue(error);
    const service = createPaymentService({ ...f.options, paymentsFor: async () => provider });
    await expect(service.importCustomerCards(f.context, f.home.id)).rejects.toBe(error);
    expect(f.jobs.jobs).toHaveLength(0);
    expect(await actions(f, 'billing.customer.adopted')).toHaveLength(0);
    expect(await actions(f, 'billing.card.import_requested')).toHaveLength(0);
  });
  it('queues a gym-tagged customer with one ownership check and no adoption', async () => {
    const f = await fixture();
    const adopt = vi.spyOn(f.provider, 'adoptCustomer'), list = vi.spyOn(f.provider, 'listCustomerCards');
    await expect(f.service.importCustomerCards(f.context, f.home.id)).resolves.toEqual({ queued: true });
    expect(adopt).not.toHaveBeenCalled(); expect(list).toHaveBeenCalledOnce();
    expect(f.jobs.jobs).toHaveLength(1);
    expect(await actions(f, 'billing.customer.adopted')).toHaveLength(0);
    expect(await actions(f, 'billing.card.import_requested')).toHaveLength(1);
  });
  it('audits the gym tag once when an untagged customer names another household and is refused', async () => {
    const f = await fixture(), provider = new FakePayments(f.gymId, f.clock);
    provider.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid', gymId: null, householdId: uuidv7() });
    const service = createPaymentService({ ...f.options, paymentsFor: async () => provider });
    await expect(service.importCustomerCards(f.context, f.home.id))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['card_import_refused'] } });
    expect(f.jobs.jobs).toHaveLength(0);
    expect(await provider.adoptCustomer('cus_fixture')).toEqual({ id: 'cus_fixture', email: 'payer@example.invalid', adopted: false });
    const adopted = await actions(f, 'billing.customer.adopted');
    expect(adopted).toHaveLength(1);
    expect(adopted[0]).toMatchObject({ targetType: 'household', targetId: f.home.id,
      after: { customerId: 'cus_fixture', source: 'card_import' } });
  });
  it('writes one adoption audit across concurrent card imports and adds none for a customer already tagged by a charge', async () => {
    const f = await fixture(), provider = new FakePayments(f.gymId, f.clock);
    provider.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid', gymId: null });
    const realAdopt = provider.adoptCustomer.bind(provider);
    let waiting = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(provider, 'adoptCustomer').mockImplementation(async id => {
      if (++waiting === 2) release();
      await gate;
      const result = await realAdopt(id);
      return { ...result, adopted: true };
    });
    const service = createPaymentService({ ...f.options, paymentsFor: async () => provider });
    await expect(Promise.all([
      service.importCustomerCards(f.context, f.home.id),
      service.importCustomerCards(f.context, f.home.id),
    ])).resolves.toEqual([{ queued: true }, { queued: true }]);
    expect(await actions(f, 'billing.customer.adopted')).toHaveLength(1);

    // A customer already tagged by a charge keeps the charge's one adoption audit and the card import adds none.
    const fCharge = await fixture(), chargeProvider = new FakePayments(fCharge.gymId, fCharge.clock);
    chargeProvider.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid', gymId: null });
    chargeProvider.recordPaymentMethod({ id: 'pm_4242', customerId: 'cus_fixture', brand: 'visa', last4: '4242', expiresMonth: 12, expiresYear: 2035 });
    const chargeRunner = createChargeRunner({ ...fCharge.options, payments: async () => chargeProvider });
    const chargeService = createPaymentService({ ...fCharge.options, paymentsFor: async () => chargeProvider, runner: chargeRunner });
    await expect(chargeService.charge(fCharge.context, fCharge.invoice.id)).resolves.toMatchObject({ status: 'succeeded' });
    const chargeAdopted = await actions(fCharge, 'billing.customer.adopted');
    expect(chargeAdopted).toHaveLength(1);
    expect(chargeAdopted[0]).toMatchObject({ targetType: 'household', targetId: fCharge.home.id,
      after: { customerId: 'cus_fixture', invoiceId: fCharge.invoice.id, source: 'charge' } });
    await expect(chargeService.importCustomerCards(fCharge.context, fCharge.home.id)).resolves.toEqual({ queued: true });
    expect(await actions(fCharge, 'billing.customer.adopted')).toHaveLength(1);

    const f2 = await fixture(), provider2 = new FakePayments(f2.gymId, f2.clock);
    provider2.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid', gymId: null });
    const realList = provider2.listCustomerCards.bind(provider2);
    vi.spyOn(provider2, 'listCustomerCards').mockImplementationOnce(async (...args) => {
      try { return await realList(...args); }
      finally { await provider2.adoptCustomer('cus_fixture'); }
    });
    const service2 = createPaymentService({ ...f2.options, paymentsFor: async () => provider2 });
    await expect(service2.importCustomerCards(f2.context, f2.home.id)).resolves.toEqual({ queued: true });
    expect(await actions(f2, 'billing.customer.adopted')).toHaveLength(0);
  });
  it('audits a charge customer adoption once per household and customer, and abandons the attempt if the audit fails twice', async () => {
    const f = await fixture(), provider = new FakePayments(f.gymId, f.clock);
    provider.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid', gymId: null });
    provider.recordPaymentMethod({ id: 'pm_4242', customerId: 'cus_fixture', brand: 'visa', last4: '4242', expiresMonth: 12, expiresYear: 2035 });
    const runner = createChargeRunner({ ...f.options, payments: async () => provider });
    await expect(runner.charge(f.gymId, f.invoice.id, { mode: 'staff', context: f.context })).resolves.toMatchObject({ status: 'succeeded' });
    const [attempt] = await db.forGym(f.gymId, tx => tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, f.invoice.id)));
    const adopted = await actions(f, 'billing.customer.adopted');
    expect(adopted).toHaveLength(1);
    expect(adopted[0]).toMatchObject({ actorKind: 'user', actorUserId: f.user.id, targetType: 'household', targetId: f.home.id,
      after: { customerId: 'cus_fixture', invoiceId: f.invoice.id, attemptId: attempt!.id, source: 'charge' } });
    // Charging another invoice of the same household writes no second adoption audit.
    const secondInvoice = await f.create();
    await expect(runner.charge(f.gymId, secondInvoice.id, { mode: 'staff', context: f.context })).resolves.toMatchObject({ status: 'succeeded' });
    expect(await actions(f, 'billing.customer.adopted')).toHaveLength(1);

    // If the adoption audit fails twice, no PaymentIntent is created and the attempt is abandoned.
    const fFail = await fixture(), failProvider = new FakePayments(fFail.gymId, fFail.clock);
    failProvider.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid', gymId: null });
    failProvider.recordPaymentMethod({ id: 'pm_4242', customerId: 'cus_fixture', brand: 'visa', last4: '4242', expiresMonth: 12, expiresYear: 2035 });
    let failNext = 0;
    const errors: Error[] = [];
    const wrappedScope: typeof db.forGym = (gymId, fn) => {
      if (failNext > 0) {
        failNext--;
        const error = new Error(`charge adoption audit failed (${failNext} left)`);
        errors.push(error);
        return Promise.reject(error);
      }
      return db.forGym(gymId, fn);
    };
    const realAdopt = failProvider.adoptCustomer.bind(failProvider);
    vi.spyOn(failProvider, 'adoptCustomer').mockImplementationOnce(async id => {
      const result = await realAdopt(id);
      failNext = 2;
      return result;
    });
    const createCharge = vi.spyOn(failProvider, 'createCharge');
    const failRunner = createChargeRunner({ ...fFail.options, scope: wrappedScope, payments: async () => failProvider });
    const rejection = await failRunner.charge(fFail.gymId, fFail.invoice.id, { mode: 'staff', context: fFail.context }).catch(error => error);
    expect(errors).toHaveLength(2);
    expect(rejection).toBe(errors[1]);
    expect(createCharge).not.toHaveBeenCalled();
    const [abandoned] = await db.forGym(fFail.gymId, tx => tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, fFail.invoice.id)));
    expect(abandoned).toMatchObject({ status: 'failed', declineCode: 'create_abandoned', paymentIntentId: null });
    expect(await actions(fFail, 'billing.customer.adopted')).toHaveLength(0);
  });
  it('retries a failed card-import adoption audit once, and fails without queueing when it fails twice', async () => {
    const setup = async (failures: number) => {
      const f = await fixture(), provider = new FakePayments(f.gymId, f.clock);
      provider.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid', gymId: null });
      let failNext = 0;
      const errors: Error[] = [];
      const wrappedScope: typeof db.forGym = (gymId, fn) => {
        if (failNext > 0) {
          failNext--;
          const error = new Error(`import adoption audit failed (${failNext} left)`);
          errors.push(error);
          return Promise.reject(error);
        }
        return db.forGym(gymId, fn);
      };
      const realAdopt = provider.adoptCustomer.bind(provider);
      vi.spyOn(provider, 'adoptCustomer').mockImplementationOnce(async id => {
        const result = await realAdopt(id);
        failNext = failures;
        return result;
      });
      const service = createPaymentService({ ...f.options, scope: wrappedScope, paymentsFor: async () => provider });
      return { f, provider, service, errors };
    };

    const once = await setup(1);
    await expect(once.service.importCustomerCards(once.f.context, once.f.home.id)).resolves.toEqual({ queued: true });
    expect(once.errors).toHaveLength(1);
    expect(once.f.jobs.jobs).toHaveLength(1);
    expect(await actions(once.f, 'billing.customer.adopted')).toHaveLength(1);

    const twice = await setup(2);
    const rejection = await twice.service.importCustomerCards(twice.f.context, twice.f.home.id).catch(error => error);
    expect(twice.errors).toHaveLength(2);
    expect(rejection).toBe(twice.errors[1]);
    expect(twice.f.jobs.jobs).toHaveLength(0);
    expect(await twice.provider.adoptCustomer('cus_fixture')).toMatchObject({ adopted: false });
    expect(await actions(twice.f, 'billing.customer.adopted')).toHaveLength(0);
  });
  it('rethrows a 409 idempotency_key_in_use from adoptCustomer and adopts cleanly across concurrent Stripe imports', async () => {
    const fConflict = await fixture(), conflictProvider = new FakePayments(fConflict.gymId, fConflict.clock);
    conflictProvider.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid', gymId: null });
    const inUse = Object.assign(new Error('in use'), { statusCode: 409, code: 'idempotency_key_in_use' });
    vi.spyOn(conflictProvider, 'adoptCustomer').mockRejectedValueOnce(inUse);
    const conflictService = createPaymentService({ ...fConflict.options, paymentsFor: async () => conflictProvider });
    await expect(conflictService.importCustomerCards(fConflict.context, fConflict.home.id)).rejects.toBe(inUse);
    expect(fConflict.jobs.jobs).toHaveLength(0);
    expect(await actions(fConflict, 'billing.customer.adopted')).toHaveLength(0);

    const f = await fixture();
    const { stripe, provider } = stripeCustomer(f, {});
    const send = stripe.request.bind(stripe);
    let posts = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(stripe, 'request').mockImplementation(async input => {
      if (input.method === 'POST' && input.path === '/v1/customers/cus_fixture') {
        if (++posts === 2) release();
        await gate;
      }
      return send(input);
    });
    const service = createPaymentService({ ...f.options, paymentsFor: async () => provider });
    await expect(Promise.all([
      service.importCustomerCards(f.context, f.home.id),
      service.importCustomerCards(f.context, f.home.id),
    ])).resolves.toEqual([{ queued: true }, { queued: true }]);
    expect(posts).toBe(2);
    const adoptPosts = stripe.requests.filter(request => request.method === 'POST' && request.path === '/v1/customers/cus_fixture');
    expect(adoptPosts).toHaveLength(2);
    expect(adoptPosts.every(request => request.idempotencyKey === undefined)).toBe(true);
    expect(await actions(f, 'billing.customer.adopted')).toHaveLength(1);
  });
  it('keeps the adoption audit when the household customer is unlinked before enqueue', async () => {
    const f = await fixture(), provider = new FakePayments(f.gymId, f.clock);
    provider.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid', gymId: null });
    const realAdopt = provider.adoptCustomer.bind(provider);
    vi.spyOn(provider, 'adoptCustomer').mockImplementationOnce(async id => {
      const result = await realAdopt(id);
      await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: null }).where(eq(households.id, f.home.id)));
      return result;
    });
    const service = createPaymentService({ ...f.options, paymentsFor: async () => provider });
    await expect(service.importCustomerCards(f.context, f.home.id))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['card_import_changed'] } });
    expect(f.jobs.jobs).toHaveLength(0);
    const adopted = await actions(f, 'billing.customer.adopted');
    expect(adopted).toHaveLength(1);
    expect(adopted[0]).toMatchObject({ targetType: 'household', targetId: f.home.id,
      after: { customerId: 'cus_fixture', source: 'card_import' } });
  });
  it('publishes the updated importCustomerCards description in the OpenAPI document', async () => {
    const f = await fixture();
    const response = await app(f, staff(f, 'owner')).request('/api/openapi.json');
    expect(response.status).toBe(200);
    const document = await response.json() as { paths: Record<string, { post?: { description?: string } }> };
    expect(document.paths['/api/billing/households/{householdId}/payment-methods/import']?.post?.description).toBe(
      'Queues a chunked import of cards attached to this household\'s Stripe customer, tagging an untagged one for the gym first. Fills missing details of the household\'s cards and keeps an existing default and revoked cards.');
  });
  it('fills the details of a card saved by ID only, keeping its row and default, once', async () => {
    const f = await fixture(); await empty(f);
    const saved = await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_csv', type: 'card',
      brand: null, last4: null, expiryMonth: null, expiryYear: null, isDefault: true });
    attached(f, 'pm_csv');
    await f.service.importCustomerCards(f.context, f.home.id); await f.jobs.runNext();
    expect(await rows(f)).toMatchObject([{ id: saved.id, processorId: 'pm_csv', brand: 'visa', last4: '4242',
      expiryMonth: 12, expiryYear: 2035, isDefault: true, revokedAt: null }]);
    const filled = await actions(f, 'billing.card.import_details_filled');
    expect(filled).toMatchObject([{ targetType: 'payment_method', targetId: saved.id, after: { householdId: f.home.id } }]);
    expect(await actions(f, 'billing.card.imported')).toHaveLength(0);
    await f.service.importCustomerCards(f.context, f.home.id); await f.jobs.runNext();
    expect(await actions(f, 'billing.card.import_details_filled')).toHaveLength(1);
    expect(await actions(f, 'billing.card.imported')).toHaveLength(0);
  });
  it('leaves a revoked card without details and a card with details as they are', async () => {
    const f = await fixture(); await empty(f);
    await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_revoked', type: 'card',
      brand: null, last4: null, expiryMonth: null, expiryYear: null, revokedAt: f.clock.now() });
    await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_known', type: 'card',
      brand: 'mastercard', last4: '1111', expiryMonth: 1, expiryYear: 2030, isDefault: true });
    attached(f, 'pm_revoked'); attached(f, 'pm_known');
    const before = await rows(f);
    await f.service.importCustomerCards(f.context, f.home.id); await f.jobs.runNext();
    expect(await rows(f)).toEqual(expect.arrayContaining(before));
    expect(await rows(f)).toHaveLength(2);
    expect(await actions(f, 'billing.card.import_details_filled')).toHaveLength(0);
  });
  it.each(['gym', 'household'] as const)('skips and audits a card tagged for another %s and imports the rest over two pages', async tag => {
    const f = await fixture(); await empty(f);
    const { card, provider } = stripeCustomer(f, { gym_id: f.gymId, household_id: f.home.id });
    card('pm_foreign_tag', tag === 'gym' ? { gym_id: uuidv7() } : { household_id: uuidv7() });
    for (let i = 0; i < 101; i++) card('pm_tagged_' + i);
    vi.spyOn(f.provider, 'listCustomerCards').mockImplementation(provider.listCustomerCards.bind(provider));
    await f.service.importCustomerCards(f.context, f.home.id);
    const { requestId } = f.jobs.jobs[0]!.payload as { requestId: string };
    await f.jobs.runNext(); await f.jobs.runNext();
    expect(f.jobs.jobs.every(job => job.status === 'completed' && job.attempt === 1)).toBe(true);
    const cards = await rows(f);
    expect(cards).toHaveLength(101); expect(cards.some(row => row.processorId === 'pm_foreign_tag')).toBe(false);
    expect(cards.filter(row => row.isDefault)).toHaveLength(1);
    expect((await actions(f, 'billing.card.import_skipped')).map(row => row.after))
      .toEqual([{ requestId, processorId: 'pm_foreign_tag', reason: 'tagged_elsewhere' }]);
    expect(await actions(f, 'billing.card.import_finished')).toMatchObject([{ after: { outcome: 'finished', skippedCards: 1 } }]);
    expect(await actions(f, 'billing.card.imported')).toHaveLength(101);
  });
  it('continues a card-only listing after a skipped card that ends its page', async () => {
    const f = await fixture('GBP'); await empty(f);
    for (let i = 0; i < 99; i++) attached(f, 'pm_newer_' + i, new Date('2026-10-20T00:00:00Z'));
    f.provider.recordPaymentMethod({ id: 'pm_foreign_tag', customerId: 'cus_fixture', createdAt: new Date('2026-10-10T00:00:00Z'),
      brand: 'visa', last4: '4242', expiresMonth: 12, expiresYear: 2035, gymId: uuidv7() });
    attached(f, 'pm_older_0', new Date('2026-10-01T00:00:00Z')); attached(f, 'pm_older_1', new Date('2026-10-01T00:00:00Z'));
    const list = vi.spyOn(f.provider, 'listCustomerCards');
    await f.service.importCustomerCards(f.context, f.home.id);
    list.mockClear();
    await f.jobs.runNext();
    await expect(list.mock.results[0]!.value).resolves.toMatchObject({ nextCursor: 'pm_foreign_tag',
      skippedForeign: [{ id: 'pm_foreign_tag', type: 'card' }] });
    expect(await rows(f)).toHaveLength(99);
    await f.jobs.runNext();
    expect(list).toHaveBeenLastCalledWith('cus_fixture', expect.objectContaining({ cursor: 'pm_foreign_tag' }));
    expect(f.jobs.jobs.every(job => job.status === 'completed' && job.attempt === 1)).toBe(true);
    expect(await rows(f)).toHaveLength(101);
    expect(await actions(f, 'billing.card.import_finished')).toMatchObject([{ after: { outcome: 'finished', skippedCards: 1 } }]);
  });
  it('skips and audits another household card, finishes later pages and chooses a default', async () => {
    const f = await fixture(); await empty(f);
    const other = await factory('households', f.gymId);
    const foreign = await factory('paymentMethods', f.gymId, { householdId: other.id, processorId: 'pm_mislinked' });
    attached(f, 'pm_mislinked', new Date('2026-10-26T00:00:00Z'));
    for (let i = 0; i < 102; i++) attached(f, 'pm_safe_' + i);
    await f.service.importCustomerCards(f.context, f.home.id);
    await f.jobs.runNext(); await f.jobs.runNext();
    expect(f.jobs.jobs.every(job => job.status === 'completed' && job.attempt === 1)).toBe(true);
    const cards = await rows(f);
    expect(cards).toHaveLength(103); expect(cards.find(card => card.id === foreign.id)).toEqual(foreign);
    expect(cards.filter(card => card.householdId === f.home.id && card.isDefault)).toHaveLength(1);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents));
    expect(audits).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'billing.card.import_skipped', targetId: f.home.id, after: expect.objectContaining({ processorId: 'pm_mislinked' }) }),
      expect.objectContaining({ action: 'billing.card.import_finished', after: expect.objectContaining({ outcome: 'finished', skippedCards: 1 }) }),
    ]));
  });
  it.each(['gym', 'household'] as const)('settles a queued %s ownership refusal as stale with its request ID, without retries', async changedMetadata => {
    const f = await fixture(); await empty(f);
    await f.service.importCustomerCards(f.context, f.home.id);
    const changed = new FakePayments(f.gymId, f.clock);
    changed.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid',
      ...(changedMetadata === 'gym' ? { gymId: uuidv7() } : { householdId: uuidv7() }) });
    const registration = createCustomerCardImportJobs({ ...f.options, paymentsFor: async () => changed })[0]!;
    const job = f.jobs.jobs[0]!;
    await registration.handler(job.payload, { gymId: f.gymId, timezone: 'UTC', jobId: job.id, attempt: 1, clock: f.clock });
    expect(await rows(f)).toHaveLength(0); expect(f.jobs.jobs).toHaveLength(1);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.import_finished')));
    expect(audits).toMatchObject([{ after: { requestId: (job.payload as { requestId: string }).requestId, outcome: 'stale', reason: 'ownership_refused' } }]);
  });
  it('restarts after a detached continuation card, deduplicates earlier cards and finishes with a default', async () => {
    const f = await fixture(); await empty(f);
    for (let i = 0; i < 102; i++) attached(f, 'pm_cursor_' + i);
    await f.service.importCustomerCards(f.context, f.home.id); await f.jobs.runNext();
    const next = f.jobs.jobs.find(job => job.status === 'queued')!;
    await f.provider.detachPaymentMethod((next.payload as { cursor: string }).cursor);
    await f.jobs.runNext(); await f.jobs.runNext(); await f.jobs.runNext();
    expect(f.jobs.jobs.every(job => job.status === 'completed' && job.attempt === 1)).toBe(true);
    expect(await rows(f)).toHaveLength(102);
    expect((await rows(f)).filter(card => card.isDefault)).toHaveLength(1);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents));
    expect(audits.filter(row => row.action === 'billing.card.imported')).toHaveLength(102);
    expect(audits.filter(row => row.action === 'billing.card.import_restarted')).toHaveLength(1);
    expect(audits).toContainEqual(expect.objectContaining({ action: 'billing.card.import_finished', after: expect.objectContaining({ outcome: 'finished', restarts: 1 }) }));
  });
  it('counts a skipped card once when a cursor restart lists its page again', async () => {
    const f = await fixture(); await empty(f);
    const other = await factory('households', f.gymId);
    await factory('paymentMethods', f.gymId, { householdId: other.id, processorId: 'pm_restart_foreign' });
    attached(f, 'pm_restart_foreign', new Date(f.clock.now().getTime() + 86_400_000));
    for (let i = 0; i < 101; i++) attached(f, 'pm_restart_' + i);
    await f.service.importCustomerCards(f.context, f.home.id); await f.jobs.runNext();
    const next = f.jobs.jobs.find(job => job.status === 'queued')!;
    await f.provider.detachPaymentMethod((next.payload as { cursor: string }).cursor);
    for (let i = 0; i < 10 && await f.jobs.runNext(); i++) { /* bounded drain */ }
    expect(f.jobs.jobs.every(job => job.status === 'completed' && job.attempt === 1)).toBe(true);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.import_finished')));
    expect(audits).toMatchObject([{ after: { outcome: 'finished', skippedCards: 1, restarts: 1 } }]);
  });
  it('restarts the listing when the gym currency changes during provider I/O', async () => {
    const gymId = uuidv7(), clock = new TestClock('2026-10-25T12:00:00Z');
    await factory('gyms', gymId, { currency: 'USD' });
    const home = await factory('households', gymId, { stripeCustomerId: 'cus_fixture' });
    const provider = new FakePayments(gymId, clock), jobs = new FakeJobs(clock);
    provider.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid' });
    attached({ provider, clock }, 'pm_first');
    createServerRegistry({ jobs: createCustomerCardImportJobs({ scope: db.forGym, clock, jobs, paymentsFor: async () => provider }) })
      .registerJobs(jobs, new Set());
    const list = provider.listCustomerCards.bind(provider);
    vi.spyOn(provider, 'listCustomerCards').mockImplementationOnce(async (...args) => {
      const page = await list(...args);
      await db.forGym(gymId, tx => tx.update(gyms).set({ currency: 'CAD' }).where(eq(gyms.id, gymId)));
      return page;
    });
    await jobs.enqueue(customerCardImportJob, { householdId: home.id, customerId: 'cus_fixture', requestId: uuidv7(), switched: null },
      { gymId, timezone: 'UTC' });
    await jobs.runNext();
    expect(await rows({ gymId })).toEqual([]);
    expect(jobs.jobs).toMatchObject([{ status: 'completed' }, { status: 'queued', payload: { restarts: 1 } }]);
    const audits = await db.forGym(gymId, tx => tx.select().from(auditEvents));
    expect(audits.filter(row => row.action === 'billing.card.import_restarted')).toMatchObject([
      { after: { outcome: 'restarted', reason: 'listing_changed', importedCards: 0, importedBankAccounts: 0 } },
    ]);
    expect(audits.some(row => row.action === 'billing.card.import_finished')).toBe(false);
    await jobs.runNext();
    expect(await rows({ gymId })).toMatchObject([{ processorId: 'pm_first', isDefault: true }]);
  });
  it.each(['before', 'during'] as const)('reports earlier page counts when the customer changes %s the next listing', async timing => {
    const f = await fixture('CAD'); await empty(f);
    attached(f, 'pm_first');
    await f.service.importCustomerCards(f.context, f.home.id);
    const list = f.provider.listCustomerCards.bind(f.provider);
    const listing = vi.spyOn(f.provider, 'listCustomerCards').mockImplementationOnce(async (...args) => {
      const page = await list(...args);
      return { cards: [...page.cards, { id: 'pm_denied', customerId: 'cus_fixture', type: 'acss_debit',
        createdAt: f.clock.now(), last4: '1234', mandateReadDenied: true }], nextCursor: 'pm_first' };
    });
    await f.jobs.runNext();
    expect(await rows(f)).toMatchObject([{ processorId: 'pm_first', isDefault: false }]);
    expect(f.jobs.jobs).toHaveLength(2);

    const replaceCustomer = () => db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_replaced' })
      .where(eq(households.id, f.home.id)));
    if (timing === 'before') await replaceCustomer();
    else listing.mockImplementationOnce(async (...args) => {
      const page = await list(...args);
      await replaceCustomer();
      return page;
    });
    await f.jobs.runNext();
    expect(f.jobs.jobs).toMatchObject([{ status: 'completed' }, { status: 'completed' }]);
    expect(await rows(f)).toMatchObject([{ processorId: 'pm_first', isDefault: false }]);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.import_finished')));
    expect(audits).toMatchObject([{ after: { outcome: 'stale', reason: 'customer_or_configuration_changed',
      importedCards: 1, importedBankAccounts: 0, skippedBankAccounts: 1, skippedMandatePermissions: 1 } }]);
  });
  it('reports a listing change at the restart limit and promotes a default', async () => {
    const f = await fixture(); await empty(f);
    await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_partial', isDefault: false });
    const list = vi.spyOn(f.provider, 'listCustomerCards');
    await f.jobs.enqueue(customerCardImportJob, { householdId: f.home.id, customerId: 'cus_fixture', requestId: uuidv7(),
      switched: null, currency: 'CAD', restarts: customerCardRestartLimit, importedCards: 1 }, { gymId: f.gymId, timezone: 'UTC' });
    await f.jobs.runNext();
    expect(list).not.toHaveBeenCalled();
    expect(f.jobs.jobs).toMatchObject([{ status: 'completed' }]);
    expect(await rows(f)).toMatchObject([{ processorId: 'pm_partial', isDefault: true }]);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.import_finished')));
    expect(audits).toMatchObject([{ after: { outcome: 'refused', reason: 'listing_changed_restart_limit',
      restarts: customerCardRestartLimit, importedCards: 1, importedBankAccounts: 0 } }]);
  });
  it('bounds cursor restarts and settles partial cards with a default and a refused outcome', async () => {
    const f = await fixture(); await empty(f);
    for (let i = 0; i < 101; i++) attached(f, 'pm_limit_' + i);
    await f.service.importCustomerCards(f.context, f.home.id);
    const list = f.provider.listCustomerCards.bind(f.provider);
    vi.spyOn(f.provider, 'listCustomerCards').mockImplementation((customerId, options) => {
      if (options?.cursor) return Promise.reject(new CardCursorRefused());
      return list(customerId, options);
    });
    for (let i = 0; i < 10 && await f.jobs.runNext(); i++) { /* bounded drain */ }
    expect(f.jobs.jobs).toHaveLength(8);
    expect(f.jobs.jobs.every(job => job.status === 'completed' && job.attempt === 1)).toBe(true);
    expect(await rows(f)).toHaveLength(100); expect((await rows(f)).filter(card => card.isDefault)).toHaveLength(1);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.import_finished')));
    expect(audits).toMatchObject([{ after: { outcome: 'refused', reason: 'cursor_restart_limit', restarts: 3 } }]);
  });
  it('keeps transient provider failures retryable instead of restarting', async () => {
    const f = await fixture(); await f.service.importCustomerCards(f.context, f.home.id);
    vi.spyOn(f.provider, 'listCustomerCards').mockRejectedValueOnce(new Error('Provider unavailable'));
    await f.jobs.runNext();
    expect(f.jobs.jobs).toMatchObject([{ status: 'queued', attempt: 1 }]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.import_finished')))).toHaveLength(0);
  });
  it.each(['import', 'removal'] as const)('%s uses processor date before local date and prefers unexpired cards in the gym month', async caller => {
    const f = await fixture(); f.clock.set('2026-11-01T00:30:00Z');
    await db.forGym(f.gymId, tx => tx.update(gyms).set({ timezone: 'America/Los_Angeles' }));
    const valid = await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_valid', expiryMonth: 10, expiryYear: 2026,
      processorCreatedAt: new Date('2026-10-20T00:00:00Z'), createdAt: new Date('2026-10-21T00:00:00Z') });
    await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_valid_older', expiryMonth: 12, expiryYear: 2035,
      processorCreatedAt: new Date('2026-10-19T00:00:00Z'), createdAt: new Date('2026-10-25T00:00:00Z') });
    await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_expired', expiryMonth: 9, expiryYear: 2026,
      processorCreatedAt: new Date('2026-10-24T00:00:00Z'), createdAt: new Date('2026-10-26T00:00:00Z') });
    if (caller === 'removal') await f.service.revokeCard(f.context, f.home.id, f.card.id);
    else {
      await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ revokedAt: f.clock.now(), isDefault: false }).where(eq(paymentMethods.id, f.card.id)));
      await f.service.importCustomerCards(f.context, f.home.id); await f.jobs.runNext();
    }
    expect((await rows(f)).filter(card => card.isDefault).map(card => card.id)).toEqual([valid.id]);
  });
  it.each(['import', 'removal'] as const)('%s falls back to the newest card when every card is expired', async caller => {
    const f = await fixture();
    await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_older_expired', expiryMonth: 1, expiryYear: 2020,
      processorCreatedAt: new Date('2026-10-01T00:00:00Z'), createdAt: new Date('2026-10-24T00:00:00Z') });
    const newest = await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_newest_expired', expiryMonth: 1, expiryYear: 2020,
      processorCreatedAt: new Date('2026-10-20T00:00:00Z'), createdAt: new Date('2026-10-21T00:00:00Z') });
    if (caller === 'removal') await f.service.revokeCard(f.context, f.home.id, f.card.id);
    else {
      await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ revokedAt: f.clock.now(), isDefault: false }).where(eq(paymentMethods.id, f.card.id)));
      await f.service.importCustomerCards(f.context, f.home.id); await f.jobs.runNext();
    }
    expect((await rows(f)).filter(card => card.isDefault).map(card => card.id)).toEqual([newest.id]);
  });
  it.each(['import', 'removal'] as const)('%s uses local time for an unknown processor date and local time to break processor-date ties', async caller => {
    const f = await fixture();
    await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_known_old',
      processorCreatedAt: new Date('2026-10-01T00:00:00Z'), createdAt: new Date('2026-10-25T00:00:00Z') });
    const local = await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_unknown',
      expiryMonth: null, expiryYear: null,
      createdAt: new Date('2026-10-24T00:00:00Z') });
    await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_same_processor_time',
      processorCreatedAt: local.createdAt, createdAt: new Date('2026-10-23T00:00:00Z') });
    if (caller === 'removal') await f.service.revokeCard(f.context, f.home.id, f.card.id);
    else {
      await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ revokedAt: f.clock.now(), isDefault: false }).where(eq(paymentMethods.id, f.card.id)));
      await f.service.importCustomerCards(f.context, f.home.id); await f.jobs.runNext();
    }
    expect((await rows(f)).filter(card => card.isDefault).map(card => card.id)).toEqual([local.id]);
  });
  it.each([0, 1])('promotes the higher ID when processor and local times tie to the millisecond (offset %i μs)', async offset => {
    const f = await fixture(), timestamp = f.clock.now();
    const higherId = uuidv7(timestamp.getTime() + 1), lowerId = uuidv7(timestamp.getTime());
    await factory('paymentMethods', f.gymId, { id: higherId,
      householdId: f.home.id, processorId: 'pm_higher_id', processorCreatedAt: timestamp, createdAt: timestamp });
    await factory('paymentMethods', f.gymId, { id: lowerId,
      householdId: f.home.id, processorId: 'pm_lower_id', processorCreatedAt: timestamp, createdAt: timestamp });
    if (offset) await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({
      processorCreatedAt: sql`${paymentMethods.processorCreatedAt} + ${offset}::int * interval '1 microsecond'`,
      createdAt: sql`${paymentMethods.createdAt} + ${offset}::int * interval '1 microsecond'`,
    }).where(eq(paymentMethods.id, lowerId)));

    await f.service.revokeCard(f.context, f.home.id, f.card.id);

    expect((await rows(f)).filter(card => card.isDefault).map(card => card.id)).toEqual([higherId]);
  });
  it('leaves no imported rows when a customer changes during provider I/O', async () => {
    const f = await fixture(); attached(f, 'pm_stale');
    await f.service.importCustomerCards(f.context, f.home.id);
    const original = f.provider.listCustomerCards.bind(f.provider);
    vi.spyOn(f.provider, 'listCustomerCards').mockImplementationOnce(async (...args) => {
      const page = await original(...args);
      await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_replaced' }));
      return page;
    });
    await f.jobs.runNext(); expect(await rows(f)).toHaveLength(1);
  });
  it('discards a queued import after test-mode data is cleared', async () => {
    const f = await fixture(); attached(f, 'pm_stale');
    await f.service.importCustomerCards(f.context, f.home.id);
    await stripeAudit(f.gymId, { action: stripeTestClearedAction, targetType: 'gym', targetId: f.gymId });
    const list = vi.spyOn(f.provider, 'listCustomerCards');
    await f.jobs.runNext(); expect(list).not.toHaveBeenCalled(); expect(await rows(f)).toHaveLength(1);
  });

  describe('on a gym whose Payments save changed the Stripe mode without a clear', () => {
    const modeChange = (f: Fixture) => stripeAudit(f.gymId, { action: 'integrations.stripe_saved', targetType: 'gym',
      targetId: f.gymId, before: { mode: 'test', endpointId: null }, after: { mode: 'live', endpointId: null } });
    const finished = async (f: Fixture) => (await db.forGym(f.gymId, tx => tx.select().from(auditEvents)
      .where(eq(auditEvents.action, 'billing.card.import_finished')).orderBy(auditEvents.createdAt, auditEvents.id)))
      .map(row => (row.after as { outcome: string }).outcome);
    /** A request as an earlier release queued it: `switched` is the clear audit's ID (none here) and there is no marker. */
    const oldRequest = (f: Fixture, requestId = uuidv7()) => f.jobs.enqueue(customerCardImportJob,
      { householdId: f.home.id, customerId: 'cus_fixture', requestId, switched: null }, { gymId: f.gymId, timezone: 'UTC' });
    it('finishes an old-shape request and its continuation when nothing changed since the request', async () => {
      const f = await fixture(); await empty(f);
      for (let i = 0; i < 101; i++) attached(f, 'pm_old_shape_' + i);
      await modeChange(f);
      await oldRequest(f);
      const list = vi.spyOn(f.provider, 'listCustomerCards');
      await f.jobs.runNext();
      await f.jobs.runNext();
      expect(list).toHaveBeenCalled();
      expect(await rows(f)).toHaveLength(101);
      expect(await finished(f)).toEqual(['finished']);
    });
    it('finishes an old-shape continuation queued before the upgrade', async () => {
      const f = await fixture(); await empty(f);
      attached(f, 'pm_after_cursor', new Date('2026-10-01T00:00:00Z'));
      attached(f, 'pm_cursor', new Date('2026-10-30T00:00:00Z'));
      await modeChange(f);
      await f.jobs.enqueue(customerCardImportJob, { householdId: f.home.id, customerId: 'cus_fixture', requestId: uuidv7(),
        switched: null, cursor: 'pm_cursor', currency: 'USD', importedCards: 1 }, { gymId: f.gymId, timezone: 'UTC' });
      await f.jobs.runNext();
      expect((await rows(f)).map(method => method.processorId)).toEqual(['pm_after_cursor']);
      expect(await finished(f)).toEqual(['finished']);
    });
    it('ends an old-shape request stale after a switch made after the request', async () => {
      const f = await fixture(); attached(f, 'pm_stale');
      await modeChange(f);
      await oldRequest(f);
      await stripeAudit(f.gymId, { action: stripeTestClearedAction, targetType: 'gym', targetId: f.gymId });
      const list = vi.spyOn(f.provider, 'listCustomerCards');
      await f.jobs.runNext();
      expect(list).not.toHaveBeenCalled();
      expect(await rows(f)).toHaveLength(1);
      expect(await finished(f)).toEqual(['stale']);
    });
    it('finishes a new request, and ends one stale after a later mode change with no clear', async () => {
      const f = await fixture(); await empty(f); attached(f, 'pm_new_shape');
      await modeChange(f);
      await f.service.importCustomerCards(f.context, f.home.id);
      await f.jobs.runNext();
      expect((await rows(f)).map(method => method.processorId)).toEqual(['pm_new_shape']);
      await f.service.importCustomerCards(f.context, f.home.id);
      await modeChange(f);
      const list = vi.spyOn(f.provider, 'listCustomerCards');
      await f.jobs.runNext();
      expect(list).not.toHaveBeenCalled();
      expect(await finished(f)).toEqual(['finished', 'stale']);
    });
  });
});
const contracts = { ...billingContracts, releaseInvoiceHold: releaseInvoiceHoldContract };
const operations = ['listInvoices', 'getInvoice', 'createOneOffInvoice', 'chargeInvoice', 'recordManualPayment', 'listPayments',
  'listRefunds', 'createRefund', 'listPaymentMethods', 'importCustomerCards', 'setDefaultPaymentMethod', 'revokePaymentMethod', 'resendReceipt', 'releaseInvoiceHold', 'voidInvoice'] as const satisfies readonly (BillingEndpoint | 'releaseInvoiceHold')[];
type Operation = typeof operations[number];
function request(server: ReturnType<typeof app>, operation: Operation, f: Fixture, oneOff?: unknown) {
  const contract = contracts[operation];
  const path = contract.path.replace('{invoiceId}', operation === 'resendReceipt' ? f.paid.id : f.invoice.id)
    .replace('{householdId}', f.home.id).replace('{paymentMethodId}', f.card.id).replace('{paymentId}', f.payment.id);
  const body = operation === 'createOneOffInvoice' && oneOff ? oneOff : operation === 'createOneOffInvoice' ? { source: 'custom', householdId: f.home.id, dueOn: '2026-10-25', description: 'Drop-in', amountCents: 2500, currency: 'USD' }
    : operation === 'recordManualPayment' ? { amountCents: 2500, currency: 'USD', method: 'cash', paidAt: f.clock.now().toISOString() }
      : operation === 'createRefund' ? { amountCents: 2500, currency: 'USD', reason: null }
        : operation === 'voidInvoice' ? { reason: 'Issued in error' } : {};
  return server.request(origin + path, { method: contract.method.toUpperCase(),
    ...(contract.method === 'get' ? {} : { headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) }) });
}

describe('payment route permissions and tenant isolation', () => {
  it('lists existing cards with their method type and a null bank name', async () => {
    const f = await fixture();
    const response = await request(app(f, staff(f, 'owner')), 'listPaymentMethods', f);
    expect(response.status).toBe(200);
    const { data } = contracts.listPaymentMethods.response.parse(await response.json());
    expect(data).toMatchObject([{ id: f.card.id, type: 'card', bankName: null }]);
  });
  it('filters only open disputes before pagination and counting, preserving gym isolation', async () => {
    const f = await fixture(), other = await fixture();
    let number = 1000;
    const issue = (disputeId: string | null, disputeStatus: string | null) => factory('invoices', f.gymId, {
      householdId: f.home.id, status: 'paid', number: number++, dueOn: '2020-01-01', disputeId, disputeStatus,
    });
    const open = [await issue('dp_open', 'needs_response'), await issue('dp_unknown', null)];
    for (const status of ['won', 'lost', 'closed', 'warning_closed']) await issue('dp_' + status, status);
    await issue(null, null);
    await db.forGym(other.gymId, tx => tx.update(invoices).set({ disputeId: 'dp_foreign', disputeStatus: 'needs_response' }).where(eq(invoices.id, other.paid.id)));
    const page = await f.service.listInvoices(f.gymId, { dispute: 'open', limit: 1, offset: 0 });
    expect(page.pagination.total).toBe(2); expect(page.data).toHaveLength(1);
    const response = await app(f, staff(f, 'front_desk')).request(origin + '/api/billing/invoices?dispute=open');
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.data.map((row: { id: string }) => row.id).sort()).toEqual(open.map(row => row.id).sort());
    expect(data.pagination.total).toBe(2);
    expect((await app(f, staff(f, 'coach')).request(origin + '/api/billing/invoices?dispute=open')).status).toBe(403);
    expect((await app(f, staff(f, 'owner')).request(origin + '/api/billing/invoices?dispute=false')).status).toBe(400);
  });
  it('filters invoices owed back in cash through the route', async () => {
    const f = await fixture();
    const response = await app(f, staff(f, 'front_desk')).request(origin + '/api/billing/invoices?refundOwed=cash');
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.data).toEqual([]);
    expect(data.pagination.total).toBe(0);
    expect((await app(f, staff(f, 'coach')).request(origin + '/api/billing/invoices?refundOwed=cash')).status).toBe(403);
    expect((await app(f, staff(f, 'owner')).request(origin + '/api/billing/invoices?refundOwed=true')).status).toBe(400);
  });
  for (const operation of operations) {
    for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const) it(`${operation}: ${role}`, async () => {
      const f = await fixture(), contract = contracts[operation], response = await request(app(f, staff(f, role)), operation, f);
      // The matrix request is a custom-amount one-off, which also needs payments.custom.
      const capability = operation === 'createOneOffInvoice' ? 'payments.custom' : contract.permission.capability;
      expect(response.status, await response.clone().text()).toBe(canStaff([role], capability) ? contract.successStatus : 403);
      const awaitValue = response.ok ? await response.json() : null;
      if (response.ok) expect(() => contract.response.parse(awaitValue)).not.toThrow();
    });
    if (operation === 'createOneOffInvoice') for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const) it(`${operation} from the catalog: ${role}`, async () => {
      const f = await fixture(), charge = await factory('chargeTypes', f.gymId, { amountCents: 1000, name: 'Mat fee', currency: 'USD' });
      const body = { source: 'charge_type', householdId: f.home.id, chargeTypeId: charge.id, dueOn: '2026-10-25' };
      const response = await request(app(f, staff(f, role)), operation, f, body);
      expect(response.status, await response.clone().text()).toBe(canStaff([role], contracts[operation].permission.capability) ? 201 : 403);
    });
    it(`${operation}: denies anonymous, kiosk and signed-link principals`, async () => {
      const f = await fixture();
      const principals: Principal[] = [{ kind: 'anonymous' }, { kind: 'kiosk', gymId: f.gymId, deviceId: uuidv7() },
        { kind: 'member', userId: f.user.id, scope: { gymId: f.gymId, householdId: f.home.id, role: 'payer' } },
        { kind: 'signed_link', gymId: f.gymId, linkId: uuidv7(), householdId: f.home.id, link: { purpose: 'pay_invoice', invoiceId: f.invoice.id } }];
      for (const principal of principals) expect((await request(app(f, principal), operation, f)).status).toBe(principal.kind === 'anonymous' ? 401 : 403);
    });
    it(`${operation}: a different gym cannot reach the resource`, async () => {
      const own = await fixture(), other = await fixture(), server = app(own, staff(own, 'owner'));
      if (operation === 'listInvoices') {
        expect((await server.request(origin + '/api/billing/invoices?householdId=' + other.home.id)).status).toBe(404);
      } else if (operation === 'listPayments') {
        expect((await server.request(origin + '/api/billing/payments?invoiceId=' + other.invoice.id)).status).toBe(404);
      } else if (operation === 'listRefunds') {
        expect((await server.request(origin + '/api/billing/refunds?paymentId=' + other.payment.id)).status).toBe(404);
      } else expect((await request(server, operation, other)).status).toBe(404);
    });
  }
  it('front desk records cash through the real area registrations and cannot refund it', async () => {
    const f = await fixture(), server = app(f, staff(f, 'front_desk'), true);
    const response = await request(server, 'recordManualPayment', f);
    expect(response.status).toBe(201); expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe('paid');
    expect((await request(server, 'createRefund', f)).status).toBe(403);
  });
  it('documents the custom-amount rule on the one-off route', async () => {
    const f = await fixture();
    const document = app(f, staff(f, 'owner')).getOpenAPIDocument({ openapi: '3.0.0', info: { title: 'test', version: '1' } });
    const operation = document.paths['/api/billing/invoices/one-off']?.post as { description?: string } | undefined;
    // The document says what the contract says, and the contract is where the rule is written.
    expect(billingContracts.createOneOffInvoice.description).toContain('payments.custom');
    expect(operation?.description).toBe(billingContracts.createOneOffInvoice.description);
    expect(operation?.description).toContain('payments.record');
    // No other route's description came along.
    const otherOperation = document.paths['/api/billing/invoices/{invoiceId}/charge']?.post as { description?: string } | undefined;
    expect(otherOperation?.description).toBeUndefined();
  });
  it('refuses any custom body from staff without payments.custom with 403, valid or not, and validates it for those with it', async () => {
    const f = await fixture();
    const post = (server: ReturnType<typeof app>, body: unknown, headers: Record<string, string> = {}) => server.request(origin + '/api/billing/invoices/one-off', { method: 'POST',
      headers: { 'content-type': 'application/json', origin, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const bodies = [{ source: 'custom' }, { source: 'custom', householdId: 'not-an-id', amountCents: -5 }, { source: 'custom', householdId: f.home.id, extra: true },
      { source: 'custom', householdId: f.home.id, dueOn: '2026-10-25', description: '', amountCents: 100, currency: 'USD' }];
    const before = (await f.service.listInvoices(f.gymId, { limit: 100, offset: 0 })).pagination.total;
    for (const role of ['front_desk', 'coach'] as const) for (const body of bodies)
      expect((await post(app(f, staff(f, role)), body)).status, `${role} ${JSON.stringify(body)}`).toBe(403);
    expect((await post(app(f, staff(f, 'front_desk')), '\uFEFF' + JSON.stringify(bodies[0]))).status).toBe(403);
    // Owners and admins hold the capability, so the same bodies reach validation.
    for (const role of ['owner', 'admin'] as const) for (const body of bodies)
      expect((await post(app(f, staff(f, role)), body)).status, `${role} ${JSON.stringify(body)}`).toBe(400);
    expect(await f.service.listInvoices(f.gymId, { limit: 100, offset: 0 }).then(page => page.pagination.total)).toBe(before);
    // A body that names no custom amount is not the guard's business: front desk gets the validation answer.
    const desk = app(f, staff(f, 'front_desk'));
    for (const body of [{ source: 'charge_type' }, { source: 'nope' }, {}, [], 'not json']) expect((await post(desk, body)).status, JSON.stringify(body)).toBe(400);
    // The body is still whole for the route after the guard has read it, and a body over the limit is not read by it.
    const f2 = await factory('chargeTypes', f.gymId, { amountCents: 1000, name: 'Mat fee', currency: 'USD' });
    expect((await post(desk, { source: 'charge_type', householdId: f.home.id, chargeTypeId: f2.id, dueOn: '2026-10-25' })).status).toBe(201);
    const oversized = await post(desk, { source: 'custom', note: 'x'.repeat(70_000) });
    expect(oversized.status).toBe(400);
    // Anonymous callers are asked to sign in before the body is looked at.
    expect((await post(app(f, { kind: 'anonymous' }), bodies[0])).status).toBe(401);
  });
  it('answers a malformed one-off body with the shared body reader', async () => {
    const f = await fixture();
    // The custom-charge guard reads this body: front desk has no payments.custom, so it runs before validation.
    const response = await app(f, staff(f, 'front_desk')).request(origin + '/api/billing/invoices/one-off', {
      method: 'POST', headers: { 'content-type': 'application/json', origin }, body: '{"source":',
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'invalid_request', message: 'Request body must be JSON' },
    });
  });
  it('limits front desk to catalog charge types and existing invoices, while owner and admin may bill a custom amount', async () => {
    const f = await fixture(), charge = await factory('chargeTypes', f.gymId, { amountCents: 1000, name: 'Mat fee', currency: 'USD' });
    const post = (server: ReturnType<typeof app>, path: string, body: unknown) => server.request(origin + path, { method: 'POST',
      headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });
    const custom = { source: 'custom', householdId: f.home.id, dueOn: '2026-10-25', description: 'Any amount', amountCents: 2_000_000, currency: 'USD' };
    const catalog = { source: 'charge_type', householdId: f.home.id, chargeTypeId: charge.id, dueOn: '2026-10-25' };
    const count = async () => (await f.service.listInvoices(f.gymId, { limit: 100, offset: 0 })).pagination.total;
    const before = await count(), desk = app(f, staff(f, 'front_desk'));
    const refused = await post(desk, '/api/billing/invoices/one-off', custom);
    expect(refused.status).toBe(403);
    expect(await count()).toBe(before);
    const catalogInvoice = await post(desk, '/api/billing/invoices/one-off', catalog);
    expect(catalogInvoice.status).toBe(201);
    expect((await catalogInvoice.json()).data).toMatchObject({ amountCents: 1000 });
    // Charging an existing invoice stays with front desk.
    expect((await post(desk, `/api/billing/invoices/${f.invoice.id}/charge`, {})).status).toBe(200);
    for (const role of ['owner', 'admin'] as const) {
      const created = await post(app(f, staff(f, role)), '/api/billing/invoices/one-off', custom);
      expect(created.status, role).toBe(201);
      expect((await created.json()).data).toMatchObject({ amountCents: 2_000_000 });
    }
    expect((await post(app(f, staff(f, 'coach')), '/api/billing/invoices/one-off', catalog)).status).toBe(403);
  });
});

describe('one-off collection and payment durability', () => {
  it('returns the issued future-dated zero invoice when settlement fails after commit', async () => {
    const f = await fixture(), settleZero = vi.fn().mockRejectedValue(new Error('connection lost after issuance'));
    const service = createPaymentService({ ...f.options, transitions: { ...f.options.transitions, settleZero } });
    const before = (await service.listInvoices(f.gymId, {})).pagination.total;
    const response = await request(app({ ...f, service }, staff(f, 'owner')), 'createOneOffInvoice', f,
      { source: 'custom', householdId: f.home.id, dueOn: '2027-01-01', description: 'Free entry', amountCents: 0, currency: 'USD' });
    expect(response.status).toBe(201);
    const issued = billingContracts.createOneOffInvoice.response.parse(await response.json()).data;
    expect(issued).toMatchObject({ status: 'open', amountCents: 0, dueOn: '2027-01-01' });
    expect((await service.getInvoice(f.gymId, issued.id)).invoice).toEqual(issued);
    expect((await service.listInvoices(f.gymId, {})).pagination.total).toBe(before + 1);
    expect(settleZero).toHaveBeenCalledTimes(1);
  });
  it('settles a zero-price charge type on issuance without a payment or processor attempt', async () => {
    const f = await fixture(), charge = await factory('chargeTypes', f.gymId, { amountCents: 0, currency: 'USD' });
    const created = await f.service.createOneOff(f.context, { source: 'charge_type', chargeTypeId: charge.id,
      householdId: f.home.id, dueOn: '2026-10-25' });
    expect(created).toMatchObject({ kind: 'one_off', amountCents: 0, status: 'paid', paidAt: f.clock.now().toISOString() });
    const detail = await f.service.getInvoice(f.gymId, created.id);
    expect(detail.invoice.status).toBe('paid');
    expect(detail.payments).toEqual([]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, created.id)))).toEqual([]);
  });
  it.each(['billing_disabled', 'not_payable', 'needs_review', 'pending_attempt', 'no_saved_card', 'already_attempted',
    'outside_retry_window', 'not_auto_collectable', 'not_due', 'checkout_changed', 'reservation_lost', 'action_required', 'collection_changed',
    'below_minimum', 'off_step'] as const)(
    'preserves the runner skip reason: %s', async reason => {
      const f = await fixture(), charge = vi.fn(async (): Promise<ChargeResult> => ({ status: 'skipped', reason }));
      const service = createPaymentService({ ...f.options, runner: { charge } });
      await expect(service.charge(f.context, f.invoice.id)).rejects.toMatchObject({ code: 'conflict', details: { reason: [reason] } });
      expect(charge).toHaveBeenCalledWith(f.gymId, f.invoice.id, { mode: 'staff', context: f.context });
    });
  it('requires the injected runner, refuses zero invoices, and resolves ownership first', async () => {
    const f = await fixture(), service = createPaymentService(f.options);
    await expect(service.charge(f.context, f.invoice.id)).rejects.toMatchObject({ code: 'unavailable', details: { reason: ['runner_unavailable'] } });
    await expect(service.charge(f.context, uuidv7())).rejects.toMatchObject({ code: 'not_found' });
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ amountCents: 0 }).where(eq(invoices.id, f.invoice.id)));
    await expect(f.service.charge(f.context, f.invoice.id)).rejects.toMatchObject({ details: { reason: ['zero_invoice'] } });
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe('open');
  });
  it.each(['owner', 'admin'] as const)('lets %s release a hold once without charging', async role => {
    const f = await fixture(), server = app(f, staff(f, role)), charge = vi.spyOn(f.provider, 'createCharge');
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ needsReview: true }).where(eq(invoices.id, f.invoice.id)));
    await expect(f.service.charge(f.context, f.invoice.id)).rejects.toMatchObject({ details: { reason: ['needs_review'] } });
    for (let n = 0; n < 2; n++) expect((await request(server, 'releaseInvoiceHold', f)).status).toBe(200);
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.needsReview).toBe(false);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.invoice.review_released')));
    expect(audits).toHaveLength(1); expect(audits[0]?.actorUserId).toBe(f.user.id); expect(charge).not.toHaveBeenCalled();
  });
  it('lets front desk record cash on a held invoice and audits the payment as confirmation', async () => {
    const f = await fixture();
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ needsReview: true }).where(eq(invoices.id, f.invoice.id)));
    expect((await request(app(f, staff(f, 'front_desk')), 'recordManualPayment', f)).status).toBe(201);
    const detail = await f.service.getInvoice(f.gymId, f.invoice.id);
    expect(detail.invoice).toMatchObject({ status: 'paid', needsReview: false });
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.invoice.review_cleared_by_payment')));
    expect(audits).toHaveLength(1); expect(audits[0]?.after).toMatchObject({ needsReview: false, paymentId: detail.payments[0]!.id });
  });
  it.each(['cancel', 'success'] as const)('resolves an action-needed intent before accepting cash: %s', async outcome => {
    const f = await fixture(); f.provider.respondNextConfirmation('authentication_required');
    await f.service.charge(f.context, f.invoice.id);
    const attempt = (await db.forGym(f.gymId, tx => tx.select().from(paymentAttempts)))[0]!;
    if (outcome === 'success') await f.provider.confirmCharge(attempt.paymentIntentId!, { idempotencyKey: 'payer_authenticated' });
    const cancel = vi.spyOn(f.provider, 'cancelCharge');
    const cash = () => f.service.manualPayment(f.context, f.invoice.id, { amountCents: 2500, currency: 'USD', method: 'cash', paidAt: f.clock.now().toISOString() });
    if (outcome === 'success') await expect(cash()).rejects.toMatchObject({ details: { reason: ['already_paid'] } });
    else await cash();
    expect(cancel).toHaveBeenCalledWith(attempt.paymentIntentId);
    const detail = await f.service.getInvoice(f.gymId, f.invoice.id);
    expect(detail.invoice.status).toBe('paid'); expect(detail.payments).toHaveLength(1);
    expect(detail.payments[0]?.method).toBe(outcome === 'success' ? 'card' : 'cash');
  });
  it.each([false, true])('expires and reconciles Checkout before accepting a check (completed: %s)', async completed => {
    const f = await fixture();
    const session = await f.provider.createCheckout({ mode: 'payment', customerId: 'cus_fixture', amount: 2500, currency: 'usd', invoiceId: f.invoice.id,
      successUrl: origin + '/success', cancelUrl: origin + '/cancel', saveForOffSession: true, idempotencyKey: f.invoice.id + ':checkout' });
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutSessionId: session.id }).where(eq(invoices.id, f.invoice.id)));
    if (completed) f.provider.completeCheckout(session.id);
    const expire = vi.spyOn(f.provider, 'expireCheckout');
    const cash = () => f.service.manualPayment(f.context, f.invoice.id, { amountCents: 2500, currency: 'USD', method: 'check', paidAt: f.clock.now().toISOString() });
    if (completed) await expect(cash()).rejects.toMatchObject({ details: { reason: ['already_paid'] } });
    else await cash();
    expect(expire).toHaveBeenCalledWith(session.id);
    const detail = await f.service.getInvoice(f.gymId, f.invoice.id);
    expect(detail.invoice.status).toBe('paid'); expect(detail.payments).toHaveLength(1);
    expect(detail.payments[0]?.method).toBe(completed ? 'card' : 'check');
    if (!completed) expect((await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, f.invoice.id))))[0]?.checkoutSessionId).toBeNull();
  });
  it('blocks cash after bank Checkout completes, even before the processing webhook', async () => {
    const f = await fixture();
    const session = await f.provider.createCheckout({ mode: 'payment', customerId: 'cus_fixture', amount: 2500, currency: 'usd',
      invoiceId: f.invoice.id, bankDebit: { type: 'us_bank_account' }, saveForOffSession: true,
      successUrl: origin + '/success', cancelUrl: origin + '/cancel', idempotencyKey: f.invoice.id + ':checkout' });
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutSessionId: session.id }).where(eq(invoices.id, f.invoice.id)));
    f.provider.completeCheckout(session.id, { method: 'us_bank_account' });
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe('open');

    await expect(f.service.manualPayment(f.context, f.invoice.id,
      { amountCents: 2500, currency: 'USD', method: 'cash', paidAt: f.clock.now().toISOString() })).rejects.toMatchObject({ code: 'conflict' });
    const detail = await f.service.getInvoice(f.gymId, f.invoice.id);
    expect(detail.invoice.status).toBe('processing');
    expect(detail.payments).toEqual([]);
  });
  it('blocks pending cash without provider I/O and reports unavailable when an action-needed release cannot reach Stripe', async () => {
    const f = await fixture(); f.provider.respondNextConfirmation('pending'); await f.service.charge(f.context, f.invoice.id);
    const cancel = vi.spyOn(f.provider, 'cancelCharge');
    await expect(f.service.manualPayment(f.context, f.invoice.id, { amountCents: 2500, currency: 'USD', method: 'cash', paidAt: f.clock.now().toISOString() }))
      .rejects.toMatchObject({ details: { reason: ['pending_attempt'] } });
    expect(cancel).not.toHaveBeenCalled();
    const next = await f.create(); f.provider.respondNextConfirmation('authentication_required'); await f.service.charge(f.context, next.id);
    const unavailable = createPaymentService({ ...f.options, paymentsFor: async () => null });
    await expect(unavailable.manualPayment(f.context, next.id, { amountCents: 2500, currency: 'USD', method: 'cash', paidAt: f.clock.now().toISOString() }))
      .rejects.toMatchObject({ code: 'unavailable', details: { reason: ['payments_unavailable'] } });
    expect((await f.service.getInvoice(f.gymId, next.id)).payments).toHaveLength(0);
  });
  const invoiceRow = async (f: Fixture, id = f.invoice.id) =>
    (await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, id))))[0]!;
  const auditRows = async (f: Fixture, action: string) =>
    (await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, action)))).filter(row => row.targetId === f.invoice.id);
  const voidIt = (f: Fixture, service = f.service) => service.voidInvoice(f.context, f.invoice.id, { reason: 'Wrong invoice' });
  /** A pay link the member opened and closed: the invoice stores its open session and a reservation 23 hours ahead. */
  async function reservedCheckout(f: Fixture) {
    const session = await f.provider.createCheckout({ mode: 'payment', customerId: 'cus_fixture', amount: 2500, currency: 'usd', invoiceId: f.invoice.id,
      successUrl: origin + '/success', cancelUrl: origin + '/cancel', saveForOffSession: true, idempotencyKey: f.invoice.id + ':checkout' });
    const checkoutExpiresAt = new Date(f.clock.now().getTime() + 23 * 3600_000);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutSessionId: session.id, checkoutExpiresAt }).where(eq(invoices.id, f.invoice.id)));
    return session;
  }
  async function actionNeeded(f: Fixture) {
    f.provider.respondNextConfirmation('authentication_required'); await f.service.charge(f.context, f.invoice.id);
    const attempt = (await db.forGym(f.gymId, tx => tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, f.invoice.id))))[0]!;
    expect(attempt.status).toBe('requires_action');
    return attempt;
  }
  it('voids an invoice whose card attempt needs authentication after cancelling the attempt at Stripe', async () => {
    const f = await fixture(), attempt = await actionNeeded(f);
    const cancel = vi.spyOn(f.provider, 'cancelCharge');
    expect(await voidIt(f)).toMatchObject({ status: 'void' });
    expect(cancel).toHaveBeenCalledWith(attempt.paymentIntentId);
    const [after] = await db.forGym(f.gymId, tx => tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, attempt.id)));
    expect(after?.status).toBe('failed');
  });
  it('refuses the void and keeps the invoice paid when the payer authenticated the card attempt first', async () => {
    const f = await fixture(), attempt = await actionNeeded(f);
    await f.provider.confirmCharge(attempt.paymentIntentId!, { idempotencyKey: 'payer_authenticated' });
    await expect(voidIt(f)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['not_payable'] } });
    const detail = await f.service.getInvoice(f.gymId, f.invoice.id);
    expect(detail.invoice.status).toBe('paid'); expect(detail.payments).toHaveLength(1); expect(detail.payments[0]?.method).toBe('card');
    expect(await auditRows(f, 'billing.invoice.voided')).toHaveLength(0);
  });
  it('refuses the void of an invoice with a pending card attempt without calling Stripe', async () => {
    const f = await fixture(); f.provider.respondNextConfirmation('pending'); await f.service.charge(f.context, f.invoice.id);
    await reservedCheckout(f);
    const cancel = vi.spyOn(f.provider, 'cancelCharge'), expire = vi.spyOn(f.provider, 'expireCheckout');
    await expect(voidIt(f)).rejects.toMatchObject({ details: { reason: ['pending_attempt'] } });
    expect(cancel).not.toHaveBeenCalled(); expect(expire).not.toHaveBeenCalled();
    expect((await invoiceRow(f)).status).toBe('open');
  });
  it('expires a reserved Checkout at Stripe, clears its reservation and voids', async () => {
    const f = await fixture(), session = await reservedCheckout(f);
    const expire = vi.spyOn(f.provider, 'expireCheckout');
    expect(await voidIt(f)).toMatchObject({ status: 'void' });
    expect(expire).toHaveBeenCalledWith(session.id);
    expect(await invoiceRow(f)).toMatchObject({ status: 'void', checkoutSessionId: null, checkoutExpiresAt: null });
  });
  it('refuses the void and keeps the invoice paid when the reserved Checkout was paid by card', async () => {
    const f = await fixture(), session = await reservedCheckout(f);
    f.provider.completeCheckout(session.id);
    await expect(voidIt(f)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['not_payable'] } });
    expect((await invoiceRow(f)).status).toBe('paid');
    expect(await auditRows(f, 'billing.invoice.voided')).toHaveLength(0);
  });
  it('clears a reservation that has no Checkout session without calling Stripe, then voids', async () => {
    const f = await fixture(), checkoutExpiresAt = new Date(f.clock.now().getTime() + 23 * 3600_000);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutExpiresAt }).where(eq(invoices.id, f.invoice.id)));
    const cancel = vi.spyOn(f.provider, 'cancelCharge'), expire = vi.spyOn(f.provider, 'expireCheckout');
    expect(await voidIt(f)).toMatchObject({ status: 'void' });
    expect(cancel).not.toHaveBeenCalled(); expect(expire).not.toHaveBeenCalled();
    const cleared = await auditRows(f, 'billing.checkout.reservation_cleared');
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toMatchObject({ before: { checkoutExpiresAt: checkoutExpiresAt.toISOString() }, after: { checkoutExpiresAt: null } });
    expect(await invoiceRow(f)).toMatchObject({ status: 'void', checkoutExpiresAt: null });
  });
  it('voids past an expired reservation without clearing or auditing it', async () => {
    const f = await fixture(), checkoutExpiresAt = new Date(f.clock.now().getTime() - 3600_000);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutExpiresAt }).where(eq(invoices.id, f.invoice.id)));
    expect(await voidIt(f)).toMatchObject({ status: 'void' });
    expect(await auditRows(f, 'billing.checkout.reservation_cleared')).toHaveLength(0);
    expect(await invoiceRow(f)).toMatchObject({ status: 'void', checkoutExpiresAt });
  });
  it('reports Stripe unavailable and voids nothing when the authentication attempt cannot be released', async () => {
    const f = await fixture(); await actionNeeded(f);
    const unavailable = createPaymentService({ ...f.options, paymentsFor: async () => null });
    await expect(voidIt(f, unavailable)).rejects.toMatchObject({ code: 'unavailable', details: { reason: ['payments_unavailable'] } });
    expect((await invoiceRow(f)).status).not.toBe('void');
  });
  it('voids a reserved Checkout once when two voids run at the same time', async () => {
    const f = await fixture(); await reservedCheckout(f);
    const results = await Promise.allSettled([voidIt(f), voidIt(f)]);
    expect(results.some(r => r.status === 'fulfilled')).toBe(true);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'conflict' });
    expect((await invoiceRow(f)).status).toBe('void');
    expect(await auditRows(f, 'billing.invoice.voided')).toHaveLength(1);
  });
  /** The expired Checkout webhook writes the invoice between the provider expiry and reconciliation's read. */
  function webhookRace(f: Fixture, race: 'cleared' | 'replaced' | 'paid') {
    const expire = f.provider.expireCheckout.bind(f.provider);
    vi.spyOn(f.provider, 'expireCheckout').mockImplementationOnce(async id => {
      const result = await expire(id);
      await db.forGym(f.gymId, async tx => {
        if (race === 'replaced') {
          await tx.update(invoices).set({ checkoutSessionId: 'cs_replaced' }).where(eq(invoices.id, f.invoice.id));
          return;
        }
        await tx.update(invoices).set({ checkoutSessionId: null, checkoutExpiresAt: null,
          ...(race === 'paid' ? { status: 'paid' } : {}) }).where(eq(invoices.id, f.invoice.id));
        if (race === 'cleared') await tx.insert(auditEvents).values({ id: uuidv7(), gymId: f.gymId, actorKind: 'system',
          action: 'billing.webhook.checkout_expired', targetType: 'invoice', targetId: f.invoice.id, occurredAt: f.clock.now(),
          after: { checkoutSessionId: null, expiredSessionId: id } });
      });
      return result;
    });
  }
  const cashIt = (f: Fixture) => f.service.manualPayment(f.context, f.invoice.id,
    { amountCents: 2500, currency: 'USD', method: 'cash', paidAt: f.clock.now().toISOString() });
  it('voids an invoice whose reserved Checkout the expired webhook cleared after the provider expiry', async () => {
    const f = await fixture(); await reservedCheckout(f); webhookRace(f, 'cleared');
    expect(await voidIt(f)).toMatchObject({ status: 'void' });
    expect(await invoiceRow(f)).toMatchObject({ status: 'void', checkoutSessionId: null });
    expect(await auditRows(f, 'billing.webhook.checkout_expired')).toHaveLength(1);
    expect(await auditRows(f, 'billing.runner.checkout_released')).toHaveLength(0);
  });
  it('records cash for an invoice whose reserved Checkout the expired webhook cleared after the provider expiry', async () => {
    const f = await fixture(); await reservedCheckout(f); webhookRace(f, 'cleared');
    await cashIt(f);
    const detail = await f.service.getInvoice(f.gymId, f.invoice.id);
    expect(detail.invoice.status).toBe('paid'); expect(detail.payments.map(row => row.method)).toEqual(['cash']);
    expect(await auditRows(f, 'billing.webhook.checkout_expired')).toHaveLength(1);
    expect(await auditRows(f, 'billing.runner.checkout_released')).toHaveLength(0);
  });
  it('refuses the void and cash as changed when another session replaced the expired one', async () => {
    const f = await fixture(); await reservedCheckout(f);
    webhookRace(f, 'replaced');
    await expect(voidIt(f)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['checkout_changed'] } });
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutSessionId: null }).where(eq(invoices.id, f.invoice.id)));
    await reservedCheckout(f); webhookRace(f, 'replaced');
    await expect(cashIt(f)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['checkout_changed'] } });
    expect(await invoiceRow(f)).toMatchObject({ status: 'open', checkoutSessionId: 'cs_replaced' });
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).payments).toHaveLength(0);
  });
  it('never releases an invoice the race left paid: the void refuses as not payable and cash as already paid', async () => {
    const f = await fixture(); await reservedCheckout(f); webhookRace(f, 'paid');
    await expect(voidIt(f)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['not_payable'] } });
    expect(await auditRows(f, 'billing.invoice.voided')).toHaveLength(0);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'open' }).where(eq(invoices.id, f.invoice.id)));
    await reservedCheckout(f); webhookRace(f, 'paid');
    await expect(cashIt(f)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['already_paid'] } });
    const detail = await f.service.getInvoice(f.gymId, f.invoice.id);
    expect(detail.invoice.status).toBe('paid'); expect(detail.payments).toHaveLength(0);
  });
  /** A bank debit completes between the provider expiry and the read, leaving the invoice processing. */
  function debitRace(f: Fixture, session: 'kept' | 'cleared', reconciled: boolean) {
    const expire = f.provider.expireCheckout.bind(f.provider);
    vi.spyOn(f.provider, 'expireCheckout').mockImplementationOnce(async id => {
      const result = await expire(id);
      await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'processing',
        ...(session === 'cleared' ? { checkoutSessionId: null, checkoutExpiresAt: null } : {}) }).where(eq(invoices.id, f.invoice.id)));
      return result;
    });
    if (!reconciled) vi.spyOn(f.provider, 'readPaymentObject')
      .mockImplementationOnce(async reference => ({ status: 'unknown', reference }));
  }
  it.each([['kept', false], ['cleared', false], ['kept', true], ['cleared', true]] as const)(
    'refuses the void and cash as a pending attempt when a bank debit landed before the read (session %s, reconciled %s)',
    async (session, reconciled) => {
      for (const act of [voidIt, cashIt]) {
        const f = await fixture(); await reservedCheckout(f); debitRace(f, session, reconciled);
        await expect(act(f)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['pending_attempt'] } });
        expect((await invoiceRow(f)).status).toBe('processing');
        expect((await f.service.getInvoice(f.gymId, f.invoice.id)).payments).toHaveLength(0);
        expect(await auditRows(f, 'billing.invoice.voided')).toHaveLength(0);
      }
    });
  it('answers a void of an already void invoice with no provider call', async () => {
    const f = await fixture(); await voidIt(f);
    const calls = (['cancelCharge', 'expireCheckout', 'readPaymentObject', 'findCharge'] as const).map(name => vi.spyOn(f.provider, name));
    expect(await voidIt(f)).toMatchObject({ status: 'void' });
    for (const call of calls) expect(call).not.toHaveBeenCalled();
  });
  it('recovers the pending refund when a crash left its reason null', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const payment = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments[0]!, refundId = uuidv7();
    await f.options.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: payment.id, refundId, amountCents: 500, currency: 'USD', status: 'pending' });
    const refund = vi.spyOn(f.provider, 'refund');
    expect(await f.service.refund(f.context, payment.id, { amountCents: 500, currency: 'USD', reason: 'Returned item' }))
      .toMatchObject({ id: refundId, status: 'succeeded', reason: 'Returned item' });
    expect(refund).toHaveBeenCalledTimes(1);
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).refunds).toHaveLength(1);
  });
  it('refunds a settled bank payment through the processor', async () => {
    const f = await fixture();
    const bank = { id: 'pm_usbank_6789', type: 'us_bank_account' as const, customerId: 'cus_fixture', last4: '6789', bankName: 'Test bank' };
    f.provider.recordPaymentMethod(bank);
    await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ type: bank.type, processorId: bank.id }).where(eq(paymentMethods.id, f.card.id)));
    const attempt = await f.service.charge(f.context, f.invoice.id);
    expect(attempt.status).toBe('processing');
    const [row] = await db.forGym(f.gymId, tx => tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, attempt.id)));
    f.provider.settleCharge(row!.paymentIntentId!, 'succeeded');
    f.clock.advance(11 * 86400_000);
    expect((await f.runner.reconcile(f.gymId)).issues).toEqual([]);
    const [payment] = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments;
    expect(payment?.method).toBe('bank_debit');
    const refund = vi.spyOn(f.provider, 'refund');
    expect(await f.service.refund(f.context, payment!.id, { amountCents: 500, currency: 'USD', reason: 'Returned item' })).toMatchObject({ status: 'succeeded' });
    expect(refund).toHaveBeenCalledOnce();
  });
  it('retries a reservation from before the marker with its original request, and leaves it unmarked', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const payment = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments[0]!, refundId = uuidv7();
    await f.options.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: payment.id, refundId, amountCents: 500, currency: 'USD', status: 'pending' });
    const refund = vi.spyOn(f.provider, 'refund');
    await f.service.refund(f.context, payment.id, { amountCents: 500, currency: 'USD', reason: 'Returned item' });
    expect(refund.mock.calls).toEqual([[{ chargeId: (await paymentRow(payment.id, f)).paymentIntentId, amount: 500, idempotencyKey: `refund:${refundId}` }]]);
    expect(await refundRows(payment.id, f)).toMatchObject([{ id: refundId, status: 'succeeded', taggedAt: null }]);
  });
  it('tags a new card reservation and repeats the same request when a lost response is retried', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const payment = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments[0]!;
    const input = { amountCents: 1000, currency: 'USD', reason: 'Returned item' }, refund = vi.spyOn(f.provider, 'refund');
    f.provider.loseNextResponse('refund'); await expect(f.service.refund(f.context, payment.id, input)).rejects.toThrow();
    const [row] = await refundRows(payment.id, f);
    expect(row).toMatchObject({ status: 'pending', processorId: null, taggedAt: f.clock.now() });
    f.clock.set(new Date(f.clock.now().getTime() + 60_000).toISOString());
    expect(await f.service.refund(f.context, payment.id, input)).toMatchObject({ id: row!.id, status: 'succeeded' });
    const sent = { chargeId: (await paymentRow(payment.id, f)).paymentIntentId, amount: 1000, idempotencyKey: `refund:${row!.id}`, reservationId: row!.id };
    expect(refund.mock.calls).toEqual([[sent], [sent]]);
    expect(await refundRows(payment.id, f)).toMatchObject([{ id: row!.id, taggedAt: row!.taggedAt }]);
  });
  it('leaves a reservation to the app’s own refund when a same-amount dashboard refund lands first', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const payment = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments[0]!, paid = await paymentRow(payment.id, f);
    const dashboard = dashboardRefund(f, paid, 1000), input = { amountCents: 1000, currency: 'USD', reason: 'Returned item' };
    const own = await f.service.refund(f.context, payment.id, input);
    expect(own).toMatchObject({ status: 'succeeded', amountCents: 1000 });
    const rows = await refundRows(payment.id, f), external = rows.find(row => row.id !== own.id)!, reservation = rows.find(row => row.id === own.id)!;
    expect(rows).toHaveLength(2);
    expect(external).toMatchObject({ id: processorRefundId(f.gymId, dashboard.id!), processorId: dashboard.id, status: 'succeeded', taggedAt: null });
    expect(reservation.processorId).not.toBe(dashboard.id);
    expect(reservation).toMatchObject({ status: 'succeeded', reason: 'Returned item' });
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe('partially_refunded');
  });
  it('releases a reservation when a dashboard refund of the whole payment leaves it no room', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const payment = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments[0]!, paid = await paymentRow(payment.id, f);
    const dashboard = dashboardRefund(f, paid, 2500), input = { amountCents: 2500, currency: 'USD', reason: 'Returned item' };
    await expect(f.service.refund(f.context, payment.id, input)).rejects.toThrow('Refund exceeds charge');
    const rows = await refundRows(payment.id, f);
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.processorId === dashboard.id)).toMatchObject({ status: 'succeeded', amountCents: 2500 });
    expect(rows.find(row => row.processorId === null)).toMatchObject({ status: 'failed', amountCents: 2500, reason: 'Returned item' });
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe('refunded');
    await expect(f.service.refund(f.context, payment.id, input)).rejects.toMatchObject({ code: 'conflict' });
  });
  /** A staff reservation committed 23 hours ago whose request never left, on a charged invoice of 25.00. */
  async function lapsedReservation(f: Fixture, amountCents = 1000, tagged = true) {
    await f.service.charge(f.context, f.invoice.id);
    const payment = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments[0]!, refundId = uuidv7();
    await f.options.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: payment.id, refundId, amountCents,
      currency: 'USD', status: 'pending', ...(tagged ? { tagged } : {}) });
    f.clock.advance(23 * 3600_000 + refundSettleSkewMs);
    return { payment, paid: await paymentRow(payment.id, f), refundId };
  }
  const staffRefund = { currency: 'USD', reason: 'Returned item' };
  it('retries a staff refund whose free-text reason is duplicate_payment with the staff key', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const [payment] = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments;
    const input = { amountCents: 1000, currency: 'USD', reason: 'duplicate_payment' };
    f.provider.loseNextResponse('refund');
    await expect(f.service.refund(f.context, payment!.id, input)).rejects.toThrow();
    const [row] = await refundRows(payment!.id, f), send = vi.spyOn(f.provider, 'refund');
    expect(await f.service.refund(f.context, payment!.id, input)).toMatchObject({ id: row!.id, status: 'succeeded' });
    expect(send.mock.calls[0]![0].idempotencyKey).toBe(`refund:${row!.id}`);
  });
  it('releases a staff refund named duplicate_payment with the staff release notice', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const [payment] = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments;
    vi.spyOn(f.provider, 'refund').mockRejectedValueOnce(new Error('request never reached Stripe'));
    await expect(f.service.refund(f.context, payment!.id, { ...staffRefund, reason: 'duplicate_payment', amountCents: 1000 })).rejects.toThrow();
    f.clock.advance(23 * 3600_000 + refundSettleSkewMs);
    const [job] = createLapsedRefundJobs({ scope: db.forGym, clock: f.clock, transitions: f.options.transitions, payments: async () => f.provider });
    await job!.handler({}, { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock });
    const notices = await readEffectWork(db.forGym, f.gymId);
    expect(notices).toContainEqual(expect.objectContaining({ notice: 'refund_released' }));
    expect(notices).not.toContainEqual(expect.objectContaining({ notice: 'duplicate_released' }));
  });
  it('keeps a staff refund named duplicate_payment a staff refund on a payment that was a duplicate', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const [payment] = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments;
    await db.forGym(f.gymId, tx => tx.update(payments).set({ accepted: false }).where(eq(payments.id, payment!.id)));
    const input = { amountCents: 1000, currency: 'USD', reason: 'duplicate_payment' }, staffRequestedAt = f.clock.now();
    f.provider.loseNextResponse('refund');
    await expect(f.service.refund(f.context, payment!.id, input)).rejects.toThrow();
    const [row] = await refundRows(payment!.id, f);
    expect(row).toMatchObject({ status: 'pending', staffRequestedAt, duplicateReservedAt: null });
    // Only the recorded staff request tells this row from an older unmarked duplicate, which staff can't retry.
    f.clock.advance(1000);
    expect(await f.service.refund(f.context, payment!.id, input)).toMatchObject({ id: row!.id, status: 'succeeded' });
    expect(await refundRows(payment!.id, f)).toMatchObject([{ id: row!.id, staffRequestedAt }]);
  });
  it.each([['leaves the invoice paid', false, 'paid'], ['still goes through when the catch-up step fails', true, 'refunded']] as const)(
    'a staff refund of a duplicate an earlier release only audited %s', async (_name, failing, status) => {
      const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
      await oldMarks(db.forGym, f.gymId);
      const charge = await f.provider.createCharge({ amount: 2500, currency: 'usd', customerId: 'cus_fixture', paymentMethodId: 'pm_4242',
        invoiceId: f.invoice.id, attemptId: uuidv7(), idempotencyKey: 'duplicate:create' });
      const paid = await f.provider.confirmCharge(charge.id, { idempotencyKey: 'duplicate:confirm' });
      if (paid.status !== 'succeeded') throw new Error('Expected a paid duplicate');
      const duplicate = await factory('payments', f.gymId, { invoiceId: f.invoice.id, method: 'card', amountCents: 2500, currency: 'USD',
        paymentIntentId: charge.id, chargeId: paid.latestChargeId, paidAt: f.clock.now() });
      await db.forGym(f.gymId, tx => writeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: 'billing.payment.recorded', targetType: 'payment',
        targetId: duplicate.id, after: { invoiceId: f.invoice.id, accepted: false }, occurredAt: f.clock.now() }));
      const refund = () => f.service.refund(f.context, duplicate.id, { amountCents: 2500, currency: 'USD', reason: 'Paid twice' });
      expect(await (failing ? withFailingStep(refundsCatchup, refund) : refund())).toMatchObject({ status: 'succeeded' });
      expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe(status);
    });
  it('waits through the skew margin when the settling process is ahead of a staff sender', async () => {
    const f = await fixture(), { payment, refundId } = await lapsedReservation(f);
    // The worker is two seconds past its cutoff while the staff process is two seconds inside it.
    f.clock.set(new Date(f.clock.now().getTime() - refundSettleSkewMs + 2000).toISOString());
    const workerClock = new TestClock(f.clock.now().toISOString());
    f.clock.advance(-4000);
    const [job] = createLapsedRefundJobs({ scope: db.forGym, clock: workerClock, transitions: f.options.transitions, payments: async () => f.provider });
    const run = () => job!.handler({}, { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: workerClock });
    const list = vi.spyOn(f.provider, 'listRefunds');
    await run(); expect(list).not.toHaveBeenCalled();
    const send = f.provider.refund.bind(f.provider);
    vi.spyOn(f.provider, 'refund').mockImplementationOnce(async request => {
      workerClock.advance(refundSettleSkewMs);
      await run(); expect(list).not.toHaveBeenCalled();
      expect(await refundRows(payment.id, f)).toMatchObject([{ id: refundId, status: 'pending' }]);
      return send(request);
    });
    expect(await f.service.refund(f.context, payment.id, { ...staffRefund, amountCents: 1000 })).toMatchObject({ id: refundId, status: 'succeeded' });
    await run(); expect(list).not.toHaveBeenCalled();
  });
  function scheduleLapsed(f: Fixture) {
    createServerRegistry({ jobs: createLapsedRefundJobs({ scope: db.forGym, clock: f.clock, transitions: f.options.transitions,
      payments: async gymId => { expect(gymId).toBe(f.gymId); return f.provider; } }) }).registerJobs(f.jobs, new Set());
    expect(f.jobs.schedules.get(lapsedRefundJob)).toBe('43 * * * *');
    return async () => {
      await f.jobs.enqueue(lapsedRefundJob, {}, { gymId: f.gymId, timezone: 'UTC' });
      while (await f.jobs.runNext()) { /* settle and deliver currently due jobs */ }
    };
  }
  it('the scheduled job settles only lapsed tagged reservations, repeats safely and respects gym isolation', async () => {
    const f = await fixture(), other = await fixture();
    const { payment, refundId } = await lapsedReservation(f, 500);
    const createReservation = async (amountCents: number, tagged: boolean, processorId?: string) => {
      const id = uuidv7();
      await f.options.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: payment.id, refundId: id,
        amountCents, currency: 'USD', status: 'pending', ...(tagged ? { tagged } : {}), ...(processorId ? { processorId } : {}) });
      return id;
    };
    const recent = await createReservation(500, true), unmarked = await createReservation(500, false), atStripe = await createReservation(500, true, 're_at_stripe');
    await db.forGym(f.gymId, tx => tx.update(refunds).set({ createdAt: new Date(f.clock.now().getTime() - 23 * 3600_000 - refundSettleSkewMs) })
      .where(eq(refunds.id, atStripe)));
    await db.forGym(f.gymId, tx => tx.update(refunds).set({ createdAt: new Date(f.clock.now().getTime() - 23 * 3600_000 - refundSettleSkewMs) })
      .where(eq(refunds.id, unmarked)));
    const otherRow = await lapsedReservation(other);
    const sent = vi.spyOn(f.provider, 'refund'), listed = vi.spyOn(f.provider, 'listRefunds'), otherListed = vi.spyOn(other.provider, 'listRefunds');
    const run = scheduleLapsed(f); await run(); await run();
    expect(sent).not.toHaveBeenCalled(); expect(listed).toHaveBeenCalledTimes(1); expect(otherListed).not.toHaveBeenCalled();
    expect(await refundRows(payment.id, f)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: refundId, status: 'failed', processorId: null }),
      ...[recent, unmarked, atStripe].map(id => expect.objectContaining({ id, status: 'pending' })),
    ]));
    expect(await refundRows(otherRow.payment.id, other)).toMatchObject([{ id: otherRow.refundId, status: 'pending' }]);
    expect((await db.forGym(f.gymId, tx => tx.select().from(auditEvents))).filter(row => row.action === 'billing.refund.recorded'
      && row.targetId === refundId && (row.after as { status?: string }).status === 'failed')).toHaveLength(1);
  });
  it.each([false, true])('the scheduled job clears the go-live and restore blockers with a naming refund: %s', async sent => {
    const f = await fixture(), { payment, paid, refundId } = await lapsedReservation(f);
    await db.forGym(f.gymId, tx => tx.update(gyms).set({ billingEnabled: false }).where(eq(gyms.id, f.gymId)));
    const restore = await factory('auditEvents', f.gymId, { action: 'restore.completed', targetType: 'restore', targetId: uuidv7(), occurredAt: f.clock.now() });
    await factory('gymRestores', f.gymId, { id: restore.id, restoreAuditId: restore.id, completedAt: f.clock.now() });
    expect(await readiness(f)).toBe('needs_attention');
    expect((await f.runner.postRestore(f.gymId, f.clock.now())).readyForOwnerReview).toBe(false);
    const goLive = createGoLiveService({ scope: db.forGym, clock: f.clock, smtpConfigured: async () => true });
    await expect(goLive.update(f.context, { revision: (await goLive.checklist(f.gymId)).revision, billingEnabled: true }))
      .rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('after 23 hours') });
    const own = sent ? await f.provider.refund({ chargeId: paid.paymentIntentId!, amount: 1000, idempotencyKey: 'lost', reservationId: refundId }) : undefined;
    const refund = vi.spyOn(f.provider, 'refund');
    const run = scheduleLapsed(f); await run(); await run();
    expect(refund).not.toHaveBeenCalled();
    expect(await refundRows(payment.id, f)).toMatchObject([{ id: refundId, status: sent ? 'succeeded' : 'failed', processorId: own?.id ?? null }]);
    expect((await f.runner.postRestore(f.gymId, f.clock.now())).readyForOwnerReview).toBe(true);
    expect(await readiness(f)).not.toBe('needs_attention');
    expect(await goLive.update(f.context, { revision: (await goLive.checklist(f.gymId)).revision, billingEnabled: true }))
      .toMatchObject({ billingEnabled: true });
  });
  it('the scheduled job stops for an ambiguous matching refund and sends nothing', async () => {
    const f = await fixture(), { payment, paid, refundId } = await lapsedReservation(f);
    const own = await f.provider.refund({ chargeId: paid.paymentIntentId!, amount: 1000, idempotencyKey: 'lost', reservationId: refundId });
    vi.spyOn(f.provider, 'listRefunds').mockResolvedValue([own, { ...own, id: 're_ambiguous' }]);
    const refund = vi.spyOn(f.provider, 'refund');
    const [job] = createLapsedRefundJobs({ scope: db.forGym, clock: f.clock, transitions: f.options.transitions, payments: async () => f.provider });
    await expect(job!.handler({}, { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock })).rejects.toThrow('Ambiguous');
    expect(refund).not.toHaveBeenCalled(); expect(await refundRows(payment.id, f)).toMatchObject([{ status: 'pending' }]);
  });
  it('settles the rest of the batch when the oldest reservation is ambiguous, and still ends failed', async () => {
    const f = await fixture(), { payment, paid, refundId } = await lapsedReservation(f, 500), later = uuidv7();
    await f.options.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: payment.id, refundId: later,
      amountCents: 500, currency: 'USD', status: 'pending', tagged: true });
    await db.forGym(f.gymId, tx => tx.update(refunds).set({ createdAt: new Date(f.clock.now().getTime() - 23 * 3600_000 - refundSettleSkewMs) })
      .where(eq(refunds.id, later)));
    const own = await f.provider.refund({ chargeId: paid.paymentIntentId!, amount: 500, idempotencyKey: 'lost', reservationId: refundId });
    const listed = vi.spyOn(f.provider, 'listRefunds').mockResolvedValue([own, { ...own, id: 're_ambiguous' }]);
    const [job] = createLapsedRefundJobs({ scope: db.forGym, clock: f.clock, transitions: f.options.transitions, payments: async () => f.provider });
    await expect(job!.handler({}, { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock })).rejects.toThrow('Ambiguous');
    expect(await refundRows(payment.id, f)).toEqual(expect.arrayContaining([expect.objectContaining({ id: refundId, status: 'pending' }),
      expect.objectContaining({ id: later, status: 'failed', processorId: null })]));
    // Both rows are on one payment, whose refunds are listed once.
    expect(listed).toHaveBeenCalledTimes(1);
  });
  const releasedNotices = async (f: Fixture) => (await readEffectWork(db.forGym, f.gymId, { notice: 'refund_released' }))
    .map(work => work.refundId);
  it('tells staff when the scheduled job releases a staff refund, but not when a staff request settles it', async () => {
    const f = await fixture(), { payment, refundId } = await lapsedReservation(f);
    const run = scheduleLapsed(f); await run(); await run();
    expect(await refundRows(payment.id, f)).toMatchObject([{ id: refundId, status: 'failed', processorId: null }]);
    expect(await releasedNotices(f)).toEqual([refundId]);
    const staffed = await fixture(), lapsed = await lapsedReservation(staffed);
    await expect(staffed.service.refund(staffed.context, lapsed.payment.id, { ...staffRefund, amountCents: 1000 }))
      .rejects.toMatchObject({ details: { reason: ['refund_reconciled'] } });
    expect(await refundRows(lapsed.payment.id, staffed)).toMatchObject([{ id: lapsed.refundId, status: 'failed', processorId: null }]);
    expect(await releasedNotices(staffed)).toEqual([]);
  });
  it('the scheduled job releases a lapsed reservation on a payment marked as test without reaching Stripe', async () => {
    const f = await fixture(), { payment, refundId } = await lapsedReservation(f);
    await db.forGym(f.gymId, tx => tx.update(payments).set({ reference: stripeTestPaymentReference }).where(eq(payments.id, payment.id)));
    const provider = vi.fn(async () => f.provider);
    const [job] = createLapsedRefundJobs({ scope: db.forGym, clock: f.clock, transitions: f.options.transitions, payments: provider });
    await job!.handler({}, { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock });
    expect(provider).not.toHaveBeenCalled();
    expect(await refundRows(payment.id, f)).toMatchObject([{ id: refundId, status: 'failed', processorId: null }]);
    expect(await releasedNotices(f)).toEqual([refundId]);
  });
  it('waits for a staff retry still sending as the window passes, and records its refund, with no notice', async () => {
    const f = await fixture(), { payment, refundId } = await lapsedReservation(f);
    // The retry starts a minute before the window ends; while Stripe makes the refund, the window passes and the job runs.
    f.clock.set(new Date(f.clock.now().getTime() - refundSettleSkewMs - 60_000).toISOString());
    const run = scheduleLapsed(f), send = f.provider.refund.bind(f.provider), listed = vi.spyOn(f.provider, 'listRefunds');
    vi.spyOn(f.provider, 'refund').mockImplementationOnce(async request => {
      f.clock.advance(refundSettleSkewMs + 5 * 60_000); await run();
      expect(listed).not.toHaveBeenCalled();
      expect(await refundRows(payment.id, f)).toMatchObject([{ id: refundId, status: 'pending', processorId: null }]);
      return send(request);
    });
    expect(await f.service.refund(f.context, payment.id, { ...staffRefund, amountCents: 1000 })).toMatchObject({ id: refundId, status: 'succeeded' });
    await run();
    expect(await refundRows(payment.id, f)).toMatchObject([{ id: refundId, status: 'succeeded', processorId: expect.any(String) }]);
    expect(await releasedNotices(f)).toEqual([]);
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe('partially_refunded');
  });
  it('holds a reservation a crashed staff retry left sending until its lease ends, and staff hear it is in progress', async () => {
    const f = await fixture(), { payment, refundId } = await lapsedReservation(f);
    const sending = (sendId: string, action = refundSending) => factory('auditEvents', f.gymId, { action, targetType: 'refund',
      targetId: refundId, after: { sendId }, occurredAt: new Date(f.clock.now().getTime() - 2 * 60_000) });
    // An earlier send finished; the last one never recorded its end.
    const finished = uuidv7(); await sending(finished); await sending(finished, refundSent); await sending(uuidv7());
    const listed = vi.spyOn(f.provider, 'listRefunds'), refund = vi.spyOn(f.provider, 'refund');
    await expect(f.service.refund(f.context, payment.id, { ...staffRefund, amountCents: 1000 }))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['refund_in_progress'] } });
    const run = scheduleLapsed(f); await run();
    expect(listed).not.toHaveBeenCalled();
    expect(await refundRows(payment.id, f)).toMatchObject([{ id: refundId, status: 'pending' }]);
    f.clock.advance(refundSendLeaseMs); await run();
    expect(listed).toHaveBeenCalledTimes(1); expect(refund).not.toHaveBeenCalled();
    expect(await refundRows(payment.id, f)).toMatchObject([{ id: refundId, status: 'failed', processorId: null }]);
    expect(await releasedNotices(f)).toEqual([refundId]);
  });
  it('answers a staff refund beside a pending refund made in Stripe with pending_refund, and sends nothing', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const payment = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments[0]!, paid = await paymentRow(payment.id, f);
    f.provider.respondNextRefund('pending');
    const external = await f.provider.refund({ chargeId: paid.paymentIntentId!, amount: 1000, idempotencyKey: 'dashboard' });
    await createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: f.options.transitions }).refund(f.gymId, paid, external, f.provider);
    const refund = vi.spyOn(f.provider, 'refund');
    for (const amountCents of [1000, 500])
      await expect(f.service.refund(f.context, payment.id, { ...staffRefund, amountCents }))
        .rejects.toMatchObject({ code: 'conflict', details: { reason: ['pending_refund'] } });
    expect(refund).not.toHaveBeenCalled();
    expect(await refundRows(payment.id, f)).toMatchObject([{ id: processorRefundId(f.gymId, external.id), status: 'pending', processorId: external.id }]);
  });
  it('retries the staff reservation, never a pending refund made in Stripe that sorts before it', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const payment = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments[0]!;
    f.provider.loseNextResponse('refund');
    await expect(f.service.refund(f.context, payment.id, { ...staffRefund, amountCents: 1000 })).rejects.toThrow();
    const [reservation] = await refundRows(payment.id, f);
    // A processor refund whose derived row ID sorts first, as one rarely does.
    let processorId = '';
    for (let n = 0; !processorId || processorRefundId(f.gymId, processorId) >= reservation!.id; n++) processorId = `re_dashboard_${n}`;
    await f.options.transitions.refund({ gymId: f.gymId, actor: { kind: 'system' } }, { invoiceId: f.invoice.id, paymentId: payment.id,
      refundId: processorRefundId(f.gymId, processorId), processorId, amountCents: 1000, currency: 'USD', status: 'pending' });
    const refund = vi.spyOn(f.provider, 'refund');
    expect(await f.service.refund(f.context, payment.id, { ...staffRefund, amountCents: 1000 })).toMatchObject({ id: reservation!.id, status: 'succeeded' });
    expect(refund.mock.calls.map(([request]) => request.idempotencyKey)).toEqual([`refund:${reservation!.id}`]);
    expect(await refundRows(payment.id, f)).toHaveLength(2);
  });
  it('answers a staff refund on an ambiguous reservation with a conflict and sends nothing', async () => {
    const f = await fixture(), { payment, paid, refundId } = await lapsedReservation(f);
    const own = await f.provider.refund({ chargeId: paid.paymentIntentId!, amount: 1000, idempotencyKey: 'lost', reservationId: refundId });
    vi.spyOn(f.provider, 'listRefunds').mockResolvedValue([own, { ...own, id: 're_ambiguous' }]);
    const refund = vi.spyOn(f.provider, 'refund');
    await expect(f.service.refund(f.context, payment.id, { ...staffRefund, amountCents: 1000 }))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['refund_reconciliation'] } });
    expect(refund).not.toHaveBeenCalled(); expect(await refundRows(payment.id, f)).toMatchObject([{ status: 'pending' }]);
  });
  it('does not need a provider for an empty scheduled run and leaves reservations pending when Stripe cannot be read', async () => {
    const f = await fixture(), provider = vi.fn(async () => { throw new Error('Stripe unavailable'); });
    const [job] = createLapsedRefundJobs({ scope: db.forGym, clock: f.clock, transitions: f.options.transitions, payments: provider });
    const context = { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock };
    await job!.handler({}, context); expect(provider).not.toHaveBeenCalled();
    const { payment } = await lapsedReservation(f);
    await expect(job!.handler({}, context)).rejects.toThrow('Stripe unavailable');
    expect(await refundRows(payment.id, f)).toMatchObject([{ status: 'pending' }]);
  });
  it('waits for an ordinary refund worker of the gym before settling, across PostgreSQL workers', async () => {
    const f = await fixture(), { payment } = await lapsedReservation(f);
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    const listed = vi.spyOn(f.provider, 'listRefunds');
    const worker = () => {
      const queue = new PostgresJobs({ database: db, clock: f.clock });
      createServerRegistry({ jobs: createLapsedRefundJobs({ scope: db.forGym, clock: f.clock, transitions: f.options.transitions,
        payments: async () => f.provider }) }).registerJobs(queue, new Set());
      queue.handle('billing.transitions.effect', async () => { started(); await held; });
      return queue;
    };
    const first = worker(), second = worker(), options = { gymId: f.gymId, timezone: 'UTC' };
    await first.enqueue('billing.transitions.effect', {}, options);
    const running = first.runNext();
    try {
      await Promise.race([entered, running.then(() => { throw new Error('Refund worker never started'); })]);
      await second.enqueue(lapsedRefundJob, {}, options);
      expect(await second.runNext()).toBe(false); expect(listed).not.toHaveBeenCalled();
      expect(await refundRows(payment.id, f)).toMatchObject([{ status: 'pending' }]);
    } finally { release(); await running; }
    expect(await second.runNext()).toBe(true); expect(listed).toHaveBeenCalledTimes(1);
    expect(await refundRows(payment.id, f)).toMatchObject([{ status: 'failed' }]);
  });
  const readiness = async (f: Fixture) => (await createGoLiveService({ scope: db.forGym, clock: f.clock, smtpConfigured: async () => true })
    .checklist(f.gymId)).items.find(item => item.id === 'reconciliation_complete')?.status;
  it.each([1000, 500])('releases a tagged reservation that never reached Stripe once its window has passed, for a request of %i, moving no money', async amountCents => {
    const f = await fixture(), { payment, paid, refundId } = await lapsedReservation(f);
    const dashboard = await f.provider.refund({ chargeId: paid.paymentIntentId!, amount: 1000, idempotencyKey: 'dashboard' });
    await createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: f.options.transitions }).refund(f.gymId, paid, dashboard, f.provider);
    expect(await refundRows(payment.id, f)).toHaveLength(2);
    expect(await readiness(f)).toBe('needs_attention');
    const refund = vi.spyOn(f.provider, 'refund');
    await expect(f.service.refund(f.context, payment.id, { ...staffRefund, amountCents }))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['refund_reconciled'] } });
    expect(refund).not.toHaveBeenCalled();
    const rows = await refundRows(payment.id, f);
    expect(rows.find(row => row.id === refundId)).toMatchObject({ status: 'failed', processorId: null });
    expect(rows.find(row => row.processorId === dashboard.id)).toMatchObject({ status: 'succeeded', amountCents: 1000 });
    expect(await readiness(f)).not.toBe('needs_attention');
    // The next request is a new decision, with a new reservation and key.
    expect(await f.service.refund(f.context, payment.id, { ...staffRefund, amountCents })).toMatchObject({ status: 'succeeded', amountCents });
    expect(refund.mock.calls[0]![0].idempotencyKey).not.toBe(`refund:${refundId}`);
  });
  it('records the refund that names a tagged reservation past its window, and sends nothing', async () => {
    const f = await fixture(), { payment, paid, refundId } = await lapsedReservation(f);
    const own = await f.provider.refund({ chargeId: paid.paymentIntentId!, amount: 1000, idempotencyKey: `refund:${refundId}`, reservationId: refundId });
    const refund = vi.spyOn(f.provider, 'refund');
    await expect(f.service.refund(f.context, payment.id, { ...staffRefund, amountCents: 1000 }))
      .rejects.toMatchObject({ details: { reason: ['refund_reconciled'] } });
    expect(refund).not.toHaveBeenCalled();
    expect(await refundRows(payment.id, f)).toMatchObject([{ id: refundId, status: 'succeeded', processorId: own.id }]);
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe('partially_refunded');
  });
  it('releases a tagged reservation past its window when the refund naming it has another amount', async () => {
    const f = await fixture(), { payment, paid, refundId } = await lapsedReservation(f);
    await f.provider.refund({ chargeId: paid.paymentIntentId!, amount: 700, idempotencyKey: 'edited', reservationId: refundId });
    await expect(f.service.refund(f.context, payment.id, { ...staffRefund, amountCents: 1000 }))
      .rejects.toMatchObject({ details: { reason: ['refund_reconciled'] } });
    expect(await refundRows(payment.id, f)).toMatchObject([{ id: refundId, status: 'failed', processorId: null }]);
  });
  it('keeps refusing a reservation past its window that is unmarked or already at Stripe, without reading Stripe', async () => {
    const unmarked = await fixture(), old = await lapsedReservation(unmarked, 1000, false);
    const atStripe = await fixture(), sent = await lapsedReservation(atStripe);
    await atStripe.options.transitions.refund(atStripe.context, { invoiceId: atStripe.invoice.id, paymentId: sent.payment.id, refundId: sent.refundId,
      processorId: 're_at_stripe', amountCents: 1000, currency: 'USD', status: 'pending' });
    for (const [f, { payment, refundId }] of [[unmarked, old], [atStripe, sent]] as const) {
      const listed = vi.spyOn(f.provider, 'listRefunds'), refund = vi.spyOn(f.provider, 'refund');
      await expect(f.service.refund(f.context, payment.id, { ...staffRefund, amountCents: 1000 })).rejects.toMatchObject({ code: 'conflict' });
      await expect(f.service.refund(f.context, payment.id, { ...staffRefund, amountCents: 500 }))
        .rejects.toMatchObject({ details: { reason: ['pending_refund'] } });
      expect(listed).not.toHaveBeenCalled(); expect(refund).not.toHaveBeenCalled();
      expect(await refundRows(payment.id, f)).toMatchObject([{ id: refundId, status: 'pending' }]);
    }
  });
  it('leaves a tagged reservation inside its window alone, and another gym’s staff can’t reach one past it', async () => {
    const f = await fixture(), other = await fixture(), { payment, refundId } = await lapsedReservation(f);
    await db.forGym(f.gymId, tx => tx.update(refunds).set({ createdAt: new Date(f.clock.now().getTime() - 3600_000) }).where(eq(refunds.id, refundId)));
    const listed = vi.spyOn(f.provider, 'listRefunds');
    await expect(f.service.refund(f.context, payment.id, { ...staffRefund, amountCents: 500 }))
      .rejects.toMatchObject({ details: { reason: ['pending_refund'] } });
    expect(listed).not.toHaveBeenCalled();
    await db.forGym(f.gymId, tx => tx.update(refunds).set({ createdAt: new Date(f.clock.now().getTime() - 24 * 3600_000) }).where(eq(refunds.id, refundId)));
    await expect(other.service.refund(other.context, payment.id, { ...staffRefund, amountCents: 1000 })).rejects.toMatchObject({ code: 'not_found' });
    expect(listed).not.toHaveBeenCalled();
    expect(await refundRows(payment.id, f)).toMatchObject([{ id: refundId, status: 'pending' }]);
  });
  it('sends nothing when a webhook releases the reservation between the two steps of a staff refund', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const payment = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments[0]!;
    const transition = f.options.transitions.refund.bind(f.options.transitions);
    vi.spyOn(f.options.transitions, 'refund').mockImplementationOnce(async (context, request) => {
      await transition(context, request);
      return transition(context, { ...request, status: 'failed' });
    });
    const refund = vi.spyOn(f.provider, 'refund');
    await expect(f.service.refund(f.context, payment.id, { ...staffRefund, amountCents: 1000 }))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['refund_released'] } });
    expect(refund).not.toHaveBeenCalled();
    expect(await refundRows(payment.id, f)).toMatchObject([{ status: 'failed', processorId: null, reason: null }]);
  });
  it('sends nothing when a staff retry crosses the 23-hour window after reading its reservation', async () => {
    const f = await fixture(), { payment, refundId } = await lapsedReservation(f);
    await db.forGym(f.gymId, tx => tx.update(refunds).set({ createdAt: f.clock.now() }).where(eq(refunds.id, refundId)));
    const transition = f.options.transitions.refund.bind(f.options.transitions);
    vi.spyOn(f.options.transitions, 'refund').mockImplementationOnce(async (context, request) => {
      const result = await transition(context, request); f.clock.advance(23 * 3600_000 + refundSettleSkewMs); return result;
    });
    const sent = vi.spyOn(f.provider, 'refund');
    await expect(f.service.refund(f.context, payment.id, { ...staffRefund, amountCents: 1000 }))
      .rejects.toMatchObject({ details: { reason: ['refund_reconciliation'] } });
    expect(sent).not.toHaveBeenCalled(); expect(await refundRows(payment.id, f)).toMatchObject([{ status: 'pending' }]);
  });
  it('refuses to refund a card payment a switch to live marked as test, without calling Stripe', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const payment = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments[0]!;
    await db.forGym(f.gymId, tx => tx.update(payments).set({ reference: stripeTestPaymentReference }).where(eq(payments.id, payment.id)));
    const refund = vi.spyOn(f.provider, 'refund');
    await expect(f.service.refund(f.context, payment.id, { amountCents: 500, currency: 'USD', reason: 'Returned item' }))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['test_payment'] } });
    expect(refund).not.toHaveBeenCalled();
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).refunds).toHaveLength(0);
  });
  it('refuses a refund reserved while a switch to live holds the gym row once the switch marks its payment, without calling Stripe', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const payment = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments[0]!;
    const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
    let saving: Promise<void> | undefined;
    const transition = f.options.transitions.refund.bind(f.options.transitions);
    vi.spyOn(f.options.transitions, 'refund').mockImplementationOnce(async (context, request) => {
      const reserved = await transition(context, request);
      // The switch's save, after its in-flight check missed this reservation: it holds the gym row and marks the payment.
      saving = db.forGym(f.gymId, async tx => {
        // eslint-disable-next-line database/system-tables -- The holder's backend PID, for the lock-wait probe.
        const { pid } = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!;
        await tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, f.gymId)).for('update');
        await tx.update(payments).set({ reference: stripeTestPaymentReference }).where(eq(payments.id, payment.id));
        locked.resolve(pid); await release.promise;
      });
      await locked.promise;
      return reserved;
    });
    const refund = vi.spyOn(f.provider, 'refund');
    const refunding = f.service.refund(f.context, payment.id, { amountCents: 500, currency: 'USD', reason: 'Returned item' });
    let finished = false;
    void refunding.then(() => { finished = true; }, () => { finished = true; });
    try {
      const pid = await locked.promise;
      let sawWait = false;
      // From the system connection: the switch and the waiting refund hold both of the gym pool's connections.
      for (let tries = 0; tries < 5_000 && !sawWait && !finished; tries++)
        // eslint-disable-next-line database/system-tables -- The lock-wait probe.
        sawWait = (await db.system.db.execute<{ n: number }>(
          sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`))[0]!.n > 0;
      expect(sawWait).toBe(true);
      expect(finished).toBe(false);
    } finally { release.resolve(); await saving; }
    await expect(refunding).rejects.toMatchObject({ code: 'conflict', details: { reason: ['test_payment'] } });
    expect(refund).not.toHaveBeenCalled();
    // The reservation is released: it never reached Stripe.
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).refunds).toMatchObject([{ status: 'failed', amountCents: 500 }]);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.refund.requested')));
    expect(audits).toEqual([]);
  });
  it.each(['declined', 'authentication_required'] as const)('keeps a %s one-off open with the failed-payment notice and no retry', async outcome => {
    const f = await fixture(); f.provider.respondNextConfirmation(outcome);
    const attempt = await f.service.charge(f.context, f.invoice.id);
    expect(attempt.status).toBe(outcome === 'declined' ? 'failed' : 'requires_action');
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe('open');
    const effects = await readEffectWork(db.forGym, f.gymId);
    expect(effects.filter(e => e.kind === 'dunning')).toMatchObject([{ staffCharge: true }]);
    expect(effects.filter(e => e.kind === 'retry')).toEqual([]);
  });
  it('snapshots charge type, inclusive/exclusive taxes, and custom cents on separate invoices', async () => {
    const f = await fixture(), tax = await factory('taxRates', f.gymId, { rateMillionths: 100_000, inclusive: false });
    const charge = await factory('chargeTypes', f.gymId, { amountCents: 1000, name: 'Mat fee' });
    await factory('chargeTypeTaxRates', f.gymId, { chargeTypeId: charge.id, taxRateId: tax.id });
    const invoice = await f.service.createOneOff(f.context, { source: 'charge_type', householdId: f.home.id, chargeTypeId: charge.id, dueOn: '2026-10-25' });
    expect(invoice).toMatchObject({ kind: 'one_off', status: 'open', amountCents: 1100 });
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ needsReview: true }).where(eq(invoices.id, f.invoice.id)));
    const detail = await f.service.getInvoice(f.gymId, invoice.id);
    expect(detail.lineItems.map(l => l.description)).toEqual(['Mat fee', tax.name]);
    const inclusive = await factory('taxRates', f.gymId, { rateMillionths: 100_000, inclusive: true });
    const custom = await f.service.createOneOff(f.context, { source: 'custom', householdId: f.home.id, amountCents: 1100, description: 'Custom', currency: 'USD', dueOn: '2026-10-25', taxRateIds: [inclusive.id] });
    expect(custom.amountCents).toBe(1100); expect(custom.id).not.toBe(invoice.id);
    expect(new Set([invoice.number, custom.number, f.invoice.number, f.paid.number]).size).toBe(4);
  });
  it('uses the Stripe adapter with synthetic API fixtures for a declined one-off', async () => {
    const f = await fixture(), transport = new StripeFixtures(f.gymId), provider = new StripePayments(f.gymId, { clock: f.clock, transport, webhookSecret: 'whsec_SYNTHETIC' });
    await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ processorId: 'pm_0341' }).where(eq(paymentMethods.id, f.card.id)));
    const service = createPaymentService({ ...f.options, paymentsFor: async () => provider,
      runner: createChargeRunner({ ...f.options, payments: async () => provider }) });
    expect((await service.charge(f.context, f.invoice.id)).status).toBe('failed');
    expect((await service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe('open');
    expect(transport.requests.filter(r => r.path.endsWith('/confirm'))).toHaveLength(1);
    const stored = await db.forGym(f.gymId, tx => tx.select().from(paymentAttempts));
    expect(stored).toHaveLength(1); expect(stored[0]?.paymentIntentId).toBeTruthy();
  });
  it('deduplicates concurrent staff card charges and leaves lost confirmations pending until lookup', async () => {
    const f = await fixture();
    await Promise.allSettled([f.service.charge(f.context, f.invoice.id), f.service.charge(f.context, f.invoice.id)]);
    const detail = await f.service.getInvoice(f.gymId, f.invoice.id);
    expect(detail.payments).toHaveLength(1); expect(detail.invoice.status).toBe('paid');
    const next = await f.create(); f.provider.loseNextResponse('confirmCharge');
    await expect(f.service.charge(f.context, next.id)).rejects.toThrow();
    expect((await f.service.getInvoice(f.gymId, next.id)).payments).toHaveLength(0);
    await expect(f.service.charge(f.context, next.id)).rejects.toMatchObject({ details: { reason: ['pending_attempt'] } });
    f.clock.advance(16 * 60_000); await f.runner.reconcile(f.gymId);
    expect((await f.service.getInvoice(f.gymId, next.id)).payments).toHaveLength(1);
  });
  it('leaves lost create responses to reconciliation and never adopts another caller’s pending attempt', async () => {
    const f = await fixture(); f.provider.loseNextResponse('createCharge');
    await expect(f.service.charge(f.context, f.invoice.id)).rejects.toThrow();
    const createCharge = vi.spyOn(f.provider, 'createCharge');
    await expect(f.service.charge(f.context, f.invoice.id)).rejects.toMatchObject({ details: { reason: ['pending_attempt'] } });
    expect(createCharge).not.toHaveBeenCalled();
    f.clock.advance(16 * 60_000); await f.runner.reconcile(f.gymId);
    expect((await f.service.charge(f.context, f.invoice.id)).status).toBe('succeeded');
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).payments).toHaveLength(1);
    const next = await f.create(); f.provider.loseNextResponse('createCharge');
    await expect(f.service.charge(f.context, next.id)).rejects.toThrow();
    f.clock.advance(24 * 3600_000);
    const create = vi.spyOn(f.provider, 'createCharge').mockClear();
    await expect(f.service.charge(f.context, next.id)).rejects.toMatchObject({ code: 'conflict' });
    expect(create).not.toHaveBeenCalled();
  });
  it('records a check reference and a manual partial refund through the transitions', async () => {
    const f = await fixture();
    const payment = await f.service.manualPayment(f.context, f.invoice.id, { amountCents: 2500, currency: 'USD', method: 'check', reference: '204', paidAt: f.clock.now().toISOString() });
    expect(payment).toMatchObject({ method: 'check', reference: '204' });
    const refund = await f.service.refund(f.context, payment.id, { amountCents: 500, currency: 'USD', reason: 'Returned cash' });
    expect(refund).toMatchObject({ status: 'succeeded', reason: 'Returned cash' });
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe('partially_refunded');
    // No processor refund will ever name it.
    expect(await refundRows(payment.id, f)).toMatchObject([{ id: refund.id, taggedAt: null }]);
  });
  it('records the actual success time when looking up a delayed lost response', async () => {
    const f = await fixture(), paidAt = f.clock.now(); f.provider.loseNextResponse('confirmCharge');
    await expect(f.service.charge(f.context, f.invoice.id)).rejects.toThrow(); f.clock.advance(3 * 86400_000);
    await f.runner.reconcile(f.gymId);
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).payments[0]?.paidAt).toBe(paidAt.toISOString());
  });
  it('refuses mismatched manual money, duplicate cash, and unresolved card payments', async () => {
    const f = await fixture();
    await expect(f.service.manualPayment(f.context, f.invoice.id, { amountCents: 1, currency: 'USD', method: 'cash', paidAt: f.clock.now().toISOString() })).rejects.toMatchObject({ code: 'conflict' });
    await expect(f.service.manualPayment(f.context, f.paid.id, { amountCents: 2500, currency: 'USD', method: 'cash', paidAt: f.clock.now().toISOString() })).rejects.toMatchObject({ code: 'conflict' });
    f.provider.respondNextConfirmation('pending'); await f.service.charge(f.context, f.invoice.id);
    await expect(f.service.manualPayment(f.context, f.invoice.id, { amountCents: 2500, currency: 'USD', method: 'check', paidAt: f.clock.now().toISOString() })).rejects.toMatchObject({ code: 'conflict' });
    const other = await fixture();
    await expect(f.service.createOneOff(f.context, { source: 'custom', householdId: f.home.id, dueOn: '2026-10-25', description: 'Invalid', amountCents: 100, currency: 'CAD' })).rejects.toMatchObject({ code: 'conflict' });
    const tax = await factory('taxRates', other.gymId);
    await expect(f.service.createOneOff(f.context, { source: 'custom', householdId: f.home.id, dueOn: '2026-10-25', description: 'Invalid', amountCents: 100, currency: 'USD', taxRateIds: [tax.id] })).rejects.toMatchObject({ code: 'not_found' });
  });
  it('reserves refunds, reuses a lost-response reservation and prevents over-refunding', async () => {
    const f = await fixture(); await f.service.charge(f.context, f.invoice.id);
    const payment = (await f.service.getInvoice(f.gymId, f.invoice.id)).payments[0]!;
    const input = { amountCents: 1000, currency: 'USD', reason: 'Returned item' };
    f.provider.loseNextResponse('refund'); await expect(f.service.refund(f.context, payment.id, input)).rejects.toThrow();
    expect((await f.service.listRefunds(f.gymId, { paymentId: payment.id })).data[0]?.status).toBe('pending');
    expect((await f.service.refund(f.context, payment.id, input)).status).toBe('succeeded');
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe('partially_refunded');
    await expect(f.service.refund(f.context, payment.id, { ...input, amountCents: 2000 })).rejects.toMatchObject({ code: 'conflict' });
    await f.service.refund(f.context, payment.id, { ...input, amountCents: 1500 });
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe('refunded');
  });
  it.each([1, 2])('promotes and audits the newest of %i remaining cards, then charges it', async count => {
    const f = await fixture(), remaining = [];
    for (let index = 0; index < count; index++) remaining.push(await factory('paymentMethods', f.gymId, {
      householdId: f.home.id, processorId: `pm_remaining_${index}`, createdAt: new Date(`2026-10-${23 + index}T12:00:00Z`),
    }));
    const newest = remaining.at(-1)!;
    const removed = await f.service.revokeCard(f.context, f.home.id, f.card.id);
    expect(removed).toMatchObject({ id: f.card.id, isDefault: false, revokedAt: f.clock.now().toISOString() });
    const cards = (await f.service.listPaymentMethods(f.gymId, f.home.id, {})).data;
    expect(cards.filter(card => card.isDefault).map(card => card.id)).toEqual([newest.id]);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.default_changed')));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ targetType: 'payment_method', targetId: newest.id, after: { householdId: f.home.id },
      actorKind: 'user', actorUserId: f.user.id, occurredAt: f.clock.now() });
    expect(f.detachCard).toHaveBeenLastCalledWith(f.gymId, f.card.processorId);
    const charge = vi.spyOn(f.provider, 'createCharge');
    await f.service.charge(f.context, f.invoice.id);
    expect(charge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ paymentMethodId: newest.processorId }));
    expect((await f.service.getInvoice(f.gymId, f.invoice.id)).invoice.status).toBe('paid');
  });
  it('breaks equal creation-time ties by descending ID and ignores revoked cards and other households and gyms', async () => {
    const f = await fixture(), createdAt = new Date('2026-10-24T12:00:00Z');
    const first = await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_first', createdAt });
    const second = await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_second', createdAt });
    await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_revoked', revokedAt: f.clock.now(), createdAt: f.clock.now() });
    const sibling = await factory('households', f.gymId);
    const siblingCard = await factory('paymentMethods', f.gymId, { householdId: sibling.id, processorId: 'pm_sibling', createdAt: f.clock.now() });
    const other = await fixture();
    await f.service.revokeCard(f.context, f.home.id, f.card.id);
    const cards = await db.forGym(f.gymId, tx => tx.select().from(paymentMethods));
    const newest = [first.id, second.id].sort().at(-1)!;
    expect(cards.filter(card => card.isDefault).map(card => card.id)).toEqual([newest]);
    expect(cards.find(card => card.id === siblingCard.id)).toEqual(siblingCard);
    expect((await other.service.listPaymentMethods(other.gymId, other.home.id, {})).data[0]?.isDefault).toBe(true);
  });
  it('keeps the chosen default when removing a non-default card', async () => {
    const f = await fixture();
    const card = await factory('paymentMethods', f.gymId, { householdId: f.home.id });
    await f.service.revokeCard(f.context, f.home.id, card.id);
    expect((await f.service.listPaymentMethods(f.gymId, f.home.id, {})).data.filter(row => row.isDefault).map(row => row.id)).toEqual([f.card.id]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.default_changed')))).toHaveLength(0);
  });
  it('does not change a later chosen default or repeat audits when retrying a revoked card', async () => {
    const f = await fixture();
    const older = await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_older', createdAt: new Date('2026-10-23T12:00:00Z') });
    await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_newer', createdAt: new Date('2026-10-24T12:00:00Z') });
    await f.service.revokeCard(f.context, f.home.id, f.card.id);
    await f.service.setDefault(f.context, f.home.id, older.id);
    const before = await db.forGym(f.gymId, tx => tx.select().from(auditEvents));
    f.clock.advance(3_600_000);
    const retried = await f.service.revokeCard(f.context, f.home.id, f.card.id);
    expect(retried.revokedAt).toBe('2026-10-25T12:00:00.000Z');
    expect((await f.service.listPaymentMethods(f.gymId, f.home.id, {})).data.filter(row => row.isDefault).map(row => row.id)).toEqual([older.id]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents))).toHaveLength(before.length);
  });
  it.each([true, false])('rechecks default state under the household lock when the initial default flag was %s', async initialDefault => {
    const f = await fixture();
    const chosen = await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_chosen', createdAt: new Date('2026-10-23T12:00:00Z') });
    const newest = await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_newest', createdAt: new Date('2026-10-24T12:00:00Z') });
    if (!initialDefault) await f.service.setDefault(f.context, f.home.id, chosen.id);
    let calls = 0;
    const scope: typeof db.forGym = async (gymId, fn) => {
      // Another request commits between the ownership check and the removal transaction.
      if (++calls === 2) await f.service.setDefault(f.context, f.home.id, initialDefault ? chosen.id : f.card.id);
      return db.forGym(gymId, fn);
    };
    const service = createPaymentService({ ...f.options, scope });
    await service.revokeCard(f.context, f.home.id, f.card.id);
    expect((await f.service.listPaymentMethods(f.gymId, f.home.id, {})).data.filter(row => row.isDefault).map(row => row.id))
      .toEqual([initialDefault ? chosen.id : newest.id]);
  });
  it('rolls back the revocation, promotion and both audits together', async () => {
    const f = await fixture();
    await factory('paymentMethods', f.gymId, { householdId: f.home.id });
    const before = (await f.service.listPaymentMethods(f.gymId, f.home.id, {})).data;
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents));
    let calls = 0;
    const scope: typeof db.forGym = (gymId, fn) => db.forGym(gymId, async tx => {
      const result = await fn(tx);
      if (++calls === 2) throw new Error('Commit interrupted');
      return result;
    });
    await expect(createPaymentService({ ...f.options, scope }).revokeCard(f.context, f.home.id, f.card.id)).rejects.toThrow('Commit interrupted');
    expect((await f.service.listPaymentMethods(f.gymId, f.home.id, {})).data).toEqual(before);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents))).toHaveLength(audits.length);
    expect(f.detachCard).not.toHaveBeenCalled();
  });
  it('preserves the promoted default through a detach outage and its retry', async () => {
    const f = await fixture();
    const remaining = await factory('paymentMethods', f.gymId, { householdId: f.home.id });
    f.detachCard.mockRejectedValueOnce(Object.assign(new Error('Stripe unavailable'), { statusCode: 503 }));
    await expect(f.service.revokeCard(f.context, f.home.id, f.card.id)).rejects.toThrow('Stripe unavailable');
    await f.jobs.runNext();
    await f.service.revokeCard(f.context, f.home.id, f.card.id);
    expect((await f.service.listPaymentMethods(f.gymId, f.home.id, {})).data.filter(row => row.isDefault).map(row => row.id)).toEqual([remaining.id]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.default_changed')))).toHaveLength(1);
  });
  it('revokes the only card locally before detaching outside a transaction, retries an outage, and never charges the removed card', async () => {
    const f = await fixture(); f.detachCard.mockRejectedValueOnce(Object.assign(new Error('Stripe unavailable'), { statusCode: 503 }));
    await expect(f.service.revokeCard(f.context, f.home.id, f.card.id)).rejects.toThrow('Stripe unavailable');
    const card = (await f.service.listPaymentMethods(f.gymId, f.home.id, {})).data[0]!;
    expect(card).toMatchObject({ isDefault: false, revokedAt: f.clock.now().toISOString() });
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card.default_changed')))).toHaveLength(0);
    expect(JSON.stringify(card)).not.toContain('pm_4242');
    await expect(f.service.charge(f.context, f.invoice.id)).rejects.toMatchObject({ code: 'conflict' });
    await f.jobs.runNext(); expect(f.detachCard).toHaveBeenLastCalledWith(f.gymId, 'pm_4242');
    const sibling = await factory('households', f.gymId);
    await expect(f.service.revokeCard(f.context, sibling.id, f.card.id)).rejects.toMatchObject({ code: 'not_found' });
  });
  it('detaches with the billing-details flag only when the job asks for it (an erasure), never for a staff removal', async () => {
    const f = await fixture();
    await f.service.revokeCard(f.context, f.home.id, f.card.id);
    expect(f.detachCard).toHaveBeenLastCalledWith(f.gymId, 'pm_4242');
    await f.jobs.runNext(); expect(f.detachCard).toHaveBeenLastCalledWith(f.gymId, 'pm_4242');
    await f.jobs.enqueue(detachJob, { paymentMethodId: f.card.id, redactBillingDetails: true },
      { gymId: f.gymId, timezone: 'UTC', idempotencyKey: 'detach:erased:' + f.card.id });
    await f.jobs.runNext(); expect(f.detachCard).toHaveBeenLastCalledWith(f.gymId, 'pm_4242', { redactBillingDetails: true });
    // Anything but true is ignored (both for skipping an already recorded detach and for passing the option).
    const calls = f.detachCard.mock.calls.length;
    await f.jobs.enqueue(detachJob, { paymentMethodId: f.card.id, redactBillingDetails: 'yes' },
      { gymId: f.gymId, timezone: 'UTC', idempotencyKey: 'detach:other:' + f.card.id });
    await f.jobs.runNext(); expect(f.detachCard).toHaveBeenCalledTimes(calls);
    const other = await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_other', isDefault: false, revokedAt: f.clock.now() });
    await f.jobs.enqueue(detachJob, { paymentMethodId: other.id, redactBillingDetails: 'yes' },
      { gymId: f.gymId, timezone: 'UTC', idempotencyKey: 'detach:other:' + other.id });
    await f.jobs.runNext(); expect(f.detachCard).toHaveBeenLastCalledWith(f.gymId, 'pm_other');
  });
  it('queues a receipt and sends it using the shared notification delivery, respecting the email switch', async () => {
    const f = await fixture();
    expect(await f.service.resendReceipt(f.context, f.paid.id)).toEqual({ queued: true });
    await f.jobs.runNext(); expect(f.email.messages).toHaveLength(1); expect(f.email.messages[0]?.to).toBe('payer@example.invalid');
    await expect(f.service.resendReceipt(f.context, f.invoice.id)).rejects.toMatchObject({ code: 'conflict' });
  });
  it('creates and sends invoice-specific signed links without requiring the redemption page', async () => {
    const f = await fixture(), server = app(f, staff(f, 'front_desk'));
    const input = { purpose: 'pay_invoice' as const, householdId: f.home.id, invoiceId: f.invoice.id, expiresAt: '2026-11-01T12:00:00Z' };
    const response = await server.request(origin + linksContracts.createLink.path, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(input) });
    expect(response.status).toBe(200);
    const result = linksContracts.createLink.response.parse(await response.json()).data;
    expect(await f.links.resolve(f.gymId, result.token)).toMatchObject({ status: 'active', principal: { householdId: f.home.id, link: { purpose: 'pay_invoice', invoiceId: f.invoice.id } } });
    expect(JSON.stringify(await db.forGym(f.gymId, tx => tx.select().from(signedLinks)))).not.toContain(result.token);
    await f.links.send(f.context, { ...input, sendGeneration: uuidv7() }); expect(f.email.messages[0]?.text).toContain(origin + '/l/');
    const sibling = await factory('households', f.gymId);
    await expect(f.links.create(f.context, { ...input, householdId: sibling.id })).rejects.toMatchObject({ code: 'not_found' });
  });
  it('refuses setting a bank account the gym currency cannot charge or an unmandated CAD PAD as default, and reports canBeDefault in the staff list', async () => {
    const defaultIds = async (f: Fixture) => (await db.forGym(f.gymId, tx => tx.select({ id: paymentMethods.id, isDefault: paymentMethods.isDefault })
      .from(paymentMethods).where(eq(paymentMethods.householdId, f.home.id)))).filter(row => row.isDefault).map(row => row.id);
    const defaultAudits = (f: Fixture) => db.forGym(f.gymId, tx => tx.select().from(auditEvents)
      .where(eq(auditEvents.action, 'billing.card.default_changed')));

    const cad = await fixture('CAD');
    const usBank = await factory('paymentMethods', cad.gymId, { householdId: cad.home.id, processorId: 'pm_us', type: 'us_bank_account', last4: '6789' });
    const unmandatedPad = await factory('paymentMethods', cad.gymId, { householdId: cad.home.id, processorId: 'pm_pad_nomandate', type: 'acss_debit', mandateId: null, last4: '1111' });
    const mandatedPad = await factory('paymentMethods', cad.gymId, { householdId: cad.home.id, processorId: 'pm_pad_ok', type: 'acss_debit', mandateId: 'mandate_cad', last4: '2222' });
    const secondCard = await factory('paymentMethods', cad.gymId, { householdId: cad.home.id, processorId: 'pm_card_2', last4: '3333' });
    const revoked = await factory('paymentMethods', cad.gymId, { householdId: cad.home.id, processorId: 'pm_revoked', revokedAt: cad.clock.now(), last4: '4444' });

    const listed = (await cad.service.listPaymentMethods(cad.gymId, cad.home.id, {})).data;
    const byId = new Map(listed.map(row => [row.id, row]));
    expect(byId.get(cad.card.id)?.canBeDefault).toBe(true);
    expect(byId.get(secondCard.id)?.canBeDefault).toBe(true);
    expect(byId.get(mandatedPad.id)?.canBeDefault).toBe(true);
    expect(byId.get(usBank.id)?.canBeDefault).toBe(false);
    expect(byId.get(unmandatedPad.id)?.canBeDefault).toBe(false);
    expect(byId.get(revoked.id)).toBeDefined();
    expect('canBeDefault' in byId.get(revoked.id)!).toBe(false);

    await expect(cad.service.setDefault(cad.context, cad.home.id, usBank.id))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['payment_method_currency'] } });
    expect(await defaultIds(cad)).toEqual([cad.card.id]);
    expect(await defaultAudits(cad)).toHaveLength(0);

    await expect(cad.service.setDefault(cad.context, cad.home.id, unmandatedPad.id))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['payment_method_mandate'] } });
    expect(await defaultIds(cad)).toEqual([cad.card.id]);
    expect(await defaultAudits(cad)).toHaveLength(0);

    const setPad = await cad.service.setDefault(cad.context, cad.home.id, mandatedPad.id);
    expect(setPad).toMatchObject({ id: mandatedPad.id, isDefault: true });
    expect('canBeDefault' in setPad).toBe(false);
    expect(await defaultIds(cad)).toEqual([mandatedPad.id]);
    expect(await defaultAudits(cad)).toHaveLength(1);

    const setCard = await cad.service.setDefault(cad.context, cad.home.id, secondCard.id);
    expect(setCard).toMatchObject({ id: secondCard.id, isDefault: true });
    expect('canBeDefault' in setCard).toBe(false);
    expect(await defaultIds(cad)).toEqual([secondCard.id]);
    expect(await defaultAudits(cad)).toHaveLength(2);

    const usd = await fixture('USD');
    const usdPad = await factory('paymentMethods', usd.gymId, { householdId: usd.home.id, processorId: 'pm_usd_pad', type: 'acss_debit', mandateId: 'mandate_cad', last4: '5555' });
    const usdBank = await factory('paymentMethods', usd.gymId, { householdId: usd.home.id, processorId: 'pm_usd_bank', type: 'us_bank_account', mandateId: null, last4: '6666' });
    await expect(usd.service.setDefault(usd.context, usd.home.id, usdPad.id))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['payment_method_currency'] } });
    expect(await defaultIds(usd)).toEqual([usd.card.id]);
    expect(await defaultAudits(usd)).toHaveLength(0);

    await expect(usd.service.setDefault(usd.context, usd.home.id, usdBank.id)).resolves.toMatchObject({ id: usdBank.id, isDefault: true });
    expect(await defaultIds(usd)).toEqual([usdBank.id]);
    expect(await defaultAudits(usd)).toHaveLength(1);

    const eur = await fixture('EUR');
    const eurUsBank = await factory('paymentMethods', eur.gymId, { householdId: eur.home.id, processorId: 'pm_eur_us', type: 'us_bank_account', last4: '7777' });
    const eurPad = await factory('paymentMethods', eur.gymId, { householdId: eur.home.id, processorId: 'pm_eur_pad', type: 'acss_debit', mandateId: 'mandate_cad', last4: '8888' });
    await expect(eur.service.setDefault(eur.context, eur.home.id, eurUsBank.id))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['payment_method_currency'] } });
    await expect(eur.service.setDefault(eur.context, eur.home.id, eurPad.id))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['payment_method_currency'] } });
    expect(await defaultIds(eur)).toEqual([eur.card.id]);
    expect(await defaultAudits(eur)).toHaveLength(0);
  });
});
