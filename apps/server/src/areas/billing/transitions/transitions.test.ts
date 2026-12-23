// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
// eslint-disable-next-line database/system-tables -- One test holds a settings save open and reads backend PIDs to verify the failure waits for it.
import { and, asc, eq, sql } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Tests turn billing off on the gym row the way a settings save does.
import { auditEvents, gyms, households, invoiceLineItems, invoices, members, memberships, paymentAttempts, paymentMethods, payments, refunds, signedLinks, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../../core/clock.js';
import { setLogSink } from '../../../core/log.js';
import { FakePayments, normalizeChargeOutcome } from '../../../infra/payments/index.js';
import { FakeJobs } from '../../../infra/jobs/index.js';
import { DeliveryError, FakeEmail } from '../../../infra/email/index.js';
import { StripePayments } from '../../../infra/payments/stripe.js';
import { replayTransport } from '../../../infra/payments/transport.js';
import type { Tape } from '../../../infra/payments/recording.js';
import { createGymSettingsAccessor } from '../../settings/settings.js';
import { createMembershipService } from '../memberships.js';
import { createPaymentService } from '../payments.js';
import { createSignedLinksService } from '../../links/service.js';
import { createInvoiceTransitions } from './index.js';
import { formatMinorUnits } from '@plaingym/shared/money';
import { refundStatusSchema } from '@plaingym/shared/contracts';
import { createDisputeRefundWriter } from '../disputes-refunds.js';
import { createTransitionEffects } from './effects.js';
import { createTransitionJobs } from './transitions.jobs.js';
import { createTransitionNotifications } from './notifications.js';
import { applyChargeOutcome } from './outcomes.js';
import type { TransitionEffect } from './store.js';
import { readEffectEvents, readEffects, readEffectWork, seedEffect, seedEffectEvent, type EffectFilter } from './effects.test-helper.js';
import { refundRetryWindowMs, refundSettleSkewMs } from './lapsed-refunds.js';
import { invoiceTransitionsContract } from '../../../core/interfaces/invoice-transitions.contract.js';
import type { InvoiceEffect } from '../../../core/interfaces/invoice-transitions.js';
import { registerBillingWebhookHandlers } from '../webhooks/handlers/index.js';
import type { WebhookHandler } from '../webhooks/inbox.js';
import type { ChargeMode } from '../runner/eligibility.js';

const db = useTestDatabase(), factory = createFactories(db);
const gymEffects = (f: { gymId: string }, filter: EffectFilter = {}) => readEffects(db.forGym, f.gymId, filter);
type Notice = NonNullable<TransitionEffect['notice']>;
it.each([[32, 'CAD'], [1255, 'KWD']] as const)('sends manual payment guidance for %s %s without minting pay links', async (amountCents, currency) => {
  const f = await fixture('cycle', currency);
  for (const actionRequired of [false, true]) await f.notifications.dunning({ gymId: f.gymId, generation: uuidv7(),
    invoice: { ...f.invoice, kind: 'cycle', status: 'open', paidAt: null, number: f.invoice.number!, amountCents }, actionRequired });
  expect(f.email.messages).toHaveLength(2);
  for (const message of f.email.messages) {
    expect(message.text).toContain('Contact the gym to arrange a manual payment');
    expect(message.text).not.toContain('/l/');
    expect(message.html).not.toContain('/l/');
  }
  expect(await db.forGym(f.gymId, tx => tx.select().from(signedLinks))).toHaveLength(0);
});
async function fixture(kind: 'cycle' | 'one_off' = 'cycle', currency = 'CAD',
  { attemptNumber = 1, savedPaymentMethod = 'pm_test', reservedMode = null }:
    { attemptNumber?: number; savedPaymentMethod?: string; reservedMode?: ChargeMode | null } = {}) {
  const gymId = uuidv7();
  await factory('gyms', gymId, { currency, timezone: 'America/Los_Angeles', billingEnabled: true, memberEmailsEnabled: true });
  const clock = new TestClock('2028-03-10T17:00:00Z'), context = { gymId, actor: { kind: 'system' as const } };
  const household = await factory('households', gymId, { email: 'payer@example.invalid', stripeCustomerId: 'cus_test' });
  const member = await factory('members', gymId, { householdId: household.id, email: household.email });
  const plan = await factory('plans', gymId, { currency });
  const membership = await factory('memberships', gymId, { householdId: household.id, memberId: member.id, planId: plan.id, currency });
  const invoice = await factory('invoices', gymId, { householdId: household.id, kind, status: 'open', number: 1, currency,
    dueOn: '2028-03-10', periodStartsOn: '2028-03-10', periodEndsOn: '2028-04-10' });
  await factory('invoiceLineItems', gymId, { householdId: household.id, invoiceId: invoice.id, membershipId: membership.id, kind: 'membership', currency });
  const provider = new FakePayments(gymId, clock);
  const attemptId = uuidv7();
  const intent = await provider.createCharge({ amount: invoice.amountCents, currency: currency.toLowerCase(), customerId: 'cus_test', paymentMethodId: savedPaymentMethod,
    invoiceId: invoice.id, attemptId, idempotencyKey: `${invoice.id}:${attemptNumber}:create` });
  const attempt = await factory('paymentAttempts', gymId, { id: attemptId, invoiceId: invoice.id, attemptNumber, savedPaymentMethod, paymentIntentId: intent.id,
    reservedMode });
  const options = { scope: db.forGym, clock }, transitions = createInvoiceTransitions(options);
  const settings = createGymSettingsAccessor({ scope: db.forGym });
  const lifecycle = createMembershipService({ ...options, settings });
  const jobs = new FakeJobs(clock), email = new FakeEmail(), retry = vi.fn(async () => {});
  const notifications = createTransitionNotifications({ ...options, settings,
    async prepare() { return { email, origin: 'https://gym.example.invalid' }; }, async staffRecipients() { return ['staff@example.invalid']; } });
  const effectOptions = { ...options, jobs, settings, transitions, memberships: lifecycle, async payments() { return provider; }, notifications, retry };
  const effects = createTransitionEffects(effectOptions);
  for (const job of createTransitionJobs(() => effects)) jobs.handle(job.id, job.handler);
  // Made after `manual` is recorded, so beside it this is an ordinary duplicate.
  const success = { method: 'card' as const, invoiceId: invoice.id, paymentId: uuidv7(), attemptId, paymentIntentId: intent.id,
    chargeId: 'ch_' + intent.id, amountCents: invoice.amountCents, currency, paidAt: new Date(clock.now().getTime() + 1000).toISOString() };
  const failure = { invoiceId: invoice.id, attemptId, paymentIntentId: intent.id, outcome: 'failed' as const };
  const manual = { invoiceId: invoice.id, paymentId: uuidv7(), amountCents: invoice.amountCents, currency,
    paidAt: clock.now().toISOString(), method: 'cash' as const, reference: 'receipt-1' };
  const read = async () => db.forGym(gymId, async tx => ({
    invoice: (await tx.select().from(invoices).where(eq(invoices.id, invoice.id)))[0]!,
    payments: await tx.select().from(payments), refunds: await tx.select().from(refunds), attempts: await tx.select().from(paymentAttempts),
    // In the order written: tests compare two reads, and PostgreSQL may change its plan between them.
    audits: await tx.select().from(auditEvents).orderBy(asc(auditEvents.id)),
  }));
  const drain = async () => { await effects.publish(gymId); while (await jobs.runNext()) { /* all currently due work */ } };
  return { gymId, clock, context, household, member, membership, invoice, provider, attempt, options, transitions, settings,
    lifecycle, jobs, email, retry, notifications, effectOptions, effects, success, failure, manual, read, drain };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const stateEvents = (f: Awaited<ReturnType<Fixture['read']>>) => f.audits.filter(a => a.targetType === 'invoice' && a.action !== 'billing.invoice.dunning_started');
async function succeed(f: Fixture) { await f.provider.confirmCharge(f.success.paymentIntentId, { idempotencyKey: `${f.invoice.id}:1:confirm` }); }

describe('invoice transitions with real PostgreSQL', () => {
  it.each(['4242', '0341', '3184'])('applies the recorded synthetic Stripe API fixture for card %s through the real adapter', async card => {
    const f = await fixture();
    const stored = JSON.parse(await readFile(new URL('../../../infra/payments/stripe.synthetic.json', import.meta.url), 'utf8')) as { tapes: Record<string, Tape> };
    // Bind only fixture identifiers and money to this test's isolated gym; preserve all provider lifecycle data.
    const tape = JSON.parse(JSON.stringify(stored.tapes[`extended > normalizes card ${card} after the setup fixture`]), (key, value: unknown) => {
      if (key === 'attempt_id') return f.attempt.id;
      if (key === 'amount') return 10000;
      if (key === 'currency') return 'cad';
      return typeof value === 'string' ? value.replaceAll('00000000-0000-7000-8000-000000000001', f.gymId)
        .replaceAll('invoice_fixture', f.invoice.id) : value;
    }) as Tape;
    const transport = replayTransport(tape, f.gymId);
    const provider = new StripePayments(f.gymId, { transport, webhookSecret: 'fixture-signing-secret', clock: f.clock });
    const created = await provider.createCharge({ amount: 10000, currency: 'cad', customerId: 'cus_fixture', paymentMethodId: `pm_${card}`,
      invoiceId: f.invoice.id, attemptId: f.attempt.id, idempotencyKey: `${f.invoice.id}:1:create` });
    const outcome = await provider.confirmCharge(created.id, { idempotencyKey: `${f.invoice.id}:1:create:confirm` });
    const reread = await provider.findCharge({ kind: 'charge', id: created.id });
    transport.assertConsumed();
    expect((await applyChargeOutcome(f.transitions, f.context, { ...f.success, chargeId: 'ch_2' }, outcome))?.outcome).toBe('applied');
    expect((await applyChargeOutcome(f.transitions, f.context, { ...f.success, paymentId: uuidv7(), chargeId: 'ch_2' }, reread))?.outcome).toBe('ignored');
    expect((await f.read()).invoice.status).toBe(card === '4242' ? 'paid' : 'past_due');
    expect((await f.read()).attempts[0]!.status).toBe(card === '4242' ? 'succeeded' : card === '3184' ? 'requires_action' : 'failed');
  });
  it('sends a zero-decimal gym\'s receipt in whole yen', async () => {
    const f = await fixture('cycle', 'JPY');
    expect(f.invoice).toMatchObject({ amountCents: 10000, currency: 'JPY' });
    expect((await f.transitions.manualPayment(f.context, f.manual)).outcome).toBe('applied');
    await f.drain();
    expect(f.email.messages).toHaveLength(1);
    const [receipt] = f.email.messages;
    expect(receipt!.subject).toContain('Receipt');
    expect(receipt!.text).toContain('¥10,000'); expect(receipt!.html).toContain('¥10,000');
    expect(receipt!.text).not.toMatch(/¥100(?![,\d])/);
  });
  it.each(['runner first', 'webhook first'])('records one payment, activation and receipt with %s and different local IDs', async order => {
    const f = await fixture(); await succeed(f);
    const first = order === 'runner first' ? f.success : { ...f.success, paymentId: uuidv7() };
    const second = order === 'runner first' ? { ...f.success, paymentId: uuidv7() } : f.success;
    expect((await f.transitions.cardSucceeded(f.context, first)).outcome).toBe('applied');
    expect((await f.transitions.cardSucceeded(f.context, second)).outcome).toBe('ignored');
    expect((await f.transitions.cardSucceeded(f.context, first)).outcome).toBe('ignored');
    await f.drain(); await f.drain();
    const rows = await f.read();
    expect(rows.payments).toHaveLength(1); expect(stateEvents(rows)).toHaveLength(1);
    expect(rows.invoice.status).toBe('paid'); expect(rows.attempts[0]!.status).toBe('succeeded');
    expect(await f.lifecycle.get(f.gymId, f.membership.id)).toMatchObject({ status: 'active', revision: 2 });
    expect(f.email.messages).toHaveLength(1); expect(f.email.messages[0]!.subject).toContain('Receipt');
    expect(rows.audits.filter(row => row.action === 'billing.membership.activated')).toHaveLength(1);
  });
  it('replays a failure once, emits signed dunning links, and schedules days 3/7 across DST', async () => {
    const f = await fixture();
    expect((await f.transitions.cardFailed(f.context, f.failure)).invoice.status).toBe('past_due');
    expect((await f.transitions.cardFailed(f.context, f.failure)).outcome).toBe('ignored');
    await Promise.all([f.effects.publish(f.gymId), f.effects.publish(f.gymId)]);
    await f.drain();
    expect(f.email.messages).toHaveLength(1); expect(stateEvents(await f.read())).toHaveLength(1);
    const retryJobs = f.jobs.jobs.filter(job => job.runAt > f.clock.now());
    expect(retryJobs.map(job => job.runAt.toISOString()).sort()).toEqual(['2028-03-13T16:00:00.000Z', '2028-03-17T16:00:00.000Z']);
    const tokens = [...f.email.messages[0]!.text.matchAll(/https:\/\/gym.example.invalid\/l\/([\w-]+)/g)].map(m => m[1]!);
    expect(tokens).toHaveLength(2);
    const links = createSignedLinksService(f.options);
    expect(await links.resolve(f.gymId, tokens[0]!)).toMatchObject({ status: 'active', principal: { householdId: f.household.id,
      link: { purpose: 'pay_invoice', invoiceId: f.invoice.id } } });
    expect(await links.resolve(f.gymId, tokens[1]!)).toMatchObject({ status: 'active', principal: { link: { purpose: 'update_card' } } });
    expect(JSON.stringify((await f.read()).audits)).not.toContain(tokens[0]);
  });
  it('serializes concurrent runner/webhook successes and concurrent failures', async () => {
    const f = await fixture();
    expect((await Promise.all([f.transitions.cardSucceeded(f.context, f.success),
      f.transitions.cardSucceeded(f.context, { ...f.success, paymentId: uuidv7() })])).map(r => r.outcome).sort()).toEqual(['applied', 'ignored']);
    expect((await f.read()).payments).toHaveLength(1); expect(stateEvents(await f.read())).toHaveLength(1);
    const failed = await fixture();
    expect((await Promise.all([failed.transitions.cardFailed(failed.context, failed.failure),
      failed.transitions.cardFailed(failed.context, failed.failure)])).map(r => r.outcome).sort()).toEqual(['applied', 'ignored']);
    expect(stateEvents(await failed.read())).toHaveLength(1);
    expect(await gymEffects(failed)).toHaveLength(3);
  });
  it.each([
    { code: 'authentication_required' },
    { raw: { code: 'authentication_required' } },
    { error: { payment_intent: { last_payment_error: { code: 'authentication_required' } } } },
    { payment_intent: { last_payment_error: { code: 'authentication_required' } } },
  ])('routes thrown authentication_required shape %j through the fake and into action-needed', async error => {
    const f = await fixture(); f.provider.respondNextConfirmation({ error });
    const outcome = await f.provider.confirmCharge(f.success.paymentIntentId, { idempotencyKey: 'confirm' });
    expect(outcome.status).toBe('action_required');
    await applyChargeOutcome(f.transitions, f.context, f.success, outcome); await f.drain();
    expect((await f.read()).attempts[0]).toMatchObject({ status: 'requires_action', declineCode: 'authentication_required' });
    expect((await f.read()).invoice.status).toBe('past_due'); expect(f.email.messages[0]!.subject).toContain('Authentication');
    await f.transitions.cardFailed(f.context, f.failure);
    expect((await f.read()).attempts[0]!.status).toBe('requires_action');
  });
  it.each(['requires_action', 'requires_payment_method'])('recognizes provider %s with authentication_required in last_payment_error', async status => {
    const f = await fixture();
    const outcome = normalizeChargeOutcome({ id: f.success.paymentIntentId, status, amount: 10000, currency: 'cad',
      customerId: 'cus_test', metadata: { gymId: f.gymId, invoiceId: f.invoice.id, attemptId: f.attempt.id },
      last_payment_error: { code: 'authentication_required' } });
    await applyChargeOutcome(f.transitions, f.context, f.success, outcome); await f.drain();
    expect((await f.read()).attempts[0]!.status).toBe('requires_action'); expect(f.email.messages[0]!.subject).toContain('Authentication');
  });
  it.each(['failed', 'requires_action', 'canceled'] as const)('ignores late %s after payment and cancels queued dunning/retries', async outcome => {
    const f = await fixture(); await f.transitions.cardFailed(f.context, f.failure);
    await f.transitions.cardSucceeded(f.context, f.success);
    await f.transitions.cardFailed(f.context, { ...f.failure, outcome }); await f.drain();
    f.clock.set('2028-03-25T17:00:00Z'); await f.drain();
    expect((await f.read()).invoice.status).toBe('paid'); expect(f.retry).not.toHaveBeenCalled();
    expect(f.email.messages).toHaveLength(1); expect(f.email.messages[0]!.subject).toContain('Receipt');
    expect((await f.read()).attempts[0]!.status).toBe('succeeded');
  });
  it('records old attempt diagnostics without changing an invoice or scheduling obsolete dunning', async () => {
    const f = await fixture(); await f.transitions.cardFailed(f.context, f.failure);
    await factory('paymentAttempts', f.gymId, { invoiceId: f.invoice.id, attemptNumber: 2, paymentIntentId: 'pi_new' });
    const before = await f.read();
    expect((await f.transitions.cardFailed(f.context, { ...f.failure, outcome: 'requires_action' })).outcome).toBe('ignored');
    const after = await f.read();
    expect(after.invoice).toEqual(before.invoice);
    expect(await gymEffects(f)).toHaveLength(3);
    expect(after.attempts.find(a => a.id === f.attempt.id)!.status).toBe('requires_action');
    await f.drain(); expect(f.email.messages).toEqual([]);
  });
  /** A one-off whose attempt the runner reserved in this mode; staff charges carry `staff`. */
  const reserved = (reservedMode: ChargeMode) => fixture('one_off', 'CAD', { reservedMode });
  const created = (f: Fixture) => readEffectWork(db.forGym, f.gymId);
  it('keeps a past-due assignment invoice past due and notified when a later card retry declines', async () => {
    const f = await reserved('retry');
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'past_due' }).where(eq(invoices.id, f.invoice.id)));
    expect((await f.transitions.cardFailed(f.context, f.failure)).invoice.status).toBe('past_due');
    expect(await gymEffects(f, { kind: 'dunning' })).toHaveLength(1);
    await f.drain();
    expect(f.email.messages).toMatchObject([{ to: 'payer@example.invalid', subject: 'Payment needed for invoice 1' }]);
    expect((await f.read()).invoice.status).toBe('past_due');
  });
  it('counts only bank attempts that reached the bank toward the three-attempt cap', async () => {
    const f = await fixture('cycle', 'USD', { attemptNumber: 3, savedPaymentMethod: 'pm_bank' });
    await factory('paymentMethods', f.gymId, { householdId: f.household.id, processorId: 'pm_bank', type: 'us_bank_account', isDefault: true });
    for (const [attemptNumber, declineCode] of [[1, 'create_abandoned'], [2, 'confirm_abandoned']] as const)
      await factory('paymentAttempts', f.gymId, { invoiceId: f.invoice.id, attemptNumber, savedPaymentMethod: 'pm_bank', status: 'failed', declineCode });
    expect((await f.transitions.cardFailed(f.context, { ...f.failure, outcome: 'insufficient_funds' })).invoice.status).toBe('past_due');
    const { audits } = await f.read();
    expect(audits.filter(a => a.action === 'billing.invoice.retries_stopped')).toHaveLength(0);
    expect((await gymEffects(f, { kind: 'retry' })).length).toBeGreaterThan(0);
  });
  it('keeps paid final while closing a still-pending attempt on failure', async () => {
    const f = await fixture(); await f.transitions.manualPayment(f.context, f.manual);
    expect((await f.transitions.cardFailed(f.context, f.failure)).outcome).toBe('ignored');
    expect((await f.read()).invoice.status).toBe('paid'); expect((await f.read()).attempts[0]!.status).toBe('failed');
    // Once resolved, a later outcome for it on the paid invoice changes nothing.
    const before = await f.read();
    await f.transitions.cardFailed(f.context, { ...f.failure, outcome: 'requires_action' });
    expect(await f.read()).toEqual(before);
    expect(await gymEffects(f)).toHaveLength(2);
  });
  it('never downgrades a paid invoice for a later attempt or an old created/pending snapshot', async () => {
    const f = await fixture(); await f.transitions.cardSucceeded(f.context, f.success);
    const attempt = await factory('paymentAttempts', f.gymId, { invoiceId: f.invoice.id, attemptNumber: 2, paymentIntentId: 'pi_later' });
    const before = (await f.read()).invoice;
    await f.transitions.cardFailed(f.context, { ...f.failure, attemptId: attempt.id, paymentIntentId: 'pi_later', outcome: 'requires_action' });
    const pending = normalizeChargeOutcome({ id: f.success.paymentIntentId, status: 'requires_confirmation', amount: 10000, currency: 'cad',
      customerId: 'cus_test', metadata: { gymId: f.gymId, invoiceId: f.invoice.id } });
    expect(await applyChargeOutcome(f.transitions, f.context, f.success, pending)).toBeNull();
    expect((await f.read()).invoice).toEqual(before);
    expect((await f.read()).attempts.find(a => a.id === attempt.id)!.status).toBe('requires_action');
  });
  it.each(['failed', 'requires_action', 'canceled'] as const)('one-off %s stays open and never creates dunning or retry work', async outcome => {
    const f = await fixture('one_off');
    // Only a cancelled action-needed attempt is a decline; a never-confirmed one leaves the invoice alone (below).
    if (outcome === 'canceled') await f.transitions.cardFailed(f.context, { ...f.failure, outcome: 'requires_action' });
    await f.transitions.cardFailed(f.context, { ...f.failure, outcome }); await f.drain();
    expect((await f.read()).invoice.status).toBe('open'); expect(f.jobs.jobs).toEqual([]); expect(f.email.messages).toEqual([]);
    expect(await gymEffects(f)).toEqual([]);
  });
  describe('a saved method the processor no longer has', () => {
    async function unusable() {
      const f = await fixture();
      await db.forGym(f.gymId, tx => tx.update(paymentAttempts).set({ paymentIntentId: null }).where(eq(paymentAttempts.id, f.attempt.id)));
      await factory('paymentMethods', f.gymId, { householdId: f.household.id, processorId: 'pm_test', isDefault: true });
      const methods = () => db.forGym(f.gymId, tx => tx.select().from(paymentMethods));
      return { f, methods, request: { invoiceId: f.invoice.id, attemptId: f.attempt.id, paymentIntentId: null, outcome: 'method_unusable' as const } };
    }
    it('leaves an attempt a reconciler already abandoned, its invoice and the saved method as they are', async () => {
      const { f, methods, request } = await unusable();
      await db.forGym(f.gymId, tx => tx.update(paymentAttempts).set({ status: 'failed', declineCode: 'create_abandoned', resolvedAt: f.clock.now() })
        .where(eq(paymentAttempts.id, f.attempt.id)));
      const before = await f.read(), saved = await methods();
      expect(await f.transitions.cardFailed(f.context, request)).toMatchObject({ outcome: 'ignored', invoice: { status: 'open' } });
      const after = await f.read();
      expect(after.attempts).toEqual(before.attempts);
      expect(after.attempts[0]).toMatchObject({ status: 'failed', declineCode: 'create_abandoned' });
      expect(after.invoice.status).toBe('open');
      expect(after.audits).toEqual(before.audits);
      expect(await methods()).toEqual(saved);
      expect(saved[0]).toMatchObject({ revokedAt: null, isDefault: true });
    });
    it('applies two concurrent failures once: one revocation and one dunning effect', async () => {
      const { f, methods, request } = await unusable();
      expect((await Promise.all([f.transitions.cardFailed(f.context, request), f.transitions.cardFailed(f.context, request)]))
        .map(result => result.outcome).sort()).toEqual(['applied', 'ignored']);
      const rows = await f.read();
      expect(rows.invoice.status).toBe('past_due');
      expect(rows.attempts[0]).toMatchObject({ status: 'failed', declineCode: 'method_unusable', paymentIntentId: null });
      expect(rows.audits.filter(a => a.action === 'billing.payment_method.revoked')).toHaveLength(1);
      expect(await gymEffects(f, { kind: 'dunning' })).toHaveLength(1);
      expect((await methods())[0]).toMatchObject({ revokedAt: f.clock.now(), isDefault: false });
    });
    const states = {
      void: (f: Fixture) => db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'void' }).where(eq(invoices.id, f.invoice.id))),
      paid: (f: Fixture) => db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'paid', paidAt: f.clock.now() }).where(eq(invoices.id, f.invoice.id))),
      superseded: async (f: Fixture) => {
        await factory('paymentAttempts', f.gymId, { invoiceId: f.invoice.id, attemptNumber: 2, savedPaymentMethod: 'pm_second',
          status: 'failed', resolvedAt: f.clock.now() });
      },
    } as const;
    it.each(Object.keys(states) as (keyof typeof states)[])('revokes the method on a %s attempt without moving its invoice', async state => {
      const { f, methods, request } = await unusable();
      await factory('paymentMethods', f.gymId, { householdId: f.household.id, processorId: 'pm_second', isDefault: false });
      await states[state](f);
      const before = (await f.read()).invoice;
      expect(await f.transitions.cardFailed(f.context, request)).toMatchObject({ outcome: 'recorded' });
      const rows = await f.read();
      expect(rows.attempts.find(a => a.id === f.attempt.id)).toMatchObject({ status: 'failed', declineCode: 'method_unusable', paymentIntentId: null });
      expect(rows.invoice).toEqual(before);
      expect(rows.audits.filter(a => a.action === 'billing.payment_method.revoked')).toHaveLength(1);
      expect(await gymEffects(f)).toEqual([]);
      const saved = await methods();
      expect(saved.find(m => m.processorId === 'pm_test')).toMatchObject({ revokedAt: f.clock.now(), isDefault: false });
      expect(saved.find(m => m.processorId === 'pm_second')).toMatchObject({ revokedAt: null, isDefault: true });
    });
    const changes = {
      needs_review: (f: Fixture) => db.forGym(f.gymId, tx => tx.update(invoices).set({ needsReview: true }).where(eq(invoices.id, f.invoice.id))),
      checkout: (f: Fixture) => db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutSessionId: 'cs_test' }).where(eq(invoices.id, f.invoice.id))),
      customer_changed: (f: Fixture) => db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_other' })
        .where(eq(households.id, f.household.id))),
      method_revoked: (f: Fixture) => db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ revokedAt: f.clock.now(), isDefault: false })),
      method_gone: (f: Fixture) => db.forGym(f.gymId, tx => tx.delete(paymentMethods)),
      billing_disabled: (f: Fixture) => db.forGym(f.gymId, tx => tx.update(gyms).set({ billingEnabled: false }).where(eq(gyms.id, f.gymId))),
    } as const;
    it.each(Object.keys(changes) as (keyof typeof changes)[])('only closes the attempt when %s under the locks', async change => {
      const { f, methods, request } = await unusable();
      await changes[change](f);
      const before = await f.read(), saved = await methods();
      expect(await f.transitions.cardFailed(f.context, request))
        .toMatchObject({ outcome: 'abandoned', reason: change === 'billing_disabled' ? 'billing_disabled' : 'collection_changed' });
      const rows = await f.read();
      expect(rows.attempts).toMatchObject([{ id: f.attempt.id, status: 'failed', declineCode: 'create_abandoned', resolvedAt: f.clock.now() }]);
      expect(rows.audits.filter(a => a.action === 'billing.runner.create_abandoned'))
        .toMatchObject([{ targetType: 'payment_attempt', targetId: f.attempt.id, after: { invoiceId: f.invoice.id } }]);
      expect(rows.audits.filter(a => ['billing.payment_method.revoked', 'billing.payment_method.unsaved_revoked', 'billing.attempt.resolved',
        'billing.invoice.payment_failed'].includes(a.action))).toEqual([]);
      expect(await gymEffects(f)).toEqual([]);
      expect(rows.invoice).toEqual(before.invoice);
      expect(await methods()).toEqual(saved);
      expect(await f.transitions.cardFailed(f.context, request)).toMatchObject({ outcome: 'ignored' });
      expect(await f.read()).toEqual(rows);
    });
    it('sees billing turned off by a settings save that held the gym row when it started', async () => {
      const { f, methods, request } = await unusable();
      const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
      const holder = db.forGym(f.gymId, async tx => {
        // eslint-disable-next-line database/system-tables -- The holder's backend PID, for the lock-wait probe.
        const { pid } = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!;
        await tx.update(gyms).set({ billingEnabled: false }).where(eq(gyms.id, f.gymId));
        locked.resolve(pid);
        await release.promise;
      });
      const pid = await locked.promise;
      let finished = false;
      const failing = f.transitions.cardFailed(f.context, request).finally(() => { finished = true; });
      try {
        let sawWait = false;
        const deadline = Date.now() + 5000;
        while (!sawWait && !finished && Date.now() < deadline) {
          // eslint-disable-next-line database/system-tables -- The lock-wait probe.
          sawWait = (await db.system.db.execute<{ n: number }>(
            sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`))[0]!.n > 0;
          if (!sawWait) await new Promise(resolve => setTimeout(resolve, 10));
        }
        expect(sawWait).toBe(true);
        expect(finished).toBe(false);
      } finally {
        release.resolve();
      }
      await holder;
      expect(await failing).toMatchObject({ outcome: 'abandoned', reason: 'billing_disabled', invoice: { status: 'open' } });
      const rows = await f.read();
      expect(rows.invoice.status).toBe('open');
      expect(rows.attempts[0]).toMatchObject({ status: 'failed', declineCode: 'create_abandoned' });
      expect((await methods())[0]).toMatchObject({ revokedAt: null, isDefault: true });
    });
    async function expectRecorded(f: Fixture, methods: () => Promise<(typeof paymentMethods.$inferSelect)[]>,
      request: Awaited<ReturnType<typeof unusable>>['request']) {
      const before = (await f.read()).invoice;
      expect(await f.transitions.cardFailed(f.context, request)).toMatchObject({ outcome: 'recorded' });
      const rows = await f.read();
      expect(rows.attempts[0]).toMatchObject({ status: 'failed', declineCode: 'method_unusable', paymentIntentId: null });
      expect(rows.audits.filter(a => a.action === 'billing.payment_method.revoked')).toHaveLength(1);
      expect(rows.audits.filter(a => a.action === 'billing.runner.create_abandoned')).toEqual([]);
      expect(await gymEffects(f)).toEqual([]);
      expect(rows.invoice).toEqual(before);
      expect((await methods())[0]).toMatchObject({ revokedAt: f.clock.now(), isDefault: false });
    }
    it.each(['paid', 'processing'] as const)('records the failure on a %s invoice a Checkout payment left with its session', async status => {
      const { f, methods, request } = await unusable();
      await db.forGym(f.gymId, tx => tx.update(invoices).set({ status, checkoutSessionId: 'cs_test', ...(status === 'paid' ? { paidAt: f.clock.now() } : {}) })
        .where(eq(invoices.id, f.invoice.id)));
      await expectRecorded(f, methods, request);
    });
    it('records the failure on a paid invoice held for review', async () => {
      const { f, methods, request } = await unusable();
      await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'paid', paidAt: f.clock.now(), needsReview: true })
        .where(eq(invoices.id, f.invoice.id)));
      await expectRecorded(f, methods, request);
    });
    it.each([
      ['a past_due invoice has an open Checkout', (f: Fixture) => db.forGym(f.gymId, tx => tx.update(invoices)
        .set({ status: 'past_due', checkoutSessionId: 'cs_test' }).where(eq(invoices.id, f.invoice.id)))],
      ['a paid invoice\'s household has another customer', async (f: Fixture) => {
        await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'paid', paidAt: f.clock.now() }).where(eq(invoices.id, f.invoice.id)));
        await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_other' }).where(eq(households.id, f.household.id)));
      }],
    ] as const)('only closes the attempt when %s', async (_name, change) => {
      const { f, methods, request } = await unusable();
      await change(f);
      const before = (await f.read()).invoice, saved = await methods();
      expect(await f.transitions.cardFailed(f.context, request)).toMatchObject({ outcome: 'abandoned', reason: 'collection_changed' });
      const rows = await f.read();
      expect(rows.attempts[0]).toMatchObject({ status: 'failed', declineCode: 'create_abandoned' });
      expect(rows.audits.filter(a => a.action === 'billing.payment_method.revoked')).toEqual([]);
      expect(rows.invoice).toEqual(before);
      expect(await methods()).toEqual(saved);
      expect(saved[0]).toMatchObject({ revokedAt: null, isDefault: true });
    });
    it('reads a reconciler\'s abandon that committed while it waited on the attempt, and leaves it', async () => {
      const { f, methods, request } = await unusable();
      const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
      const holder = db.forGym(f.gymId, async tx => {
        // eslint-disable-next-line database/system-tables -- The holder's backend PID, for the lock-wait probe.
        const { pid } = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!;
        await tx.update(paymentAttempts).set({ status: 'failed', declineCode: 'create_abandoned', resolvedAt: f.clock.now() })
          .where(and(eq(paymentAttempts.id, f.attempt.id), eq(paymentAttempts.status, 'pending')));
        locked.resolve(pid);
        await release.promise;
      });
      const pid = await locked.promise;
      let finished = false;
      const failing = f.transitions.cardFailed(f.context, request).finally(() => { finished = true; });
      try {
        let sawWait = false;
        const deadline = Date.now() + 5000;
        while (!sawWait && !finished && Date.now() < deadline) {
          // eslint-disable-next-line database/system-tables -- The lock-wait probe.
          sawWait = (await db.system.db.execute<{ n: number }>(
            sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`))[0]!.n > 0;
          if (!sawWait) await new Promise(resolve => setTimeout(resolve, 10));
        }
        expect(sawWait).toBe(true);
        expect(finished).toBe(false);
      } finally {
        release.resolve();
      }
      await holder;
      expect(await failing).toMatchObject({ outcome: 'ignored', invoice: { status: 'open' } });
      const rows = await f.read();
      expect(rows.invoice.status).toBe('open');
      expect(rows.attempts[0]).toMatchObject({ status: 'failed', declineCode: 'create_abandoned' });
      expect(rows.audits.filter(a => ['billing.attempt.resolved', 'billing.payment_method.revoked'].includes(a.action))).toEqual([]);
      expect(await gymEffects(f)).toEqual([]);
      expect((await methods())[0]).toMatchObject({ revokedAt: null, isDefault: true });
    });
    it('still records one unsaved bank debit revocation for a bank code with no saved row', async () => {
      const f = await fixture();
      expect(await f.transitions.cardFailed(f.context, { ...f.failure, outcome: 'payment_method_unusable' })).toMatchObject({ outcome: 'applied' });
      const rows = await f.read();
      expect(rows.audits.filter(a => a.action === 'billing.payment_method.unsaved_revoked'))
        .toMatchObject([{ targetType: 'household', targetId: f.household.id, after: { invoiceId: f.invoice.id, paymentMethodId: 'pm_test' } }]);
    });
  });
  describe('a declined staff charge of a one-off', () => {
    const notices = (f: Fixture) => f.email.messages.filter(m => /needed for invoice/.test(m.subject));
    async function declined(outcome: 'failed' | 'requires_action' = 'failed') {
      const f = await reserved('staff');
      expect((await f.transitions.cardFailed(f.context, { ...f.failure, outcome })).outcome).toBe('applied');
      return f;
    }
    it.each([['failed', 'Payment needed for invoice 1'], ['requires_action', 'Authentication needed for invoice 1']] as const)(
      'sends one failed-payment notice for %s, keeps the invoice open and schedules no retries', async (outcome, subject) => {
      const f = await declined(outcome); await f.drain();
      const rows = await f.read();
      expect(rows.invoice.status).toBe('open');
      expect(await created(f)).toEqual([{ kind: 'dunning', invoiceId: f.invoice.id, attemptId: f.attempt.id, staffCharge: true }]);
      expect(rows.audits.filter(a => a.action === 'billing.invoice.dunning_started' || a.action === 'billing.invoice.payment_failed')).toEqual([]);
      expect(f.email.messages).toMatchObject([{ to: 'payer@example.invalid', subject }]);
      expect(f.email.messages[0]!.text.match(/https:\/\/gym.example.invalid\/l\//g)).toHaveLength(2);
      expect(f.retry).not.toHaveBeenCalled();
    });
    it.each(['automatic', 'retry'] as const)('sends one notice, marked as an assignment charge, when the attempt reservation is %s', async mode => {
      // The fixture's one-off has a single membership line, so it is an assignment invoice.
      const f = await reserved(mode);
      await f.transitions.cardFailed(f.context, f.failure); await f.drain();
      expect(await created(f)).toEqual([{ kind: 'dunning', invoiceId: f.invoice.id, attemptId: f.attempt.id, assignmentCharge: true }]);
      expect(f.email.messages).toMatchObject([{ subject: 'Payment needed for invoice 1' }]);
    });
    it('sends nothing when the attempt has no reservation', async () => {
      const f = await fixture('one_off');
      await f.transitions.cardFailed(f.context, f.failure); await f.drain();
      expect(await created(f)).toEqual([]); expect(f.email.messages).toEqual([]);
    });
    it('ignores a replay of the same decline', async () => {
      const f = await declined(); await f.drain();
      expect((await f.transitions.cardFailed(f.context, f.failure)).outcome).toBe('ignored'); await f.drain();
      expect((await created(f)).filter(e => e.kind === 'dunning')).toHaveLength(1); expect(f.email.messages).toHaveLength(1);
    });
    it('sends no second notice when the action-needed charge is then cancelled', async () => {
      const f = await declined('requires_action'); await f.drain();
      expect((await f.transitions.cardFailed(f.context, { ...f.failure, outcome: 'canceled' })).outcome).toBe('applied');
      await f.drain();
      expect((await f.read()).attempts[0]).toMatchObject({ status: 'failed', declineCode: 'intent_canceled' });
      expect((await created(f)).filter(e => e.kind === 'dunning')).toHaveLength(1);
      expect(f.email.messages).toMatchObject([{ subject: 'Authentication needed for invoice 1' }]);
      expect((await f.read()).invoice.status).toBe('open');
    });
    it('sends a second declined staff charge its own notice', async () => {
      const f = await declined(); await f.drain();
      const attemptId = uuidv7();
      const intent = await f.provider.createCharge({ amount: f.invoice.amountCents, currency: 'cad', customerId: 'cus_test', paymentMethodId: 'pm_test',
        invoiceId: f.invoice.id, attemptId, idempotencyKey: `${f.invoice.id}:2:create` });
      await factory('paymentAttempts', f.gymId, { id: attemptId, invoiceId: f.invoice.id, attemptNumber: 2, savedPaymentMethod: 'pm_test', paymentIntentId: intent.id,
        reservedMode: 'staff' });
      expect((await f.transitions.cardFailed(f.context, { ...f.failure, attemptId, paymentIntentId: intent.id })).outcome).toBe('applied');
      await f.drain();
      expect((await created(f)).filter(e => e.kind === 'dunning' && e.staffCharge)).toHaveLength(2);
      expect(f.email.messages).toHaveLength(2);
      const tokens = f.email.messages.map(m => [...m.text.matchAll(/https:\/\/gym.example.invalid\/l\/([\w-]+)/g)].map(match => match[1]));
      expect(new Set(tokens.flat()).size).toBe(4);
      expect((await f.read()).invoice.status).toBe('open');
    });
    it('sends nothing when staff void the invoice before the notice runs', async () => {
      const f = await declined();
      await f.transitions.voidInvoice(f.context, { invoiceId: f.invoice.id, reason: 'Unpaid invoice' }); await f.drain();
      expect(notices(f)).toEqual([]);
      const [dunning] = await gymEffects(f, { kind: 'dunning' });
      expect(await readEffectEvents(db.forGym, f.gymId, 'completed', dunning!.id)).toHaveLength(1);
      expect(f.jobs.jobs.filter(job => job.status === 'failed' || job.status === 'queued' && job.runAt <= f.clock.now())).toEqual([]);
    });
    it('sends only the receipt when the invoice is paid before the notice runs', async () => {
      const f = await declined();
      await f.transitions.manualPayment(f.context, f.manual); await f.drain();
      expect(notices(f)).toEqual([]);
      expect(f.email.messages).toHaveLength(1); expect(f.email.messages[0]!.subject).toContain('Receipt');
    });
    it('sends nothing for an attempt a newer one replaced before the notice runs', async () => {
      const f = await declined();
      await factory('paymentAttempts', f.gymId, { invoiceId: f.invoice.id, attemptNumber: 2, paymentIntentId: 'pi_new', status: 'pending' });
      await f.drain();
      expect(notices(f)).toEqual([]);
    });
    it('keeps a bank-debit failure on its current effects, without the staff mark', async () => {
      const f = await reserved('staff');
      const plain = await fixture('one_off');
      for (const g of [f, plain]) await g.transitions.cardFailed(g.context, { ...g.failure, outcome: 'insufficient_funds' });
      // The same effects as an unreserved attempt, with the fixture's own IDs taken out.
      const shape = (rows: TransitionEffect[], g: Fixture) => rows.map(({ invoiceId, attemptId, ...rest }) =>
        JSON.stringify({ ...rest, invoice: invoiceId === g.invoice.id, attempt: attemptId === undefined || attemptId === g.attempt.id })).sort();
      const effects = await created(f);
      expect(effects.length).toBeGreaterThan(0);
      expect(effects.some(e => e.staffCharge)).toBe(false);
      expect(shape(effects, f)).toEqual(shape(await created(plain), plain));
    });
  });
  describe('a declined automatic charge of an assignment invoice', () => {
    const setLineKind = (f: Fixture, kind: 'signup_fee' | 'charge') => db.forGym(f.gymId, tx => tx.update(invoiceLineItems)
      .set({ kind, ...(kind === 'charge' ? { membershipId: null } : {}) }).where(eq(invoiceLineItems.invoiceId, f.invoice.id)));
    async function declined(mode: 'automatic' | 'retry' = 'automatic', outcome: 'failed' | 'requires_action' = 'failed') {
      const f = await reserved(mode);
      expect((await f.transitions.cardFailed(f.context, { ...f.failure, outcome })).outcome).toBe('applied');
      return f;
    }
    it.each([
      ['automatic', 'failed', 'Payment needed for invoice 1'], ['automatic', 'requires_action', 'Authentication needed for invoice 1'],
      ['retry', 'failed', 'Payment needed for invoice 1'], ['retry', 'requires_action', 'Authentication needed for invoice 1'],
    ] as const)('a %s %s attempt sends one notice, keeps the invoice open and schedules no retries', async (mode, outcome, subject) => {
      const f = await declined(mode, outcome); await f.drain();
      const rows = await f.read();
      expect(rows.invoice.status).toBe('open');
      expect(await created(f)).toEqual([{ kind: 'dunning', invoiceId: f.invoice.id, attemptId: f.attempt.id, assignmentCharge: true }]);
      expect(rows.audits.filter(a => a.action === 'billing.invoice.dunning_started' || a.action === 'billing.invoice.payment_failed')).toEqual([]);
      expect(f.email.messages).toMatchObject([{ to: 'payer@example.invalid', subject }]);
      expect(f.email.messages[0]!.text.match(/https:\/\/gym.example.invalid\/l\//g)).toHaveLength(2);
      expect(f.retry).not.toHaveBeenCalled();
    });
    it('sends one notice for a sign-up fee', async () => {
      const f = await reserved('automatic'); await setLineKind(f, 'signup_fee');
      await f.transitions.cardFailed(f.context, f.failure); await f.drain();
      expect(await created(f)).toEqual([{ kind: 'dunning', invoiceId: f.invoice.id, attemptId: f.attempt.id, assignmentCharge: true }]);
      expect(f.email.messages).toMatchObject([{ subject: 'Payment needed for invoice 1' }]);
    });
    it('sends nothing for a one-off that is not an assignment invoice', async () => {
      const f = await reserved('automatic'); await setLineKind(f, 'charge');
      await f.transitions.cardFailed(f.context, f.failure); await f.drain();
      expect(await created(f)).toEqual([]); expect(f.email.messages).toEqual([]);
      expect((await f.read()).invoice.status).toBe('open');
    });
    it('ignores a replay of the same decline', async () => {
      const f = await declined(); await f.drain();
      expect((await f.transitions.cardFailed(f.context, f.failure)).outcome).toBe('ignored'); await f.drain();
      expect((await created(f)).filter(e => e.kind === 'dunning')).toHaveLength(1); expect(f.email.messages).toHaveLength(1);
    });
    it('sends no second notice when the action-needed charge is then cancelled', async () => {
      const f = await declined('automatic', 'requires_action'); await f.drain();
      expect((await f.transitions.cardFailed(f.context, { ...f.failure, outcome: 'canceled' })).outcome).toBe('applied');
      await f.drain();
      expect((await created(f)).filter(e => e.kind === 'dunning')).toHaveLength(1);
      expect(f.email.messages).toMatchObject([{ subject: 'Authentication needed for invoice 1' }]);
      expect((await f.read()).invoice.status).toBe('open');
    });
  });
  it.each([['pending', 'confirm_abandoned'], ['requires_action', 'intent_canceled']] as const)(
    'persists cancellation of a %s attempt across a service restart and ignores stale success even without attemptId', async (status, code) => {
    const f = await fixture();
    if (status === 'requires_action') await f.transitions.cardFailed(f.context, { ...f.failure, outcome: 'requires_action' });
    await f.transitions.cardFailed(f.context, { ...f.failure, outcome: 'canceled' });
    const restored = createInvoiceTransitions(f.options);
    const { attemptId: _attemptId, ...withoutAttempt } = f.success;
    expect(_attemptId).toBe(f.attempt.id);
    expect((await restored.cardSucceeded(f.context, withoutAttempt)).outcome).toBe('ignored');
    expect((await f.read()).payments).toEqual([]); expect((await f.read()).attempts[0]!.declineCode).toBe(code);
  });
  it('closes a cancelled, never-confirmed attempt without moving the invoice or starting dunning', async () => {
    const f = await fixture(); await f.transitions.cardFailed(f.context, f.failure);
    const second = await factory('paymentAttempts', f.gymId, { invoiceId: f.invoice.id, attemptNumber: 2, paymentIntentId: 'pi_second' });
    await f.drain();
    const before = await f.read(), sent = f.email.messages.length, effectsBefore = await gymEffects(f);
    const canceled = { ...f.failure, attemptId: second.id, paymentIntentId: 'pi_second', outcome: 'canceled' as const };
    expect(await f.transitions.cardFailed(f.context, canceled)).toMatchObject({ outcome: 'applied', invoice: { status: 'past_due' } });
    // Replays, and any later outcome for the cancelled intent, are ignored.
    for (const outcome of ['canceled', 'failed', 'requires_action'] as const)
      expect((await f.transitions.cardFailed(f.context, { ...canceled, outcome })).outcome).toBe('ignored');
    await f.drain();
    const after = await f.read();
    expect(after.invoice).toEqual(before.invoice);
    expect(after.attempts.find(row => row.id === second.id)).toMatchObject({ status: 'failed', declineCode: 'confirm_abandoned',
      resolvedAt: f.clock.now() });
    expect((await gymEffects(f)).length).toBe(effectsBefore.length);
    expect(after.audits.filter(row => row.action === 'billing.attempt.resolved' && row.targetId === second.id)).toHaveLength(1);
    expect(f.email.messages.slice(sent)).toEqual([]);
  });
  it.each(['cycle', 'past_due_assignment'] as const)(
    'queues no second failed-payment notice when cancelling an action-needed attempt on a %s invoice', async mode => {
    const f = await fixture(mode === 'cycle' ? 'cycle' : 'one_off');
    if (mode === 'past_due_assignment')
      await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'past_due' }).where(eq(invoices.id, f.invoice.id)));
    const effectsOf = (kind: TransitionEffect['kind']) => gymEffects(f, { kind });
    expect(await f.transitions.cardFailed(f.context, { ...f.failure, outcome: 'requires_action' }))
      .toMatchObject({ outcome: 'applied', invoice: { status: 'past_due' } });
    await f.drain();
    expect(await effectsOf('dunning')).toHaveLength(1);
    expect(f.email.messages).toMatchObject([{ to: 'payer@example.invalid', subject: 'Authentication needed for invoice 1' }]);
    expect(await f.transitions.cardFailed(f.context, { ...f.failure, outcome: 'canceled' }))
      .toMatchObject({ outcome: 'applied', invoice: { status: 'past_due' } });
    expect((await f.transitions.cardFailed(f.context, { ...f.failure, outcome: 'canceled' })).outcome).toBe('ignored');
    await f.drain();
    const after = await f.read();
    expect(after.invoice.status).toBe('past_due');
    expect(after.attempts[0]).toMatchObject({ status: 'failed', declineCode: 'intent_canceled' });
    expect(await effectsOf('dunning')).toHaveLength(1);
    expect(await effectsOf('retry')).toHaveLength(2);
    expect(after.audits.filter(row => row.action === 'billing.invoice.dunning_started')).toHaveLength(1);
    expect(f.email.messages).toHaveLength(1);
  });
  it.each(['failed', 'canceled'] as const)(
    'queues one dunning effect and retries when a processing cycle attempt ends %s', async outcome => {
    const f = await fixture('cycle');
    expect(await f.transitions.paymentProcessing(f.context, {
      invoiceId: f.invoice.id, attemptId: f.attempt.id, paymentIntentId: f.success.paymentIntentId,
    })).toMatchObject({ outcome: 'applied', invoice: { status: 'processing' } });
    expect(await f.transitions.cardFailed(f.context, { ...f.failure, outcome }))
      .toMatchObject({ outcome: 'applied', invoice: { status: 'past_due' } });
    await f.drain();
    const after = await f.read();
    expect(after.invoice.status).toBe('past_due');
    expect(after.attempts[0]).toMatchObject({ status: 'failed', declineCode: outcome === 'canceled' ? 'intent_canceled' : null });
    expect(await gymEffects(f, { kind: 'dunning' })).toHaveLength(1);
    expect(await gymEffects(f, { kind: 'retry' })).toHaveLength(2);
    expect(after.audits.filter(row => row.action === 'billing.invoice.dunning_started')).toHaveLength(1);
    expect(f.email.messages).toMatchObject([{ to: 'payer@example.invalid', subject: 'Payment needed for invoice 1' }]);
  });
  it.each(['before', 'after'] as const)('runs no retry once a bank failure stops them %s their jobs are published', async when => {
    const f = await fixture('cycle', 'USD'), startedAt = f.clock.now();
    await f.transitions.cardFailed(f.context, f.failure);
    expect((await f.read()).invoice).toMatchObject({ dunningStartedAt: startedAt, dunningRetryDays: [3, 7], retriesStoppedAt: null });
    if (when === 'after') await f.drain();
    f.clock.advance(60_000);
    const stoppedAt = f.clock.now();
    const second = await factory('paymentAttempts', f.gymId, { invoiceId: f.invoice.id, attemptNumber: 2, paymentIntentId: 'pi_second' });
    await f.transitions.cardFailed(f.context, { ...f.failure, attemptId: second.id, paymentIntentId: 'pi_second', outcome: 'payment_method_unusable' });
    await f.drain();
    const retries = (await gymEffects(f, { kind: 'retry' })).map(row => row.id);
    expect(retries).toHaveLength(2);
    expect(f.jobs.jobs.filter(job => retries.includes((job.payload as { effectId: string }).effectId))).toHaveLength(when === 'after' ? 2 : 0);
    f.clock.set('2028-03-25T17:00:00Z'); await f.drain();
    expect(f.retry).not.toHaveBeenCalled();
    // A later ordinary decline neither moves the stop nor starts the schedule again.
    const third = await factory('paymentAttempts', f.gymId, { invoiceId: f.invoice.id, attemptNumber: 3, paymentIntentId: 'pi_third' });
    await f.transitions.cardFailed(f.context, { ...f.failure, attemptId: third.id, paymentIntentId: 'pi_third' });
    expect((await f.read()).invoice).toMatchObject({ dunningStartedAt: startedAt, dunningRetryDays: [3, 7], retriesStoppedAt: stoppedAt });
    expect(await gymEffects(f, { kind: 'retry' })).toHaveLength(2);
  });
  it('records manual payments idempotently and rejects reused IDs or another manual payment', async () => {
    const f = await fixture();
    expect((await f.transitions.manualPayment(f.context, f.manual)).outcome).toBe('applied');
    expect((await f.transitions.manualPayment(f.context, f.manual)).outcome).toBe('ignored');
    await expect(f.transitions.manualPayment(f.context, { ...f.manual, reference: 'changed' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(f.transitions.manualPayment(f.context, { ...f.manual, paymentId: uuidv7() })).rejects.toMatchObject({ code: 'conflict' });
    expect((await f.read()).payments).toHaveLength(1);
  });
  it('rejects reused processor IDs with changed charge details and rejects a reused payment UUID', async () => {
    const f = await fixture(); await f.transitions.cardSucceeded(f.context, f.success);
    await expect(f.transitions.cardSucceeded(f.context, { ...f.success, paymentId: uuidv7(), chargeId: 'ch_other' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(f.transitions.manualPayment(f.context, { ...f.manual, paymentId: f.success.paymentId })).rejects.toMatchObject({ code: 'conflict' });
    expect((await f.read()).payments).toHaveLength(1);
  });
  it('automatically refunds an already-paid pay-link payment once, with a staff notice and unchanged invoice', async () => {
    const f = await fixture(); await f.transitions.manualPayment(f.context, f.manual); await f.drain();
    const session = await f.provider.createCheckout({ mode: 'payment', customerId: 'cus_test', invoiceId: f.invoice.id,
      amount: 10000, currency: 'cad', successUrl: 'https://gym.example.invalid', cancelUrl: 'https://gym.example.invalid',
      saveForOffSession: false, idempotencyKey: 'pay-link' });
    const checkout = f.provider.completeCheckout(session.id);
    const success = { ...f.success, paymentIntentId: checkout.chargeId!, chargeId: 'ch_checkout', attemptId: undefined };
    const { attemptId: _attemptId, ...request } = success;
    expect(_attemptId).toBeUndefined();
    const paidBefore = (await f.read()).invoice;
    expect((await f.transitions.cardSucceeded(f.context, request)).outcome).toBe('duplicate_payment');
    expect((await f.transitions.cardSucceeded(f.context, { ...request, paymentId: uuidv7() })).outcome).toBe('ignored');
    await f.drain(); await f.drain();
    const rows = await f.read(); expect(rows.payments).toHaveLength(2); expect(rows.refunds).toHaveLength(1);
    expect(rows.refunds[0]).toMatchObject({ status: 'succeeded', amountCents: 10000, reason: 'duplicate_payment', duplicateReservedAt: f.clock.now() });
    expect(rows.invoice).toEqual(paidBefore);
    expect(f.email.messages.filter(m => m.to === 'staff@example.invalid')).toHaveLength(1);
    expect(f.email.messages.filter(m => m.to === 'payer@example.invalid')).toHaveLength(1);
  });
  it('sends a tagged duplicate refund past a dashboard refund on the same payment, instead of taking it', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.manualPayment(f.context, f.manual);
    await f.transitions.cardSucceeded(f.context, f.success);
    f.provider.respondNextRefund('pending');
    const dashboard = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 10000, idempotencyKey: 'dashboard' });
    f.provider.setRefundStatus(dashboard.id, 'canceled');
    const sent = vi.spyOn(f.provider, 'refund');
    await f.drain();
    const [reservation] = (await f.read()).refunds;
    expect(reservation).toMatchObject({ status: 'succeeded', reason: 'duplicate_payment' });
    expect(reservation!.processorId).not.toBe(dashboard.id);
    expect(sent.mock.calls).toEqual([[{ chargeId: f.success.paymentIntentId, amount: 10000,
      idempotencyKey: `invoice:${f.invoice.id}:duplicate:${f.success.paymentId}`, reservationId: reservation!.id }]]);
  });
  it('keeps the old reconciliation and request for a duplicate reservation from before the marker', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.manualPayment(f.context, f.manual);
    await f.transitions.cardSucceeded(f.context, f.success);
    await db.forGym(f.gymId, tx => tx.update(refunds).set({ taggedAt: null }));
    const sent = vi.spyOn(f.provider, 'refund');
    f.provider.loseNextResponse('refund'); await f.drain();
    expect(sent.mock.calls).toEqual([[{ chargeId: f.success.paymentIntentId, amount: 10000,
      idempotencyKey: `invoice:${f.invoice.id}:duplicate:${f.success.paymentId}` }]]);
    const [lost] = await f.provider.listRefunds(f.success.paymentIntentId);
    f.clock.set('2028-03-10T17:00:02Z');
    const job = f.jobs.jobs.find(j => j.status === 'queued' && j.runAt <= f.clock.now())!;
    await f.effects.run((job.payload as { effectId: string }).effectId,
      { jobId: job.id, gymId: f.gymId, timezone: 'America/Los_Angeles', attempt: 2, clock: f.clock });
    expect(sent).toHaveBeenCalledTimes(1);
    expect((await f.read()).refunds).toMatchObject([{ status: 'succeeded', processorId: lost!.id, taggedAt: null }]);
  });
  it('keeps staff out of the duplicate worker settlement while its send crosses the cutoff', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.manualPayment(f.context, f.manual);
    await f.transitions.cardSucceeded(f.context, f.success);
    const user = await factory('authUser', f.gymId), context = { gymId: f.gymId, actor: { kind: 'user' as const, userId: user.id } };
    const service = createPaymentService({ ...f.options, settings: f.settings, transitions: f.transitions, paymentsFor: async () => f.provider });
    f.clock.advance(refundRetryWindowMs - 1000);
    const send = f.provider.refund.bind(f.provider), listed = vi.spyOn(f.provider, 'listRefunds');
    vi.spyOn(f.provider, 'refund').mockImplementationOnce(async request => {
      f.clock.advance(refundSettleSkewMs + 2000); listed.mockClear();
      await expect(service.refund(context, f.success.paymentId, { amountCents: 10000, currency: 'CAD', reason: 'Retry' }))
        .rejects.toMatchObject({ details: { reason: ['pending_refund'] } });
      expect(listed).not.toHaveBeenCalled();
      expect((await f.read()).refunds).toMatchObject([{ status: 'pending', processorId: null }]);
      return send(request);
    });
    await f.drain(); await f.drain();
    const rows = await f.read();
    expect(rows.refunds).toMatchObject([{ status: 'succeeded' }]);
    expect(rows.audits.map(row => row.after)).not.toContainEqual(expect.objectContaining({ notice: 'duplicate_released' }));
  });
  it.each([false, true])('corrects a released reservation once unless its late success failed before delivery: %s', async reversed => {
    const f = await fixture(); await succeed(f); await f.transitions.cardSucceeded(f.context, f.success); await f.drain();
    const refundId = uuidv7(), payment = (await f.read()).payments[0]!;
    await f.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: payment.id, refundId, amountCents: 3000,
      currency: 'CAD', status: 'pending', tagged: true });
    f.clock.advance(refundRetryWindowMs + refundSettleSkewMs);
    await f.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: payment.id, refundId, amountCents: 3000, currency: 'CAD', status: 'failed' });
    await f.drain();
    expect(f.email.messages.some(message => message.subject.includes("wasn't sent"))).toBe(true);
    const value = await f.provider.refund({ chargeId: payment.paymentIntentId!, amount: 3000, idempotencyKey: 'late', reservationId: refundId });
    const writer = createDisputeRefundWriter({ ...f.options, transitions: f.transitions });
    await Promise.all([writer.refund(f.gymId, payment, value, f.provider), writer.refund(f.gymId, payment, value, f.provider)]);
    if (reversed) await writer.refund(f.gymId, payment, { ...value, status: 'failed' }, f.provider);
    await f.drain(); await writer.refund(f.gymId, payment, value, f.provider); await f.drain();
    expect((await f.read()).refunds.filter(row => row.processorId === value.id)).toHaveLength(1);
    const followups = f.email.messages.filter(message => message.subject.includes('reached Stripe'));
    expect(followups).toHaveLength(reversed ? 0 : 1);
    if (!reversed) expect(followups[0]).toMatchObject({ to: 'staff@example.invalid', text: expect.stringContaining('did reach Stripe') });
  });
  it('records a named refund as external if settlement releases its row while the webhook waits', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.cardSucceeded(f.context, f.success);
    const payment = (await f.read()).payments[0]!, refundId = uuidv7();
    const request = { invoiceId: f.invoice.id, paymentId: payment.id, refundId, amountCents: 3000, currency: 'CAD' };
    await f.transitions.refund(f.context, { ...request, status: 'pending', tagged: true });
    const value = await f.provider.refund({ chargeId: payment.paymentIntentId!, amount: 3000, idempotencyKey: 'crossed', reservationId: refundId });
    const writer = createDisputeRefundWriter({ ...f.options, transitions: { processorRefund: async (context, incoming) => {
      f.clock.advance(refundRetryWindowMs + refundSettleSkewMs);
      await f.transitions.refund(f.context, { ...request, status: 'failed' });
      return f.transitions.processorRefund(context, incoming);
    } } });
    expect(await writer.refund(f.gymId, payment, value, f.provider)).toBe(true);
    const rows = await f.read();
    expect(rows.refunds.filter(row => row.processorId === value.id)).toMatchObject([{ status: 'succeeded', amountCents: 3000 }]);
    expect(await readEffectWork(db.forGym, f.gymId)).toContainEqual(expect.objectContaining({ notice: 'refund_arrived' }));
    // The correction is a field on the released row: a webhook replay records and notifies nothing more.
    expect(rows.refunds.find(row => row.id === refundId)?.releaseCorrectedAt).toBeInstanceOf(Date);
    const count = async (state: typeof rows) => ({
      corrections: state.audits.filter(row => row.action === 'billing.refund.release_corrected').length,
      notices: (await readEffectWork(db.forGym, f.gymId, { notice: 'refund_arrived' })).length });
    expect(await count(rows)).toEqual({ corrections: 1, notices: 1 });
    expect(await writer.refund(f.gymId, payment, value, f.provider)).toBe(true);
    expect(await count(await f.read())).toEqual({ corrections: 1, notices: 1 });
  });
  it.each([false, true])('settles a lapsed tagged duplicate with a naming refund: %s, without sending money', async sent => {
    const f = await fixture(); await succeed(f); await f.transitions.manualPayment(f.context, f.manual);
    await f.transitions.cardSucceeded(f.context, f.success);
    const [reservation] = (await f.read()).refunds;
    const own = sent ? await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 10000,
      idempotencyKey: `invoice:${f.invoice.id}:duplicate:${f.success.paymentId}`, reservationId: reservation!.id }) : undefined;
    const refund = vi.spyOn(f.provider, 'refund'), listed = vi.spyOn(f.provider, 'listRefunds');
    const feed = vi.spyOn(f.provider, 'listChangesSince');
    f.clock.advance(23 * 3600_000 + refundSettleSkewMs);
    await f.drain(); await f.drain();
    expect(refund).not.toHaveBeenCalled(); expect(feed).not.toHaveBeenCalled();
    expect(listed).toHaveBeenCalledExactlyOnceWith(f.success.paymentIntentId);
    expect((await f.read()).refunds).toMatchObject([{ id: reservation!.id, status: sent ? 'succeeded' : 'failed', processorId: own?.id ?? null }]);
    const jobs = f.jobs.jobs.filter(job => job.name === 'billing.transitions.effect');
    expect(jobs.every(job => job.status === 'completed' || job.runAt > f.clock.now())).toBe(true);
  });
  it('uses the payment refund list for a tagged duplicate even when the change feed is unavailable', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.manualPayment(f.context, f.manual);
    await f.transitions.cardSucceeded(f.context, f.success);
    const feed = vi.spyOn(f.provider, 'listChangesSince').mockRejectedValue(new Error('feed unavailable'));
    const listed = vi.spyOn(f.provider, 'listRefunds');
    await f.drain();
    expect(feed).not.toHaveBeenCalled(); expect(listed).toHaveBeenCalledExactlyOnceWith(f.success.paymentIntentId);
    expect((await f.read()).refunds[0]!.status).toBe('succeeded');
  });
  it('rechecks the retry window after listing refunds before sending a duplicate refund', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.manualPayment(f.context, f.manual);
    await f.transitions.cardSucceeded(f.context, f.success);
    const list = f.provider.listRefunds.bind(f.provider);
    vi.spyOn(f.provider, 'listRefunds').mockImplementation(async id => { f.clock.advance(23 * 3600_000 + refundSettleSkewMs); return list(id); });
    const sent = vi.spyOn(f.provider, 'refund');
    await f.drain();
    expect(sent).not.toHaveBeenCalled(); expect((await f.read()).refunds[0]!.status).toBe('failed');
  });
  it('leaves an ambiguous lapsed duplicate for staff and sends no refund', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.manualPayment(f.context, f.manual);
    await f.transitions.cardSucceeded(f.context, f.success);
    const [reservation] = (await f.read()).refunds;
    const own = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 10000, idempotencyKey: 'lost', reservationId: reservation!.id });
    vi.spyOn(f.provider, 'listRefunds').mockResolvedValue([own, { ...own, id: 're_ambiguous' }]);
    const sent = vi.spyOn(f.provider, 'refund'); f.clock.advance(23 * 3600_000 + refundSettleSkewMs);
    const [work] = await gymEffects(f, { kind: 'refund_duplicate' });
    await expect(f.effects.run(work!.id, {jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock }))
      .rejects.toThrow('Ambiguous');
    expect(sent).not.toHaveBeenCalled(); expect((await f.read()).refunds[0]!.status).toBe('pending');
  });
  it('keeps an untagged lapsed duplicate pending for reconciliation, without sending a refund', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.manualPayment(f.context, f.manual);
    await f.transitions.cardSucceeded(f.context, f.success);
    await db.forGym(f.gymId, tx => tx.update(refunds).set({ taggedAt: null }));
    const sent = vi.spyOn(f.provider, 'refund'), listed = vi.spyOn(f.provider, 'listRefunds'), feed = vi.spyOn(f.provider, 'listChangesSince');
    f.clock.advance(23 * 3600_000 + refundSettleSkewMs);
    const [work] = await gymEffects(f, { kind: 'refund_duplicate' });
    await expect(f.effects.run(work!.id, {jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock }))
      .rejects.toThrow('Refund idempotency window elapsed');
    expect(sent).not.toHaveBeenCalled(); expect(listed).not.toHaveBeenCalled(); expect(feed).toHaveBeenCalled();
    expect((await f.read()).refunds[0]!.status).toBe('pending');
  });
  it('recovers a lost duplicate-refund response after restart without issuing a second refund', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.manualPayment(f.context, f.manual);
    await f.transitions.cardSucceeded(f.context, f.success);
    f.provider.loseNextResponse('refund'); await f.drain();
    expect((await f.read()).refunds[0]).toMatchObject({ status: 'pending', taggedAt: expect.any(Date) });
    f.clock.set('2028-03-10T17:00:02Z');
    const restored = createTransitionEffects({ ...f.effectOptions, transitions: createInvoiceTransitions(f.options) });
    const job = f.jobs.jobs.find(j => j.status === 'queued' && j.runAt <= f.clock.now())!;
    const sent = vi.spyOn(f.provider, 'refund');
    await restored.run((job.payload as { effectId: string }).effectId,
      { jobId: job.id, gymId: f.gymId, timezone: 'America/Los_Angeles', attempt: 2, clock: f.clock });
    expect(sent).not.toHaveBeenCalled();
    expect((await f.read()).refunds[0]!.status).toBe('succeeded');
    const changes = await f.provider.listChangesSince(new Date('2028-03-10T00:00:00Z'));
    expect(new Set(changes.changes.filter(c => c.kind === 'refund').map(c => c.object.id)).size).toBe(1);
    expect((await f.read()).invoice.status).toBe('paid');
  });
  it('applies partial and full refunds once and ignores late pending snapshots', async () => {
    const f = await fixture(); await f.transitions.cardSucceeded(f.context, f.success);
    const refund = { invoiceId: f.invoice.id, paymentId: f.success.paymentId, refundId: uuidv7(), processorId: 're_1',
      amountCents: 4000, currency: 'CAD', status: 'pending' as const };
    expect((await f.transitions.refund(f.context, refund)).invoice.status).toBe('paid');
    expect((await f.transitions.refund(f.context, { ...refund, status: 'succeeded' })).invoice.status).toBe('partially_refunded');
    expect((await f.transitions.refund(f.context, refund)).outcome).toBe('ignored');
    expect((await f.transitions.refund(f.context, { ...refund, status: 'succeeded' })).outcome).toBe('ignored');
    expect((await f.transitions.refund(f.context, { ...refund, refundId: uuidv7(), processorId: 're_2', amountCents: 6000, status: 'succeeded' })).invoice.status).toBe('refunded');
    await f.transitions.cardFailed(f.context, f.failure); expect((await f.read()).invoice.status).toBe('refunded');
    expect((await f.read()).refunds).toHaveLength(2);
    expect((await f.transitions.cardSucceeded(f.context, f.success)).invoice.status).toBe('refunded');
  });
  it('reserves pending refunds and serializes concurrent refunds to prevent over-refunding', async () => {
    const f = await fixture(); await f.transitions.cardSucceeded(f.context, f.success);
    const refund = { invoiceId: f.invoice.id, paymentId: f.success.paymentId, refundId: uuidv7(), processorId: 're_a',
      amountCents: 8000, currency: 'CAD', status: 'pending' as const };
    const results = await Promise.allSettled([f.transitions.refund(f.context, refund),
      f.transitions.refund(f.context, { ...refund, refundId: uuidv7(), processorId: 're_b' })]);
    expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await f.read()).refunds).toHaveLength(1); expect((await f.read()).invoice.status).toBe('paid');
    await expect(f.transitions.refund(f.context, { ...refund, currency: 'USD' })).rejects.toMatchObject({ code: 'conflict' });
  });
  it('deduplicates processor refunds, rejects changed refund IDs, and releases failed reservations', async () => {
    const f = await fixture(); await f.transitions.cardSucceeded(f.context, f.success);
    const request = { invoiceId: f.invoice.id, paymentId: f.success.paymentId, refundId: uuidv7(), processorId: 're_a',
      amountCents: 8000, currency: 'CAD', status: 'pending' as const };
    await f.transitions.refund(f.context, request);
    await expect(f.transitions.refund(f.context, { ...request, amountCents: 7000 })).rejects.toMatchObject({ code: 'conflict' });
    await expect(f.transitions.refund(f.context, { ...request, refundId: uuidv7() })).rejects.toMatchObject({ code: 'conflict' });
    expect((await f.transitions.refund(f.context, { ...request, status: 'failed' })).invoice.status).toBe('paid');
    expect((await f.transitions.refund(f.context, { ...request, status: 'succeeded' })).outcome).toBe('ignored');
    expect((await f.transitions.refund(f.context, { ...request, refundId: uuidv7(), processorId: 're_b', amountCents: 10000, status: 'succeeded' })).invoice.status).toBe('refunded');
  });
  it.each([[false, 'confirm_abandoned', 'open'], [true, 'intent_canceled', 'past_due']] as const)(
    'treats a cancelled intent as declined only when a confirmation reached the card (charge: %s)', async (charged, code, status) => {
      const f = await fixture();
      const canceled = normalizeChargeOutcome({ id: f.success.paymentIntentId, status: 'canceled', amount: 10000, currency: 'cad',
        customerId: 'cus_test', ...(charged ? { latestChargeId: 'ch_declined' } : {}),
        metadata: { gymId: f.gymId, invoiceId: f.invoice.id, attemptId: f.attempt.id } });
      await applyChargeOutcome(f.transitions, f.context, { ...f.success, paymentId: uuidv7() }, canceled);
      await applyChargeOutcome(f.transitions, f.context, { ...f.success, paymentId: uuidv7() }, canceled);
      const rows = await f.read();
      expect(rows.invoice.status).toBe(status);
      expect(rows.attempts[0]).toMatchObject({ status: 'failed', declineCode: code });
      expect(rows.audits.filter(row => row.action === 'billing.invoice.dunning_started')).toHaveLength(charged ? 1 : 0);
    });
  it('still sends the dunning email for a decline when a newer attempt is abandoned before it is delivered', async () => {
    const f = await fixture(); await f.transitions.cardFailed(f.context, f.failure);
    const second = await factory('paymentAttempts', f.gymId, { invoiceId: f.invoice.id, attemptNumber: 2, paymentIntentId: 'pi_second' });
    await f.transitions.cardFailed(f.context, { ...f.failure, attemptId: second.id, paymentIntentId: 'pi_second', outcome: 'canceled' });
    await f.drain();
    expect(f.email.messages).toMatchObject([{ to: 'payer@example.invalid', subject: 'Payment needed for invoice 1' }]);
  });
  it.each([
    ['one refund', [10000], ['refunded', 'paid']],
    ['two refunds', [4000, 6000], ['refunded', 'partially_refunded', 'paid']],
  ] as const)('reverses a refund that fails after success, with %s', async (_label, amounts, statuses) => {
    const f = await fixture(); await f.transitions.cardSucceeded(f.context, f.success); await f.drain();
    const refunded = amounts.map((amountCents, index) => ({ invoiceId: f.invoice.id, paymentId: f.success.paymentId,
      refundId: uuidv7(), processorId: `re_${index}`, amountCents, currency: 'CAD', status: 'succeeded' as const }));
    for (const refund of refunded) await f.transitions.refund(f.context, refund);
    expect((await f.read()).invoice.status).toBe(statuses[0]);
    const sent = f.email.messages.length;
    for (const [index, refund] of [...refunded].reverse().entries()) {
      const failed = { ...refund, status: 'failed' as const };
      expect(await f.transitions.refund(f.context, failed)).toMatchObject({ outcome: 'applied', invoice: { status: statuses[index + 1] } });
      // Failed is final: a replay, a stale success or a pending snapshot never moves it again.
      for (const status of ['failed', 'succeeded', 'pending'] as const)
        expect((await f.transitions.refund(f.context, { ...refund, status })).outcome).toBe('ignored');
    }
    await f.drain();
    const rows = await f.read();
    expect(rows.invoice).toMatchObject({ status: 'paid', paidAt: new Date(f.success.paidAt) });
    expect(rows.refunds.map(row => row.status)).toEqual(amounts.map(() => 'failed'));
    const reversed = rows.audits.filter(row => row.action === 'billing.refund.reversed');
    expect(reversed.map(row => row.targetId).sort()).toEqual(refunded.map(row => row.refundId).sort());
    expect(reversed[0]).toMatchObject({ actorKind: 'system', before: { status: 'succeeded' }, after: { status: 'failed' } });
    // The audits share one timestamp, so compare each step rather than the rows' order.
    const status = (snapshot: unknown) => (snapshot as { status: string }).status;
    expect(rows.audits.filter(row => row.action === 'billing.invoice.refund_reversed').map(row => `${status(row.before)} → ${status(row.after)}`).sort())
      .toEqual(statuses.slice(1).map((next, index) => `${statuses[index]} → ${next}`).sort());
    const notices = f.email.messages.slice(sent);
    expect(notices).toHaveLength(amounts.length);
    expect(notices.every(m => m.to === 'staff@example.invalid' && m.subject === 'Refund failed for invoice 1')).toBe(true);
    expect(notices.map(m => m.text).sort()).toEqual(amounts.map(cents =>
      `A refund of ${formatMinorUnits(cents, 'CAD')} for invoice 1 was reported as successful but then failed, so the payer did not receive it. `
      + 'Check the payment in billing and refund the payer another way.').sort());
    // The failed amount is released and can be refunded again.
    expect((await f.transitions.refund(f.context, { ...refunded[0]!, refundId: uuidv7(), processorId: 're_again' })).invoice.status)
      .toBe(statuses.at(-2));
  });
  it('reverses only processor refunds, and keeps the invoice paid when a duplicate payment refund fails', async () => {
    const f = await fixture(); await f.transitions.manualPayment(f.context, f.manual);
    const cash = { invoiceId: f.invoice.id, paymentId: f.manual.paymentId, refundId: uuidv7(), amountCents: 2000, currency: 'CAD',
      status: 'succeeded' as const };
    await f.transitions.refund(f.context, cash);
    expect((await f.transitions.refund(f.context, { ...cash, status: 'failed' })).outcome).toBe('ignored');
    expect((await f.transitions.refund(f.context, { ...cash, processorId: 're_cash', status: 'failed' })).outcome).toBe('ignored');
    expect((await f.read()).refunds).toMatchObject([{ id: cash.refundId, status: 'succeeded' }]);
    // An additional card payment is refunded automatically. When that refund fails, staff are told and the invoice stays paid.
    const duplicate = await fixture(); await duplicate.transitions.manualPayment(duplicate.context, duplicate.manual); await succeed(duplicate);
    expect((await duplicate.transitions.cardSucceeded(duplicate.context, duplicate.success)).outcome).toBe('duplicate_payment');
    await duplicate.drain(); await duplicate.drain();
    const [reservation] = (await duplicate.read()).refunds;
    expect(reservation).toMatchObject({ status: 'succeeded', reason: 'duplicate_payment' });
    const sent = duplicate.email.messages.length;
    const before = (await duplicate.read()).invoice;
    await duplicate.transitions.refund(duplicate.context, { invoiceId: duplicate.invoice.id, paymentId: duplicate.success.paymentId,
      refundId: reservation!.id, processorId: reservation!.processorId!, amountCents: reservation!.amountCents, currency: 'CAD', status: 'failed' });
    await duplicate.drain();
    expect((await duplicate.read()).invoice).toEqual(before);
    expect(duplicate.email.messages.slice(sent)).toMatchObject([{ to: 'staff@example.invalid', subject: 'Refund failed for invoice 1' }]);
  });
  const failedNotice = (cents: number) => ({ to: 'staff@example.invalid', subject: 'Refund failed for invoice 1',
    text: `A refund of ${formatMinorUnits(cents, 'CAD')} for invoice 1 failed, so the payer did not receive it. `
      + 'Check the payment and its refunds in billing, and refund the payer another way only if they are still owed.' });
  const refundNotices = async (f: Fixture) => (await gymEffects(f, { notice: 'refund_failed' })).map(effect => effect.work.refundId);
  it('keeps a reservation and its audits unchanged when an external refund exceeds the payment', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.cardSucceeded(f.context, f.success);
    const payment = (await f.read()).payments[0]!, refundId = uuidv7();
    await f.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: payment.id, refundId,
      amountCents: 3000, currency: 'CAD', status: 'pending', tagged: true });
    const dashboard = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 1000, idempotencyKey: 'too-large' });
    const writer = createDisputeRefundWriter({ ...f.options, transitions: f.transitions }), before = await f.read();
    await expect(writer.refund(f.gymId, payment, { ...dashboard, amount: 11000 }, f.provider))
      .rejects.toThrow('Refund exceeds payment');
    expect(await f.read()).toEqual(before);
  });
  it('rolls back reservation releases, the external refund and their notices together on commit failure', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.manualPayment(f.context, f.manual);
    await f.transitions.cardSucceeded(f.context, f.success);
    const payment = (await f.read()).payments.find(row => row.id === f.success.paymentId)!;
    const external = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 3000, idempotencyKey: 'rollback' });
    const scope: typeof db.forGym = (gymId, fn) => db.forGym(gymId, async tx => {
      await fn(tx);
      throw new Error('Commit interrupted');
    });
    const transitions = createInvoiceTransitions({ ...f.options, scope });
    const writer = createDisputeRefundWriter({ ...f.options, transitions }), before = await f.read();
    await expect(writer.refund(f.gymId, payment, external, f.provider)).rejects.toThrow('Commit interrupted');
    expect(await f.read()).toEqual(before);
  });
  // What must stay the same: the writer skips a mismatch itself, so a webhook for another payment's refund fails
  // only at its own handler, never inside the transition.
  it('skips a processor refund that does not belong to the payment without throwing', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.cardSucceeded(f.context, f.success);
    const payment = (await f.read()).payments[0]!;
    const refund = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 2000, idempotencyKey: 'not-this-payment' });
    const writer = createDisputeRefundWriter({ ...f.options, transitions: f.transitions }), before = await f.read();
    for (const value of [{ ...refund, metadata: { gymId: uuidv7() } }, { ...refund, currency: 'eur' },
      { ...refund, chargeId: 'pi_other' }]) expect(await writer.refund(f.gymId, payment, value, f.provider)).toBe(false);
    expect(await f.read()).toEqual(before);
  });
  it.each(['failed', 'canceled'] as const)('reconciles a stale pending processor refund that is %s before releasing a live reservation', async status => {
    const f = await fixture(); await succeed(f); await f.transitions.cardSucceeded(f.context, f.success);
    const payment = (await f.read()).payments[0]!, refundId = uuidv7(), liveId = uuidv7();
    const base = { invoiceId: f.invoice.id, paymentId: payment.id, currency: 'CAD' };
    await f.transitions.refund(f.context, { ...base, refundId, amountCents: 6000, status: 'pending', tagged: true });
    f.provider.respondNextRefund('pending');
    const stale = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 6000, idempotencyKey: 'stale', reservationId: refundId });
    await f.transitions.refund(f.context, { ...base, refundId, amountCents: 6000, status: 'pending', processorId: stale.id });
    await f.transitions.refund(f.context, { ...base, refundId: liveId, amountCents: 3000, status: 'pending', tagged: true });
    f.provider.setRefundStatus(stale.id, status);
    const external = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 3000, idempotencyKey: 'external' });
    const writer = createDisputeRefundWriter({ ...f.options, transitions: f.transitions });
    await writer.refund(f.gymId, payment, external, f.provider);
    const rows = await f.read();
    expect(rows.refunds.find(row => row.id === liveId)).toMatchObject({ status: 'pending', processorId: null });
    expect(rows.refunds.find(row => row.id === refundId)).toMatchObject({ status });
    expect(rows.refunds.find(row => row.processorId === external.id)).toMatchObject({ status: 'succeeded', amountCents: 3000 });
    expect(rows.audits.filter(row => row.targetId === liveId && row.action === 'billing.refund.recorded')).toHaveLength(1);
  });
  it('records the app\'s own refund while another pending processor refund cannot be read', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.cardSucceeded(f.context, f.success);
    const payment = (await f.read()).payments[0]!, ownId = uuidv7();
    const base = { invoiceId: f.invoice.id, paymentId: payment.id, currency: 'CAD' };
    await f.transitions.refund(f.context, { ...base, refundId: uuidv7(), amountCents: 2000, status: 'pending', processorId: 're_unreadable' });
    await f.transitions.refund(f.context, { ...base, refundId: ownId, amountCents: 3000, status: 'pending', tagged: true });
    const own = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 3000, idempotencyKey: 'own', reservationId: ownId });
    const writer = createDisputeRefundWriter({ ...f.options, transitions: f.transitions });
    expect(await writer.refund(f.gymId, payment, own, f.provider)).toBe(true);
    expect((await f.read()).refunds.find(row => row.id === ownId)).toMatchObject({ processorId: own.id, status: 'succeeded' });
    // The external refund fits even if the unreadable row is still pending, so it records without releasing it.
    const external = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 1000, idempotencyKey: 'external' });
    expect(await writer.refund(f.gymId, payment, external, f.provider)).toBe(true);
    const rows = await f.read();
    expect(rows.refunds).toHaveLength(3);
    expect(rows.refunds.find(row => row.processorId === external.id)).toMatchObject({ status: 'succeeded', amountCents: 1000 });
    expect(rows.refunds.find(row => row.processorId === 're_unreadable')).toMatchObject({ status: 'pending', amountCents: 2000 });
    expect(rows.invoice.status).toBe('partially_refunded');
  });
  it('releases a pending processor refund the processor reports missing when an external refund needs its room', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.cardSucceeded(f.context, f.success);
    const payment = (await f.read()).payments[0]!, missingId = uuidv7();
    await f.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: payment.id, currency: 'CAD', refundId: missingId,
      amountCents: 2000, status: 'pending', processorId: 're_unreadable' });
    const external = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 9000, idempotencyKey: 'external' });
    const writer = createDisputeRefundWriter({ ...f.options, transitions: f.transitions });
    expect(await writer.refund(f.gymId, payment, external, f.provider)).toBe(true);
    const rows = await f.read();
    expect(rows.refunds.find(row => row.id === missingId)).toMatchObject({ status: 'failed', processorId: 're_unreadable' });
    expect(rows.refunds.find(row => row.processorId === external.id)).toMatchObject({ status: 'succeeded', amountCents: 9000 });
    const notices = await gymEffects(f, { notice: 'refund_missing' });
    expect(notices).toHaveLength(1);
    expect(notices[0]!.work).toMatchObject({ kind: 'staff_notice', refundId: missingId, paymentId: payment.id });
    const job = { gymId: f.gymId, timezone: 'UTC', clock: f.clock, jobId: uuidv7(), attempt: 1 };
    f.email.respondNext(new DeliveryError('not_accepted', 'SMTP unavailable'));
    await expect(f.effects.run(notices[0]!.id, job)).rejects.toThrow('SMTP unavailable');

    // Stripe later reports that refund succeeded: the release stands, and staff hear about it once.
    const found = { ...external, id: 're_unreadable', amount: 2000, status: 'succeeded' as const };
    const lines: string[] = [], previous = setLogSink(line => { lines.push(line); });
    try {
      expect(await writer.refund(f.gymId, payment, found, f.provider)).toBe(true);
      const after = await f.read();
      expect(after.refunds.find(row => row.id === missingId)).toMatchObject({ status: 'failed', processorId: 're_unreadable',
        resolvedAt: rows.refunds.find(row => row.id === missingId)!.resolvedAt });
      expect(after.invoice).toEqual(rows.invoice);
      expect(after.audits.filter(row => row.action === 'billing.refund.missing_found')).toMatchObject([{ targetId: missingId,
        after: { processorId: 're_unreadable', amountCents: 2000, currency: 'CAD' } }]);
      const foundNotices = await gymEffects(f, { notice: 'refund_found' }), effectsAfter = await gymEffects(f);
      expect(foundNotices).toHaveLength(1);
      expect(foundNotices[0]!.work).toMatchObject({ kind: 'staff_notice', refundId: missingId, paymentId: payment.id });
      // Identifiers only: no amount, email or other field.
      expect(lines.map(line => JSON.parse(line) as Record<string, unknown>)).toEqual([{ time: expect.any(String),
        level: 'warn', event: 'billing.refunds.missing_found', gymId: f.gymId, invoiceId: f.invoice.id, refundId: missingId }]);
      // A replay adds no audit, effect or log line.
      expect(await writer.refund(f.gymId, payment, found, f.provider)).toBe(true);
      expect(await f.read()).toEqual(after);
      expect(await gymEffects(f)).toEqual(effectsAfter);
      expect(lines).toHaveLength(1);
      await f.effects.run(foundNotices[0]!.id, { ...job, jobId: uuidv7() });
      await f.effects.run(notices[0]!.id, { ...job, attempt: 2 });
      expect(f.email.messages.map(message => message.subject)).toEqual(['Refund for invoice 1 was found in Stripe']);
      expect(await readEffectEvents(db.forGym, f.gymId, 'completed', notices[0]!.id)).toHaveLength(1);
    } finally { setLogSink(previous); }
  });
  describe('a refund released as missing that Stripe reports failed', () => {
    async function released() {
      const f = await fixture(); await succeed(f); await f.transitions.cardSucceeded(f.context, f.success);
      const payment = (await f.read()).payments[0]!, missingId = uuidv7();
      await f.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: payment.id, currency: 'CAD', refundId: missingId,
        amountCents: 2000, status: 'pending', processorId: 're_unreadable' });
      const external = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 9000, idempotencyKey: 'external' });
      const writer = createDisputeRefundWriter({ ...f.options, transitions: f.transitions });
      expect(await writer.refund(f.gymId, payment, external, f.provider)).toBe(true);
      const found = { ...external, id: 're_unreadable', amount: 2000, status: 'succeeded' as const };
      const report = (status: 'succeeded' | 'failed' | 'canceled') => writer.refund(f.gymId, payment, { ...found, status }, f.provider);
      const notices = (notice: Notice) => gymEffects(f, { notice });
      const job = () => ({ gymId: f.gymId, timezone: 'UTC', clock: f.clock, jobId: uuidv7(), attempt: 1 });
      const staffSubjects = () => f.email.messages.filter(message => message.to === 'staff@example.invalid').map(message => message.subject);
      /** Reads the processor report, then waits before the locked write until `release` is called. */
      const hold = (status: 'succeeded' | 'failed') => {
        let release!: () => void, reached!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; }), read = new Promise<void>(resolve => { reached = resolve; });
        const held = createDisputeRefundWriter({ ...f.options, transitions: { processorRefund: async (context, incoming) => {
          reached(); await gate;
          return f.transitions.processorRefund(context, incoming);
        } } });
        const done = held.refund(f.gymId, payment, { ...found, status }, f.provider);
        return { read, release, done };
      };
      return { f, payment, missingId, report, notices, job, staffSubjects, hold };
    }
    const followUps = (rows: Awaited<ReturnType<Fixture['read']>>) => rows.audits.filter(row => row.action === 'billing.refund.missing_found_failed');
    const markers = (rows: Awaited<ReturnType<Fixture['read']>>) =>
      rows.audits.filter(row => row.action === 'billing.refund.missing_failed_before_found');
    const foundAudits = (rows: Awaited<ReturnType<Fixture['read']>>) => rows.audits.filter(row => row.action === 'billing.refund.missing_found');
    /** The refund rows by ID, with these once-only marker times set on one of them: nothing else on a row may change. */
    const marked = (rows: Awaited<ReturnType<Fixture['read']>>, refundId?: string,
      marker: Partial<Pick<typeof refunds.$inferSelect, 'missingFoundFailedAt' | 'missingFailedBeforeFoundAt'>> = {}) =>
      rows.refunds.map(row => row.id === refundId ? { ...row, ...marker } : row).sort((a, b) => a.id.localeCompare(b.id));

    it('tells staff once after the found notice was delivered, and leaves the invoice and refund rows unchanged', async () => {
      const { f, payment, missingId, report, notices, job, staffSubjects } = await released();
      expect(await report('succeeded')).toBe(true);
      await f.effects.run((await notices('refund_found'))[0]!.id, job());
      const before = await f.read(), effectsBefore = await gymEffects(f);
      const lines: string[] = [], previous = setLogSink(line => { lines.push(line); });
      try {
        expect(await report('failed')).toBe(true);
        expect(lines.map(line => JSON.parse(line) as Record<string, unknown>)).toEqual([{ time: expect.any(String),
          level: 'warn', event: 'billing.refunds.missing_found_failed', gymId: f.gymId, invoiceId: f.invoice.id, refundId: missingId }]);
      } finally { setLogSink(previous); }
      const after = await f.read();
      expect(after.invoice).toEqual(before.invoice);
      expect(marked(after)).toEqual(marked(before, missingId, { missingFoundFailedAt: f.clock.now() }));
      expect(after.refunds.find(row => row.id === missingId)).toMatchObject({ status: 'failed', processorId: 're_unreadable' });
      expect(followUps(after)).toMatchObject([{ targetType: 'refund', targetId: missingId,
        after: { processorId: 're_unreadable', amountCents: 2000, currency: 'CAD' } }]);
      const followUp = await notices('refund_found_failed');
      expect(followUp).toHaveLength(1);
      expect(followUp[0]!.work).toEqual({ kind: 'staff_notice', notice: 'refund_found_failed', invoiceId: f.invoice.id,
        paymentId: payment.id, refundId: missingId });
      // Only the follow-up and its audit are new.
      const effectsAfter = await gymEffects(f), effectIds = new Set(effectsAfter.map(effect => effect.id));
      expect(after.audits.filter(row => !before.audits.some(old => old.id === row.id) && !effectIds.has(row.targetId))
        .map(row => row.action)).toEqual(['billing.refund.missing_found_failed']);
      expect(effectsAfter.slice(0, effectsBefore.length)).toEqual(effectsBefore);
      expect(effectsAfter.slice(effectsBefore.length)).toMatchObject([{ id: followUp[0]!.id, publishedAt: null, completedAt: null }]);
      await f.effects.run(followUp[0]!.id, job());
      expect(staffSubjects()).toEqual(['Refund for invoice 1 was found in Stripe', 'Refund for invoice 1 failed in Stripe']);
      expect(f.email.messages.at(-1)!.text).toContain('Stripe now reports the refund of');
    });
    it('retires a queued found notice, and a replay sends the follow-up to each recipient only once', async () => {
      const { f, report, notices, job, staffSubjects } = await released();
      expect(await report('succeeded')).toBe(true);
      expect(await report('failed')).toBe(true);
      const [missing] = await notices('refund_missing'), [found] = await notices('refund_found');
      const [followUp] = await notices('refund_found_failed');
      for (const effect of [found!, followUp!, missing!]) await f.effects.run(effect.id, job());
      expect(staffSubjects()).toEqual(['Refund for invoice 1 failed in Stripe']);
      const settled = await f.read();
      for (const effect of [found!, followUp!, missing!])
        expect(await readEffectEvents(db.forGym, f.gymId, 'completed', effect.id)).toHaveLength(1);
      // A replayed failure adds no audit or effect, and running the work again sends nothing more.
      expect(await report('failed')).toBe(true);
      expect(await f.read()).toEqual(settled);
      for (const effect of [found!, followUp!, missing!]) await f.effects.run(effect.id, { ...job(), attempt: 2 });
      expect(staffSubjects()).toEqual(['Refund for invoice 1 failed in Stripe']);
      expect(followUps(await f.read())).toHaveLength(1);
    });
    it('sends no follow-up for a failure without a found report, or for a cancellation after one', async () => {
      const first = await released();
      expect(await first.report('failed')).toBe(true);
      expect(followUps(await first.f.read())).toEqual([]);
      expect(await first.notices('refund_found_failed')).toEqual([]);
      const { f, report, notices } = await released();
      expect(await report('succeeded')).toBe(true);
      const foundRows = await f.read();
      expect(await report('canceled')).toBe(true);
      expect(await f.read()).toEqual(foundRows);
      expect(followUps(foundRows)).toEqual([]);
      expect(markers(foundRows)).toEqual([]);
      expect(await notices('refund_found_failed')).toEqual([]);
    });
    it('keeps a success read before a committed failure from reporting the refund found', async () => {
      const { f, missingId, report, notices, job, staffSubjects, hold } = await released();
      const releasedRows = await f.read();
      const success = hold('succeeded');
      await Promise.race([success.read, success.done]);
      expect(await report('failed')).toBe(true);
      success.release();
      expect(await success.done).toBe(true);
      const after = await f.read();
      expect(markers(after)).toMatchObject([{ targetType: 'refund', targetId: missingId,
        after: { processorId: 're_unreadable', amountCents: 2000, currency: 'CAD' } }]);
      expect(after.audits.filter(row => !releasedRows.audits.some(old => old.id === row.id)).map(row => row.action))
        .toEqual(['billing.refund.missing_failed_before_found']);
      expect(foundAudits(after)).toEqual([]);
      expect(followUps(after)).toEqual([]);
      expect(await notices('refund_found')).toEqual([]);
      expect(await notices('refund_found_failed')).toEqual([]);
      expect(after.invoice).toEqual(releasedRows.invoice);
      expect(marked(after)).toEqual(marked(releasedRows, missingId, { missingFailedBeforeFoundAt: f.clock.now() }));
      // The release's own notice still goes out, once.
      const [missing] = await notices('refund_missing');
      await f.effects.run(missing!.id, job());
      await f.effects.run(missing!.id, { ...job(), attempt: 2 });
      expect(staffSubjects()).toEqual(["Refund for invoice 1 wasn't found in Stripe"]);
      // Replaying both reports adds no audit or effect.
      const settled = await f.read();
      expect(await report('failed')).toBe(true);
      expect(await report('succeeded')).toBe(true);
      expect(await f.read()).toEqual(settled);
      expect(markers(settled)).toHaveLength(1);
      expect(staffSubjects()).toEqual(["Refund for invoice 1 wasn't found in Stripe"]);
    });
    it('records no failure-first marker for a cancellation, an ordinary failed refund or a plain refund call', async () => {
      const { f, payment, missingId, report } = await released();
      const releasedRows = await f.read();
      expect(await report('canceled')).toBe(true);
      await f.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: payment.id, refundId: missingId,
        amountCents: 2000, currency: 'CAD', status: 'failed', processorId: 're_unreadable' });
      expect(await f.read()).toEqual(releasedRows);
      // A refund that failed in Stripe without ever being released as missing.
      f.provider.respondNextRefund('pending');
      const ordinary = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 1000, idempotencyKey: 'ordinary' });
      const writer = createDisputeRefundWriter({ ...f.options, transitions: f.transitions });
      expect(await writer.refund(f.gymId, payment, ordinary, f.provider)).toBe(true);
      f.provider.setRefundStatus(ordinary.id, 'failed');
      expect(await writer.refund(f.gymId, payment, { ...ordinary, status: 'failed' }, f.provider)).toBe(true);
      const failedRows = await f.read();
      expect(failedRows.refunds.find(row => row.processorId === ordinary.id)).toMatchObject({ status: 'failed' });
      expect(await writer.refund(f.gymId, payment, { ...ordinary, status: 'failed' }, f.provider)).toBe(true);
      expect(await f.read()).toEqual(failedRows);
      expect(markers(failedRows)).toEqual([]);
    });
    it('lets a success committed first stand when a failure read before it commits afterwards', async () => {
      const { f, missingId, report, notices, job, staffSubjects, hold } = await released();
      const failure = hold('failed');
      await Promise.race([failure.read, failure.done]);
      expect(await report('succeeded')).toBe(true);
      failure.release();
      expect(await failure.done).toBe(true);
      const after = await f.read();
      expect(foundAudits(after)).toMatchObject([{ targetId: missingId }]);
      expect(followUps(after)).toMatchObject([{ targetId: missingId }]);
      expect(markers(after)).toEqual([]);
      const [found] = await notices('refund_found'), [followUp] = await notices('refund_found_failed');
      expect(await notices('refund_found')).toHaveLength(1);
      expect(await notices('refund_found_failed')).toHaveLength(1);
      // The queued found notice is skipped; only the follow-up reaches staff.
      for (const effect of [found!, followUp!]) await f.effects.run(effect.id, job());
      expect(staffSubjects()).toEqual(['Refund for invoice 1 failed in Stripe']);
    });
    it.each([false, true])('keeps a failure read while recording another refund ahead of a later success (other refund already recorded: %s)',
      async alreadyRecorded => {
        const f = await fixture(); await succeed(f); await f.transitions.cardSucceeded(f.context, f.success);
        const payment = (await f.read()).payments[0]!, missingId = uuidv7();
        await f.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: payment.id, currency: 'CAD', refundId: missingId,
          amountCents: 2000, status: 'pending', processorId: 're_unreadable' });
        const writer = createDisputeRefundWriter({ ...f.options, transitions: f.transitions });
        if (alreadyRecorded) f.provider.respondNextRefund('pending');
        let other = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 1000, idempotencyKey: 'other' });
        if (alreadyRecorded) {
          expect(await writer.refund(f.gymId, payment, other, f.provider)).toBe(true);
          other = f.provider.setRefundStatus(other.id, 'succeeded');
        }
        // The other refund's write reads the pending refund as failed, then waits before its locked write.
        const read = { ...other, id: 're_unreadable', amount: 2000, status: 'failed' as const };
        let release!: () => void, reached!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; }), held = new Promise<void>(resolve => { reached = resolve; });
        const holding = createDisputeRefundWriter({ ...f.options, transitions: { processorRefund: async (context, incoming) => {
          reached(); await gate;
          return f.transitions.processorRefund(context, incoming);
        } } });
        const done = holding.refund(f.gymId, payment, other, { readPaymentObject: async reference => reference.id === 're_unreadable'
          ? { status: 'found', value: { kind: 'refund', object: read } } : f.provider.readPaymentObject(reference),
        listRefunds: chargeId => f.provider.listRefunds(chargeId) });
        await Promise.race([held, done]);
        // Meanwhile an external refund releases the pending refund as missing.
        const external = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 9000, idempotencyKey: 'external' });
        expect(await writer.refund(f.gymId, payment, external, f.provider)).toBe(true);
        expect((await f.read()).refunds.find(row => row.id === missingId)).toMatchObject({ status: 'failed' });
        release();
        expect(await done).toBe(true);
        const recordedRows = await f.read();
        expect(recordedRows.refunds.filter(row => row.processorId === other.id)).toMatchObject([{ status: 'succeeded', amountCents: 1000 }]);
        expect(markers(recordedRows)).toMatchObject([{ targetType: 'refund', targetId: missingId,
          after: { processorId: 're_unreadable', amountCents: 2000, currency: 'CAD' } }]);
        // The pending refund's delayed success then records nothing.
        const success = { ...read, status: 'succeeded' as const };
        expect(await writer.refund(f.gymId, payment, success, f.provider)).toBe(true);
        expect(await f.read()).toEqual(recordedRows);
        expect(foundAudits(recordedRows)).toEqual([]);
        expect(followUps(recordedRows)).toEqual([]);
        const notices = (notice: Notice) => gymEffects(f, { notice });
        expect(await notices('refund_found')).toEqual([]);
        expect(await notices('refund_found_failed')).toEqual([]);
        // The release's own notice is still sent, once.
        const [missing] = await notices('refund_missing');
        const job = { gymId: f.gymId, timezone: 'UTC', clock: f.clock, jobId: uuidv7(), attempt: 1 };
        await f.effects.run(missing!.id, job);
        const staffSubjects = () => f.email.messages.filter(message => message.to === 'staff@example.invalid').map(message => message.subject);
        expect(staffSubjects()).toEqual(["Refund for invoice 1 wasn't found in Stripe"]);
        // Replaying every report adds no audit or effect.
        const settled = await f.read();
        expect(await holding.refund(f.gymId, payment, other, f.provider)).toBe(true);
        expect(await writer.refund(f.gymId, payment, read, f.provider)).toBe(true);
        expect(await writer.refund(f.gymId, payment, success, f.provider)).toBe(true);
        expect(await f.read()).toEqual(settled);
        expect(markers(settled)).toHaveLength(1);
        expect(staffSubjects()).toEqual(["Refund for invoice 1 wasn't found in Stripe"]);
      });
  });
  it('releases nothing when the read of a pending processor refund throws', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.cardSucceeded(f.context, f.success);
    const payment = (await f.read()).payments[0]!;
    await f.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: payment.id, currency: 'CAD', refundId: uuidv7(),
      amountCents: 2000, status: 'pending', processorId: 're_unreadable' });
    const external = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 9000, idempotencyKey: 'external' });
    const failure = new Error('Processor read failed');
    const provider: Pick<typeof f.provider, 'readPaymentObject' | 'listRefunds'> = { readPaymentObject: async reference => {
      if (reference.id === 're_unreadable') throw failure;
      return f.provider.readPaymentObject(reference);
    }, listRefunds: chargeId => f.provider.listRefunds(chargeId) };
    const writer = createDisputeRefundWriter({ ...f.options, transitions: f.transitions }), before = await f.read();
    await expect(writer.refund(f.gymId, payment, external, provider)).rejects.toBe(failure);
    expect(await f.read()).toEqual(before);
  });
  // A refund whose parent or ownership check failed is unverified, not missing: it keeps blocking, and its later
  // verified success is still recorded.
  it('keeps an unverified pending processor refund and records its later success', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.cardSucceeded(f.context, f.success);
    const payment = (await f.read()).payments[0]!, unverifiedId = uuidv7(), unsentId = uuidv7();
    const base = { invoiceId: f.invoice.id, paymentId: payment.id, currency: 'CAD' };
    await f.transitions.refund(f.context, { ...base, refundId: unverifiedId, amountCents: 2000, status: 'pending', processorId: 're_unverified' });
    await f.transitions.refund(f.context, { ...base, refundId: unsentId, amountCents: 6000, status: 'pending', tagged: true });
    const external = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 3000, idempotencyKey: 'external' });
    const provider: Pick<typeof f.provider, 'readPaymentObject' | 'listRefunds'> = { readPaymentObject: async reference =>
      reference.id === 're_unverified' ? { status: 'unknown', reference } : f.provider.readPaymentObject(reference),
    listRefunds: chargeId => f.provider.listRefunds(chargeId) };
    const writer = createDisputeRefundWriter({ ...f.options, transitions: f.transitions }), before = await f.read();
    const lines: string[] = [], previous = setLogSink(line => { lines.push(line); });
    try {
      await expect(writer.refund(f.gymId, payment, external, provider)).rejects.toMatchObject({ code: 'conflict' });
    } finally { setLogSink(previous); }
    expect(await f.read()).toEqual(before);
    // Identifiers only: no amount, email or other field.
    expect(lines.map(line => JSON.parse(line) as Record<string, unknown>)).toEqual([{ time: expect.any(String),
      level: 'warn', event: 'billing.refunds.unverified', gymId: f.gymId, invoiceId: f.invoice.id, refundId: unverifiedId }]);
    const verified = { ...external, id: 're_unverified', amount: 2000, status: 'succeeded' as const };
    expect(await writer.refund(f.gymId, payment, verified, provider)).toBe(true);
    expect((await f.read()).refunds.find(row => row.id === unverifiedId)).toMatchObject({ status: 'succeeded', processorId: 're_unverified' });
    expect(await writer.refund(f.gymId, payment, external, provider)).toBe(true);
    const rows = await f.read();
    expect(rows.refunds.find(row => row.processorId === external.id)).toMatchObject({ status: 'succeeded', amountCents: 3000 });
    expect(rows.refunds.find(row => row.id === unsentId)).toMatchObject({ status: 'failed' });
    expect(await gymEffects(f, { notice: 'refund_missing' })).toEqual([]);
  });
  it.each([true, false])('rechecks a processor row linked after the reads, with room for the external refund: %s', async fits => {
    const f = await fixture(); await succeed(f); await f.transitions.cardSucceeded(f.context, f.success);
    const payment = (await f.read()).payments[0]!, unsentId = uuidv7();
    const base = { invoiceId: f.invoice.id, paymentId: payment.id, currency: 'CAD' };
    await f.transitions.refund(f.context, { ...base, refundId: unsentId, amountCents: fits ? 5000 : 6000, status: 'pending', tagged: true });
    const external = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 3000, idempotencyKey: 'external-race' });
    const writer = createDisputeRefundWriter({ ...f.options, transitions: { processorRefund: async (context, incoming) => {
      expect(incoming.pendingRefunds).toEqual([]);
      await f.transitions.refund(f.context, { ...base, refundId: uuidv7(), amountCents: 2000,
        status: 'pending', processorId: 're_linked_late' });
      return f.transitions.processorRefund(context, incoming);
    } } });
    if (fits) expect(await writer.refund(f.gymId, payment, external, f.provider)).toBe(true);
    else await expect(writer.refund(f.gymId, payment, external, f.provider)).rejects.toMatchObject({ code: 'conflict' });
    const rows = await f.read();
    expect(rows.refunds.find(row => row.id === unsentId)?.status).toBe('pending');
    expect(rows.refunds.find(row => row.processorId === 're_linked_late')?.status).toBe('pending');
    expect(rows.refunds.filter(row => row.processorId === external.id)).toHaveLength(fits ? 1 : 0);
  });
  it('sends no cancellation notice for an external refund first seen pending', async () => {
    const f = await fixture(); await succeed(f); await f.transitions.cardSucceeded(f.context, f.success); await f.drain();
    const payment = (await f.read()).payments[0]!;
    f.provider.respondNextRefund('pending');
    const external = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount: 3000, idempotencyKey: 'dashboard-canceled' });
    const writer = createDisputeRefundWriter({ ...f.options, transitions: f.transitions });
    await writer.refund(f.gymId, payment, external, f.provider);
    f.provider.setRefundStatus(external.id, 'canceled');
    const canceled = { ...external, status: 'canceled' as const }, sent = f.email.messages.length;
    await writer.refund(f.gymId, payment, canceled, f.provider);
    await writer.refund(f.gymId, payment, canceled, f.provider); await f.drain();
    expect(f.email.messages).toHaveLength(sent);
    expect((await f.read()).refunds).toMatchObject([{ processorId: external.id, status: 'canceled' }]);
  });
  describe('a released duplicate-payment reservation', () => {
    const releasedNotices = (f: Fixture) => gymEffects(f, { notice: 'duplicate_released' });
    const staffEmails = (f: Fixture) => f.email.messages.filter(m => m.subject.includes("wasn't refunded automatically"));
    /** A duplicate payment of 100.00, and the dashboard refund a webhook delivers before the worker runs. */
    async function dashboardRefund(f: Fixture, amount: number, status: 'pending' | 'succeeded') {
      await succeed(f); await f.transitions.manualPayment(f.context, f.manual); await f.drain();
      await f.transitions.cardSucceeded(f.context, f.success);
      const writer = createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: f.transitions });
      const paid = (await f.read()).payments.find(row => row.id === f.success.paymentId)!;
      const dashboard = await f.provider.refund({ chargeId: f.success.paymentIntentId, amount, idempotencyKey: 'dashboard' });
      const deliver = (value: 'pending' | 'succeeded' | 'canceled') => writer.refund(f.gymId, paid, { ...dashboard, status: value }, f.provider);
      await deliver(status);
      return { deliver };
    }
    const settle = async (f: Fixture) => { await f.drain(); };
    it('tells staff what a partial dashboard refund left unrefunded, once, without a delay', async () => {
      const f = await fixture(), sent = vi.spyOn(f.provider, 'refund'), { deliver } = await dashboardRefund(f, 5000, 'succeeded');
      await f.drain();
      expect(sent).toHaveBeenCalledTimes(1); // Only the dashboard refund: the worker sent nothing.
      expect((await f.read()).refunds.find(row => row.reason === 'duplicate_payment')).toMatchObject({ status: 'failed', processorId: null });
      expect(staffEmails(f)).toHaveLength(1);
      await settle(f); await deliver('succeeded'); await settle(f);
      expect(staffEmails(f)).toHaveLength(1);
      expect(staffEmails(f)[0]).toMatchObject({ to: 'staff@example.invalid' });
      expect(staffEmails(f)[0]!.text).toContain(`${formatMinorUnits(5000, 'CAD')} of that payment isn't recorded as refunded yet`);
      expect(await releasedNotices(f)).toHaveLength(1);
    });
    it('names the whole payment when the pending dashboard refund that released it is canceled', async () => {
      const f = await fixture(), { deliver } = await dashboardRefund(f, 10000, 'pending');
      await deliver('canceled'); await f.drain(); await settle(f);
      expect((await f.read()).refunds.filter(row => row.status === 'canceled')).toHaveLength(1);
      expect(staffEmails(f)).toHaveLength(1);
      expect(staffEmails(f)[0]!.text).toContain(`${formatMinorUnits(10000, 'CAD')} of that payment isn't recorded as refunded yet`);
    });
    it('sends no notice when a dashboard refund of the whole payment succeeded', async () => {
      const f = await fixture(); await dashboardRefund(f, 10000, 'succeeded');
      await f.drain(); await settle(f);
      expect(await releasedNotices(f)).toHaveLength(1);
      expect(staffEmails(f)).toEqual([]);
    });
  });
  it('notifies staff once when a processor refund fails while pending or is first recorded as failed', async () => {
    const f = await fixture(); await f.transitions.cardSucceeded(f.context, f.success); await f.drain();
    const base = { invoiceId: f.invoice.id, paymentId: f.success.paymentId, currency: 'CAD' };
    // A staff card refund is reserved without a processor ID; the processor then reports it failed.
    const reserved = { ...base, refundId: uuidv7(), amountCents: 3000, status: 'pending' as const };
    const failed = { ...base, refundId: uuidv7(), processorId: 're_failed', amountCents: 2000, status: 'failed' as const };
    await f.transitions.refund(f.context, reserved);
    const sent = f.email.messages.length;
    for (const request of [{ ...reserved, processorId: 're_reserved', status: 'failed' as const }, failed]) {
      expect(await f.transitions.refund(f.context, request)).toMatchObject({ outcome: 'applied', invoice: { status: 'paid' } });
      // A replayed webhook or a rerun reconciliation changes nothing and queues no second notice.
      for (const replay of [request, request, { ...request, status: 'pending' as const }])
        expect((await f.transitions.refund(f.context, replay)).outcome).toBe('ignored');
    }
    await f.drain(); await f.drain();
    const rows = await f.read();
    expect(rows.refunds.map(row => [row.processorId, row.status]).sort()).toEqual([['re_failed', 'failed'], ['re_reserved', 'failed']]);
    expect((await refundNotices(f)).sort()).toEqual([reserved.refundId, failed.refundId].sort());
    expect(rows.audits.filter(row => row.action === 'billing.refund.reversed')).toEqual([]);
    expect(f.email.messages.slice(sent).sort((a, b) => a.text.localeCompare(b.text)))
      .toMatchObject([failedNotice(2000), failedNotice(3000)]);
    // A refund without a processor (cash or check) never notifies, even if it is recorded as failed.
    const cash = await fixture(); await cash.transitions.manualPayment(cash.context, cash.manual); await cash.drain();
    const staff = cash.email.messages.length;
    expect((await cash.transitions.refund(cash.context, { invoiceId: cash.invoice.id, paymentId: cash.manual.paymentId,
      refundId: uuidv7(), amountCents: 1000, currency: 'CAD', status: 'failed' })).outcome).toBe('applied');
    await cash.drain();
    expect(await refundNotices(cash)).toEqual([]);
    expect(cash.email.messages).toHaveLength(staff);
  });
  it('tells staff once about a reservation the app releases after its window, and not about one released inside it', async () => {
    const f = await fixture(); await f.transitions.cardSucceeded(f.context, f.success); await f.drain();
    const base = { invoiceId: f.invoice.id, paymentId: f.success.paymentId, currency: 'CAD', status: 'pending' as const, tagged: true };
    const lapsed = { ...base, refundId: uuidv7(), amountCents: 3000 }, recent = { ...base, refundId: uuidv7(), amountCents: 2000 };
    await f.transitions.refund(f.context, lapsed);
    f.clock.advance(refundRetryWindowMs + refundSettleSkewMs);
    await f.transitions.refund(f.context, recent);
    const sent = f.email.messages.length;
    for (const request of [lapsed, recent]) {
      expect((await f.transitions.refund(f.context, { ...request, status: 'failed' })).outcome).toBe('applied');
      expect((await f.transitions.refund(f.context, { ...request, status: 'failed' })).outcome).toBe('ignored');
    }
    await f.drain(); await f.drain();
    expect(f.email.messages.slice(sent)).toMatchObject([{ to: 'staff@example.invalid', subject: "Refund for invoice 1 wasn't sent",
      text: `A refund of ${formatMinorUnits(3000, 'CAD')} for invoice 1 was requested in billing, but the request never reached Stripe, `
        + "so it was cancelled and the payer hasn't received it from this request. Check the payment in Stripe and in billing, "
        + 'and refund the payer again only if they are still owed.' }]);
    expect((await gymEffects(f, { notice: 'refund_released' })).map(effect => effect.work.refundId)).toEqual([lapsed.refundId]);
  });
  it('notifies staff only for the canceled refund the app created and releases both amounts', async () => {
    const f = await fixture(); await f.transitions.cardSucceeded(f.context, f.success); await f.drain();
    const base = { invoiceId: f.invoice.id, paymentId: f.success.paymentId, currency: 'CAD' };
    // A staff card refund is reserved without a processor ID; staff then cancel it in the processor's dashboard.
    const reserved = { ...base, refundId: uuidv7(), amountCents: 6000, status: 'pending' as const };
    const canceled = { ...base, refundId: uuidv7(), processorId: 're_canceled', amountCents: 4000, status: 'canceled' as const };
    await f.transitions.refund(f.context, reserved);
    const sent = f.email.messages.length;
    for (const request of [{ ...reserved, processorId: 're_reserved', status: 'canceled' as const }, canceled]) {
      expect(await f.transitions.refund(f.context, request)).toMatchObject({ outcome: 'applied', invoice: { status: 'paid' } });
      for (const replay of [request, { ...request, status: 'failed' as const }, { ...request, status: 'succeeded' as const },
        { ...request, status: 'pending' as const }])
        expect((await f.transitions.refund(f.context, replay)).outcome).toBe('ignored');
    }
    await f.drain(); await f.drain();
    const rows = await f.read();
    expect(rows.refunds.map(row => [row.processorId, row.status, row.resolvedAt]).sort())
      .toEqual([['re_canceled', 'canceled', f.clock.now()], ['re_reserved', 'canceled', f.clock.now()]]);
    expect(rows.audits.filter(row => row.action === 'billing.refund.recorded' && (row.after as { status: string }).status === 'canceled')
      .map(row => row.targetId).sort()).toEqual([reserved.refundId, canceled.refundId].sort());
    expect(await refundNotices(f)).toEqual([]);
    expect(f.email.messages.slice(sent)).toMatchObject([{ to: 'staff@example.invalid', subject: 'Refund canceled for invoice 1',
      text: expect.stringContaining(formatMinorUnits(6000, 'CAD')) }]);
    expect((await gymEffects(f, { notice: 'refund_canceled' })).map(effect => effect.work.refundId)).toEqual([reserved.refundId]);
    expect(rows.invoice.status).toBe('paid');
    // Both amounts are released: the whole payment can still be refunded.
    expect((await f.transitions.refund(f.context, { ...base, refundId: uuidv7(), processorId: 're_full', amountCents: 10000,
      status: 'succeeded' })).invoice.status).toBe('refunded');
  });
  it('completes the duplicate-payment refund job and notifies staff when the refund is canceled', async () => {
    const f = await fixture(); await f.transitions.manualPayment(f.context, f.manual); await succeed(f); await f.drain();
    const create = f.provider.refund.bind(f.provider);
    vi.spyOn(f.provider, 'refund').mockImplementation(async request => ({ ...await create(request), status: 'canceled' }));
    const before = (await f.read()).invoice, sent = f.email.messages.length;
    expect((await f.transitions.cardSucceeded(f.context, f.success)).outcome).toBe('duplicate_payment');
    await f.drain(); await f.drain();
    const rows = await f.read();
    expect(rows.refunds).toMatchObject([{ status: 'canceled', reason: 'duplicate_payment', processorId: expect.stringMatching(/^re_/) }]);
    expect(rows.invoice).toEqual(before);
    expect(await refundNotices(f)).toEqual([]);
    expect(f.jobs.jobs.filter(job => job.status !== 'completed')).toEqual([]);
    expect(f.email.messages.slice(sent).map(m => m.subject)).toEqual(['Duplicate payment for invoice 1', 'Refund canceled for invoice 1']);
  });
  it('records a failed automatic duplicate-payment refund and notifies staff instead of failing its job', async () => {
    const f = await fixture(); await f.transitions.manualPayment(f.context, f.manual); await succeed(f); await f.drain();
    const create = f.provider.refund.bind(f.provider);
    vi.spyOn(f.provider, 'refund').mockImplementation(async request => ({ ...await create(request), status: 'failed' }));
    const before = (await f.read()).invoice, sent = f.email.messages.length;
    expect((await f.transitions.cardSucceeded(f.context, f.success)).outcome).toBe('duplicate_payment');
    await f.drain(); await f.drain();
    const rows = await f.read();
    expect(rows.refunds).toMatchObject([{ status: 'failed', reason: 'duplicate_payment', processorId: expect.stringMatching(/^re_/) }]);
    expect(rows.invoice).toEqual(before);
    expect(await refundNotices(f)).toEqual([rows.refunds[0]!.id]);
    expect(f.jobs.jobs.filter(job => job.status !== 'completed')).toEqual([]);
    expect(f.email.messages.slice(sent).map(m => m.subject).sort())
      .toEqual(['Duplicate payment for invoice 1', 'Refund failed for invoice 1']);
    expect(f.email.messages.slice(sent).find(m => m.subject.startsWith('Refund'))).toMatchObject(failedNotice(10000));
  });
  it('completes the duplicate-payment refund job when the processor reported the refund failed before a retry', async () => {
    const f = await fixture(); await f.transitions.manualPayment(f.context, f.manual); await succeed(f); await f.drain();
    expect((await f.transitions.cardSucceeded(f.context, f.success)).outcome).toBe('duplicate_payment');
    f.provider.loseNextResponse('refund'); await f.drain();
    const [reservation] = (await f.read()).refunds;
    expect(reservation).toMatchObject({ status: 'pending', processorId: null });
    // The refund.failed webhook arrives before the job's retry and fills the reservation.
    const changes = await f.provider.listChangesSince(new Date('2028-03-10T00:00:00Z'));
    const processorRefund = changes.changes.find(change => change.kind === 'refund')!.object as { id: string };
    await f.transitions.refund(f.context, { invoiceId: f.invoice.id, paymentId: f.success.paymentId, refundId: reservation!.id,
      processorId: processorRefund.id, amountCents: 10000, currency: 'CAD', status: 'failed' });
    const refunds = vi.spyOn(f.provider, 'refund');
    f.clock.set('2028-03-10T17:00:02Z'); await f.drain();
    expect(refunds).not.toHaveBeenCalled();
    expect(f.jobs.jobs.filter(job => job.status !== 'completed')).toEqual([]);
    const rows = await f.read();
    expect(rows.refunds).toMatchObject([{ id: reservation!.id, status: 'failed', processorId: processorRefund.id }]);
    expect(await refundNotices(f)).toEqual([reservation!.id]);
    expect(f.email.messages.filter(m => m.subject === 'Refund failed for invoice 1')).toHaveLength(1);
  });
  it("never notifies another gym's staff about a gym's failed refund", async () => {
    const f = await fixture(), stranger = await fixture();
    await f.transitions.cardSucceeded(f.context, f.success); await stranger.transitions.cardSucceeded(stranger.context, stranger.success);
    await f.drain(); await stranger.drain();
    const failed = { invoiceId: f.invoice.id, paymentId: f.success.paymentId, refundId: uuidv7(), processorId: 're_cross',
      amountCents: 2000, currency: 'CAD', status: 'failed' as const };
    // Another gym can't record a refund against this gym's payment.
    await expect(stranger.transitions.refund(stranger.context, failed)).rejects.toMatchObject({ code: 'not_found' });
    await f.transitions.refund(f.context, failed);
    const [effectId] = (await gymEffects(f, { notice: 'refund_failed' })).map(effect => effect.id);
    // Nor run this gym's notice work.
    await expect(stranger.effects.run(effectId!, { jobId: 'job_cross', gymId: stranger.gymId, timezone: 'America/Los_Angeles',
      attempt: 1, clock: stranger.clock })).rejects.toMatchObject({ code: 'not_found' });
    const strangerSent = stranger.email.messages.length, sent = f.email.messages.length;
    await f.drain(); await stranger.drain();
    expect(stranger.email.messages).toHaveLength(strangerSent);
    expect(await refundNotices(stranger)).toEqual([]);
    expect(f.email.messages.slice(sent)).toMatchObject([failedNotice(2000)]);
  });
  it('ignores unknown/pending provider outcomes and rejects cross-gym outcome metadata', async () => {
    const f = await fixture();
    const outcome = await f.provider.findCharge({ kind: 'charge', id: f.success.paymentIntentId });
    expect(await applyChargeOutcome(f.transitions, f.context, f.success, outcome)).toBeNull();
    expect(await applyChargeOutcome(f.transitions, f.context, f.success, { status: 'unknown', reference: { kind: 'charge', id: 'missing' } })).toBeNull();
    await succeed(f);
    const paid = await f.provider.findCharge({ kind: 'charge', id: f.success.paymentIntentId });
    await expect(applyChargeOutcome(f.transitions, { ...f.context, gymId: uuidv7() }, f.success, paid)).rejects.toMatchObject({ code: 'conflict' });
    expect((await f.read()).payments).toEqual([]);
  });
  it.each(['charge', 'checkout'] as const)('records and refunds a late FakePayments %s webhook after a void, including replay', async kind => {
    const f = await fixture();
    await f.transitions.cardFailed(f.context, f.failure);
    const session = kind === 'checkout' ? await f.provider.createCheckout({ mode: 'payment', customerId: 'cus_test',
      invoiceId: f.invoice.id, amount: f.invoice.amountCents, currency: 'cad', saveForOffSession: false,
      successUrl: 'https://gym.example.invalid', cancelUrl: 'https://gym.example.invalid', idempotencyKey: 'late-checkout' }) : undefined;
    // The checkout is paid after the void: a provider that accepts a payment on a session it should have expired.
    await f.transitions.voidInvoice(f.context, { invoiceId: f.invoice.id, reason: 'Unpaid invoice' });
    const voided = (await f.read()).invoice;
    if (session) f.provider.completeCheckout(session.id);
    else await succeed(f);
    const handlers = new Map<string, WebhookHandler>();
    registerBillingWebhookHandlers({ register(type, handler) { handlers.set(type, handler); } },
      { ...f.options, transitions: f.transitions });
    const type = session ? 'checkout.session.completed' : 'payment_intent.succeeded';
    const event = { id: 'evt_late', type, gymId: f.gymId,
      objectId: session?.id ?? f.success.paymentIntentId, objectKind: kind };
    const context = { gymId: f.gymId, timezone: 'America/Los_Angeles', clock: f.clock, attempt: 1,
      jobId: uuidv7(), payments: f.provider };
    const refund = vi.spyOn(f.provider, 'refund');
    await handlers.get(type)!(event, context);
    await handlers.get(type)!({ ...event, id: 'evt_late_again' }, context);
    await f.drain(); await f.drain();
    const rows = await f.read();
    expect(rows.invoice).toEqual(voided);
    expect(rows.payments).toHaveLength(1);
    expect(rows.attempts).toMatchObject([{ status: session ? 'failed' : 'succeeded' }]);
    expect(rows.refunds).toMatchObject([{ status: 'succeeded', amountCents: f.invoice.amountCents, reason: 'duplicate_payment' }]);
    expect(refund).toHaveBeenCalledOnce();
    expect(rows.audits.find(row => row.action === 'billing.payment.recorded')?.after).toMatchObject({ accepted: false });
    expect(f.email.messages.filter(message => message.to === 'payer@example.invalid')).toHaveLength(0);
  });
  it('rejects wrong amounts, identity reuse, mismatched attempts and cross-gym resources, and refunds void payments', async () => {
    const f = await fixture(), stranger = await fixture();
    await expect(f.transitions.cardSucceeded(f.context, { ...f.success, currency: 'USD' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(f.transitions.cardSucceeded(f.context, { ...f.success, amountCents: 9999 })).rejects.toMatchObject({ code: 'conflict' });
    await expect(f.transitions.cardSucceeded(f.context, { ...f.success, paymentIntentId: 'pi_wrong' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(f.transitions.cardSucceeded(stranger.context, f.success)).rejects.toMatchObject({ code: 'not_found' });
    await expect(f.transitions.cardFailed(stranger.context, f.failure)).rejects.toMatchObject({ code: 'not_found' });
    await expect(f.transitions.manualPayment(stranger.context, f.manual)).rejects.toMatchObject({ code: 'not_found' });
    await expect(f.transitions.refund(stranger.context, { invoiceId: f.invoice.id, paymentId: uuidv7(), refundId: uuidv7(), amountCents: 1, currency: 'CAD', status: 'pending' }))
      .rejects.toMatchObject({ code: 'not_found' });
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'void' }).where(eq(invoices.id, f.invoice.id)));
    expect((await f.transitions.cardSucceeded(f.context, f.success)).outcome).toBe('duplicate_payment');
    expect((await f.read()).payments).toHaveLength(1);
  });
  it('recovers committed effects after a process/queue outage and retries failed email delivery', async () => {
    const f = await fixture(); await f.transitions.cardSucceeded(f.context, f.success);
    expect(await gymEffects(f)).toHaveLength(2);
    f.email.respondNext(new DeliveryError('not_accepted', 'SMTP unavailable')); await f.drain();
    expect(f.email.messages).toEqual([]); expect((await f.read()).invoice.status).toBe('paid');
    f.clock.set('2028-03-10T17:00:02Z'); await f.drain();
    expect(f.email.messages).toHaveLength(1);
    const work = await readEffectEvents(db.forGym, f.gymId, 'completed');
    expect(work).toHaveLength(2);
  });
  it('retries only on days 3/7, emails every failed attempt, and leaves an unpaid invoice past_due after the last retry', async () => {
    const f = await fixture(); await f.transitions.cardFailed(f.context, f.failure); await f.drain();
    for (const [attemptNumber, day] of [[2, '13'], [3, '17']] as const) {
      f.clock.set(`2028-03-${day}T16:00:00Z`); await f.drain();
      const paymentIntentId = `pi_retry_${attemptNumber}`;
      const attempt = await factory('paymentAttempts', f.gymId, { invoiceId: f.invoice.id, attemptNumber, paymentIntentId });
      await f.transitions.cardFailed(f.context, { ...f.failure, attemptId: attempt.id, paymentIntentId }); await f.drain();
    }
    f.clock.set('2028-03-24T16:00:00Z'); await f.drain();
    expect(f.retry).toHaveBeenCalledTimes(2); expect((await f.read()).invoice.status).toBe('past_due');
    expect(f.email.messages.filter(message => message.subject.startsWith('Payment needed'))).toHaveLength(3);
  });
  it.each(['frozen', 'cancelled'])('does not resume or revive a %s membership', async status => {
    const f = await fixture();
    await db.forGym(f.gymId, tx => tx.update(memberships).set({ status }).where(eq(memberships.id, f.membership.id)));
    await f.transitions.cardSucceeded(f.context, f.success); await f.drain();
    expect((await f.lifecycle.get(f.gymId, f.membership.id)).status).toBe(status);
    expect((await f.read()).audits.filter(a => a.action === 'billing.membership.activated')).toEqual([]);
  });
  it('does not end a trial when only its sign-up fee is paid', async () => {
    const f = await fixture('one_off');
    await db.forGym(f.gymId, async tx => {
      await tx.update(memberships).set({ status: 'trial', trialEndsOn: '2028-03-20' }).where(eq(memberships.id, f.membership.id));
      await tx.update(invoiceLineItems).set({ kind: 'signup_fee' }).where(eq(invoiceLineItems.invoiceId, f.invoice.id));
    });
    await f.transitions.cardSucceeded(f.context, f.success); await f.drain();
    expect((await f.lifecycle.get(f.gymId, f.membership.id)).status).toBe('trial');
  });
  it('runs the paid-invoice hook after activation however the invoice is paid, retrying the effect until it succeeds', async () => {
    const f = await fixture(), jobs = new FakeJobs(f.clock), seen: string[] = [];
    let down = true;
    const afterInvoicePaid = vi.fn(async (gymId: string, invoiceId: string) => {
      expect([gymId, invoiceId]).toEqual([f.gymId, f.invoice.id]);
      seen.push((await f.lifecycle.get(gymId, f.membership.id)).status);
      if (down) { down = false; throw new Error('Hook unavailable'); }
    });
    const effects = createTransitionEffects({ ...f.effectOptions, jobs, afterInvoicePaid });
    for (const job of createTransitionJobs(() => effects)) jobs.handle(job.id, job.handler);
    const drain = async () => { await effects.publish(f.gymId); while (await jobs.runNext()) { /* all currently due work */ } };
    await f.transitions.cardFailed(f.context, f.failure); await drain();
    expect(afterInvoicePaid).not.toHaveBeenCalled();
    await f.transitions.manualPayment(f.context, f.manual); await drain();
    expect(seen).toEqual(['active']);
    // The first run failed after activating; the retried effect activates nothing twice and runs the hook again.
    f.clock.advance(1000); await drain();
    expect(seen).toEqual(['active', 'active']);
    expect((await f.read()).audits.filter(a => a.action === 'billing.membership.activated')).toHaveLength(1);
    await f.transitions.manualPayment(f.context, f.manual); await drain();
    expect(afterInvoicePaid).toHaveBeenCalledTimes(2);
  });
  it('revokes undisclosed dunning links when delivery fails, then retries with usable links', async () => {
    const f = await fixture(); await f.transitions.cardFailed(f.context, f.failure);
    f.email.respondNext(new DeliveryError('not_accepted', 'SMTP down')); await f.drain();
    const links = await db.forGym(f.gymId, tx => tx.select().from(signedLinks));
    expect(links).toHaveLength(2); expect(links.every(link => link.revokedAt !== null)).toBe(true);
    f.clock.set('2028-03-10T17:00:02Z'); await f.drain(); expect(f.email.messages).toHaveLength(1);
  });
  it('suppresses disabled/opted-out payer email without exposing signed tokens', async () => {
    const f = await fixture();
    await db.forGym(f.gymId, tx => tx.update(members).set({ emailOptOut: true }).where(eq(members.id, f.member.id)));
    await f.transitions.cardFailed(f.context, f.failure); await f.drain(); expect(f.email.messages).toEqual([]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(signedLinks))).toEqual([]);
  });
  it('never lets another gym run an effect', async () => {
    const f = await fixture(), stranger = await fixture(); await f.transitions.cardSucceeded(f.context, f.success);
    const [event] = await gymEffects(f);
    await expect(f.effects.run(event!.id, {gymId: stranger.gymId, jobId: uuidv7(), timezone: 'UTC', attempt: 1, clock: f.clock }))
      .rejects.toMatchObject({ code: 'not_found' });
  });
  it('publishes effects right after commit, and a failed publish neither fails the transition nor loses work', async () => {
    const f = await fixture();
    const published = createInvoiceTransitions({ ...f.options, afterCommit: gymId => f.effects.publish(gymId) });
    expect((await published.cardFailed(f.context, f.failure)).outcome).toBe('applied');
    expect(f.jobs.jobs).toHaveLength(3);
    const lines: string[] = [], previous = setLogSink(line => { lines.push(line); });
    try {
      const failing = createInvoiceTransitions({ ...f.options, afterCommit: async () => { throw new Error('queue unavailable'); } });
      expect((await failing.cardSucceeded(f.context, f.success)).outcome).toBe('applied');
    } finally { setLogSink(previous); }
    expect(lines.map(line => JSON.parse(line).event)).toEqual(['billing.transitions.publish_failed']);
    expect((await f.read()).invoice.status).toBe('paid');
    expect(await f.effects.publish(f.gymId)).toBe(2);
  });
  it('records the processor Charge ID from the provider outcome when the caller has none', async () => {
    const f = await fixture();
    const outcome = await f.provider.confirmCharge(f.success.paymentIntentId, { idempotencyKey: `${f.invoice.id}:1:confirm` });
    if (outcome.status !== 'succeeded') throw new Error('Expected a successful charge');
    const { chargeId: _chargeId, ...identity } = f.success;
    expect(_chargeId).not.toBe(outcome.latestChargeId);
    expect((await applyChargeOutcome(f.transitions, f.context, identity, outcome))?.outcome).toBe('applied');
    expect((await f.read()).payments).toMatchObject([{ paymentIntentId: outcome.id, chargeId: outcome.latestChargeId }]);
    expect(outcome.latestChargeId).toMatch(/^ch_/);
  });
  it('sweeps hourly and publishes only effects inside its window', async () => {
    expect(createTransitionJobs().find(job => job.id === 'billing.transitions.publish')?.cron).toBe('11 * * * *');
    const f = await fixture(); await f.transitions.cardFailed(f.context, f.failure);
    f.clock.set('2028-04-10T17:00:00Z');
    expect(await f.effects.publish(f.gymId)).toBe(0);
    f.clock.set('2028-03-11T17:00:00Z');
    expect(await f.effects.publish(f.gymId)).toBe(3);
  });
  it('publishes the same eligible effects across batches in a mixed, gym-isolated audit history', async () => {
    const f = await fixture(), stranger = await fixture();
    const since = new Date(f.clock.now().getTime() - 30 * 86_400_000);
    const eligible: string[] = [];
    for (let i = 0; i < 125; i++) {
      const targetId = uuidv7();
      const occurredAt = new Date(since.getTime() + Math.floor((124 - i) / 2) * 60_000);
      await seedEffect(db.forGym, f.gymId, { kind: 'receipt', invoiceId: f.invoice.id },
        { id: targetId, at: occurredAt, publishedAt: i < 5 ? occurredAt : undefined });
      if (i >= 5) eligible.push(targetId);
      // Publication is the effect row's own time, so another gym marking the same ID published changes nothing here.
      await seedEffectEvent(db.forGym, stranger.gymId, targetId, 'published', { at: occurredAt, refused: true });
    }
    await seedEffect(db.forGym, f.gymId, { kind: 'receipt', invoiceId: f.invoice.id }, { at: new Date(since.getTime() - 1) });
    await factory('auditEvents', f.gymId, { action: 'unrelated.event', occurredAt: f.clock.now() });
    await stranger.transitions.cardFailed(stranger.context, stranger.failure);
    // The effects created in the window and not yet published, in ID order, are the eligibility oracle.
    const old = (await gymEffects(f)).filter(effect => effect.createdAt >= since && !effect.publishedAt);
    expect(old.map(row => row.id).sort()).toEqual(eligible.sort());
    const chronological = [...old].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    const enqueue = vi.spyOn(f.jobs, 'enqueue');
    expect(await f.effects.publish(f.gymId)).toBe(100);
    expect(await f.effects.publish(f.gymId)).toBe(20);
    expect(await f.effects.publish(f.gymId)).toBe(0);
    expect(enqueue.mock.calls.map(call => (call[1] as { effectId: string }).effectId))
      .toEqual(chronological.map(row => row.id));
    expect(enqueue.mock.calls.every(call => call[2].gymId === f.gymId)).toBe(true);
  });
});

invoiceTransitionsContract('invoice transitions with real PostgreSQL', async options => {
  const f = await fixture();
  // The void contract starts with a payable invoice, so refusals can name its outstanding collection.
  await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'open' }).where(eq(invoices.id, f.invoice.id)));
  if (options?.packSale) await factory('classPackSales', f.gymId, { memberId: f.member.id, householdId: f.household.id, invoiceId: f.invoice.id });
  if (options?.noIntent) {
    await db.forGym(f.gymId, tx => tx.update(paymentAttempts).set({ paymentIntentId: null }).where(eq(paymentAttempts.id, f.attempt.id)));
    // The unusable method's recheck finds the attempt's saved method.
    await factory('paymentMethods', f.gymId, { householdId: f.household.id, processorId: 'pm_test', isDefault: true });
  }
  if (options?.checkout) await db.forGym(f.gymId, tx => tx.update(invoices).set({
    checkoutSessionId: options.checkout!.checkoutSessionId ?? null,
    checkoutExpiresAt: options.checkout!.checkoutExpiresAt ? new Date(options.checkout!.checkoutExpiresAt) : null,
  }).where(eq(invoices.id, f.invoice.id)));
  return { transitions: f.transitions, context: f.context, success: f.success, manual: f.manual,
    async seedRefund(request, provenance) {
      await factory('refunds', f.gymId, { id: request.refundId, paymentId: request.paymentId, amountCents: request.amountCents,
        currency: request.currency, status: request.status, processorId: request.processorId ?? null,
        taggedAt: provenance === 'tagged' || request.tagged === true && request.status === 'pending' ? f.clock.now() : null,
        staffRequestedAt: provenance === 'requested' ? f.clock.now() : null,
        duplicateReservedAt: provenance === 'duplicate' ? f.clock.now() : null,
        legacyAppReservation: provenance === 'original', createdAt: f.clock.now() });
    },
    advance(milliseconds) { f.clock.advance(milliseconds); },
    async staff() {
      const user = await factory('authUser', f.gymId);
      return { ...f.context, actor: { kind: 'user', userId: user.id } };
    },
    async read() {
      const rows = await f.read(), attempt = rows.attempts.find(row => row.id === f.attempt.id)!;
      return { invoice: rows.invoice.status, attempt: { status: attempt.status, declineCode: attempt.declineCode },
        effects: (await gymEffects(f)).map(effect => effect.work.kind as InvoiceEffect['kind']).sort(),
        refunds: rows.refunds.map(row => ({ invoiceId: f.invoice.id, paymentId: row.paymentId, refundId: row.id,
          amountCents: row.amountCents, currency: row.currency, status: refundStatusSchema.parse(row.status),
          ...(row.processorId === null ? {} : { processorId: row.processorId }) }))
          .sort((a, b) => a.refundId.localeCompare(b.refundId)) };
    } };
});
