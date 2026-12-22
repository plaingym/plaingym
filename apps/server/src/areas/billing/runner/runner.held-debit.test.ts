// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { invoicePaymentIntents, invoices, members as memberRows, paymentAttempts, paymentMethods, uuidv7 } from '@plaingym/db';
import { localDate } from '@plaingym/shared/time';
import { FakeEmail } from '../../../infra/email/index.js';
import { FakeJobs, PostgresJobs, PostgresJobStatsQuery } from '../../../infra/jobs/index.js';
import type { FakePayments } from '../../../infra/payments/index.js';
import { createMembersService } from '../../members/members.js';
import { createInvoiceTransitions } from '../transitions/index.js';
import { readEffects, seedEffectEvent, type EffectRecord } from '../transitions/effects.test-helper.js';
import { heldNoticeQueued } from '../transitions/held-debit.js';
import { createAbandoned } from '../transitions/store.js';
import { createTransitionJobs } from '../transitions/transitions.jobs.js';
import { composeBillingWebhooks } from '../webhooks/handlers/composition.js';
import { createWebhookInbox } from '../webhooks/inbox.js';
import { retryAt } from './eligibility.js';
import { useRunnerFixture, type Fixture } from './runner.fixture.test-helper.js';

const { db, factory, fixture, invoice, oneOff } = useRunnerFixture();
const day = 86_400_000;

describe('releasing a held debit of an erased household', () => {
  /** A bank debit that failed after its household's last member was erased, so the invoice is held and nothing was sent. */
  async function held(type: 'card' | 'us_bank_account' = 'us_bank_account') {
    const f = await fixture(), bill = await invoice(f), context = { gymId: f.gymId, actor: { kind: 'system' as const } };
    await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ type }).where(eq(paymentMethods.processorId, 'pm_test')));
    const attempt = await factory('paymentAttempts', f.gymId, { invoiceId: bill.id, attemptNumber: 1, status: 'pending',
      paymentIntentId: 'pi_debit', stripeCustomerId: 'cus_test', savedPaymentMethod: 'pm_test', amountCents: bill.amountCents, currency: bill.currency });
    const request = { invoiceId: bill.id, paymentIntentId: 'pi_debit', attemptId: attempt.id };
    await f.transitions.paymentProcessing(context, request);
    f.clock.advance(3_600_000);
    const members = createMembersService({ scope: db.forGym, clock: f.clock });
    await members.eraseMember(context, f.member.id, { revision: 1 }, { jobs: new FakeJobs(f.clock), timezone: 'UTC' });
    f.clock.advance(3_600_000);
    await members.createMember(context, { householdId: f.home.id, firstName: 'New', lastName: 'Person' } as Parameters<typeof members.createMember>[1]);
    await f.transitions.cardFailed(context, { ...request, outcome: 'insufficient_funds' });
    const notices = () => readEffects(db.forGym, f.gymId, { invoiceId: bill.id, kind: 'dunning' });
    const retries = () => readEffects(db.forGym, f.gymId, { invoiceId: bill.id, kind: 'retry' });
    const release = () => f.transitions.releaseHold(context, { invoiceId: bill.id });
    expect((await f.read()).invoices.find(row => row.id === bill.id)).toMatchObject({ needsReview: true, status: 'past_due' });
    expect(await notices()).toHaveLength(0);
    return { f, bill, context, attempt, notices, retries, release };
  }
  const unfinished = (rows: Awaited<ReturnType<Awaited<ReturnType<typeof held>>['retries']>>) => rows.filter(row => !row.dismissedAt && !row.completedAt);
  /** Moves the clock to two hours before the retry is due. */
  async function toBefore(f: Fixture, retry: EffectRecord, tz: string) {
    f.clock.advance(retryAt(localDate(retry.createdAt, tz), retry.work.retryDay!, tz).getTime() - f.clock.now().getTime() - 2 * 3_600_000);
  }
  const queuedAudits = async (f: Fixture) => (await f.read()).audits.filter(row => row.action === heldNoticeQueued);

  it('queues the skipped failure notice once, for the failed attempt, and a second release queues none', async () => {
    const { f, bill, attempt, notices, release } = await held();
    f.clock.advance(3_600_000);
    expect(await release()).toMatchObject({ outcome: 'applied' });
    expect((await notices()).map(row => row.work)).toEqual([{ kind: 'dunning', invoiceId: bill.id, attemptId: attempt.id, bankCode: 'insufficient_funds' }]);
    expect(await release()).toMatchObject({ outcome: 'ignored' });
    expect(await notices()).toHaveLength(1);
  });
  it('queues nothing when the invoice already has a notice for that attempt, or was paid before the release', async () => {
    const sent = await held();
    await sent.f.transitions.releaseHold(sent.context, { invoiceId: sent.bill.id });
    expect(await sent.notices()).toHaveLength(1);
    // Held again, with the notice already queued for the same attempt: the release adds no second one.
    await db.forGym(sent.f.gymId, tx => tx.update(invoices).set({ needsReview: true }).where(eq(invoices.id, sent.bill.id)));
    await sent.release();
    expect(await sent.notices()).toHaveLength(1);
    const paid = await held();
    await paid.f.transitions.manualPayment(paid.context, { invoiceId: paid.bill.id, paymentId: uuidv7(), amountCents: paid.bill.amountCents,
      currency: paid.bill.currency, paidAt: paid.f.clock.now().toISOString(), method: 'cash', reference: 'receipt-1' });
    await expect(paid.release()).rejects.toMatchObject({ code: 'conflict' });
    expect(await paid.notices()).toHaveLength(0);
  });
  it('keeps a retry due later than a day after the release, and moves one due sooner to a day after it', async () => {
    const quick = await held(), tz = (await quick.f.settings.get(quick.f.gymId)).timezone;
    const before = unfinished(await quick.retries());
    expect(before.length).toBeGreaterThan(1);
    await quick.release();
    expect(unfinished(await quick.retries()).map(row => row.id)).toEqual(before.map(row => row.id));
    const soon = await held();
    const [next, ...rest] = unfinished(await soon.retries());
    const due = retryAt(localDate(next!.createdAt, tz), next!.work.retryDay!, tz);
    soon.f.clock.advance(due.getTime() - soon.f.clock.now().getTime() - 2 * 3_600_000);
    const releasedAt = soon.f.clock.now();
    await soon.release();
    const after = await soon.retries();
    expect(after.find(row => row.id === next!.id)?.dismissedAt).not.toBeNull();
    const moved = { ...next!.work, runAt: new Date(releasedAt.getTime() + day).toISOString() };
    expect(unfinished(after).map(row => row.work)).toHaveLength(rest.length + 1);
    expect(unfinished(after).map(row => row.work)).toEqual(expect.arrayContaining([moved, ...rest.map(row => row.work)]));
  });
  it('leaves an exhausted retry to staff and moves the next one instead', async () => {
    const { f, bill, notices, retries, release } = await held(), tz = (await f.settings.get(f.gymId)).timezone;
    const [exhausted, next, ...rest] = unfinished(await retries());
    await toBefore(f, next!, tz);
    const releasedAt = f.clock.now();
    await seedEffectEvent(db.forGym, f.gymId, exhausted!.id, 'recovery_exhausted', { at: releasedAt });
    await release();
    expect(await notices()).toHaveLength(1);
    const after = await retries(), runAt = new Date(releasedAt.getTime() + day).toISOString();
    expect(after.find(row => row.id === exhausted!.id)).toMatchObject({ dismissedAt: null, completedAt: null, exhaustedAt: releasedAt });
    expect(after.find(row => row.id === next!.id)?.dismissedAt).toEqual(releasedAt);
    expect(after).toHaveLength(rest.length + 3);
    expect(after.filter(row => row.work.runAt).map(row => row.work)).toEqual([{ ...next!.work, runAt }]);
    expect(await queuedAudits(f)).toMatchObject([{ targetId: bill.id, after: { retryRunAt: runAt } }]);
  });
  it('moves a failed retry automatic recovery still waits for, leaving no failed job in Health and charging once', async () => {
    const { f, bill, context, retries } = await held(), tz = (await f.settings.get(f.gymId)).timezone;
    const queue = new PostgresJobs({ database: db, clock: f.clock }), retry = vi.fn(async (): Promise<void> => { throw new Error('Runner unavailable'); });
    const paymentsFor = async () => f.provider, options = { ...f.serviceOptions, jobs: queue, recovery: queue, paymentsFor };
    // The production composition, which must pass the queue's recovery on to the release.
    const billing = composeBillingWebhooks({ ...options, inbox: createWebhookInbox({ ...options, gymSettings: f.settings, system: db.forSystem }),
      prepare: async () => ({ email: new FakeEmail(), origin: 'https://gym.example.invalid' }), staffRecipients: async () => [] });
    billing.attachRetry(retry);
    for (const job of createTransitionJobs(() => billing.effects)) queue.handle(job.id, job.handler);
    const drain = async () => { while (await queue.runNext()); };
    const failed = async () => (await new PostgresJobStatsQuery(db).get(f.gymId)).failed;
    await billing.effects.publish(f.gymId);
    const [due, ...rest] = unfinished(await retries()).sort((a, b) => a.work.retryDay! - b.work.retryDay!);
    f.clock.set(retryAt(localDate(due!.createdAt, tz), due!.work.retryDay!, tz));
    // All twelve queue attempts, with their exponential backoff.
    for (let attempt = 0; attempt < 12; attempt++) { await drain(); f.clock.advance(1000 * 2 ** attempt); }
    expect(retry).toHaveBeenCalledTimes(12);
    expect(await failed()).toBe(1);

    const releasedAt = f.clock.now(), runAt = new Date(releasedAt.getTime() + day).toISOString();
    expect(await billing.transitions.releaseHold(context, { invoiceId: bill.id })).toMatchObject({ outcome: 'applied' });
    expect(await failed()).toBe(0);
    const after = await retries();
    expect(after.find(row => row.id === due!.id)).toMatchObject({ dismissedAt: releasedAt, exhaustedAt: null });
    expect(unfinished(after).map(row => row.work)).toEqual(expect.arrayContaining([{ ...due!.work, runAt }, ...rest.map(row => row.work)]));
    expect(unfinished(after)).toHaveLength(rest.length + 1);
    expect(await billing.transitions.releaseHold(context, { invoiceId: bill.id })).toMatchObject({ outcome: 'ignored' });

    // Recovery leaves the dismissed retry's job alone, and only the moved one runs, a day after the release.
    f.clock.advance(day - 1);
    expect(await billing.effects.recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 0 });
    await drain();
    expect(retry).toHaveBeenCalledTimes(12);
    retry.mockImplementation(async () => {});
    f.clock.advance(1);
    await drain();
    expect(retry).toHaveBeenCalledTimes(13);
    expect(await failed()).toBe(0);
    expect(await retries()).toHaveLength(rest.length + 2);
  });
  it('queues nothing and moves no retry when a later attempt replaced the debit\'s, unless that one was abandoned', async () => {
    for (const abandoned of [false, true]) {
      const { f, bill, attempt, notices, retries, release } = await held(), tz = (await f.settings.get(f.gymId)).timezone;
      await factory('paymentAttempts', f.gymId, { invoiceId: bill.id, attemptNumber: 2, status: 'failed', stripeCustomerId: 'cus_test',
        savedPaymentMethod: 'pm_test', amountCents: bill.amountCents, currency: bill.currency, resolvedAt: f.clock.now(),
        ...(abandoned ? { declineCode: createAbandoned } : { paymentIntentId: 'pi_later' }) });
      const before = unfinished(await retries());
      await toBefore(f, before[0]!, tz);
      expect(await release()).toMatchObject({ outcome: 'applied' });
      expect((await notices()).map(row => row.work.attemptId)).toEqual(abandoned ? [attempt.id] : []);
      expect(await queuedAudits(f)).toHaveLength(abandoned ? 1 : 0);
      const same = unfinished(await retries()).map(row => row.id).join() === before.map(row => row.id).join();
      expect(same).toBe(!abandoned);
    }
  });
  it.each([
    ['a card', 'card', {}],
    ['a bank account', 'us_bank_account', { bankCode: 'insufficient_funds' }],
  ] as const)('words the notice of a debit without an intent row by its method: %s', async (_name, type, wording) => {
    const { f, bill, attempt, notices, release } = await held(type);
    // The attempt's own time stands in for the debit's start: a minute before the erasure.
    await db.forGym(f.gymId, async tx => {
      const [erased] = await tx.select({ at: memberRows.anonymizedAt }).from(memberRows).where(eq(memberRows.id, f.member.id));
      await tx.delete(invoicePaymentIntents).where(eq(invoicePaymentIntents.invoiceId, bill.id));
      await tx.update(paymentAttempts).set({ processingAt: new Date(erased!.at!.getTime() - 60_000) }).where(eq(paymentAttempts.id, attempt.id));
    });
    await release();
    expect((await notices()).map(row => row.work)).toEqual([{ kind: 'dunning', invoiceId: bill.id, attemptId: attempt.id, ...wording }]);
  });
  it('says the bank account can\'t be charged when a later debit failed for that, and moves no stopped retry', async () => {
    const f = await fixture(), bill = await invoice(f), context = { gymId: f.gymId, actor: { kind: 'system' as const } };
    await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ type: 'us_bank_account' }).where(eq(paymentMethods.processorId, 'pm_test')));
    const debit = async (attemptNumber: number) => {
      const paymentIntentId = `pi_debit_${attemptNumber}`;
      const attempt = await factory('paymentAttempts', f.gymId, { invoiceId: bill.id, attemptNumber, status: 'pending', paymentIntentId,
        stripeCustomerId: 'cus_test', savedPaymentMethod: 'pm_test', amountCents: bill.amountCents, currency: bill.currency });
      const request = { invoiceId: bill.id, paymentIntentId, attemptId: attempt.id };
      await f.transitions.paymentProcessing(context, request);
      f.clock.advance(3_600_000);
      return request;
    };
    const effects = (kind: 'dunning' | 'retry') => readEffects(db.forGym, f.gymId, { invoiceId: bill.id, kind });
    // The first failure starts dunning, with its notice; the household is erased while the second debit settles.
    const first = await debit(1);
    await f.transitions.cardFailed(context, { ...first, outcome: 'insufficient_funds' });
    const second = await debit(2);
    await createMembersService({ scope: db.forGym, clock: f.clock })
      .eraseMember(context, f.member.id, { revision: 1 }, { jobs: new FakeJobs(f.clock), timezone: 'UTC' });
    f.clock.advance(3_600_000);
    await f.transitions.cardFailed(context, { ...second, outcome: 'payment_method_unusable' });
    expect((await f.read()).invoices.find(row => row.id === bill.id)).toMatchObject({ needsReview: true, status: 'past_due' });
    expect(await effects('dunning')).toHaveLength(1);
    const before = await effects('retry');
    await toBefore(f, before[0]!, (await f.settings.get(f.gymId)).timezone);
    expect(await f.transitions.releaseHold(context, { invoiceId: bill.id })).toMatchObject({ outcome: 'applied' });
    expect((await effects('dunning')).map(row => row.work).filter(work => work.attemptId === second.attemptId))
      .toEqual([{ kind: 'dunning', invoiceId: bill.id, attemptId: second.attemptId, bankCode: 'payment_method_unusable' }]);
    expect(await effects('retry')).toEqual(before);
  });
  it('queues nothing for a card decline that was never a debit', async () => {
    const { f, bill, notices, retries, release } = await held('card');
    await db.forGym(f.gymId, async tx => {
      await tx.delete(invoicePaymentIntents).where(eq(invoicePaymentIntents.invoiceId, bill.id));
      await tx.update(paymentAttempts).set({ processingAt: null }).where(eq(paymentAttempts.invoiceId, bill.id));
    });
    const before = await retries();
    await toBefore(f, before[0]!, (await f.settings.get(f.gymId)).timezone);
    expect(await release()).toMatchObject({ outcome: 'applied' });
    expect(await notices()).toHaveLength(0);
    expect(await retries()).toEqual(before);
  });
  it.each(['another member stays', 'the household was empty'] as const)(
    'queues nothing for a member erased before the debit began: %s', async household => {
      const f = await fixture(), bill = await invoice(f), context = { gymId: f.gymId, actor: { kind: 'system' as const } };
      const members = createMembersService({ scope: db.forGym, clock: f.clock });
      if (household === 'another member stays') await factory('members', f.gymId, { householdId: f.home.id });
      await members.eraseMember(context, f.member.id, { revision: 1 }, { jobs: new FakeJobs(f.clock), timezone: 'UTC' });
      f.clock.advance(3_600_000);
      // A card decline starts dunning, with its notice; then staff stop waiting for a Checkout debit, which sends none.
      const attempt = await factory('paymentAttempts', f.gymId, { invoiceId: bill.id, attemptNumber: 1, status: 'pending',
        paymentIntentId: 'pi_card', stripeCustomerId: 'cus_test', savedPaymentMethod: 'pm_test', amountCents: bill.amountCents, currency: bill.currency });
      await f.transitions.cardFailed(context, { invoiceId: bill.id, paymentIntentId: 'pi_card', attemptId: attempt.id, outcome: 'failed' });
      f.clock.advance(3_600_000);
      await f.transitions.paymentProcessing(context, { invoiceId: bill.id, paymentIntentId: 'pi_checkout' });
      f.clock.advance(3_600_000);
      await f.transitions.releaseProcessing(context, { invoiceId: bill.id, paymentIntentId: 'pi_checkout', code: 'insufficient_funds' });
      await db.forGym(f.gymId, async tx => {
        await tx.update(invoices).set({ needsReview: true }).where(eq(invoices.id, bill.id));
        // As an earlier release left it, so only the erasure's time decides.
        await tx.update(invoicePaymentIntents).set({ staffReleased: false, failureCode: null }).where(eq(invoicePaymentIntents.invoiceId, bill.id));
      });
      const before = await readEffects(db.forGym, f.gymId, { invoiceId: bill.id });
      expect(before.filter(row => row.work.kind === 'dunning')).toHaveLength(1);
      await toBefore(f, before.find(row => row.work.kind === 'retry')!, (await f.settings.get(f.gymId)).timezone);
      expect(await f.transitions.releaseHold(context, { invoiceId: bill.id })).toMatchObject({ outcome: 'applied' });
      expect(await readEffects(db.forGym, f.gymId, { invoiceId: bill.id })).toEqual(before);
      expect(await queuedAudits(f)).toHaveLength(0);
    });
});

describe('releasing a held debit of an erased household whose failure started no dunning', () => {
  type Outcome = 'failed' | 'insufficient_funds' | 'payment_method_unusable';
  type Source = 'staff' | 'automatic' | 'a Checkout' | 'a released Checkout';
  /** A debit of `kind`'s invoice that ended as `outcome` after its household's last member was erased. Its first `declined` attempts failed before. */
  async function held(kind: 'cycle' | 'charge' | 'assignment', source: Source, outcome: Outcome, declined = 0) {
    const f = await fixture(), context = { gymId: f.gymId, actor: { kind: 'system' as const } };
    const bill = kind === 'cycle' ? await invoice(f) : await oneOff(f, kind === 'charge' ? 'charge' : 'membership');
    await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ type: 'us_bank_account' }).where(eq(paymentMethods.processorId, 'pm_test')));
    const runner = source === 'staff' || source === 'automatic';
    const start = async (attemptNumber: number) => {
      const paymentIntentId = `pi_debit_${attemptNumber}`;
      const attempt = runner ? await factory('paymentAttempts', f.gymId, { invoiceId: bill.id, attemptNumber, status: 'pending', paymentIntentId,
        reservedMode: source, stripeCustomerId: 'cus_test', savedPaymentMethod: 'pm_test', amountCents: bill.amountCents, currency: bill.currency }) : undefined;
      const request = { invoiceId: bill.id, paymentIntentId, ...(attempt ? { attemptId: attempt.id } : {}) };
      expect(await f.transitions.paymentProcessing(context, request)).toMatchObject({ outcome: 'applied' });
      f.clock.advance(3_600_000);
      return { request, attempt };
    };
    const effects = () => readEffects(db.forGym, f.gymId, { invoiceId: bill.id });
    for (let number = 1; number <= declined; number++) {
      const { request, attempt } = await start(number);
      await f.transitions.cardFailed(context, { ...request, attemptId: attempt!.id, outcome: 'failed' });
    }
    const { request, attempt } = await start(declined + 1), before = await effects();
    await createMembersService({ scope: db.forGym, clock: f.clock })
      .eraseMember(context, f.member.id, { revision: 1 }, { jobs: new FakeJobs(f.clock), timezone: 'UTC' });
    if (attempt) await f.transitions.cardFailed(context, { ...request, attemptId: attempt.id, outcome });
    else if (source === 'a released Checkout')
      await f.transitions.releaseProcessing(context, { ...request, code: outcome === 'failed' ? 'declined' : outcome });
    else {
      const code = outcome === 'failed' ? 'declined' as const : outcome;
      const found = { id: request.paymentIntentId, status: 'failed' as const, code, paymentMethodId: 'pm_test', metadata: { gymId: f.gymId, invoiceId: bill.id } };
      await createInvoiceTransitions({ ...f.serviceOptions,
        paymentsFor: () => Promise.resolve({ findCharge: () => Promise.resolve(found) } as unknown as FakePayments) }).processingFailed(context, { ...request, code });
    }
    const read = async () => (await f.read()).invoices.find(row => row.id === bill.id)!;
    expect(await read()).toMatchObject({ needsReview: true, dunningStartedAt: null });
    // The hold itself sent nothing and queued no retry.
    expect(await effects()).toEqual(before);
    /** What the release queues. */
    const release = async () => {
      const known = new Set((await effects()).map(row => row.id));
      expect(await f.transitions.releaseHold(context, { invoiceId: bill.id })).toMatchObject({ outcome: 'applied' });
      return (await effects()).filter(row => !known.has(row.id)).map(row => row.work);
    };
    return { f, bill, context, attempt, effects, read, release };
  }

  it.each([
    ['an unusable method', 'cycle', 'automatic', 'payment_method_unusable', 0, { bankCode: 'payment_method_unusable' }],
    ['the bank attempts used up', 'assignment', 'automatic', 'insufficient_funds', 2, { bankCode: 'insufficient_funds' }],
    ['an unusable method of a Checkout', 'cycle', 'a Checkout', 'payment_method_unusable', 0, { bankCode: 'payment_method_unusable' }],
    ['a one-off staff charged', 'charge', 'staff', 'failed', 0, { staffCharge: true }],
    ['a one-off staff charged with an unusable method', 'charge', 'staff', 'payment_method_unusable', 0, { bankCode: 'payment_method_unusable' }],
    ['an open assignment invoice', 'assignment', 'automatic', 'failed', 0, { assignmentCharge: true }],
  ] as const)('queues the skipped notice once and no retry: %s', async (_name, kind, source, outcome, declined, wording) => {
    const { f, bill, context, attempt, effects, read, release } = await held(kind, source, outcome, declined);
    expect(!!(await read()).retriesStoppedAt).toBe(outcome !== 'failed');
    await expect(f.transitions.releaseHold({ ...context, gymId: (await fixture()).gymId }, { invoiceId: bill.id })).rejects.toMatchObject({ code: 'not_found' });
    expect(await release()).toEqual([{ kind: 'dunning', invoiceId: bill.id, ...(attempt ? { attemptId: attempt.id } : {}), ...wording }]);
    expect((await effects()).filter(row => row.work.kind === 'retry')).toEqual([]);
    expect(await f.transitions.releaseHold(context, { invoiceId: bill.id })).toMatchObject({ outcome: 'ignored' });
    // Held again for another reason: this debit already has its notice.
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ needsReview: true }).where(eq(invoices.id, bill.id)));
    expect(await release()).toEqual([]);
    expect(await read()).toMatchObject({ dunningStartedAt: null, needsReview: false });
  });
  it.each([
    ['a debit staff stopped waiting for', 'cycle', 'a released Checkout', 'payment_method_unusable'],
    ['a one-off\'s Checkout, whose failure tells nobody', 'charge', 'a Checkout', 'failed'],
    ['a one-off without funds, whose failure tells nobody', 'charge', 'staff', 'insufficient_funds'],
  ] as const)('queues nothing: %s', async (_name, kind, source, outcome) => {
    const { f, release } = await held(kind, source, outcome);
    expect(await release()).toEqual([]);
    expect((await f.read()).audits.filter(row => row.action === heldNoticeQueued)).toEqual([]);
  });
  it('queues nothing for a Checkout debit an earlier release recorded no end for, which staff may have released', async () => {
    const { f, bill, release } = await held('cycle', 'a Checkout', 'payment_method_unusable');
    await db.forGym(f.gymId, tx => tx.update(invoicePaymentIntents).set({ failureCode: null }).where(eq(invoicePaymentIntents.invoiceId, bill.id)));
    expect(await release()).toEqual([]);
  });
});

describe('releasing a held Checkout debit of an erased household', () => {
  type Outcome = 'released' | 'declined' | 'canceled' | 'provider_error' | 'insufficient_funds' | 'payment_method_unusable';
  /**
   * A past-due invoice a card decline started dunning on, with its notice, then a Checkout debit that ended as `outcome`
   * (`released`: staff stopped waiting for it) after the household's last member was erased, so the invoice is held.
   */
  async function held(outcome: Outcome, f?: Fixture) {
    f ??= await fixture();
    const own = f, context = { gymId: own.gymId, actor: { kind: 'system' as const } }, bill = await invoice(own), suffix = bill.id.slice(-6);
    const attempt = await factory('paymentAttempts', own.gymId, { invoiceId: bill.id, attemptNumber: 1, status: 'pending',
      paymentIntentId: 'pi_card_' + suffix, stripeCustomerId: 'cus_test', savedPaymentMethod: 'pm_test', amountCents: bill.amountCents, currency: bill.currency });
    await own.transitions.cardFailed(context, { invoiceId: bill.id, paymentIntentId: 'pi_card_' + suffix, attemptId: attempt.id, outcome: 'failed' });
    own.clock.advance(3_600_000);
    const debit = { invoiceId: bill.id, paymentIntentId: 'pi_checkout_' + suffix };
    expect(await own.transitions.paymentProcessing(context, debit)).toMatchObject({ outcome: 'applied' });
    const members = createMembersService({ scope: db.forGym, clock: own.clock });
    const erase = (memberId: string) => members.eraseMember(context, memberId, { revision: 1 }, { jobs: new FakeJobs(own.clock), timezone: 'UTC' });
    await erase(own.member.id);
    own.clock.advance(3_600_000);
    if (outcome === 'released') await own.transitions.releaseProcessing(context, { ...debit, code: 'insufficient_funds' });
    else {
      // An unusable account is read from the processor again, to revoke it.
      const found = { id: debit.paymentIntentId, status: 'failed' as const, code: outcome, paymentMethodId: 'pm_bank_' + suffix,
        metadata: { gymId: own.gymId, invoiceId: bill.id } };
      const transitions = createInvoiceTransitions({ ...own.serviceOptions,
        paymentsFor: () => Promise.resolve({ findCharge: () => Promise.resolve(found) } as unknown as FakePayments) });
      expect(await transitions.processingFailed(context, { ...debit, code: outcome })).toMatchObject({ outcome: 'applied' });
    }
    const effects = () => readEffects(db.forGym, own.gymId, { invoiceId: bill.id });
    const intent = async () => (await db.forGym(own.gymId, tx => tx.select().from(invoicePaymentIntents).where(eq(invoicePaymentIntents.invoiceId, bill.id))))[0]!;
    const before = await effects();
    expect(before.filter(row => row.work.kind === 'dunning').map(row => row.work.attemptId)).toEqual([attempt.id]);
    expect((await own.read()).invoices.find(row => row.id === bill.id)).toMatchObject({ needsReview: true, status: 'past_due' });
    /** The notices the release of the hold adds. */
    const release = async () => {
      expect(await own.transitions.releaseHold(context, { invoiceId: bill.id })).toMatchObject({ outcome: 'applied' });
      return (await effects()).filter(row => row.work.kind === 'dunning' && row.work.attemptId !== attempt.id).map(row => row.work);
    };
    /** Moves the clock to two hours before the first retry is due. */
    const toRetry = async () => {
      const tz = (await own.settings.get(own.gymId)).timezone, retry = before.find(row => row.work.kind === 'retry')!;
      own.clock.advance(retryAt(localDate(retry.createdAt, tz), retry.work.retryDay!, tz).getTime() - own.clock.now().getTime() - 2 * 3_600_000);
    };
    return { f: own, bill, context, before, effects, intent, release, toRetry };
  }

  it('queues nothing and moves no retry for a debit staff stopped waiting for, also when it is held again later', async () => {
    const { f, bill, before, effects, intent, release, toRetry } = await held('released');
    expect(await intent()).toMatchObject({ staffReleased: true, failureCode: 'insufficient_funds' });
    await toRetry();
    expect(await release()).toEqual([]);
    expect(await effects()).toEqual(before);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ needsReview: true }).where(eq(invoices.id, bill.id)));
    expect(await release()).toEqual([]);
    expect(await effects()).toEqual(before);
    expect((await f.read()).audits.filter(row => row.action === heldNoticeQueued)).toEqual([]);
  });
  it.each([
    ['insufficient_funds', { bankCode: 'insufficient_funds' }], ['payment_method_unusable', { bankCode: 'payment_method_unusable' }],
    ['declined', { checkoutBankFailure: true }], ['canceled', { checkoutBankFailure: true }], ['provider_error', { checkoutBankFailure: true }],
  ] as const)('words the notice of a debit that failed with %s by its stored code, once', async (code, wording) => {
    const { f, bill, context, effects, intent, release } = await held(code), work = { kind: 'dunning', invoiceId: bill.id, ...wording };
    expect(await intent()).toMatchObject({ staffReleased: false, failureCode: code });
    expect(await release()).toEqual([work]);
    expect(await f.transitions.releaseHold(context, { invoiceId: bill.id })).toMatchObject({ outcome: 'ignored' });
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ needsReview: true }).where(eq(invoices.id, bill.id)));
    const after = await effects();
    expect(await release()).toEqual([work]);
    expect(await effects()).toEqual(after);
  });
  it('keeps the general wording for a debit that failed before its code was stored, whatever its audit says', async () => {
    const { f, bill, release } = await held('insufficient_funds');
    expect((await f.read()).audits.filter(row => row.targetId === bill.id).map(row => (row.after as { failureCode?: string } | null)?.failureCode))
      .toContain('insufficient_funds');
    await db.forGym(f.gymId, tx => tx.update(invoicePaymentIntents).set({ failureCode: null }).where(eq(invoicePaymentIntents.invoiceId, bill.id)));
    expect(await release()).toEqual([{ kind: 'dunning', invoiceId: bill.id, checkoutBankFailure: true }]);
  });
  it('reads only the invoice\'s own debit: another household\'s released debit silences nothing, and another gym\'s stays out of reach', async () => {
    const first = await held('released'), f = first.f;
    const home = await factory('households', f.gymId, { billingDay: 1 }), person = await factory('members', f.gymId, { householdId: home.id });
    const second = await held('insufficient_funds', { ...f, home, member: person });
    expect(await first.release()).toEqual([]);
    expect(await second.release()).toEqual([{ kind: 'dunning', invoiceId: second.bill.id, bankCode: 'insufficient_funds' }]);
    const foreign = await held('insufficient_funds'), context = { ...foreign.context, gymId: f.gymId }, invoiceId = foreign.bill.id;
    const { paymentIntentId } = await foreign.intent();
    await expect(f.transitions.releaseHold(context, { invoiceId })).rejects.toMatchObject({ code: 'not_found' });
    await expect(f.transitions.releaseProcessing(context, { invoiceId, paymentIntentId, code: 'declined' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(f.transitions.processingFailed(context, { invoiceId, paymentIntentId, code: 'insufficient_funds' })).rejects.toMatchObject({ code: 'not_found' });
    expect(await foreign.intent()).toMatchObject({ staffReleased: false, failureCode: 'insufficient_funds' });
    expect(await foreign.effects()).toEqual(foreign.before);
  });
});
