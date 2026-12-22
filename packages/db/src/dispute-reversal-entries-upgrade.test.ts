// SPDX-License-Identifier: AGPL-3.0-only
import { asc, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { disputeReversalEntries, invoiceDisputeRecords } from './schema/index.js';
import { assertCatalog } from './security/catalog.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0098_refund_overcharge',{ applySecurity: true });

it('enters each reversal there is on its own day with its present amount, and still accepts what the previous release writes', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  const gyms = [uuidv7(), uuidv7()] as const, paidAt = '2026-12-01T10:00:00Z';
  let number = 0;
  /** A paid invoice with a dispute, written as the previous release writes them; `reversed` is null for one not lost. */
  const disputed = async (gymId: string, disputeId: string, reversed: { cents: number; at: string } | null) => {
    const invoiceId = uuidv7(), paymentId = uuidv7(), householdId = uuidv7();
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency, paid_at, dispute_id, dispute_status, reversed_cents)
      values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', 'paid', ${++number}, '2026-12-01', 5000, 'USD', ${paidAt}::timestamptz, ${disputeId},
        ${reversed ? 'lost' : 'open'}, ${reversed?.cents ?? 0})`;
    await maintenance.sql`insert into payments (id, gym_id, invoice_id, method, amount_cents, currency, paid_at)
      values (${paymentId}, ${gymId}, ${invoiceId}, 'card', 5000, 'USD', ${paidAt}::timestamptz)`;
    await maintenance.sql`insert into invoice_dispute_records (id, gym_id, invoice_id, dispute_id, payment_id, status, reversed_amount_cents, reversed_at)
      values (${uuidv7()}, ${gymId}, ${invoiceId}, ${disputeId}, ${paymentId}, ${reversed ? 'lost' : 'open'}, ${reversed?.cents ?? null}, ${reversed?.at ?? null}::timestamptz)`;
  };
  const entered = (gymId: string) => database.forGym(gymId, tx => tx.select({ disputeId: invoiceDisputeRecords.disputeId,
    amountCents: disputeReversalEntries.amountCents, occurredAt: disputeReversalEntries.occurredAt }).from(disputeReversalEntries)
    .innerJoin(invoiceDisputeRecords, eq(invoiceDisputeRecords.id, disputeReversalEntries.disputeRecordId)).orderBy(asc(invoiceDisputeRecords.disputeId)));
  try {
    for (const gymId of gyms) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${gymId}, 'Upgrade', ${gymId}, 'USD')`;
    await disputed(gyms[0], 'dp_1', { cents: 5000, at: '2026-11-30T23:59:59.999Z' });
    // One a refund lowered, one that refunds left nothing of, and one still open.
    await disputed(gyms[0], 'dp_2', { cents: 2000, at: '2026-12-05T10:00:00Z' });
    await disputed(gyms[0], 'dp_3', { cents: 0, at: '2026-12-06T10:00:00Z' });
    await disputed(gyms[0], 'dp_4', null);
    await disputed(gyms[1], 'dp_5', { cents: 700, at: '2026-12-07T10:00:00Z' });

    await migrateDatabase(database.maintenanceUrl);
    await assertCatalog(maintenance.sql);
    expect(await entered(gyms[0])).toEqual([{ disputeId: 'dp_1', amountCents: 5000, occurredAt: new Date('2026-11-30T23:59:59.999Z') },
      { disputeId: 'dp_2', amountCents: 2000, occurredAt: new Date('2026-12-05T10:00:00Z') },
      { disputeId: 'dp_3', amountCents: 0, occurredAt: new Date('2026-12-06T10:00:00Z') }]);
    expect(await entered(gyms[1])).toEqual([{ disputeId: 'dp_5', amountCents: 700, occurredAt: new Date('2026-12-07T10:00:00Z') }]);

    // The previous release, running again after a rollback, changes a reversal and deletes a gym without knowing the entries.
    await maintenance.sql`update invoice_dispute_records set reversed_amount_cents = 1000 where gym_id = ${gyms[0]} and dispute_id = 'dp_2'`;
    await maintenance.sql`delete from gyms where id = ${gyms[1]}`;
    expect(Array.from(await maintenance.sql`select distinct gym_id from dispute_reversal_entries`)).toEqual([{ gym_id: gyms[0] }]);
  } finally { await maintenance.close(); }
});
