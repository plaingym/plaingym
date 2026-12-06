// SPDX-License-Identifier: AGPL-3.0-only
import { isDeepStrictEqual } from 'node:util';
import { beforeAll, expect, inject, it } from 'vitest';
import { and, asc, count, eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Read transaction-local statistics from the disposable test database.
import { sql } from 'drizzle-orm';
import { auditEvents, invoices, refunds, uuidv7, type Transaction } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- ANALYZE uses the disposable database's admin connection.
import { openConnection } from '@plaingym/db/client';
import { databaseUrl, useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../../core/clock.js';
import type { ProcessorRefundTransition } from '../../../core/interfaces/invoice-transitions.js';
import { createInvoiceTransitions } from './index.js';
import { missingFailedBeforeFound, missingFound, missingFoundFailed, systemContext, type TransitionEffect } from './store.js';
import { readEffects, seedEffect, seedEffects } from './effects.test-helper.js';

const db = useTestDatabase(), factory = createFactories(db);
type Notice = NonNullable<TransitionEffect['notice']>;
/** The gym's effects whose instruction is exactly this one. */
const exactNotices = async (gymId: string, work: TransitionEffect) =>
  (await readEffects(db.forGym, gymId, { notice: work.notice })).filter(effect => isDeepStrictEqual(effect.work, work));
const refundRecorded = 'billing.refund.recorded', refundReversed = 'billing.refund.reversed';
const refundProvenance = 'billing.refund.provenance';

async function fixture() {
  const gymId = uuidv7(), paymentId = uuidv7();
  await factory('gyms', gymId);
  const household = await factory('households', gymId);
  const { id: invoiceId } = await factory('invoices', gymId,
    { householdId: household.id, status: 'open', number: 1, amountCents: 10000, currency: 'USD' });
  const clock = new TestClock('2028-03-10T17:00:00Z'), context = systemContext(gymId);
  const transitions = createInvoiceTransitions({ scope: db.forGym, clock });
  await transitions.cardSucceeded(context, { invoiceId, paymentId, paymentIntentId: 'pi_provenance', chargeId: 'ch_provenance',
    amountCents: 10000, currency: 'USD', paidAt: clock.now().toISOString(), method: 'card' });
  const report = (id: string, amount: number, status: ProcessorRefundTransition['processorRefund']['status'] = 'succeeded'):
  ProcessorRefundTransition => ({
    invoiceId, paymentId, refundId: uuidv7(), pendingRefunds: [],
    processorRefund: { id, amount, status, chargeId: 'ch_provenance', currency: 'usd', metadata: { gymId } },
  });
  const apply = (request: ProcessorRefundTransition) => transitions.processorRefund(context, request);
  const events = (action: string, targetId: string) => db.forGym(gymId, tx => tx.select().from(auditEvents)
    .where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, targetId)))
    .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id)));
  const notice = (name: Notice, refundId: string) => exactNotices(gymId, { kind: 'staff_notice', notice: name, invoiceId, paymentId, refundId });
  return { gymId, household, clock, context, report, apply, events, notice };
}

/** The `audit_events` tuples read and the scans of the effect table started so far in the measured transaction. */
async function reads(tx: Transaction) {
  // eslint-disable-next-line database/system-tables -- Read PostgreSQL's statistics view through the measured transaction.
  const [stats] = await tx.execute<{ tuples: number; scans: number }>(sql`
    select coalesce(sum(seq_tup_read + coalesce(idx_tup_fetch, 0)) filter (where relname = 'audit_events'), 0)::int as tuples,
      coalesce(sum(seq_scan + coalesce(idx_scan, 0)) filter (where relname = 'billing_transition_effects'), 0)::int as scans
    from pg_stat_xact_user_tables where schemaname = 'public' and relname in ('audit_events', 'billing_transition_effects')
  `);
  return stats!;
}

let measured: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  measured = await fixture();
  const { gymId, household, clock } = measured;
  const { id: invoiceId } = await factory('invoices', gymId, { householdId: household.id });
  for (let batch = 0; batch < 20; batch++) {
    await seedEffects(db.forGym, gymId, Array.from({ length: 1000 }, () => ({ kind: 'receipt' as const, invoiceId })), clock.now());
    // A long audit history too, so the audit bounds below measure indexed reads, as in a gym with years of records.
    await db.forGym(gymId, tx => tx.insert(auditEvents).values(Array.from({ length: 1000 }, () => ({ id: uuidv7(), gymId,
      actorKind: 'system', action: 'billing.invoice.issued', targetType: 'invoice', targetId: uuidv7(), occurredAt: clock.now() }))));
  }
  const admin = openConnection(databaseUrl(inject('testDatabase').adminUrl, db.name), 1);
  try { await admin.sql`analyze audit_events, billing_transition_effects`; } finally { await admin.close(); }
});

/** The provenance audits this transaction itself inserted (by row `xmin`), so another report's commits don't count. A row
 * inserted inside a savepoint carries the subtransaction's ID and isn't counted; no report path uses one. */
async function provenanceWritten(tx: Transaction) {
  // eslint-disable-next-line database/system-tables -- Read the audits' system column `xmin` through the measured transaction.
  const [written] = await tx.execute<{ total: number }>(sql`
    select count(*)::int as total from audit_events
    where action = ${refundProvenance} and xmin = pg_current_xact_id_if_assigned()::xid
  `);
  return written!.total;
}

/** The `audit_events` tuples a processor refund report reads and the effect searches it makes across all its transactions,
 * including one that throws, how
 * many transactions it opens, and how many provenance audits each transaction writes, read inside it (so a write the
 * transaction then rolls back still counts). The report's applying transaction, its last, must never write one: a
 * conflict there would roll the provenance back. */
async function measureReport(request: ProcessorRefundTransition,
  { context, clock }: Pick<typeof measured, 'context' | 'clock'> = measured) {
  let tuples = 0, effectScans = 0, transactions = 0;
  const provenanceWrites: number[] = [];
  const scope: typeof db.forGym = (gymId, work) => db.forGym(gymId, async tx => {
    const index = transactions++;
    provenanceWrites[index] = 0;
    const before = await reads(tx);
    try { return await work(tx); } finally {
      const after = await reads(tx);
      tuples += after.tuples - before.tuples; effectScans += after.scans - before.scans;
      provenanceWrites[index] = await provenanceWritten(tx);
    }
  });
  const report = createInvoiceTransitions({ scope, clock }).processorRefund(context, request);
  const settled = await report.then(value => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
  expect(provenanceWrites.at(-1)).toBe(0);
  return { tuples, effectScans, transactions, provenanceWrites, ...settled };
}

async function measureIgnored(request: ProcessorRefundTransition) {
  const measurement = await measureReport(request);
  if (measurement.error !== undefined) throw measurement.error;
  expect(measurement.value!.outcome).toBe('ignored');
  return measurement;
}

/** The audit tuples an ignored report reads; every report measured this way makes no effect search. */
async function measure(request: ProcessorRefundTransition) {
  const measurement = await measureIgnored(request);
  expect(measurement.effectScans).toBe(0);
  return measurement.tuples;
}

it('reads at most 50 audit tuples for success and failure reports on an ordinary failed refund', async () => {
  const { report, apply, events } = measured;
  const failed = report('re_ordinary', 1000, 'failed');
  expect((await apply(failed)).outcome).toBe('applied');
  expect(await measure(report('re_ordinary', 1000))).toBeLessThanOrEqual(50);
  expect(await measure(failed)).toBeLessThanOrEqual(50);
  expect(await events(missingFound, failed.refundId)).toHaveLength(0);
  expect(await events(missingFailedBeforeFound, failed.refundId)).toHaveLength(0);
  expect(await events(refundProvenance, failed.refundId)).toHaveLength(0);
});

async function legacyFailure(processorId: string, releasedMissing: boolean,
  { gymId, clock, report }: Pick<typeof measured, 'gymId' | 'clock' | 'report'> = measured) {
  const request = report(processorId, 2000), resolvedAt = clock.now();
  const after = { paymentId: request.paymentId, processorId, amountCents: 2000, currency: 'USD', status: 'failed', resolvedAt };
  await factory('refunds', gymId, { id: request.refundId, ...after });
  await factory('auditEvents', gymId, { action: refundRecorded, targetType: 'refund', targetId: request.refundId,
    after, occurredAt: resolvedAt });
  if (releasedMissing) await seedEffect(db.forGym, gymId, { kind: 'staff_notice', notice: 'refund_missing', invoiceId: request.invoiceId,
    paymentId: request.paymentId, refundId: request.refundId }, { at: resolvedAt });
  return request;
}

it('finds a legacy release once, records provenance for older failures, and skips the effect scan on later reports', async () => {
  const { gymId, events, notice, report } = measured;
  const found = await legacyFailure('re_legacy_found', true);
  const failedFirst = await legacyFailure('re_legacy_failed_first', true);
  const ordinary = await legacyFailure('re_legacy_ordinary', false);
  // The measure sees the effect search that older failures fall back to.
  const firstFound = await measureIgnored(found);
  expect(firstFound.effectScans).toBeGreaterThan(0);
  expect(firstFound.provenanceWrites).toEqual([0, 1, 0]);
  expect(await events(missingFound, found.refundId)).toHaveLength(1);
  expect(await notice('refund_found', found.refundId)).toHaveLength(1);
  expect(await events(refundProvenance, found.refundId)).toMatchObject([
    { targetType: 'refund', targetId: found.refundId, after: { releasedMissing: true } },
  ]);

  // First report on an ordinary legacy failure searches once and records false provenance.
  const firstOrdinary = await measureIgnored(ordinary);
  expect(firstOrdinary.effectScans).toBeGreaterThan(0);
  expect(firstOrdinary.provenanceWrites).toEqual([0, 1, 0]);
  expect(await events(missingFound, ordinary.refundId)).toHaveLength(0);
  expect(await notice('refund_found', ordinary.refundId)).toHaveLength(0);
  expect(await events(refundProvenance, ordinary.refundId)).toMatchObject([
    { targetType: 'refund', targetId: ordinary.refundId, after: { releasedMissing: false } },
  ]);

  const failure = report('re_legacy_failed_first', 2000, 'failed');
  expect((await measureIgnored(failure)).provenanceWrites).toEqual([0, 1, 0]);
  expect(await events(missingFailedBeforeFound, failedFirst.refundId)).toHaveLength(1);
  expect(await events(refundProvenance, failedFirst.refundId)).toMatchObject([
    { targetType: 'refund', targetId: failedFirst.refundId, after: { releasedMissing: true } },
  ]);

  // Later reports read the refund's markers or recorded release instead of scanning effects, and write no audits.
  const auditCount = async () => (await db.forGym(gymId, tx => tx.select({ total: count() }).from(auditEvents)))[0]!.total;
  const before = await auditCount();
  expect(await measure(found)).toBeLessThanOrEqual(50);
  expect(await measure(failedFirst)).toBeLessThanOrEqual(50);
  expect(await measure(failure)).toBeLessThanOrEqual(50);
  expect(await measure(ordinary)).toBeLessThanOrEqual(50);
  expect(await measure(report('re_legacy_ordinary', 2000, 'failed'))).toBeLessThanOrEqual(50);
  expect(await auditCount()).toBe(before);
  expect(await events(refundProvenance, ordinary.refundId)).toHaveLength(1);
  expect(await events(refundProvenance, found.refundId)).toHaveLength(1);
  expect(await events(refundProvenance, failedFirst.refundId)).toHaveLength(1);
});

/** Another paid 10000 invoice in the measured gym, with its own charge. */
async function paidInvoice(name: string, number = 2) {
  const { gymId, household, clock, context } = measured;
  const paymentId = uuidv7(), chargeId = `ch_${name}`;
  const { id: invoiceId } = await factory('invoices', gymId, { householdId: household.id, status: 'open', number, amountCents: 10000, currency: 'USD' });
  await createInvoiceTransitions({ scope: db.forGym, clock }).cardSucceeded(context, { invoiceId, paymentId, paymentIntentId: `pi_${name}`,
    chargeId, amountCents: 10000, currency: 'USD', paidAt: clock.now().toISOString(), method: 'card' });
  const refund = (id: string, amount: number, status: ProcessorRefundTransition['processorRefund']['status']):
  ProcessorRefundTransition['processorRefund'] => ({ id, amount, status, chargeId, currency: 'usd', metadata: { gymId } });
  const notice = (name: Notice, refundId: string) => exactNotices(gymId, { kind: 'staff_notice', notice: name, invoiceId, paymentId, refundId });
  return { invoiceId, paymentId, refund, notice };
}

it('keeps an older failure\'s provenance when the report then conflicts, so a retry skips the effect scan', async () => {
  const { gymId, clock, events } = measured;
  const { invoiceId, paymentId, refund } = await paidInvoice('conflict');
  const legacyId = uuidv7(), resolvedAt = clock.now();
  const after = { paymentId, processorId: 're_conflict_legacy', amountCents: 2000, currency: 'USD', status: 'failed', resolvedAt };
  await factory('refunds', gymId, { id: legacyId, ...after });
  await factory('auditEvents', gymId, { action: refundRecorded, targetType: 'refund', targetId: legacyId, after, occurredAt: resolvedAt });
  // A pending refund the report reads nothing for keeps its room, so the external refund that needs it conflicts.
  await factory('refunds', gymId, { id: uuidv7(), paymentId, processorId: 're_conflict_unread', amountCents: 5000, currency: 'USD',
    status: 'pending' });
  const external: ProcessorRefundTransition = { invoiceId, paymentId, refundId: uuidv7(),
    pendingRefunds: [refund('re_conflict_legacy', 2000, 'failed')], processorRefund: refund('re_conflict_external', 6000, 'succeeded') };
  const conflictMessage = 'Pending refund must be reconciled before recording an external refund';

  const first = await measureReport(external);
  expect(first.error).toBeInstanceOf(Error);
  expect((first.error as Error).message).toBe(conflictMessage);
  expect(first.effectScans).toBeGreaterThan(0);
  expect(first.provenanceWrites).toEqual([0, 1, 0]);
  expect(await events(refundProvenance, legacyId)).toMatchObject([
    { targetType: 'refund', targetId: legacyId, after: { releasedMissing: false } },
  ]);

  const second = await measureReport(external);
  expect((second.error as Error).message).toBe(conflictMessage);
  expect(second.tuples).toBeLessThanOrEqual(50);
  expect(second.effectScans).toBe(0);
  expect(second.provenanceWrites).toEqual([0]);
  expect(await events(refundProvenance, legacyId)).toHaveLength(1);
});

/** An older failed refund on the payment: it has no `released_missing` value, as its failure audit had no flag and it has
 * no provenance audit, but its `refund_missing` staff notice shows it was released as missing. */
async function legacyRow(invoiceId: string, paymentId: string, processorId: string, amountCents: number) {
  const { gymId, clock } = measured;
  const refundId = uuidv7(), resolvedAt = clock.now();
  const after = { paymentId, processorId, amountCents, currency: 'USD', status: 'failed', resolvedAt };
  await factory('refunds', gymId, { id: refundId, ...after });
  await factory('auditEvents', gymId, { action: refundRecorded, targetType: 'refund', targetId: refundId, after, occurredAt: resolvedAt });
  await seedEffect(db.forGym, gymId, { kind: 'staff_notice', notice: 'refund_missing', invoiceId, paymentId, refundId }, { at: resolvedAt });
  return refundId;
}

it('runs a report on a payment with no failed refund in one transaction', async () => {
  const { invoiceId, paymentId, refund } = await paidInvoice('single', 3);
  const request: ProcessorRefundTransition = { invoiceId, paymentId, refundId: uuidv7(), pendingRefunds: [],
    processorRefund: refund('re_single', 1000, 'succeeded') };
  const first = await measureReport(request);
  expect(first.error).toBeUndefined();
  expect(first.value!.outcome).toBe('applied');
  expect(first.transactions).toBe(1);
  const replay = await measureReport(request);
  expect(replay.value!.outcome).toBe('ignored');
  expect(replay.transactions).toBe(1);
});

it('records no provenance for a report rejected before it asks about any refund', async () => {
  const { events } = measured;
  const { invoiceId, paymentId, refund } = await paidInvoice('foreign', 4);
  const legacyId = await legacyRow(invoiceId, paymentId, 're_foreign_legacy', 2000);
  const request: ProcessorRefundTransition = { invoiceId, paymentId, refundId: uuidv7(),
    pendingRefunds: [refund('re_foreign_legacy', 2000, 'failed')],
    processorRefund: { ...refund('re_foreign_external', 1000, 'succeeded'), metadata: { gymId: uuidv7() } } };
  const rejected = await measureReport(request);
  expect(rejected.error).toMatchObject({ code: 'not_found' });
  expect(rejected.tuples).toBeLessThanOrEqual(50);
  expect(rejected.effectScans).toBe(0);
  expect(rejected.transactions).toBe(1);
  expect(await events(refundProvenance, legacyId)).toHaveLength(0);
});

it('records no provenance for a pending report on its own older failure or a mismatched pending read', async () => {
  const { events } = measured;
  const { invoiceId, paymentId, refund } = await paidInvoice('unasked', 5);
  const ownId = await legacyRow(invoiceId, paymentId, 're_unasked_own', 2000);
  const pending = await measureReport({ invoiceId, paymentId, refundId: uuidv7(), pendingRefunds: [],
    processorRefund: refund('re_unasked_own', 2000, 'pending') });
  expect(pending.value!.outcome).toBe('ignored');
  expect(pending.tuples).toBeLessThanOrEqual(50);
  expect(pending.effectScans).toBe(0);
  expect(await events(refundProvenance, ownId)).toHaveLength(0);

  const otherId = await legacyRow(invoiceId, paymentId, 're_unasked_other', 2000);
  const mismatched = await measureReport({ invoiceId, paymentId, refundId: uuidv7(),
    pendingRefunds: [refund('re_unasked_other', 1500, 'failed')], processorRefund: refund('re_unasked_external', 1000, 'succeeded') });
  expect(mismatched.value!.outcome).toBe('applied');
  expect(mismatched.tuples).toBeLessThanOrEqual(50);
  expect(mismatched.effectScans).toBe(0);
  expect(await events(refundProvenance, otherId)).toHaveLength(0);
  expect(await events(refundProvenance, ownId)).toHaveLength(0);
});

/** An older failed refund like `legacyRow`'s that an earlier report already marked with this action, before provenance
 * audits existed. */
async function markedLegacyRow(invoiceId: string, paymentId: string, processorId: string,
  action: typeof missingFound | typeof missingFailedBeforeFound) {
  const { gymId, clock } = measured;
  const refundId = await legacyRow(invoiceId, paymentId, processorId, 2000);
  await db.forGym(gymId, tx => tx.update(refunds).set(action === missingFound ? { missingFoundAt: clock.now() }
    : { missingFailedBeforeFoundAt: clock.now() }).where(eq(refunds.id, refundId)));
  await factory('auditEvents', gymId, { action, targetType: 'refund', targetId: refundId, occurredAt: clock.now(),
    after: { processorId, amountCents: 2000, currency: 'USD' } });
  return refundId;
}

it('asks nothing about an older failure already marked found, in one transaction', async () => {
  const { events } = measured;
  const { invoiceId, paymentId, refund, notice } = await paidInvoice('marked_found', 6);
  const refundId = await markedLegacyRow(invoiceId, paymentId, 're_marked_found', missingFound);
  const success = await measureIgnored({ invoiceId, paymentId, refundId: uuidv7(), pendingRefunds: [],
    processorRefund: refund('re_marked_found', 2000, 'succeeded') });
  expect(success.transactions).toBe(1);
  expect(success.provenanceWrites).toEqual([0]);
  expect(success.tuples).toBeLessThanOrEqual(50);
  expect(success.effectScans).toBe(0);
  expect(await events(refundProvenance, refundId)).toHaveLength(0);
  expect(await events(missingFound, refundId)).toHaveLength(1);
  expect(await notice('refund_found', refundId)).toHaveLength(0);
});

it('asks nothing about an older failure already marked failed before found, in one transaction', async () => {
  const { events } = measured;
  const { invoiceId, paymentId, refund } = await paidInvoice('marked_failed_first', 7);
  const refundId = await markedLegacyRow(invoiceId, paymentId, 're_marked_failed_first', missingFailedBeforeFound);
  const failure = await measureIgnored({ invoiceId, paymentId, refundId: uuidv7(), pendingRefunds: [],
    processorRefund: refund('re_marked_failed_first', 2000, 'failed') });
  expect(failure.transactions).toBe(1);
  expect(failure.provenanceWrites).toEqual([0]);
  expect(failure.tuples).toBeLessThanOrEqual(50);
  expect(failure.effectScans).toBe(0);

  // Another refund's report whose pending read shows the marked row failed with the same refund.
  const other = await measureReport({ invoiceId, paymentId, refundId: uuidv7(),
    pendingRefunds: [refund('re_marked_failed_first', 2000, 'failed')],
    processorRefund: refund('re_marked_failed_first_external', 1000, 'succeeded') });
  expect(other.error).toBeUndefined();
  expect(other.value!.outcome).toBe('applied');
  expect(other.transactions).toBe(1);
  expect(other.provenanceWrites).toEqual([0]);
  expect(other.tuples).toBeLessThanOrEqual(50);
  expect(other.effectScans).toBe(0);
  expect(await events(refundProvenance, refundId)).toHaveLength(0);
  expect(await events(missingFailedBeforeFound, refundId)).toHaveLength(1);
});

it('asks nothing about a failure report on an older failure already marked found, in one transaction', async () => {
  const { events } = measured;
  const { invoiceId, paymentId, refund, notice } = await paidInvoice('marked_found_failed', 8);
  const refundId = await markedLegacyRow(invoiceId, paymentId, 're_marked_found_failed', missingFound);

  // Another refund's report whose pending read shows the found row failed records the follow-up once.
  const other = await measureReport({ invoiceId, paymentId, refundId: uuidv7(),
    pendingRefunds: [refund('re_marked_found_failed', 2000, 'failed')],
    processorRefund: refund('re_marked_found_failed_external', 1000, 'succeeded') });
  expect(other.error).toBeUndefined();
  expect(other.value!.outcome).toBe('applied');
  expect(other.transactions).toBe(1);
  expect(other.provenanceWrites).toEqual([0]);
  expect(other.tuples).toBeLessThanOrEqual(50);
  expect(other.effectScans).toBe(0);
  expect(await events(missingFoundFailed, refundId)).toHaveLength(1);
  expect(await notice('refund_found_failed', refundId)).toHaveLength(1);

  // The row's own failure report then finds the follow-up recorded.
  const failure = await measureIgnored({ invoiceId, paymentId, refundId: uuidv7(), pendingRefunds: [],
    processorRefund: refund('re_marked_found_failed', 2000, 'failed') });
  expect(failure.transactions).toBe(1);
  expect(failure.provenanceWrites).toEqual([0]);
  expect(failure.tuples).toBeLessThanOrEqual(50);
  expect(failure.effectScans).toBe(0);
  expect(await events(missingFoundFailed, refundId)).toHaveLength(1);
  expect(await notice('refund_found_failed', refundId)).toHaveLength(1);
  expect(await events(refundProvenance, refundId)).toHaveLength(0);
});

it('leaves one provenance audit per older failure when two reports for the invoice race', async () => {
  const f = await fixture();
  const found = await legacyFailure('re_race_found', true, f), ordinary = await legacyFailure('re_race_ordinary', false, f);
  // Both reports' pending reads show the older failures, so both ask about them.
  const pendingRefunds = [f.report('re_race_found', 2000, 'failed').processorRefund, f.report('re_race_ordinary', 2000, 'failed').processorRefund];
  const results = await Promise.all(['re_race_a', 're_race_b'].map(id => measureReport({ ...f.report(id, 1000), pendingRefunds }, f)));
  expect(results.map(({ value, error }) => error ?? value!.outcome)).toEqual(['applied', 'applied']);
  // Whichever report records them writes both in its middle transaction; a report that finds them recorded writes none.
  for (const { provenanceWrites } of results) {
    expect([1, 3]).toContain(provenanceWrites.length);
    expect(provenanceWrites.filter((_, index) => index !== 1)).toEqual(provenanceWrites.length === 1 ? [0] : [0, 0]);
  }
  expect(results.reduce((sum, { provenanceWrites }) => sum + (provenanceWrites[1] ?? 0), 0)).toBe(2);
  expect(await f.events(refundProvenance, found.refundId)).toMatchObject([{ after: { releasedMissing: true } }]);
  expect(await f.events(refundProvenance, ordinary.refundId)).toMatchObject([{ after: { releasedMissing: false } }]);
});

it('links the missing notice from the failure audit and records false on ordinary failures and reversals', async () => {
  const { apply, clock, report, events, notice } = await fixture();
  const missing = report('re_missing', 2000, 'pending');
  await apply(missing);
  clock.advance(1000);
  const external = report('re_external', 9000);
  await apply({ ...external, missingRefunds: ['re_missing'] });
  const missingNotices = await notice('refund_missing', missing.refundId);
  expect(missingNotices).toHaveLength(1);
  const [pending, release] = await events(refundRecorded, missing.refundId);
  expect(pending?.after).toMatchObject({ status: 'pending' });
  expect(pending?.after).not.toHaveProperty('releasedMissing');
  expect(release?.after).toMatchObject({ status: 'failed', releasedMissing: true, missingEffectId: missingNotices[0]!.id });
  await apply(report('re_missing', 2000, 'succeeded'));
  expect(await events(missingFound, missing.refundId)).toHaveLength(1);
  expect(await events(refundProvenance, missing.refundId)).toHaveLength(0);
  const [succeeded] = await events(refundRecorded, external.refundId);
  expect(succeeded?.after).toMatchObject({ status: 'succeeded' });
  expect(succeeded?.after).not.toHaveProperty('releasedMissing');

  const failed = report('re_failed', 1000, 'failed');
  await apply(failed);
  expect(await notice('refund_failed', failed.refundId)).toHaveLength(1);
  const [failure] = await events(refundRecorded, failed.refundId);
  expect(failure?.after).toMatchObject({ status: 'failed', releasedMissing: false });
  expect(failure?.after).not.toHaveProperty('missingEffectId');
  await apply(report('re_failed', 1000, 'succeeded'));
  expect(await events(refundProvenance, failed.refundId)).toHaveLength(0);
  await apply(report('re_external', 9000, 'failed'));
  const [reversed] = await events(refundReversed, external.refundId);
  expect(reversed?.after).toMatchObject({ status: 'failed', releasedMissing: false });
  expect(reversed?.after).not.toHaveProperty('missingEffectId');
  await apply(report('re_external', 9000, 'succeeded'));
  expect(await events(refundProvenance, external.refundId)).toHaveLength(0);
});

it('keeps each refund\'s release, markers, reversal and reservation, and the invoice\'s first refund, on their rows', async () => {
  const f = await fixture(), { apply, clock, report, context } = f;
  const row = async (id: string) => (await db.forGym(f.gymId, tx => tx.select().from(refunds).where(eq(refunds.id, id))))[0]!;
  const none = { releasedMissing: null, missingFoundAt: null, missingFoundFailedAt: null, missingFailedBeforeFoundAt: null,
    reversedAt: null, staffRequestedAt: null, legacyAppReservation: false };
  const found = report('re_found', 2000, 'pending'), failedFirst = report('re_failed_first', 2000, 'pending');
  await apply(found); await apply(failedFirst);
  expect(await row(found.refundId)).toMatchObject(none);
  clock.advance(1000);
  const firstRefundedAt = clock.now(), external = report('re_external', 10000);
  await apply({ ...external, missingRefunds: ['re_found', 're_failed_first'] });
  expect(await row(found.refundId)).toMatchObject({ ...none, releasedMissing: true });
  expect(await row(external.refundId)).toMatchObject(none);
  clock.advance(1000);
  const missingFoundAt = clock.now();
  await apply(report('re_found', 2000, 'succeeded'));
  await apply(report('re_failed_first', 2000, 'failed'));
  expect(await row(failedFirst.refundId)).toMatchObject({ ...none, releasedMissing: true, missingFailedBeforeFoundAt: missingFoundAt });
  clock.advance(1000);
  const missingFoundFailedAt = clock.now();
  await apply(report('re_found', 2000, 'failed'));
  await apply(report('re_external', 10000, 'failed'));
  clock.advance(1000);
  // Replays change none of the recorded times.
  for (const id of ['re_found', 're_failed_first']) for (const status of ['succeeded', 'failed'] as const) await apply(report(id, 2000, status));
  expect(await row(found.refundId)).toMatchObject({ ...none, releasedMissing: true, missingFoundAt, missingFoundFailedAt });
  expect(await row(failedFirst.refundId)).toMatchObject({ ...none, releasedMissing: true, missingFailedBeforeFoundAt: missingFoundAt });
  expect(await row(external.refundId)).toMatchObject({ ...none, releasedMissing: false, reversedAt: missingFoundFailedAt });

  // An untagged app reservation keeps its flag once linked to a processor refund; a tagged one needs none.
  const transitions = createInvoiceTransitions({ scope: db.forGym, clock });
  const reservation = { invoiceId: found.invoiceId, paymentId: found.paymentId, amountCents: 1000, currency: 'USD', status: 'pending' as const };
  const untagged = uuidv7(), tagged = uuidv7();
  await transitions.refund(context, { ...reservation, refundId: untagged });
  await transitions.refund(context, { ...reservation, refundId: untagged, processorId: 're_untagged' });
  await transitions.refund(context, { ...reservation, refundId: tagged, tagged: true });
  expect(await row(untagged)).toMatchObject({ ...none, processorId: 're_untagged', legacyAppReservation: true });
  expect(await row(tagged)).toMatchObject(none);
  await apply(report('re_later', 1000));
  const [invoice] = await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, found.invoiceId)));
  expect(invoice).toMatchObject({ status: 'partially_refunded', firstRefundedAt });
});
