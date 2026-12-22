// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { describe, expect, it, vi } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Tests turn billing off on the gym row, which the failure transition reads under its lock.
import { allocateInvoiceNumber, gyms, households, invoicePaymentIntents, invoices, members as memberRows, paymentAttempts, paymentMethods, uuidv7 } from '@plaingym/db';
import { StripePayments } from '../../../infra/payments/stripe.js';
import { replayTransport, recordingTransport } from '../../../infra/payments/transport.js';
import { FixtureRecorder, type Tape } from '../../../infra/payments/recording.js';
import { StripeFixtures } from '../../../infra/payments/stripe-fixtures.js';
import { TestClock } from '../../../core/clock.js';
import { databaseClock } from '../../../lib/database-clock.js';
import { createMembershipService } from '../memberships.js';
import { createPaymentService } from '../payments.js';
import { createChargeRunner } from './index.js';
import { generateCycle } from './store.js';
import { createMembersService } from '../../members/members.js';
import { FakeJobs } from '../../../infra/jobs/index.js';
import { useRunnerFixture, type Fixture } from './runner.fixture.test-helper.js';
import { readEffects, readEffectWork } from '../transitions/effects.test-helper.js';

const { db, factory, fixture, invoice, oneOff } = useRunnerFixture();

describe('charge runner with PostgreSQL', () => {
  it('holds erased household invoices through collection and dunning, and permits staff review without a saved card', async () => {
    const f = await fixture(), other = await fixture();
    const bill = await invoice(f);
    const number = await db.forGym(f.gymId, tx => allocateInvoiceNumber(tx, f.gymId));
    const pastDue = await factory('invoices', f.gymId, { householdId: f.home.id, number, kind: 'cycle', status: 'past_due',
      dueOn: '2028-02-01', periodStartsOn: '2028-02-01', periodEndsOn: '2028-03-01',
      dunningStartedAt: new Date(f.clock.now().getTime() - 3 * 86400000), dunningRetryDays: [3, 7] });
    const create = vi.spyOn(f.provider, 'createCharge');
    const members = createMembersService({ scope: db.forGym, clock: f.clock });
    await members.eraseMember({ gymId: f.gymId, actor: { kind: 'system' } }, f.member.id, { revision: 1 }, { jobs: new FakeJobs(f.clock), timezone: 'UTC' });
    expect(await f.runner.daily(f.gymId)).toMatchObject({ attempted: 0, errors: [] });
    for (const invoiceId of [bill.id, pastDue.id]) expect(await f.runner.charge(f.gymId, invoiceId, { mode: 'retry' }))
      .toEqual({ status: 'skipped', reason: 'needs_review' });
    await f.runner.retry(pastDue.id, f.context);
    expect(create).not.toHaveBeenCalled();
    const owner = await factory('authUser', f.gymId);
    const context = { gymId: f.gymId, actor: { kind: 'user' as const, userId: owner.id } };
    const service = createPaymentService({ ...f.serviceOptions, transitions: f.transitions, runner: f.runner });
    expect(await service.getInvoice(f.gymId, bill.id)).toMatchObject({ invoice: { id: bill.id, needsReview: true } });
    await expect(service.releaseHold({ ...context, gymId: other.gymId }, bill.id)).rejects.toMatchObject({ code: 'not_found' });
    for (const invoiceId of [bill.id, pastDue.id]) await service.releaseHold(context, invoiceId);
    expect(await f.runner.charge(f.gymId, bill.id)).toEqual({ status: 'skipped', reason: 'no_saved_card' });
    expect(await f.runner.charge(f.gymId, pastDue.id, { mode: 'retry' })).toEqual({ status: 'skipped', reason: 'no_saved_card' });
    expect((await f.read()).attempts).toEqual([]);
    expect((await other.read()).invoices).toEqual([]);
  });
  describe.each(['a charge', 'a Checkout', 'a released debit'] as const)('a bank debit that fails after its household was erased (%s)', source => {
    /** An invoice whose debit started an hour ago. `fail` fails the debit. */
    async function processing() {
      const f = await fixture(), bill = await invoice(f), context = { gymId: f.gymId, actor: { kind: 'system' as const } }, paymentIntentId = 'pi_debit';
      const attempt = source === 'a charge' ? await factory('paymentAttempts', f.gymId, { invoiceId: bill.id, attemptNumber: 1, status: 'pending',
        paymentIntentId, stripeCustomerId: 'cus_test', savedPaymentMethod: 'pm_test', amountCents: bill.amountCents, currency: bill.currency }) : undefined;
      const request = { invoiceId: bill.id, paymentIntentId, ...(attempt ? { attemptId: attempt.id } : {}) };
      expect(await f.transitions.paymentProcessing(context, request)).toMatchObject({ outcome: 'applied', invoice: { status: 'processing' } });
      f.clock.advance(3_600_000);
      const members = createMembersService({ scope: db.forGym, clock: f.clock });
      const erase = () => members.eraseMember(context, f.member.id, { revision: 1 }, { jobs: new FakeJobs(f.clock), timezone: 'UTC' });
      const fail = () => attempt ? f.transitions.cardFailed(context, { ...request, attemptId: attempt.id, outcome: 'insufficient_funds' })
        : source === 'a Checkout' ? f.transitions.processingFailed(context, { ...request, code: 'insufficient_funds' })
          : f.transitions.releaseProcessing(context, { ...request, code: 'insufficient_funds' });
      const held = async () => {
        const rows = await f.read();
        return { invoice: rows.invoices.find(row => row.id === bill.id)!,
          audits: rows.audits.filter(row => row.action === 'billing.invoice.held' && row.targetId === bill.id).map(row => row.after) };
      };
      /** A time `seconds` after the erasure, which the database's clock stamped. */
      const fromErasure = async (seconds: number) => {
        const [erased] = await db.forGym(f.gymId, tx => tx.select({ at: memberRows.anonymizedAt }).from(memberRows).where(eq(memberRows.id, f.member.id)));
        return new Date(erased!.at!.getTime() + seconds * 1000);
      };
      return { f, bill, context, members, erase, fail, held, fromErasure };
    }
    it('holds the invoice for review, so a person added to the household later is never charged for it', async () => {
      const { f, bill, context, members, erase, fail, held } = await processing();
      await erase();
      // The debit may still succeed: the erasure itself holds nothing.
      expect(await held()).toMatchObject({ invoice: { status: 'processing', needsReview: false }, audits: [] });
      f.clock.advance(3_600_000);
      await members.createMember(context, { householdId: f.home.id, firstName: 'New', lastName: 'Person' } as Parameters<typeof members.createMember>[1]);
      await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_test' }).where(eq(households.id, f.home.id)));
      await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_new', isDefault: true });
      expect(await fail()).toMatchObject({ outcome: 'applied', invoice: { status: 'past_due' } });
      f.clock.advance(4 * 86_400_000);
      const create = vi.spyOn(f.provider, 'createCharge');
      expect(await f.runner.charge(f.gymId, bill.id, { mode: 'retry' })).toEqual({ status: 'skipped', reason: 'needs_review' });
      expect(create).not.toHaveBeenCalled();
      expect(await held()).toMatchObject({ invoice: { status: 'past_due', needsReview: true }, audits: [{ reason: 'household_anonymized' }] });
    });
    it('sends no failure notice for the held invoice, while the same failure with another member staying does', async () => {
      // A released debit never sends one.
      const notices = source === 'a released debit' ? 0 : 1;
      const dunning = (f: Fixture, invoiceId: string) => readEffects(db.forGym, f.gymId, { invoiceId, kind: 'dunning' });
      const { f, bill, context, members, erase, fail, held } = await processing();
      await erase();
      f.clock.advance(3_600_000);
      await members.createMember(context, { householdId: f.home.id, firstName: 'New', lastName: 'Person' } as Parameters<typeof members.createMember>[1]);
      await fail();
      expect(await held()).toMatchObject({ invoice: { status: 'past_due', needsReview: true } });
      expect(await dunning(f, bill.id)).toHaveLength(0);
      const stays = await processing();
      await factory('members', stays.f.gymId, { householdId: stays.f.home.id });
      await stays.erase();
      await stays.fail();
      expect(await stays.held()).toMatchObject({ invoice: { needsReview: false } });
      expect(await dunning(stays.f, stays.bill.id)).toHaveLength(notices);
    });
    // A debit from before the intents table existed has no row there until the audit catch-up adds it: its attempt knows
    // when it started.
    it.runIf(source === 'a charge')('holds the invoice of a runner debit whose intent row is not recorded yet', async () => {
      const { f, bill, context, members, erase, fail, held, fromErasure } = await processing();
      await erase();
      f.clock.advance(3_600_000);
      await members.createMember(context, { householdId: f.home.id, firstName: 'New', lastName: 'Person' } as Parameters<typeof members.createMember>[1]);
      const startedAt = await fromErasure(-60);
      await db.forGym(f.gymId, async tx => {
        await tx.delete(invoicePaymentIntents).where(eq(invoicePaymentIntents.invoiceId, bill.id));
        await tx.update(paymentAttempts).set({ processingAt: startedAt }).where(eq(paymentAttempts.invoiceId, bill.id));
      });
      expect(await fail()).toMatchObject({ outcome: 'applied', invoice: { status: 'past_due' } });
      expect(await held()).toMatchObject({ invoice: { needsReview: true }, audits: [{ reason: 'household_anonymized' }] });
      // Its attempt started after the erasure: nothing to hold.
      const later = await processing();
      await later.erase();
      const afterwards = await later.fromErasure(60);
      await db.forGym(later.f.gymId, async tx => {
        await tx.delete(invoicePaymentIntents).where(eq(invoicePaymentIntents.invoiceId, later.bill.id));
        await tx.update(paymentAttempts).set({ processingAt: afterwards }).where(eq(paymentAttempts.invoiceId, later.bill.id));
      });
      await later.fail();
      expect(await later.held()).toMatchObject({ invoice: { needsReview: false }, audits: [] });
    });
    it('leaves the invoice collectible while another member stays, and one whose debit started after the erasure', async () => {
      const stays = await processing();
      await factory('members', stays.f.gymId, { householdId: stays.f.home.id });
      await stays.erase();
      await stays.fail();
      expect(await stays.held()).toMatchObject({ invoice: { status: 'past_due', needsReview: false }, audits: [] });
      const later = await processing();
      await later.erase();
      const afterwards = await later.fromErasure(60);
      await db.forGym(later.f.gymId, tx => tx.update(invoicePaymentIntents).set({ startedAt: afterwards }));
      await later.fail();
      expect(await later.held()).toMatchObject({ invoice: { status: 'past_due', needsReview: false }, audits: [] });
    });
    // Run again after a rollback, an earlier release leaves `started_at` empty, and its row's `created_at` is when its
    // transaction started: before it waited for the invoice, which the erasure held.
    it.each([
      ['waited for the invoice until after the erasure', -5, 5, false], ['started before the erasure', -10, -5, true],
    ] as const)('orders a debit an earlier release recorded by when it was recorded: it %s', async (_name, created, recorded, needsReview) => {
      const { f, erase, fail, held, fromErasure } = await processing();
      await erase();
      const createdAt = await fromErasure(created), recordedAt = await fromErasure(recorded);
      await db.forGym(f.gymId, tx => tx.update(invoicePaymentIntents).set({ startedAt: null, createdAt, recordedAt }));
      await fail();
      expect(await held()).toMatchObject({ invoice: { status: 'past_due', needsReview }, audits: needsReview ? [{ reason: 'household_anonymized' }] : [] });
    });
    it('orders the debit, the erasure and a person joining later as they happened when each process\'s clock differs', async () => {
      const { f, bill, context, fail, held } = await processing();
      // The debit's process is an hour ahead of the others, and the joining process a day behind.
      const at = (ms: number) => createMembersService({ scope: db.forGym, clock: new TestClock(new Date(f.clock.now().getTime() + ms).toISOString()) });
      await at(-2 * 3_600_000).eraseMember(context, f.member.id, { revision: 1 }, { jobs: new FakeJobs(f.clock), timezone: 'UTC' });
      await at(-86_400_000).createMember(context, { householdId: f.home.id, firstName: 'New', lastName: 'Person' } as Parameters<ReturnType<typeof at>['createMember']>[1]);
      await fail();
      expect(await held()).toMatchObject({ invoice: { needsReview: true }, audits: [{ reason: 'household_anonymized' }] });
      expect(await readEffects(db.forGym, f.gymId, { invoiceId: bill.id, kind: 'dunning' })).toEqual([]);
    });
    it('doesn\'t hold the invoice when a person whose process\'s clock runs ahead joined before the erasure', async () => {
      const { f, context, erase, fail, held } = await processing();
      const ahead = createMembersService({ scope: db.forGym, clock: new TestClock(new Date(f.clock.now().getTime() + 86_400_000).toISOString()) });
      await ahead.createMember(context, { householdId: f.home.id, firstName: 'New', lastName: 'Person' } as Parameters<typeof ahead.createMember>[1]);
      await erase();
      await fail();
      expect(await held()).toMatchObject({ invoice: { needsReview: false }, audits: [] });
    });
    it('holds the invoice for a longtime member moved into the household after the erasure, and not for one moved in before it', async () => {
      const older = async (f: Fixture) => factory('members', f.gymId, { householdId: (await factory('households', f.gymId)).id,
        firstName: 'Moved', createdAt: new Date('2025-01-01T00:00:00Z'), householdJoinedAt: new Date('2025-01-01T00:00:00Z') });
      /** No service moves a member, so this is the write a move makes: both households locked, the join time set again. */
      const move = (f: Fixture, memberId: string) => db.forGym(f.gymId, async tx => {
        await tx.select({ id: households.id }).from(households).orderBy(households.id).for('update');
        await tx.update(memberRows).set({ householdId: f.home.id, householdJoinedAt: databaseClock }).where(eq(memberRows.id, memberId));
      });
      const after = await processing(), joinedAfter = await older(after.f);
      await after.erase();
      await move(after.f, joinedAfter.id);
      await after.fail();
      expect(await after.held()).toMatchObject({ invoice: { needsReview: true }, audits: [{ reason: 'household_anonymized' }] });
      expect(await readEffects(db.forGym, after.f.gymId, { invoiceId: after.bill.id, kind: 'dunning' })).toEqual([]);
      const before = await processing(), joinedBefore = await older(before.f);
      await move(before.f, joinedBefore.id);
      await before.erase();
      await before.fail();
      expect(await before.held()).toMatchObject({ invoice: { needsReview: false }, audits: [] });
    });
    it('reads only the debit\'s own household: an erasure or a person joining elsewhere changes nothing', async () => {
      const { f, context, members, fail, held } = await processing();
      const other = await factory('households', f.gymId), gone = await factory('members', f.gymId, { householdId: other.id });
      await members.eraseMember(context, gone.id, { revision: 1 }, { jobs: new FakeJobs(f.clock), timezone: 'UTC' });
      await fail();
      expect(await held()).toMatchObject({ invoice: { needsReview: false }, audits: [] });
      const own = await processing();
      await factory('members', own.f.gymId, { householdId: (await factory('households', own.f.gymId)).id });
      await own.erase();
      await own.fail();
      expect(await own.held()).toMatchObject({ invoice: { needsReview: true } });
    });
  });
  it.each([
    ['4242', 'direct'], ['0341', 'direct'], ['3184', 'direct'], ['4242', 'pending'], ['4242', 'restore'],
    ['usbank_6789', 'bank'], ['usbank_2227', 'bank'], ['usbank_1113', 'bank'], ['acss_6789', 'bank'],
  ])('replays recorded Stripe method %s through %s collection and reconciliation', async (card, mode) => {
    const bank = mode === 'bank', pad = card.startsWith('acss');
    const f = await fixture({ currency: bank && !pad ? 'USD' : 'CAD' }), location = new URL(`./stripe.${card}.${mode}.synthetic.json`, import.meta.url);
    const recording = process.env.RECORD_RUNNER_FIXTURES === '1', recorder = new FixtureRecorder(f.gymId);
    const transport = new StripeFixtures(f.gymId, Math.floor(f.clock.now().getTime() / 1000));
    transport.objects.set('cus_test', { ...transport.objects.get('cus_fixture')!, id: 'cus_test' });
    // Keep the fixture card ID so its synthetic processor selects the expected outcome.
    await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ processorId: `pm_${card}`,
      ...(bank ? { type: pad ? 'acss_debit' as const : 'us_bank_account' as const, mandateId: pad ? 'mandate_saved' : null } : {}) }).where(eq(paymentMethods.householdId, f.home.id)));
    transport.objects.set(`pm_${card}`, { ...transport.objects.get(`pm_${card}`)!, customer: 'cus_test' });
    let replay: ReturnType<typeof replayTransport> | undefined;
    const recorded = recordingTransport(transport, recorder);
    const provider = new StripePayments(f.gymId, { clock: f.clock, webhookSecret: 'fixture-secret', transport: {
      async request(input) {
        if (recording) return recorded.request(input);
        if (!replay) {
          const attempt = (await f.read()).attempts[0]!;
          const tape = (await readFile(location, 'utf8')).replaceAll('00000000-0000-7000-8000-000000000001', f.gymId)
            .replaceAll('00000000-0000-7000-8000-000000000002', attempt.invoiceId)
            .replaceAll('00000000-0000-7000-8000-000000000003', attempt.id);
          replay = replayTransport(JSON.parse(tape) as Tape, f.gymId);
        }
        return replay.request(input);
      },
    } });
    if (!bank && mode !== 'direct') {
      const confirm = provider.confirmCharge.bind(provider);
      vi.spyOn(provider, 'confirmCharge').mockImplementationOnce(async (id, options) => {
        await confirm(id, options); throw new Error('Confirmation response lost');
      });
    }
    const runner = createChargeRunner({ ...f.serviceOptions, transitions: f.transitions, payments: async () => provider });
    expect((await runner.daily(f.gymId)).errors).toHaveLength(bank || mode === 'direct' ? 0 : 1);
    const succeededAt = f.clock.now();
    if (bank) {
      const rows = await f.read(), bill = rows.invoices[0]!, attempt = rows.attempts[0]!;
      expect(bill.status).toBe('processing');
      expect(attempt).toMatchObject({ status: 'processing', processingAt: f.clock.now(), resolvedAt: null });
      expect(await runner.charge(f.gymId, bill.id)).toEqual({ status: 'skipped', reason: 'not_payable' });
      await runner.retry(bill.id, f.context);
      expect(f.serviceOptions.jobs.jobs).toHaveLength(0);
      const actor = { gymId: f.gymId, actor: { kind: 'system' as const } };
      await expect(f.transitions.manualPayment(actor, { invoiceId: bill.id, paymentId: uuidv7(), amountCents: bill.amountCents,
        currency: bill.currency, paidAt: f.clock.now().toISOString(), method: 'cash' })).rejects.toMatchObject({ code: 'conflict' });
      await expect(f.transitions.voidInvoice(actor, { invoiceId: bill.id, reason: 'Requested by payer' })).rejects.toMatchObject({ code: 'conflict' });
      const cancel = vi.spyOn(provider, 'cancelCharge'), find = vi.spyOn(provider, 'findCharge');
      f.clock.advance(3600_000);
      expect(await runner.reconcile(f.gymId)).toEqual({ inspected: 0, issues: [] });
      expect(find).not.toHaveBeenCalled();
      f.clock.advance(11 * 86400_000);
      expect(await runner.reconcile(f.gymId)).toEqual({ inspected: 1, issues: [] });
      expect((await f.read()).attempts[0]).toEqual(attempt);
      if (recording) transport.settle(attempt.paymentIntentId!);
      expect(await runner.reconcile(f.gymId)).toEqual({ inspected: 1, issues: [] });
      expect(cancel).not.toHaveBeenCalled();
    } else if (mode !== 'direct') {
      f.clock.advance(3 * 86400000); await f.enable(false);
      if (mode === 'pending') expect((await runner.reconcile(f.gymId)).issues).toEqual([]);
      else expect(await runner.postRestore(f.gymId, succeededAt)).toMatchObject({ readyForOwnerReview: true, issues: [] });
    }
    const rows = await f.read(), attempt = rows.attempts[0]!;
    const success = card === '4242' || card.endsWith('6789');
    expect(rows.invoices[0]!.status).toBe(success ? 'paid' : 'past_due');
    expect(attempt.status).toBe(success ? 'succeeded' : card === '3184' ? 'requires_action' : 'failed');
    if (success) {
      expect(rows.payments).toHaveLength(1);
      expect(rows.payments[0]).toMatchObject({ chargeId: 'ch_2', paidAt: succeededAt, method: bank ? 'bank_debit' : 'card' });
      expect(rows.invoices[0]!.paidAt).toEqual(succeededAt);
    }
    if (recording) await writeFile(location, JSON.stringify({
      $comment: 'SPDX-License-Identifier: AGPL-3.0-only; recorded synthetic StripeFixtures API exchanges, no live account', ...recorder.tape,
    }, null, 2).replaceAll(f.gymId, '00000000-0000-7000-8000-000000000001')
      .replaceAll(attempt.invoiceId, '00000000-0000-7000-8000-000000000002')
      .replaceAll(attempt.id, '00000000-0000-7000-8000-000000000003') + '\n');
    else replay!.assertConsumed();
  });
  it('does nothing with billing disabled, including direct charges and retry callbacks', async () => {
    const f = await fixture({ enabled: false }), bill = await invoice(f);
    const create = vi.spyOn(f.provider, 'createCharge'), adopt = vi.spyOn(f.provider, 'adoptCustomer');
    expect(await f.runner.daily(f.gymId)).toMatchObject({ generatedPeriods: 0, attempted: 0 });
    await f.runner.charge(f.gymId, bill.id); await f.runner.retry(bill.id, f.context);
    expect(create).not.toHaveBeenCalled(); expect(adopt).not.toHaveBeenCalled(); expect((await f.read()).attempts).toHaveLength(0);
  });
  it.each([
    ['a US bank account in a CAD gym', 'CAD', 'us_bank_account', null],
    ['a pre-authorized debit in a USD gym', 'USD', 'acss_debit', 'mandate_saved'],
    ['a pre-authorized debit without a mandate', 'CAD', 'acss_debit', null],
  ] as const)('skips a default that cannot be the default, %s, without reserving an attempt', async (_name, currency, type, mandateId) => {
    const f = await fixture({ currency }), bill = await invoice(f);
    await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ type, mandateId }).where(eq(paymentMethods.householdId, f.home.id)));
    const create = vi.spyOn(f.provider, 'createCharge'), adopt = vi.spyOn(f.provider, 'adoptCustomer');
    const context = { gymId: f.gymId, actor: { kind: 'user' as const, userId: (await factory('authUser', f.gymId)).id } };
    expect(await f.runner.daily(f.gymId)).toMatchObject({ attempted: 0, errors: [] });
    expect(await f.runner.charge(f.gymId, bill.id)).toEqual({ status: 'skipped', reason: 'no_saved_card' });
    expect(await f.runner.charge(f.gymId, bill.id, { mode: 'staff', context })).toEqual({ status: 'skipped', reason: 'no_saved_card' });
    expect(create).not.toHaveBeenCalled(); expect(adopt).not.toHaveBeenCalled();
    expect((await f.read()).attempts).toEqual([]);
  });
  it('commits the immutable reservation before adoption/create and the ID before confirmation, outside transactions', async () => {
    const f = await fixture();
    const originalCreate = f.provider.createCharge.bind(f.provider), originalConfirm = f.provider.confirmCharge.bind(f.provider);
    const adopt = vi.spyOn(f.provider, 'adoptCustomer');
    vi.spyOn(f.provider, 'createCharge').mockImplementation(async request => {
      const rows = await f.read();
      expect(rows.attempts).toHaveLength(1);
      expect(rows.attempts[0]).toMatchObject({ status: 'pending', paymentIntentId: null, stripeCustomerId: request.customerId,
        amountCents: request.amount, savedPaymentMethod: request.paymentMethodId });
      expect(adopt).toHaveBeenCalledWith('cus_test');
      expect(request.idempotencyKey).toBe(`${request.invoiceId}:1:create`);
      return originalCreate(request);
    });
    vi.spyOn(f.provider, 'confirmCharge').mockImplementation(async (id, options) => {
      expect((await f.read()).attempts[0]).toMatchObject({ paymentIntentId: id, status: 'pending' });
      expect(options.idempotencyKey).toBe(`${(await f.read()).invoices[0]!.id}:1:confirm`);
      return originalConfirm(id, options);
    });
    expect((await f.runner.daily(f.gymId)).errors).toEqual([]);
    const rows = await f.read();
    expect(rows.invoices[0]!.status).toBe('paid'); expect(rows.payments).toHaveLength(1);
    const outcome = await f.provider.findCharge({ kind: 'charge', id: rows.attempts[0]!.paymentIntentId! });
    expect(rows.payments[0]!.chargeId).toBe('latestChargeId' in outcome ? outcome.latestChargeId : undefined);
    expect(rows.memberships[0]!.nextDueOn).toBe('2028-04-01');
  });
  it('refuses a customer that cannot be adopted without creating an intent', async () => {
    const f = await fixture();
    vi.spyOn(f.provider, 'adoptCustomer').mockRejectedValue(new Error('Customer belongs to another gym'));
    const create = vi.spyOn(f.provider, 'createCharge');
    expect((await f.runner.daily(f.gymId)).errors).toHaveLength(1);
    expect(create).not.toHaveBeenCalled(); expect((await f.read()).attempts[0]).toMatchObject({ status: 'failed', declineCode: 'create_abandoned', resolvedAt: f.clock.now() });
  });
  it.each(['disabled', 'settings_failure'] as const)('abandons the unstarted reservation after %s and permits an immediate retry', async failure => {
    const f = await fixture(), bill = await invoice(f);
    const adopt = f.provider.adoptCustomer.bind(f.provider);
    const settings = vi.spyOn(f.settings, 'get');
    vi.spyOn(f.provider, 'adoptCustomer').mockImplementationOnce(async id => {
      const result = await adopt(id);
      if (failure === 'disabled') await f.enable(false);
      else settings.mockRejectedValueOnce(new Error('Settings unavailable'));
      return result;
    });
    const create = vi.spyOn(f.provider, 'createCharge');
    if (failure === 'disabled') expect(await f.runner.charge(f.gymId, bill.id)).toEqual({ status: 'skipped', reason: 'billing_disabled' });
    else await expect(f.runner.charge(f.gymId, bill.id)).rejects.toThrow('Settings unavailable');
    expect(create).not.toHaveBeenCalled();
    expect((await f.read()).attempts[0]).toMatchObject({ status: 'failed', declineCode: 'create_abandoned', paymentIntentId: null, resolvedAt: f.clock.now() });
    await f.enable(true);
    expect(await f.runner.charge(f.gymId, bill.id)).toEqual({ status: 'succeeded' });
    expect((await f.read()).attempts.map(row => row.status)).toEqual(['failed', 'succeeded']);
  });
  it('serializes concurrent daily runs, consolidates same-date memberships and keeps independent dates separate', async () => {
    const f = await fixture();
    const sibling = await factory('members', f.gymId, { householdId: f.home.id });
    await factory('memberships', f.gymId, { householdId: f.home.id, memberId: sibling.id, planId: f.plan.id,
      status: 'active', startsOn: '2028-01-01', nextDueOn: '2028-03-01' });
    await Promise.all([f.runner.daily(f.gymId), f.runner.daily(f.gymId), f.runner.daily(f.gymId)]);
    await f.runner.daily(f.gymId);
    const rows = await f.read();
    expect(rows.invoices).toHaveLength(1); expect(rows.invoices[0]!.amountCents).toBe(20000);
    expect(rows.payments).toHaveLength(1); expect(rows.attempts).toHaveLength(1); expect(rows.lines).toHaveLength(2);
  });
  it('uses the gym date, catches up a missed day and holds periods over seven days old', async () => {
    const f = await fixture({ now: '2028-03-02T07:59:00Z', dueOn: '2028-02-01' });
    await f.runner.daily(f.gymId);
    let rows = await f.read();
    expect(rows.invoices.map(row => [row.dueOn, row.needsReview, row.status])).toEqual([
      ['2028-02-01', true, 'open'], ['2028-03-01', false, 'paid'],
    ]);
    expect(rows.payments).toHaveLength(1);
    const next = await fixture({ now: '2028-03-02T17:00:00Z' });
    await next.runner.daily(next.gymId); rows = await next.read();
    expect(rows.invoices[0]).toMatchObject({ dueOn: '2028-03-01', status: 'paid' });
  });
  it('does not bill a future local date, or frozen/cancelled memberships', async () => {
    for (const status of ['active', 'frozen', 'cancelled']) {
      const f = await fixture({ status, now: '2028-03-01T06:59:00Z' });
      await f.runner.daily(f.gymId); expect((await f.read()).payments).toHaveLength(0);
      if (status !== 'active') {
        f.clock.set('2028-03-01T17:00:00Z'); await f.runner.daily(f.gymId);
        expect((await f.read()).invoices).toHaveLength(0);
      }
    }
  });
  it('neither bills nor advances a frozen annual membership past its date, and still bills a sibling due that day', async () => {
    const f = await fixture({ interval: 'annual', status: 'frozen', dueOn: '2028-02-29', startsOn: '2027-02-28' });
    const before = (await f.read()).memberships[0]!;
    await f.runner.daily(f.gymId); await f.runner.daily(f.gymId);
    let rows = await f.read();
    expect(rows.invoices).toHaveLength(0); expect(rows.payments).toHaveLength(0);
    expect(rows.memberships[0]).toMatchObject({ status: 'frozen', nextDueOn: '2028-02-29', revision: before.revision });
    const gym = await f.settings.get(f.gymId);
    expect(await db.forGym(f.gymId, tx => generateCycle(tx, gym, f.clock, f.home.id, '2028-03-01'))).toBe(false);
    const sibling = await factory('members', f.gymId, { householdId: f.home.id });
    const monthly = await factory('memberships', f.gymId, { householdId: f.home.id, memberId: sibling.id, planId: f.plan.id,
      status: 'active', startsOn: '2028-01-01', nextDueOn: '2028-03-01' });
    await f.runner.daily(f.gymId);
    rows = await f.read();
    expect(rows.invoices.map(row => [row.dueOn, row.amountCents])).toEqual([['2028-03-01', 10000]]);
    expect(rows.lines.map(line => line.membershipId)).toEqual([monthly.id]);
    expect(rows.memberships.find(row => row.id === monthly.id)?.nextDueOn).toBe('2028-04-01');
    expect(rows.memberships.find(row => row.id === before.id)).toMatchObject({ status: 'frozen', nextDueOn: '2028-02-29', revision: before.revision });
  });
  it('holds an already-issued unpaid period after a long outage', async () => {
    const f = await fixture(); const bill = await invoice(f);
    f.clock.set('2028-03-09T17:00:00Z'); await f.runner.daily(f.gymId);
    expect((await f.read()).invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'open', needsReview: true });
    expect((await f.read()).payments).toHaveLength(0);
  });
  it('retains annual February 29 anniversaries through 2029–2032, including imported starts and legacy nulls', async () => {
    for (const imported of [false, true]) {
      const f = await fixture({ interval: 'annual', dueOn: '2029-02-28', startsOn: imported ? '2028-01-10' : '2028-02-29',
        anniversaryOn: imported ? '2028-02-29' : null, now: '2029-02-28T17:00:00Z' });
      for (const day of ['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']) {
        f.clock.set(`${day}T17:00:00Z`); await f.runner.daily(f.gymId);
      }
      const rows = await f.read();
      expect(rows.invoices.map(row => row.dueOn)).toEqual(['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']);
      expect(rows.payments).toHaveLength(4); expect(rows.memberships[0]!.nextDueOn).toBe('2033-02-28');
      expect(rows.memberships[0]!.anniversaryOn).toBe(imported ? '2028-02-29' : null);
    }
  });
  it.each(['zero plan', 'full discount'])('settles a zero cycle without a card, attempt or provider call: %s', async kind => {
    const f = await fixture({ amount: kind === 'zero plan' ? 0 : 10000 });
    await db.forGym(f.gymId, async tx => {
      await tx.update(households).set({ stripeCustomerId: null, familyDiscountBasisPoints: kind === 'full discount' ? 10000 : 0 })
        .where(eq(households.id, f.home.id));
      await tx.update(paymentMethods).set({ isDefault: false }).where(eq(paymentMethods.householdId, f.home.id));
    });
    const resolveProvider = vi.fn(async () => { throw new Error('No provider should be resolved'); });
    const runner = createChargeRunner({ ...f.serviceOptions, transitions: f.transitions, payments: resolveProvider });
    await runner.daily(f.gymId); await runner.daily(f.gymId);
    expect((await f.read()).invoices[0]).toMatchObject({ amountCents: 0, needsReview: false, status: 'paid' });
    expect((await f.read()).attempts).toHaveLength(0); expect((await f.read()).payments).toHaveLength(0);
    expect(resolveProvider).not.toHaveBeenCalled();
  });
  it('issues assignment proration and sign-up fees atomically through the injectable hook', async () => {
    const f = await fixture();
    const lifecycle = createMembershipService({ ...f.serviceOptions, onAssigned: f.runner.onAssigned });
    const member = await factory('members', f.gymId, { householdId: f.home.id });
    const plan = await factory('plans', f.gymId, { signupFeeCents: 2500 });
    const request = { id: uuidv7(), householdId: f.home.id, memberId: member.id, planId: plan.id,
      startsOn: '2028-03-10', nextDueOn: '2028-04-01', firstPeriod: 'prorate_now' as const };
    await lifecycle.assign({ gymId: f.gymId, actor: { kind: 'system' } }, request);
    await lifecycle.assign({ gymId: f.gymId, actor: { kind: 'system' } }, request);
    const rows = await f.read();
    expect(rows.invoices).toHaveLength(2); expect(rows.invoices.map(row => row.amountCents).sort()).toEqual([2500, 7097]);
    expect(rows.attempts).toHaveLength(0);
  });
  describe('a saved method the provider no longer has', () => {
    async function detached(f: Fixture, processorId = 'pm_test', type?: 'us_bank_account') {
      f.provider.recordPaymentMethod(type ? { type, id: processorId, customerId: 'cus_test', last4: '6789', bankName: 'Test bank' }
        : { id: processorId, customerId: 'cus_test', brand: 'visa', last4: '4242', expiresMonth: 12, expiresYear: 2030 });
      if (type) await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ type, processorId }).where(eq(paymentMethods.householdId, f.home.id)));
      await f.provider.detachPaymentMethod(processorId);
    }
    const methods = (f: Fixture) => db.forGym(f.gymId, tx => tx.select().from(paymentMethods).where(eq(paymentMethods.householdId, f.home.id)));
    const actions = (rows: Awaited<ReturnType<Fixture['read']>>, action: string) => rows.audits.filter(row => row.action === action);
    const dunning = (f: Fixture) => readEffectWork(db.forGym, f.gymId, { kind: 'dunning' });
    const effects = (f: Fixture) => readEffects(db.forGym, f.gymId);
    async function failedOnce(f: Fixture, invoiceId: string, processorId: string) {
      const rows = await f.read();
      expect(rows.attempts).toMatchObject([{ status: 'failed', declineCode: 'method_unusable', paymentIntentId: null, resolvedAt: f.clock.now() }]);
      expect(rows.invoices.find(row => row.id === invoiceId)).toMatchObject({ status: 'past_due' });
      expect((await methods(f)).find(row => row.processorId === processorId)).toMatchObject({ revokedAt: f.clock.now(), isDefault: false });
      for (const action of ['billing.payment_method.revoked', 'billing.invoice.payment_failed', 'billing.invoice.dunning_started'])
        expect(actions(rows, action)).toHaveLength(1);
      expect(await dunning(f)).toHaveLength(1);
      return rows;
    }
    it('fails the attempt once, revokes the card and starts dunning, then never charges it again', async () => {
      const f = await fixture(), bill = await invoice(f);
      await detached(f);
      const confirm = vi.spyOn(f.provider, 'confirmCharge');
      expect(await f.runner.charge(f.gymId, bill.id)).toEqual({ status: 'failed' });
      await failedOnce(f, bill.id, 'pm_test');
      expect(confirm).not.toHaveBeenCalled();
      const create = vi.spyOn(f.provider, 'createCharge');
      f.clock.advance(86400_000);
      expect(await f.runner.charge(f.gymId, bill.id)).toEqual({ status: 'skipped', reason: 'already_attempted' });
      // The first retry window: 09:00 gym time three days after the failure.
      f.clock.advance(2 * 86400_000);
      expect(await f.runner.charge(f.gymId, bill.id, { mode: 'retry' })).toEqual({ status: 'skipped', reason: 'no_saved_card' });
      expect(create).not.toHaveBeenCalled();
      expect((await f.read()).attempts).toHaveLength(1);
    });
    it('makes the household\'s other card the default and charges it at the first retry', async () => {
      const f = await fixture(), bill = await invoice(f);
      await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: 'pm_second', isDefault: false });
      await detached(f);
      expect(await f.runner.charge(f.gymId, bill.id)).toEqual({ status: 'failed' });
      await failedOnce(f, bill.id, 'pm_test');
      expect((await methods(f)).find(row => row.processorId === 'pm_second')).toMatchObject({ revokedAt: null, isDefault: true });
      f.clock.advance(3 * 86400_000);
      expect(await f.runner.charge(f.gymId, bill.id, { mode: 'retry' })).toEqual({ status: 'succeeded' });
      const rows = await f.read();
      expect(rows.attempts.map(row => [row.savedPaymentMethod, row.status])).toEqual([['pm_test', 'failed'], ['pm_second', 'succeeded']]);
      expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'paid' });
    });
    it('keeps a staff-charged one-off open with one notice', async () => {
      const f = await fixture(), bill = await oneOff(f);
      await detached(f);
      const context = { gymId: f.gymId, actor: { kind: 'user' as const, userId: (await factory('authUser', f.gymId)).id } };
      expect(await f.runner.charge(f.gymId, bill.id, { mode: 'staff', context })).toEqual({ status: 'failed' });
      const rows = await f.read();
      expect(rows.attempts).toMatchObject([{ status: 'failed', declineCode: 'method_unusable', paymentIntentId: null }]);
      expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'open' });
      expect((await methods(f))[0]).toMatchObject({ revokedAt: f.clock.now(), isDefault: false });
      expect(await dunning(f)).toEqual([expect.objectContaining({ staffCharge: true })]);
    });
    it('treats a detached bank account as a decline, without stopping retries', async () => {
      const f = await fixture({ currency: 'USD' }), bill = await invoice(f);
      await detached(f, 'pm_usbank_6789', 'us_bank_account');
      expect(await f.runner.charge(f.gymId, bill.id)).toEqual({ status: 'failed' });
      const rows = await failedOnce(f, bill.id, 'pm_usbank_6789');
      expect(actions(rows, 'billing.invoice.retries_stopped')).toEqual([]);
      // That attempt never reached the bank, so it isn't one of the three failed debits that stop collection.
      const next = { type: 'us_bank_account' as const, id: 'pm_usbank_2227', customerId: 'cus_test', last4: '2227', bankName: 'Test bank' };
      f.provider.recordPaymentMethod(next);
      await factory('paymentMethods', f.gymId, { householdId: f.home.id, processorId: next.id, type: next.type, brand: null,
        last4: next.last4, bankName: next.bankName, isDefault: true });
      const context = { gymId: f.gymId, actor: { kind: 'user' as const, userId: (await factory('authUser', f.gymId)).id } };
      for (let n = 1; n <= 3; n++) {
        expect(actions(await f.read(), 'billing.invoice.retries_stopped')).toEqual([]);
        expect(await f.runner.charge(f.gymId, bill.id, { mode: 'staff', context })).toEqual({ status: 'processing' });
        const attempt = (await f.read()).attempts.at(-1)!;
        await f.transitions.cardFailed(context, { invoiceId: bill.id, attemptId: attempt.id,
          paymentIntentId: attempt.paymentIntentId!, outcome: 'insufficient_funds' });
      }
      expect(actions(await f.read(), 'billing.invoice.retries_stopped')).toHaveLength(1);
    });
    // A change that commits during the method read, before the provider answers that it no longer has the method.
    const changes = {
      // The runner reads the settings accessor (a fake here) and the transition the gym row: a save changes both.
      billing_disabled: async (f: Fixture) => {
        await f.enable(false);
        await db.forGym(f.gymId, tx => tx.update(gyms).set({ billingEnabled: false }).where(eq(gyms.id, f.gymId)));
      },
      needs_review: (f: Fixture) => db.forGym(f.gymId, tx => tx.update(invoices).set({ needsReview: true })),
      checkout: (f: Fixture) => db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutSessionId: 'cs_test_opened' })),
      card_revoked: (f: Fixture) => db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ revokedAt: f.clock.now(), isDefault: false })),
      customer_changed: (f: Fixture) => db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_other' })
        .where(eq(households.id, f.home.id))),
    } as const;
    // The same changes, committed after the provider answered and just before the failure is recorded.
    const during = {
      read: (f: Fixture, change: () => Promise<unknown>) => {
        const create = f.provider.createCharge.bind(f.provider);
        vi.spyOn(f.provider, 'createCharge').mockImplementationOnce(async request => { await change(); return create(request); });
      },
      recording: (f: Fixture, change: () => Promise<unknown>) => {
        const cardFailed = f.transitions.cardFailed.bind(f.transitions);
        vi.spyOn(f.transitions, 'cardFailed').mockImplementationOnce(async (context, request) => { await change(); return cardFailed(context, request); });
      },
    } as const;
    it.each((['read', 'recording'] as const).flatMap(when => (Object.keys(changes) as (keyof typeof changes)[]).map(change => [change, when] as const)))(
      'only closes the attempt when %s during the %s', async (change, when) => {
      const f = await fixture(), bill = await invoice(f);
      await detached(f);
      during[when](f, () => changes[change](f));
      expect(await f.runner.charge(f.gymId, bill.id))
        .toEqual({ status: 'skipped', reason: change === 'billing_disabled' ? 'billing_disabled' : 'collection_changed' });
      const rows = await f.read();
      expect(rows.attempts).toMatchObject([{ status: 'failed', declineCode: 'create_abandoned', paymentIntentId: null, resolvedAt: f.clock.now() }]);
      expect(actions(rows, 'billing.runner.create_abandoned')).toHaveLength(1);
      expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'open' });
      expect(await effects(f)).toEqual([]);
      expect(actions(rows, 'billing.invoice.payment_failed')).toEqual([]);
      expect(actions(rows, 'billing.payment_method.revoked')).toEqual([]);
      if (change !== 'card_revoked') expect((await methods(f))[0]).toMatchObject({ revokedAt: null, isDefault: true });
    });
    it('answers failed for an invoice paid during the read: the attempt recorded and the card revoked, the invoice paid', async () => {
      const f = await fixture(), bill = await invoice(f);
      await detached(f);
      const create = f.provider.createCharge.bind(f.provider);
      vi.spyOn(f.provider, 'createCharge').mockImplementationOnce(async request => {
        await f.transitions.manualPayment({ gymId: f.gymId, actor: { kind: 'system' } }, { invoiceId: bill.id, paymentId: uuidv7(), amountCents: bill.amountCents,
          currency: bill.currency as 'CAD', paidAt: f.clock.now().toISOString(), method: 'cash' });
        return create(request);
      });
      expect(await f.runner.charge(f.gymId, bill.id)).toEqual({ status: 'failed' });
      const rows = await f.read();
      expect(rows.attempts).toMatchObject([{ status: 'failed', declineCode: 'method_unusable', paymentIntentId: null }]);
      expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'paid' });
      expect((await methods(f))[0]).toMatchObject({ revokedAt: f.clock.now(), isDefault: false });
      expect(actions(rows, 'billing.payment_method.revoked')).toHaveLength(1);
      expect(actions(rows, 'billing.invoice.payment_failed')).toEqual([]);
      expect(await dunning(f)).toEqual([]);
    });
    it('answers a lost reservation when a reconciler closed the attempt during the read', async () => {
      const f = await fixture(), bill = await invoice(f);
      await detached(f);
      const create = f.provider.createCharge.bind(f.provider);
      vi.spyOn(f.provider, 'createCharge').mockImplementationOnce(async request => {
        await db.forGym(f.gymId, tx => tx.update(paymentAttempts).set({ status: 'failed', declineCode: 'create_abandoned', resolvedAt: f.clock.now() }));
        return create(request);
      });
      expect(await f.runner.charge(f.gymId, bill.id)).toEqual({ status: 'skipped', reason: 'reservation_lost' });
      const rows = await f.read();
      expect(rows.attempts).toMatchObject([{ status: 'failed', declineCode: 'create_abandoned' }]);
      expect(rows.invoices.find(row => row.id === bill.id)).toMatchObject({ status: 'open' });
      expect((await methods(f))[0]).toMatchObject({ revokedAt: null, isDefault: true });
      expect(await effects(f)).toEqual([]);
    });
    it('leaves a create that fails for another reason pending, with nothing revoked or queued', async () => {
      const f = await fixture(), bill = await invoice(f);
      vi.spyOn(f.provider, 'createCharge').mockRejectedValueOnce(new Error('socket hang up'));
      await expect(f.runner.charge(f.gymId, bill.id)).rejects.toThrow('socket hang up');
      const rows = await f.read();
      expect(rows.attempts).toMatchObject([{ status: 'pending', paymentIntentId: null, resolvedAt: null }]);
      expect((await methods(f))[0]).toMatchObject({ revokedAt: null, isDefault: true });
      expect(await effects(f)).toEqual([]);
      expect(actions(rows, 'billing.payment_method.revoked')).toEqual([]);
    });
  });
  it('cannot charge or reconcile another gym invoice', async () => {
    const a = await fixture(), b = await fixture(), bill = await invoice(b);
    expect(await a.runner.charge(a.gymId, bill.id)).toEqual({ status: 'skipped', reason: 'not_payable' });
    expect((await b.read()).attempts).toHaveLength(0);
    await a.runner.reconcile(a.gymId); expect((await b.read()).invoices[0]!.status).toBe('open');
  });
});
