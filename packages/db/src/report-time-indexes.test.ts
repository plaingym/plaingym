// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { attendances, payments, refunds } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0027_class_packs', { applySecurity: true });

it('adds only the report time indexes to populated tables, preserving rows and gym isolation', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7(), householdId = uuidv7(), memberId = uuidv7(), invoiceId = uuidv7(), paymentId = uuidv7();
  const instant = new Date('2025-06-01T12:00:00Z');
  const seed = openConnection(database.maintenanceUrl, 1);
  try {
    // Historical SQL omits columns added after this fixture's starting migration.
    for (const id of [gymId, otherGymId]) await seed.sql`insert into gyms (id, name, slug) values (${id}, 'Gym', ${id})`;
    await seed.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Household')`;
    await seed.sql`insert into members (id, gym_id, household_id, first_name, last_name) values (${memberId}, ${gymId}, ${householdId}, 'Test', 'Member')`;
    await seed.sql`insert into invoices (id, gym_id, household_id, kind, due_on, amount_cents, currency) values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', '2025-06-01', 10000, 'USD')`;
    await seed.sql`insert into payments (id, gym_id, invoice_id, method, amount_cents, currency, paid_at)
      values (${paymentId}, ${gymId}, ${invoiceId}, 'cash', 10000, 'USD', ${instant.toISOString()}::timestamptz)`;
    await seed.sql`insert into refunds (id, gym_id, payment_id, amount_cents, currency, status, resolved_at)
      values (${uuidv7()}, ${gymId}, ${paymentId}, 1000, 'USD', 'succeeded', ${instant.toISOString()}::timestamptz),
        (${uuidv7()}, ${gymId}, ${paymentId}, 1000, 'USD', 'pending', null)`;
    await seed.sql`insert into attendances (id, gym_id, member_id, occurred_at, source)
      values (${uuidv7()}, ${gymId}, ${memberId}, ${instant.toISOString()}::timestamptz, 'coach')`;
  } finally { await seed.close(); }
  // Visit, payment and refund columns this fixture's starting migration already had.
  const visit = { id: attendances.id, gymId: attendances.gymId, createdAt: attendances.createdAt, memberId: attendances.memberId,
    sessionId: attendances.sessionId, programId: attendances.programId, occurredAt: attendances.occurredAt, source: attendances.source,
    sourceKey: attendances.sourceKey, kind: sql<string>`kind` };
  const receipt = { id: payments.id, gymId: payments.gymId, createdAt: payments.createdAt, invoiceId: payments.invoiceId, method: payments.method,
    amountCents: payments.amountCents, currency: payments.currency, paidAt: payments.paidAt };
  const refund = { id: refunds.id, gymId: refunds.gymId, createdAt: refunds.createdAt, paymentId: refunds.paymentId,
    amountCents: refunds.amountCents, currency: refunds.currency, processorId: refunds.processorId, status: refunds.status,
    reason: refunds.reason, resolvedAt: refunds.resolvedAt };
  const read = (id: string) => database.forGym(id, async tx => ({ visits: await tx.select(visit).from(attendances),
    receipts: await tx.select(receipt).from(payments), returned: await tx.select(refund).from(refunds).orderBy(refunds.id) }));
  const before = await read(gymId);
  const maintenance = openConnection(database.maintenanceUrl, 1);
  const indexes = () => maintenance.sql<{ indexname: string; indexdef: string }[]>`
    select indexname, indexdef from pg_indexes where schemaname = 'public' and indexname in
      ('attendances_gym_occurred_at_idx', 'payments_gym_paid_at_idx', 'refunds_gym_resolved_at_idx') order by indexname`;
  try {
    expect(await indexes()).toEqual([]);
    await migrateDatabase(database.maintenanceUrl);
    expect(await read(gymId)).toEqual(before);
    expect(await read(otherGymId)).toEqual({ visits: [], receipts: [], returned: [] });
    expect((await indexes()).map(row => row.indexdef)).toEqual([
      'CREATE INDEX attendances_gym_occurred_at_idx ON public.attendances USING btree (gym_id, occurred_at)',
      'CREATE INDEX payments_gym_paid_at_idx ON public.payments USING btree (gym_id, paid_at)',
      'CREATE INDEX refunds_gym_resolved_at_idx ON public.refunds USING btree (gym_id, resolved_at)',
    ]);
  } finally { await maintenance.close(); }
});
