// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, billingTransitionEffects, classCreditEntries, classPackSales, invoices, members, payments,
  refunds, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables, no-restricted-imports -- A second connection holds an invoice lock on the disposable database.
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createAuditCatchup } from '../../../core/audit-catchup.js';
import { TestClock } from '../../../core/clock.js';
import type { ProcessorRefundTransition } from '../../../core/interfaces/invoice-transitions.js';
import { FakePayments } from '../../../infra/payments/index.js';
import { createRevenueReportService } from '../../reports/revenue.js';
import { createGymSettingsAccessor } from '../../settings/settings.js';
import { createDisputeRefundWriter } from '../disputes-refunds.js';
import { createPackCredits } from '../packs/credits.js';
import { readEffects } from './effects.test-helper.js';
import { createInvoiceTransitions } from './index.js';
import { refundsCatchup } from './refunds.catchup.js';
import { hasCreditReversal, systemContext, type TransitionEffect } from './store.js';

const db = useTestDatabase(), factory = createFactories(db);
type Status = ProcessorRefundTransition['processorRefund']['status'];
const day = (value: number) => new Date(Date.UTC(2026, 2, value, 17));

/** A paid 100.00 invoice. The clock is in the past, since a run reads only the audit rows up to the database's time. */
async function fixture() {
  const gymId = uuidv7(), clock = new TestClock(day(10).toISOString()), context = systemContext(gymId);
  await factory('gyms', gymId, { currency: 'USD' });
  const { id: invoiceId, householdId } = await factory('invoices', gymId, { status: 'open', number: 1, amountCents: 10000, currency: 'USD' });
  const transitions = createInvoiceTransitions({ scope: db.forGym, clock });
  const pay = async () => {
    const paymentId = uuidv7();
    await transitions.cardSucceeded(context, { invoiceId, paymentId, paymentIntentId: `pi_${paymentId}`, chargeId: `ch_${paymentId}`,
      amountCents: 10000, currency: 'USD', paidAt: clock.now().toISOString(), method: 'card' });
    return paymentId;
  };
  const paymentId = await pay();
  /** Stripe's report of a refund, as its webhook passes it on. */
  const report = (processorId: string, status: Status, options: { paymentId?: string; amount?: number; reservationId?: string; missing?: string[] } = {}) => {
    const reported = options.paymentId ?? paymentId;
    return transitions.processorRefund(context, { invoiceId, paymentId: reported, refundId: uuidv7(), pendingRefunds: [],
      missingRefunds: options.missing ?? [], processorRefund: { id: processorId, amount: options.amount ?? 10000, status,
        chargeId: `ch_${reported}`, currency: 'usd', metadata: { gymId },
        ...(options.reservationId ? { reservationId: options.reservationId } : {}) } });
  };
  const refund = async (processorId: string) =>
    (await db.forGym(gymId, tx => tx.select().from(refunds).where(eq(refunds.processorId, processorId))))[0]!;
  const invoice = async () => (await db.forGym(gymId, tx => tx.select().from(invoices).where(eq(invoices.id, invoiceId))))[0]!;
  const notices = async (notice: TransitionEffect['notice']) => (await readEffects(db.forGym, gymId, { notice })).length;
  /** Leaves a refund as the older release did: its audit rows, with none of the fields. */
  const asOlderRelease = (id: string) => db.forGym(gymId, tx => tx.update(refunds).set({ releasedMissing: null, missingFoundAt: null,
    missingFoundFailedAt: null, missingFailedBeforeFoundAt: null, releaseCorrectedAt: null, reversedAt: null, staffRequestedAt: null,
    duplicateReservedAt: null, legacyAppReservation: false }).where(eq(refunds.id, id)));
  /** Stripe no longer finds a pending refund, and another one needs its room: the first is released as missing. */
  const releaseMissing = async () => {
    await report('re_missing', 'pending');
    await report('re_other', 'succeeded', { missing: ['re_missing'] });
    const released = await refund('re_missing');
    expect(released).toMatchObject({ status: 'failed', releasedMissing: true });
    return released;
  };
  return { gymId, householdId, clock, context, invoiceId, paymentId, transitions, pay, report, refund, invoice, notices, asOlderRelease, releaseMissing };
}
/** Reads the gym's whole history, as a first run does. */
async function catchUp(gymId: string, pageSize?: number) {
  await db.forGym(gymId, tx => tx.delete(auditCatchupMarks));
  await createAuditCatchup({ steps: () => [refundsCatchup], scope: db.forGym, ...(pageSize ? { pageSize } : {}) }).run(gymId);
}
const state = (gymId: string) => db.forGym(gymId, async tx => ({
  payments: await tx.select().from(payments).orderBy(asc(payments.id)), refunds: await tx.select().from(refunds).orderBy(asc(refunds.id)),
  invoices: await tx.select().from(invoices).orderBy(asc(invoices.id)), sales: await tx.select().from(classPackSales).orderBy(asc(classPackSales.id)),
  audits: await tx.select().from(auditEvents).orderBy(asc(auditEvents.id)),
  effects: await tx.select().from(billingTransitionEffects).orderBy(asc(billingTransitionEffects.id)),
}));
const audit = (gymId: string, targetType: string, targetId: string, action: string, after: unknown, at = day(10), createdAt = at) =>
  db.forGym(gymId, tx => tx.insert(auditEvents).values({ id: uuidv7(), gymId, actorKind: 'system', action, targetType, targetId, after,
    occurredAt: at, createdAt }));

describe('refunds an older release recorded', () => {
  it('tells staff once that Stripe found a refund released as missing, after a report stored the wrong answer', async () => {
    const f = await fixture(), released = await f.releaseMissing();
    await f.asOlderRelease(released.id);
    // The older release's follow-up isn't in the table either, so the first report finds no release.
    for (const effect of await readEffects(db.forGym, f.gymId, { notice: 'refund_missing' }))
      await db.forGym(f.gymId, tx => tx.delete(billingTransitionEffects).where(eq(billingTransitionEffects.id, effect.id)));
    await f.report('re_missing', 'succeeded');
    expect(await f.refund('re_missing')).toMatchObject({ releasedMissing: false, missingFoundAt: null });

    await catchUp(f.gymId);
    expect((await f.refund('re_missing')).releasedMissing).toBe(true);
    expect(await f.notices('refund_found')).toBe(0);
    await f.report('re_missing', 'succeeded');
    await f.report('re_missing', 'succeeded');
    expect(await f.notices('refund_found')).toBe(1);
    const before = await state(f.gymId);
    await catchUp(f.gymId);
    expect(await state(f.gymId)).toEqual(before);
  });

  it('keeps a found report told once and follows up its later failure', async () => {
    const f = await fixture(), released = await f.releaseMissing();
    await f.report('re_missing', 'succeeded');
    await f.asOlderRelease(released.id);
    await catchUp(f.gymId);
    await f.report('re_missing', 'succeeded');
    expect(await f.notices('refund_found')).toBe(1);
    await f.report('re_missing', 'failed');
    expect(await f.notices('refund_found_failed')).toBe(1);

    // That failure, recorded by the older release, isn't told again either.
    await f.asOlderRelease(released.id);
    await catchUp(f.gymId);
    await f.report('re_missing', 'failed');
    expect(await f.notices('refund_found_failed')).toBe(1);
  });

  it('keeps a stale success quiet after a failure recorded first', async () => {
    const f = await fixture(), released = await f.releaseMissing();
    await f.report('re_missing', 'failed');
    await f.asOlderRelease(released.id);
    await catchUp(f.gymId);
    await f.report('re_missing', 'succeeded');
    expect(await f.notices('refund_found')).toBe(0);
  });

  it('keeps a stale success quiet after a failure reported before the step', async () => {
    const f = await fixture(), released = await f.releaseMissing();
    await f.asOlderRelease(released.id);
    // Without the older release's follow-up, the report finds no release and records no failure before found.
    for (const effect of await readEffects(db.forGym, f.gymId, { notice: 'refund_missing' }))
      await db.forGym(f.gymId, tx => tx.delete(billingTransitionEffects).where(eq(billingTransitionEffects.id, effect.id)));
    f.clock.advance(60_000);
    const reportedAt = f.clock.now();
    await f.report('re_missing', 'failed');
    expect(await f.refund('re_missing')).toMatchObject({ releasedMissing: false, missingFailedBeforeFoundAt: null });
    expect((await state(f.gymId)).audits.filter(row => row.action === 'billing.refund.provenance').map(row => row.after))
      .toEqual([{ releasedMissing: false, reportedStatus: 'failed' }]);

    f.clock.advance(60_000);
    await catchUp(f.gymId);
    expect(await f.refund('re_missing')).toMatchObject({ releasedMissing: true, missingFailedBeforeFoundAt: reportedAt });
    const before = await state(f.gymId);
    await catchUp(f.gymId);
    await f.report('re_missing', 'succeeded');
    expect(await state(f.gymId)).toEqual(before);
    expect(await f.notices('refund_found')).toBe(0);
  });

  it('tells staff when Stripe cancels an untagged refund the app reserved, not an external one', async () => {
    const f = await fixture(), refundId = uuidv7();
    await f.transitions.refund(f.context, { invoiceId: f.invoiceId, paymentId: f.paymentId, refundId, amountCents: 4000, currency: 'USD', status: 'pending' });
    await f.report('re_app', 'pending', { amount: 4000 });
    await f.report('re_external', 'pending', { amount: 3000 });
    const external = await f.refund('re_external');
    expect(await f.refund('re_app')).toMatchObject({ id: refundId, legacyAppReservation: true });
    for (const id of [refundId, external.id]) await f.asOlderRelease(id);
    await catchUp(f.gymId);
    expect(await f.refund('re_external')).toEqual(external);
    await f.report('re_app', 'canceled', { amount: 4000 });
    await f.report('re_external', 'canceled', { amount: 3000 });
    const told = await readEffects(db.forGym, f.gymId, { notice: 'refund_canceled' });
    expect(told.map(effect => effect.work.refundId)).toEqual([refundId]);
  });

  it('corrects a released reservation\'s notice once', async () => {
    const f = await fixture(), refundId = uuidv7();
    const request = { invoiceId: f.invoiceId, paymentId: f.paymentId, refundId, amountCents: 3000, currency: 'USD' };
    await f.transitions.refund(f.context, { ...request, status: 'pending', tagged: true });
    await f.transitions.refund(f.context, { ...request, status: 'failed' });
    const [payment] = await db.forGym(f.gymId, tx => tx.select().from(payments).where(eq(payments.id, f.paymentId)));
    const writer = createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: f.transitions });
    const provider = new FakePayments(f.gymId, f.clock);
    const arrived = () => writer.refund(f.gymId, payment!, { id: 're_late', amount: 3000, status: 'succeeded',
      chargeId: payment!.chargeId!, currency: 'usd', metadata: { gymId: f.gymId }, reservationId: refundId }, provider);
    await arrived();
    expect(await f.notices('refund_arrived')).toBe(1);
    await f.asOlderRelease(refundId);
    await catchUp(f.gymId);
    await arrived();
    expect(await f.notices('refund_arrived')).toBe(1);
  });
});

describe('duplicate payments an older release recorded', () => {
  it('settles a zero invoice, keeps the duplicate\'s refund out of the total and reports it as Unapplied', async () => {
    const f = await fixture(), duplicate = await f.pay();
    await factory('invoiceLineItems', f.gymId, { householdId: f.householdId, invoiceId: f.invoiceId, kind: 'charge', amountCents: 10000 });
    const reservation = (await db.forGym(f.gymId, tx => tx.select().from(refunds).where(eq(refunds.paymentId, duplicate))))[0]!;
    const zero = await factory('invoices', f.gymId, { status: 'open', number: 2, amountCents: 0, currency: 'USD' });
    const late = await factory('payments', f.gymId, { invoiceId: zero.id, amountCents: 500, currency: 'USD', paidAt: day(10) });
    await audit(f.gymId, 'payment', late.id, 'billing.payment.recorded', { invoiceId: zero.id, accepted: false });
    await db.forGym(f.gymId, tx => tx.update(payments).set({ accepted: true }).where(eq(payments.id, duplicate)));
    await f.asOlderRelease(reservation.id);
    await expect(f.transitions.settleZero(f.context, { invoiceId: zero.id })).rejects.toThrow('accepted');

    await catchUp(f.gymId);
    expect((await db.forGym(f.gymId, tx => tx.select({ id: payments.id }).from(payments).where(eq(payments.accepted, true))))).toEqual([{ id: f.paymentId }]);
    expect((await f.transitions.settleZero(f.context, { invoiceId: zero.id })).outcome).toBe('applied');
    await f.report('re_duplicate', 'succeeded', { paymentId: duplicate, reservationId: reservation.id });
    expect(await f.refund('re_duplicate')).toMatchObject({ id: reservation.id, status: 'succeeded' });
    expect(await f.invoice()).toMatchObject({ status: 'paid', firstRefundedAt: null });
    await f.report('re_staff', 'succeeded', { amount: 4000 });
    expect((await f.invoice()).status).toBe('partially_refunded');

    const revenue = await createRevenueReportService(db.forGym).get({ gymId: f.gymId, timezone: 'UTC', clock: f.clock }, { from: '2026-03', to: '2026-03' });
    expect(revenue.data.currencies[0]!.buckets[0]!.groups.find(group => group.kind === 'unapplied'))
      .toMatchObject({ payments: 10500, refunds: 10000 });
  });

  it('recognizes the duplicate\'s own reservation when it is released unsent', async () => {
    const f = await fixture(), duplicate = await f.pay();
    const reservation = (await db.forGym(f.gymId, tx => tx.select().from(refunds).where(eq(refunds.paymentId, duplicate))))[0]!;
    await f.asOlderRelease(reservation.id);
    await db.forGym(f.gymId, tx => tx.update(payments).set({ accepted: true }).where(eq(payments.id, duplicate)));
    await catchUp(f.gymId);
    expect((await state(f.gymId)).refunds).toEqual([reservation]);
    await f.transitions.refund(f.context, { invoiceId: f.invoiceId, paymentId: duplicate, refundId: reservation.id, amountCents: 10000,
      currency: 'USD', status: 'failed' });
    expect(await f.notices('duplicate_released')).toBe(1);
  });
});

describe('class packs an older release recorded', () => {
  async function pack() {
    const f = await fixture(), member = await factory('members', f.gymId, { householdId: f.householdId });
    const sale = await factory('classPackSales', f.gymId, { invoiceId: f.invoiceId, householdId: f.householdId, memberId: member.id });
    const credits = createPackCredits({ scope: db.forGym, clock: f.clock, settings: createGymSettingsAccessor({ scope: db.forGym }) });
    return { ...f, member, sale, grant: () => credits.grant(f.gymId, f.invoiceId),
      entries: () => db.forGym(f.gymId, tx => tx.select().from(classCreditEntries)) };
  }

  it('grants no credits after a full refund that then failed', async () => {
    const f = await pack();
    await f.report('re_full', 'succeeded');
    const { firstRefundedAt } = await f.invoice();
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ firstRefundedAt: null }).where(eq(invoices.id, f.invoiceId)));
    f.clock.advance(60_000);
    await f.report('re_full', 'failed');
    const { reversedAt, id } = await f.refund('re_full');
    await f.asOlderRelease(id);
    expect(await db.forGym(f.gymId, tx => hasCreditReversal(tx, f.invoiceId))).toBe(false);

    await catchUp(f.gymId);
    expect(await f.invoice()).toMatchObject({ status: 'paid', firstRefundedAt });
    expect(await f.refund('re_full')).toMatchObject({ reversedAt, releasedMissing: false });
    await f.grant();
    expect(await f.entries()).toEqual([]);
  });

  it('grants no credits after that failed refund when a partial one came before the step', async () => {
    const f = await pack();
    await f.report('re_full', 'succeeded');
    const { firstRefundedAt } = await f.invoice();
    f.clock.advance(60_000);
    await f.report('re_full', 'failed');
    await f.asOlderRelease((await f.refund('re_full')).id);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ firstRefundedAt: null }).where(eq(invoices.id, f.invoiceId)));
    f.clock.advance(60_000);
    const later = f.clock.now();
    await f.report('re_partial', 'succeeded', { amount: 4000 });
    expect(await f.invoice()).toMatchObject({ status: 'partially_refunded', firstRefundedAt: later });

    await catchUp(f.gymId);
    expect(await f.invoice()).toMatchObject({ status: 'partially_refunded', firstRefundedAt });
    const before = await state(f.gymId);
    await catchUp(f.gymId);
    expect(await state(f.gymId)).toEqual(before);
    await f.grant();
    expect(await f.entries()).toEqual([]);
  });

  it('tells staff once about credits an erased member didn\'t get', async () => {
    const f = await pack();
    await db.forGym(f.gymId, tx => tx.update(members).set({ anonymizedAt: f.clock.now() }).where(eq(members.id, f.member.id)));
    await f.grant();
    await db.forGym(f.gymId, tx => tx.update(classPackSales).set({ creditsNotGrantedAt: null }).where(eq(classPackSales.id, f.sale.id)));
    await catchUp(f.gymId);
    await f.grant();
    expect(await f.notices('credits_not_granted')).toBe(1);
    expect(await f.entries()).toEqual([]);
  });
});

describe('what the fields already hold', () => {
  const recorded = 'billing.refund.recorded', provenance = 'billing.refund.provenance';
  it.each([
    { name: 'a stored flag its failure agrees with stays', stored: true, events: [[recorded, true, 1], [provenance, false, 2]], expected: true },
    { name: 'a failure replaces a different flag', stored: true, events: [[recorded, false, 1]], expected: false },
    { name: 'the newest failure decides, whatever order they are read in', stored: null, events: [[recorded, true, 3], ['billing.refund.reversed', false, 2]], expected: true },
    { name: 'a failure without a flag decides nothing', stored: false, events: [[recorded, undefined, 1]], expected: false },
    { name: 'provenance fills an empty flag', stored: null, events: [[recorded, undefined, 1], [provenance, true, 2]], expected: true },
    { name: 'provenance replaces nothing', stored: false, events: [[provenance, true, 2]], expected: false },
  ] as const)('$name', async ({ stored, events, expected }) => {
    const f = await fixture();
    const { id } = await factory('refunds', f.gymId, { paymentId: f.paymentId, amountCents: 100, currency: 'USD', status: 'failed', releasedMissing: stored });
    for (const [index, [action, releasedMissing, occurred]] of events.entries())
      await audit(f.gymId, 'refund', id, action, { status: 'failed', releasedMissing }, day(occurred), day(11 + index));
    await catchUp(f.gymId, 1);
    expect((await state(f.gymId)).refunds.find(row => row.id === id)!.releasedMissing).toBe(expected);
  });

  it('keeps what the running release wrote beside an older audit row, and leaves another gym\'s rows alone', async () => {
    const f = await fixture(), other = await fixture(), duplicate = await f.pay();
    const times = { missingFoundAt: day(9), missingFoundFailedAt: day(9), missingFailedBeforeFoundAt: day(9), releaseCorrectedAt: day(9),
      reversedAt: day(9), staffRequestedAt: day(9), duplicateReservedAt: day(9) };
    const refund = (gymId: string, paymentId: string, values = {}) => factory('refunds', gymId, { paymentId, amountCents: 100, currency: 'USD', ...values });
    const kept = await refund(f.gymId, f.paymentId, times), theirs = await refund(other.gymId, other.paymentId);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ firstRefundedAt: day(1) }).where(eq(invoices.id, f.invoiceId)));
    for (const id of [kept.id, theirs.id]) for (const action of ['missing_found', 'missing_found_failed', 'missing_failed_before_found',
      'release_corrected', 'reversed', 'requested', 'duplicate_reserved'])
      await audit(f.gymId, 'refund', id, `billing.refund.${action}`, {}, day(1));
    // Only an earlier refund replaces an invoice's first refund time.
    for (const id of [f.invoiceId, other.invoiceId]) await audit(f.gymId, 'invoice', id, 'billing.invoice.refunded', {}, day(2));
    // A duplicate never becomes a settling payment, and this gym's audit says nothing about another gym's payment.
    await audit(f.gymId, 'payment', duplicate, 'billing.payment.recorded', { accepted: true }, day(1));
    await audit(f.gymId, 'payment', other.paymentId, 'billing.payment.recorded', { accepted: false }, day(1));
    // The other gym's own gap waits for its own run.
    await audit(other.gymId, 'payment', other.paymentId, 'billing.payment.recorded', { accepted: false }, day(1));
    const before = [await state(f.gymId), await state(other.gymId)];
    await catchUp(f.gymId);
    expect([await state(f.gymId), await state(other.gymId)]).toEqual(before);
  });

  it('locks no invoice when nothing is missing, and waits for the lock when something is', async () => {
    const f = await fixture(), duplicate = await f.pay();
    await f.releaseMissing();
    const holder = openConnection(db.appUrl, 1);
    const accepted = () => db.forGym(f.gymId, tx => tx.select({ accepted: payments.accepted }).from(payments)
      .where(and(eq(payments.gymId, f.gymId), eq(payments.id, duplicate))));
    let waiting: Promise<void> | undefined;
    try {
      await holder.sql.begin(async tx => {
        await tx`select set_config('app.gym_id', ${f.gymId}, true)`;
        await tx`select id from invoices where id = ${f.invoiceId} for update`;
        await catchUp(f.gymId);
        await db.forGym(f.gymId, other => other.update(payments).set({ accepted: true }).where(eq(payments.id, duplicate)));
        let settled = false;
        waiting = catchUp(f.gymId).finally(() => { settled = true; });
        await expect.poll(async () => (await tx`select 1 from pg_locks where not granted and locktype = 'transactionid'
          and transactionid = pg_current_xact_id()::xid`).length, { timeout: 10_000 }).toBeGreaterThan(0);
        expect(settled).toBe(false);
      });
      await waiting;
    } finally {
      // A failed check above still lets the run finish before the database closes.
      await Promise.allSettled([waiting]);
      await holder.close();
    }
    expect(await accepted()).toEqual([{ accepted: false }]);
  });
});
