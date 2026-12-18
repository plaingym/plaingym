// SPDX-License-Identifier: AGPL-3.0-only
import { asc } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { invoiceDisputeRecords, invoices } from './schema/index.js';
import { assertCatalog } from './security/catalog.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0090_checkout_review_state', { applySecurity: true });

it('keeps a dispute lost before the upgrade as it is, and accepts what the previous release still writes', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  const gymId = uuidv7(), householdId = uuidv7(), paidAt = '2026-12-01T10:00:00Z';
  /** A paid invoice with its dispute, written as the previous release writes them. */
  const disputed = async (number: number, status: string) => {
    const invoiceId = uuidv7(), paymentId = uuidv7();
    await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency, paid_at, dispute_id, dispute_status)
      values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', 'paid', ${number}, '2026-12-01', 5000, 'USD', ${paidAt}::timestamptz, ${'dp_' + number}, ${status})`;
    await maintenance.sql`insert into payments (id, gym_id, invoice_id, method, amount_cents, currency, paid_at)
      values (${paymentId}, ${gymId}, ${invoiceId}, 'card', 5000, 'USD', ${paidAt}::timestamptz)`;
    await maintenance.sql`insert into invoice_dispute_records (id, gym_id, invoice_id, dispute_id, payment_id, disputed_amount_cents)
      values (${uuidv7()}, ${gymId}, ${invoiceId}, ${'dp_' + number}, ${paymentId}, 5000)`;
    return { invoiceId, paymentId };
  };
  try {
    await maintenance.sql`insert into gyms (id, name, slug, currency) values (${gymId}, 'Upgrade', ${gymId}, 'USD')`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    const before = await disputed(1, 'lost');

    await migrateDatabase(database.maintenanceUrl);
    await assertCatalog(maintenance.sql);
    // The previous release, running again after a rollback, names none of the new columns.
    const rolledBack = await disputed(2, 'lost');

    const stored = () => database.forGym(gymId, async tx => ({ invoices: await tx.select().from(invoices).orderBy(asc(invoices.number)),
      records: await tx.select().from(invoiceDisputeRecords).orderBy(asc(invoiceDisputeRecords.disputeId)) }));
    const kept = await stored();
    expect(kept.invoices).toMatchObject([before, rolledBack].map((row, index) => ({ id: row.invoiceId, status: 'paid', disputeId: 'dp_' + (index + 1),
      disputeStatus: 'lost', reversedCents: 0, collectsInvoiceId: null })));
    expect(kept.records).toMatchObject([before, rolledBack].map(row => ({ paymentId: row.paymentId, disputedAmountCents: 5000, status: null,
      reversedAmountCents: null, reversedAt: null, ownerAlertedAt: null })));

    // On an invoice this release reversed and collects again, the previous one's own writes still go through.
    await maintenance.sql`update invoices set reversed_cents = 5000 where id = ${before.invoiceId}`;
    await maintenance.sql`update invoice_dispute_records set status = 'lost', reversed_amount_cents = 5000, reversed_at = ${paidAt}::timestamptz where invoice_id = ${before.invoiceId}`;
    const again = uuidv7();
    await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency, collects_invoice_id)
      values (${again}, ${gymId}, ${householdId}, 'one_off', 'open', 3, '2026-12-02', 5000, 'USD', ${before.invoiceId})`;
    await maintenance.sql`update invoice_dispute_records set payment_id = ${before.paymentId}, disputed_amount_cents = 4000 where invoice_id = ${before.invoiceId}`;
    await maintenance.sql`update invoices set status = 'void' where id = ${again}`;
    await maintenance.sql`update invoices set status = 'refunded', dispute_status = 'lost' where id = ${before.invoiceId}`;
    expect((await stored()).invoices).toMatchObject([{ status: 'refunded', reversedCents: 5000 }, {}, { status: 'void', collectsInvoiceId: before.invoiceId }]);
  } finally { await maintenance.close(); }
});
