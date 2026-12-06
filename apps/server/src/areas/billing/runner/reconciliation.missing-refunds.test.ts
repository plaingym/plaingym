// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, inject, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- Read transaction-local statistics from the disposable test database.
import { sql } from 'drizzle-orm';
import { and, eq } from 'drizzle-orm';
import { auditEvents, uuidv7, type Transaction } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- ANALYZE uses the disposable database's admin connection.
import { openConnection } from '@plaingym/db/client';
import { databaseUrl, useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../../core/clock.js';
import { seedEffect, seedEffects } from '../transitions/effects.test-helper.js';
import { recordMissingRefundProvenance, releasedAsMissing } from './reconciliation.js';

const db = useTestDatabase(), factory = createFactories(db);
const occurredAt = new Date('2028-03-10T17:00:00Z');
let gymId: string, invoiceId: string, paymentId: string;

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

/** The released processor IDs of one restore check's read, the `audit_events` tuples it read and its effect searches. */
async function released(processorIds: string[]) {
  return db.forGym(gymId, async tx => {
    const before = await reads(tx);
    const value = await releasedAsMissing(tx, gymId, new Set(processorIds));
    const after = await reads(tx);
    return { released: [...value], tuples: after.tuples - before.tuples, effectScans: after.scans - before.scans };
  });
}

/** One restore check's provenance write for these processor IDs, and the `audit_events` tuples it read and the effect
 * searches it made across its transactions. */
async function recorded(processorIds: ReadonlySet<string>) {
  let tuples = 0, effectScans = 0;
  const scope: typeof db.forGym = (id, work) => db.forGym(id, async tx => {
    const before = await reads(tx);
    try { return await work(tx); } finally {
      const after = await reads(tx);
      tuples += after.tuples - before.tuples; effectScans += after.scans - before.scans;
    }
  });
  await recordMissingRefundProvenance(scope, new TestClock(occurredAt.toISOString()), gymId, processorIds);
  return { tuples, effectScans };
}

const provenance = (refundId: string) => db.forGym(gymId, tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.action, 'billing.refund.provenance'), eq(auditEvents.targetId, refundId))));

/** A failed processor refund on the gym's payment, with its failure audit and, as given, its provenance audit and its
 * `refund_missing` staff notice. Its `released_missing` is what those audits record, as the transitions and the upgrade
 * set it. */
async function failedRefund(processorId: string, { flag, provenance, notice }:
{ flag?: boolean; provenance?: boolean; notice?: boolean }) {
  const refundId = uuidv7();
  const after = { paymentId, processorId, amountCents: 1000, currency: 'USD', status: 'failed', resolvedAt: occurredAt,
    ...(flag === undefined ? {} : { releasedMissing: flag }) };
  await factory('refunds', gymId, { id: refundId, paymentId, processorId, amountCents: 1000, currency: 'USD', status: 'failed',
    resolvedAt: occurredAt, releasedMissing: flag ?? provenance ?? null });
  await factory('auditEvents', gymId, { action: 'billing.refund.recorded', targetType: 'refund', targetId: refundId, after, occurredAt });
  if (provenance !== undefined) await factory('auditEvents', gymId, { action: 'billing.refund.provenance', targetType: 'refund',
    targetId: refundId, after: { releasedMissing: provenance }, occurredAt });
  if (notice) await seedEffect(db.forGym, gymId, { kind: 'staff_notice', notice: 'refund_missing', invoiceId, paymentId, refundId },
    { at: occurredAt });
  return refundId;
}

beforeAll(async () => {
  gymId = uuidv7();
  await factory('gyms', gymId);
  const household = await factory('households', gymId);
  // Issued, since recording provenance locks the invoice.
  ({ id: invoiceId } = await factory('invoices', gymId, { householdId: household.id, status: 'open', number: 1, currency: 'USD' }));
  ({ id: paymentId } = await factory('payments', gymId, { invoiceId, currency: 'USD', method: 'card' }));
  for (let batch = 0; batch < 20; batch++) {
    await seedEffects(db.forGym, gymId, Array.from({ length: 1000 }, () => ({ kind: 'receipt' as const, invoiceId })), occurredAt);
    // A long audit history too, so the audit bounds below measure indexed reads, as in a gym with years of records.
    await db.forGym(gymId, tx => tx.insert(auditEvents).values(Array.from({ length: 1000 }, () => ({ id: uuidv7(), gymId,
      actorKind: 'system', action: 'billing.invoice.issued', targetType: 'invoice', targetId: uuidv7(), occurredAt }))));
  }
  const admin = openConnection(databaseUrl(inject('testDatabase').adminUrl, db.name), 1);
  try { await admin.sql`analyze audit_events, billing_transition_effects`; } finally { await admin.close(); }
});

describe('the restore check\'s missing processor refunds, over a long effect history', () => {
  it('reads a released refund from its failure audit without searching effects', async () => {
    await failedRefund('re_flag_released', { flag: true, notice: true });
    const result = await released(['re_flag_released']);
    expect(result.released).toEqual(['re_flag_released']);
    expect(result.tuples).toBeLessThanOrEqual(50);
    expect(result.effectScans).toBe(0);
  });

  it('keeps an ordinary failure, read from its failure audit or its provenance audit, for the owner', async () => {
    await failedRefund('re_flag_ordinary', { flag: false });
    await failedRefund('re_provenance_ordinary', { provenance: false });
    const result = await released(['re_flag_ordinary', 're_provenance_ordinary']);
    expect(result.released).toEqual([]);
    expect(result.tuples).toBeLessThanOrEqual(50);
    expect(result.effectScans).toBe(0);
  });

  it('reads a released older failure from its provenance audit', async () => {
    await failedRefund('re_provenance_released', { provenance: true });
    const result = await released(['re_provenance_released']);
    expect(result.released).toEqual(['re_provenance_released']);
    expect(result.tuples).toBeLessThanOrEqual(50);
    expect(result.effectScans).toBe(0);
  });

  it('falls back to the effect search for an older failure with neither record', async () => {
    await failedRefund('re_legacy_released', { notice: true });
    await failedRefund('re_legacy_ordinary', {});
    const result = await released(['re_legacy_released', 're_legacy_ordinary']);
    expect(result.released).toEqual(['re_legacy_released']);
    expect(result.effectScans).toBeGreaterThan(0);
  });

  it('counts no other gym\'s effect audit with the same notice', async () => {
    const refundId = await failedRefund('re_other_gym', {});
    const otherGym = uuidv7();
    await factory('gyms', otherGym);
    const work = { kind: 'staff_notice', notice: 'refund_missing', invoiceId, paymentId, refundId };
    // The effect table's composite invoice reference refuses another gym's effect on this gym's invoice, so the decoy is
    // written as the superuser with that check off: the search must still read only this gym's effects.
    const admin = openConnection(databaseUrl(inject('testDatabase').adminUrl, db.name), 1);
    try {
      await admin.sql.begin(async sql => {
        await sql`set local session_replication_role = replica`;
        await sql`insert into billing_transition_effects (id, gym_id, created_at, invoice_id, kind, work)
          values (${uuidv7()}, ${otherGym}, ${occurredAt.toISOString()}::timestamptz, ${invoiceId}, 'staff_notice', ${JSON.stringify(work)}::jsonb)`;
      });
    } finally { await admin.close(); }
    expect((await released(['re_other_gym'])).released).toEqual([]);
  });

  it('records an older failure\'s provenance once, so later passes read it instead of searching effects', async () => {
    const legacyId = await failedRefund('re_record_legacy', { notice: true });
    const flaggedId = await failedRefund('re_record_flagged', { flag: true, notice: true });
    const missing = new Set(['re_record_legacy', 're_record_flagged', 're_record_unknown']);
    const first = await recorded(missing);
    expect(first.effectScans).toBeGreaterThan(0);
    expect(await provenance(legacyId)).toMatchObject([
      { actorKind: 'system', actorUserId: null, targetType: 'refund', after: { releasedMissing: true } },
    ]);
    expect(await provenance(flaggedId)).toHaveLength(0);

    const second = await recorded(missing);
    expect(second.tuples).toBeLessThanOrEqual(50);
    expect(second.effectScans).toBe(0);
    expect(await provenance(legacyId)).toHaveLength(1);
    expect(await provenance(flaggedId)).toHaveLength(0);
    const result = await released(['re_record_legacy']);
    expect(result.released).toEqual(['re_record_legacy']);
    expect(result.tuples).toBeLessThanOrEqual(50);
    expect(result.effectScans).toBe(0);
  });

  it('keeps a refund that is still pending or unknown', async () => {
    await factory('refunds', gymId, { paymentId, processorId: 're_still_pending', amountCents: 1000, currency: 'USD', status: 'pending' });
    expect((await released(['re_still_pending', 're_unknown'])).released).toEqual([]);
  });
});
