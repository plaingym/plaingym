// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { paymentAttemptStatusSchema } from '../../../../../packages/shared/src/contracts/states.js';
import { FakeInvoiceTransitions } from './invoice-transitions.js';
import { invoiceTransitionsContract } from './invoice-transitions.contract.js';
import type { CardSuccess, InvoiceFixture, InvoiceSnapshot, RefundTransition } from './invoice-transitions.js';
import { gym, otherGym, household, id, mutation } from './test-fixtures.js';
import { TestClock } from '../clock.js';
const invoiceId = id(20);
const attemptId = id(21);
const paymentId = id(22);
const invoice: InvoiceSnapshot = { id: invoiceId, householdId: household, number: 100,
  kind: 'cycle', status: 'open', amountCents: 10000, currency: 'CAD', paidAt: null };
const success: CardSuccess = { method: 'card', invoiceId, attemptId, paymentId, paymentIntentId: 'pi_1', chargeId: 'ch_1',
  amountCents: 10000, currency: 'CAD', paidAt: '2026-10-21T12:00:00Z' };
const failure = { invoiceId, attemptId, paymentIntentId: 'pi_1', outcome: 'failed' as const };
const refund: RefundTransition = { invoiceId, paymentId, refundId: id(30), processorId: 're_1',
  amountCents: 4000, currency: 'CAD', status: 'succeeded' };
const build = (overrides: Partial<InvoiceSnapshot> = {}, options?: {
  packSale?: boolean; checkout?: Pick<InvoiceFixture, 'checkoutSessionId' | 'checkoutExpiresAt'>; noIntent?: boolean;
}, clock = new TestClock('2026-10-21T12:00:00Z')) => new FakeInvoiceTransitions(
  [{ gymId: gym, invoice: { ...invoice, ...overrides }, ...options?.checkout }],
  [{ gymId: gym, invoiceId, id: attemptId, number: 1, paymentIntentId: options?.noIntent ? null : 'pi_1', status: 'pending' }],
  clock, { packSale: id => id === invoiceId && options?.packSale === true },
);
describe('InvoiceTransitions fake', () => {
  it.each([true, false])('restores the correct one-off invoice state after a Checkout debit fails (assignment %s)', async assignment => {
    const fake = new FakeInvoiceTransitions([{ gymId: gym, invoice: { ...invoice, kind: 'one_off' } }], [], undefined,
      { assignmentInvoice: id => assignment && id === invoiceId });
    const request = { invoiceId, paymentIntentId: 'pi_checkout' };
    await fake.paymentProcessing(mutation, request);
    expect((await fake.processingFailed(mutation, { ...request, code: 'insufficient_funds' })).invoice.status).toBe(assignment ? 'past_due' : 'open');
    expect(fake.effects.filter(effect => effect.kind === 'dunning')).toHaveLength(assignment ? 1 : 0);
  });
  it('keeps a past-due assignment invoice past due when a later card retry declines', async () => {
    const fake = new FakeInvoiceTransitions([{ gymId: gym, invoice: { ...invoice, kind: 'one_off', status: 'past_due' } }],
      [{ gymId: gym, invoiceId, id: attemptId, number: 1, paymentIntentId: 'pi_1', status: 'pending' }], undefined,
      { assignmentInvoice: id => id === invoiceId });
    expect((await fake.cardFailed(mutation, failure)).invoice.status).toBe('past_due');
    expect(fake.effects.filter(effect => effect.kind === 'dunning')).toHaveLength(1);
  });
  it('tracks the same processing intent across replay, failure and success', async () => {
    const fake = build(), request = { invoiceId, attemptId, paymentIntentId: 'pi_1' };
    expect((await fake.paymentProcessing(mutation, request)).invoice.status).toBe('processing');
    expect((await fake.paymentProcessing(mutation, request)).outcome).toBe('ignored');
    expect(fake.attempts[0]?.processingAt).toBe('2026-10-21T12:00:00.000Z');
    expect((await fake.cardFailed(mutation, { ...request, outcome: 'insufficient_funds' })).invoice.status).toBe('past_due');
    expect((await fake.paymentProcessing(mutation, request)).outcome).toBe('ignored');
    expect((await fake.cardSucceeded(mutation, { ...success, method: 'bank_debit' })).invoice.status).toBe('paid');
    expect(fake.payments).toMatchObject([{ method: 'bank_debit' }]);
  });
  it('tracks the pending debit after recording cash and preserves its processing time on replay', async () => {
    const clock = new TestClock('2026-10-21T12:00:00Z'), fake = build({}, undefined, clock);
    await fake.manualPayment(mutation, { invoiceId, paymentId, amountCents: invoice.amountCents,
      currency: invoice.currency, paidAt: clock.now().toISOString(), method: 'cash' });
    const processingAt = clock.now().toISOString(), request = { invoiceId, attemptId, paymentIntentId: 'pi_1' };
    expect(await fake.paymentProcessing(mutation, request)).toMatchObject({ outcome: 'ignored', invoice: { status: 'paid' } });
    clock.advance(3600_000);
    expect((await fake.paymentProcessing(mutation, request)).outcome).toBe('ignored');
    expect(fake.attempts).toMatchObject([{ status: 'processing', processingAt }]);
  });
  it('deduplicates success from a runner and webhook by intent even when their local IDs differ', async () => {
    const fake = build();
    expect((await fake.cardSucceeded(mutation, success)).invoice.status).toBe('paid');
    expect((await fake.cardSucceeded(mutation, { ...success, paymentId: id(99) })).outcome).toBe('ignored');
    expect((await fake.cardSucceeded(mutation, success)).outcome).toBe('ignored');
    expect(fake.payments).toHaveLength(1);
    expect(fake.effects.map((effect) => effect.kind)).toEqual(['receipt', 'activate_memberships']);
  });
  it('keeps paid final when older failures and requires-action events arrive', async () => {
    const fake = build();
    await fake.cardSucceeded(mutation, success);
    await fake.cardFailed(mutation, failure);
    await fake.cardFailed(mutation, { ...failure, outcome: 'requires_action' });
    expect(fake.read(gym, invoiceId).status).toBe('paid');
    expect(fake.effects.some((effect) => effect.kind === 'dunning')).toBe(false);
  });
  it('deduplicates failures and ignores outcomes for an older attempt', async () => {
    const fake = build();
    await fake.cardFailed(mutation, failure);
    expect((await fake.cardFailed(mutation, failure)).outcome).toBe('ignored');
    expect(fake.effects.filter((effect) => effect.kind === 'dunning')).toHaveLength(1);
    fake.seedAttempt({ gymId: gym, invoiceId, id: id(23), number: 2, paymentIntentId: 'pi_2', status: 'pending' });
    expect((await fake.cardFailed(mutation, { ...failure, outcome: 'requires_action' })).outcome).toBe('ignored');
    expect(fake.effects.filter((effect) => effect.kind === 'dunning')).toHaveLength(1);
  });
  it('sends normalized authentication requirements down the action path, then accepts success', async () => {
    const fake = build();
    expect((await fake.cardFailed(mutation, { ...failure, outcome: 'requires_action' })).invoice.status).toBe('past_due');
    expect((await fake.cardFailed(mutation, failure)).outcome).toBe('ignored');
    expect((await fake.cardSucceeded(mutation, success)).invoice.status).toBe('paid');
  });
  it('never schedules dunning for a one-off invoice', async () => {
    const fake = build({ kind: 'one_off' });
    expect((await fake.cardFailed(mutation, failure)).invoice.status).toBe('open');
    await fake.cardFailed(mutation, { ...failure, outcome: 'requires_action' });
    expect(fake.effects).toEqual([]);
  });
  it('rejects wrong money and cross-gym or mismatched attempt references before writing', async () => {
    const fake = build();
    await expect(fake.cardSucceeded(mutation, { ...success, currency: 'USD' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(fake.cardSucceeded(mutation, { ...success, amountCents: 9999 })).rejects.toMatchObject({ code: 'conflict' });
    await expect(fake.cardSucceeded({ ...mutation, gymId: otherGym }, success)).rejects.toMatchObject({ code: 'not_found' });
    await expect(fake.cardSucceeded(mutation, { ...success, paymentIntentId: 'pi_other' })).rejects.toMatchObject({ code: 'not_found' });
    expect(fake.payments).toEqual([]);
    expect(fake.read(gym, invoiceId).status).toBe('open');
  });
  it('records cash once and refunds a later Checkout payment exactly once', async () => {
    const fake = build();
    const manual = { invoiceId, paymentId: id(40), method: 'cash' as const, amountCents: 10000,
      currency: 'CAD', paidAt: success.paidAt };
    await fake.manualPayment(mutation, manual);
    expect((await fake.manualPayment(mutation, manual)).outcome).toBe('ignored');
    expect((await fake.cardSucceeded(mutation, success)).outcome).toBe('duplicate_payment');
    expect((await fake.cardSucceeded(mutation, success)).outcome).toBe('ignored');
    expect(fake.effects.filter((effect) => effect.kind === 'refund_duplicate')).toHaveLength(1);
    expect(fake.effects.filter((effect) => effect.kind === 'staff_notice')).toHaveLength(1);
    expect((await fake.refund(mutation, { ...refund, amountCents: 10000 })).invoice.status).toBe('paid');
  });
  it('moves forward through partial and full refunds without duplicate or stale writes', async () => {
    const fake = build();
    await fake.cardSucceeded(mutation, success);
    expect((await fake.refund(mutation, { ...refund, status: 'pending' })).invoice.status).toBe('paid');
    expect((await fake.refund(mutation, refund)).invoice.status).toBe('partially_refunded');
    expect((await fake.refund(mutation, refund)).outcome).toBe('ignored');
    expect((await fake.refund(mutation, { ...refund, status: 'pending' })).outcome).toBe('ignored');
    expect((await fake.refund(mutation, { ...refund, refundId: id(31), processorId: 're_2', amountCents: 6000 })).invoice.status).toBe('refunded');
    await fake.cardFailed(mutation, failure);
    expect(fake.read(gym, invoiceId).status).toBe('refunded');
  });
  it('refuses a new reservation over what a lost dispute left with its own reason, but records a processor refund', async () => {
    const fake = build();
    await fake.cardSucceeded(mutation, success);
    fake.seedLostDispute(gym, paymentId, 3000);
    const reserve = (refundId: string, amountCents: number) =>
      fake.refund(mutation, { invoiceId, paymentId, refundId, amountCents, currency: 'CAD', status: 'pending' });
    await expect(reserve(id(31), 8000)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['refund_lost_to_dispute'] } });
    expect((await reserve(id(32), 7000)).outcome).not.toBe('ignored');
    // Recorded from the processor, as a Dashboard refund's webhook is: never capped by the lost dispute.
    expect((await fake.refund(mutation, { ...refund, refundId: id(33), processorId: 're_9', amountCents: 2000 })).invoice.status)
      .toBe('partially_refunded');
  });
  it('reserves pending refunds and rejects over-refunds, mismatched currency and reused processor IDs', async () => {
    const fake = build();
    await fake.cardSucceeded(mutation, success);
    await fake.refund(mutation, { ...refund, amountCents: 8000, status: 'pending' });
    await expect(fake.refund(mutation, { ...refund, refundId: id(31), processorId: 're_2', amountCents: 3000 })).rejects.toMatchObject({ code: 'conflict' });
    await expect(fake.refund(mutation, { ...refund, currency: 'USD' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(fake.refund(mutation, { ...refund, refundId: id(31), amountCents: 1000 })).rejects.toMatchObject({ code: 'conflict' });
    await expect(fake.refund({ ...mutation, gymId: otherGym }, refund)).rejects.toMatchObject({ code: 'not_found' });
    await fake.refund(mutation, { ...refund, amountCents: 8000, status: 'failed' });
    expect((await fake.refund(mutation, { ...refund, refundId: id(32), processorId: 're_3', amountCents: 10000 })).invoice.status).toBe('refunded');
  });
  it.each([['pending', 'confirm_abandoned'], ['requires_action', 'intent_canceled']] as const)(
    'does not resurrect a cancelled %s intent or a void invoice', async (status, declineCode) => {
    const fake = build();
    if (status === 'requires_action') await fake.cardFailed(mutation, { ...failure, outcome: 'requires_action' });
    await fake.cardFailed(mutation, { ...failure, outcome: 'canceled' });
    expect(fake.attempts[0]).toMatchObject({ status: 'failed', declineCode });
    expect(paymentAttemptStatusSchema.parse(fake.attempts[0]!.status)).toBe('failed');
    const restored = new FakeInvoiceTransitions([{ gymId: gym, invoice: fake.read(gym, invoiceId) }], fake.attempts);
    expect((await restored.cardSucceeded(mutation, success)).outcome).toBe('ignored');
    expect((await fake.cardSucceeded(mutation, success)).outcome).toBe('ignored');
    expect(fake.payments).toEqual([]);
    expect((await build({ status: 'void' }).cardSucceeded(mutation, success)).outcome).toBe('duplicate_payment');
  });
  it('returns snapshots without sharing fake state', async () => {
    const fake = build();
    const result = await fake.cardSucceeded(mutation, success);
    (result.invoice as { status: string }).status = 'open';
    expect(fake.read(gym, invoiceId).status).toBe('paid');
  });
});
invoiceTransitionsContract('FakeInvoiceTransitions', async options => {
  const clock = new TestClock('2026-10-21T12:00:00Z'), fake = build({}, options, clock);
  return { transitions: fake, context: mutation, success: { ...success, attemptId },
    manual: { invoiceId, paymentId: id(40), method: 'cash', amountCents: 10000, currency: 'CAD', paidAt: success.paidAt },
    async seedRefund(request, provenance) {
      fake.seedRefund({ gymId: gym, request, tagged: provenance === 'tagged', requested: provenance === 'requested',
        duplicateReserved: provenance === 'duplicate', originalPending: provenance === 'original' });
    },
    advance(milliseconds) { clock.advance(milliseconds); },
    async read() {
      const attempt = fake.attempts.find((row) => row.id === attemptId)!;
      return { invoice: fake.read(gym, invoiceId).status, attempt: { status: attempt.status, declineCode: attempt.declineCode ?? null },
        effects: fake.effects.map((effect) => effect.kind).sort(), refunds: fake.refunds.sort((a, b) => a.refundId.localeCompare(b.refundId)) };
    } };
});
