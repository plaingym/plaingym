// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0070_unsaved_payment_methods', { applySecurity: true });
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 12, minute));

it('fills a refund\'s release correction and a pack sale\'s ungranted credits from their first audit rows', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7(), householdId = uuidv7(), memberId = uuidv7(), packId = uuidv7();
  const invoiceId = uuidv7(), paymentId = uuidv7();
  const refundIds = { corrected: uuidv7(), unaudited: uuidv7(), otherAction: uuidv7(), otherGym: uuidv7() };
  const saleIds = { notGranted: uuidv7(), unaudited: uuidv7(), otherGym: uuidv7() };
  const maintenance = openConnection(database.maintenanceUrl, 1);
  const audit = async (gym: string, action: string, targetType: string, targetId: string, minute: number) => {
    await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, occurred_at)
      values (${uuidv7()}, ${gym}, 'system', ${action}, ${targetType}, ${targetId}, ${at(minute).toISOString()}::timestamptz)`;
  };
  try {
    for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${id}, 'Gym', ${id}, 'USD')`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    await maintenance.sql`insert into members (id, gym_id, household_id, first_name, last_name) values (${memberId}, ${gymId}, ${householdId}, 'Test', 'Member')`;
    await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
      values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', 'paid', 1, '2026-11-01', 5000, 'USD')`;
    await maintenance.sql`insert into payments (id, gym_id, invoice_id, method, amount_cents, currency, paid_at)
      values (${paymentId}, ${gymId}, ${invoiceId}, 'cash', 5000, 'USD', ${at(0).toISOString()}::timestamptz)`;
    for (const id of Object.values(refundIds))
      await maintenance.sql`insert into refunds (id, gym_id, payment_id, amount_cents, currency, status) values (${id}, ${gymId}, ${paymentId}, 100, 'USD', 'failed')`;
    await maintenance.sql`insert into class_packs (id, gym_id, name, amount_cents, currency, credits) values (${packId}, ${gymId}, 'Ten', 5000, 'USD', 10)`;
    let number = 1;
    for (const id of Object.values(saleIds)) {
      const sale = uuidv7();
      await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
        values (${sale}, ${gymId}, ${householdId}, 'one_off', 'paid', ${++number}, '2026-11-01', 5000, 'USD')`;
      await maintenance.sql`insert into class_pack_sales (id, gym_id, invoice_id, household_id, member_id, pack_id, credits)
        values (${id}, ${gymId}, ${sale}, ${householdId}, ${memberId}, ${packId}, 10)`;
    }
    // The release was corrected twice by a lost race in an earlier release: the marker keeps the first row's time.
    await audit(gymId, 'billing.refund.release_corrected', 'refund', refundIds.corrected, 20);
    await audit(gymId, 'billing.refund.release_corrected', 'refund', refundIds.corrected, 10);
    await audit(gymId, 'billing.refund.requested', 'refund', refundIds.otherAction, 10);
    // Another gym's audit row naming a refund or sale ID changes nothing.
    await audit(otherGymId, 'billing.refund.release_corrected', 'refund', refundIds.otherGym, 10);
    await audit(gymId, 'billing.credits.not_granted', 'class_pack_sale', saleIds.notGranted, 40);
    await audit(gymId, 'billing.credits.not_granted', 'class_pack_sale', saleIds.notGranted, 30);
    await audit(otherGymId, 'billing.credits.not_granted', 'class_pack_sale', saleIds.otherGym, 30);
    await migrateDatabase(database.maintenanceUrl);

    const refunds = await maintenance.sql<{ id: string; release_corrected_at: string | null }[]>`select id, release_corrected_at from refunds`;
    const sales = await maintenance.sql<{ id: string; credits_not_granted_at: string | null }[]>`select id, credits_not_granted_at from class_pack_sales`;
    const time = (value: string | null) => value === null ? null : new Date(value);
    const byId = <T extends { id: string }>(rows: readonly T[]) => new Map(rows.map(row => [row.id, row]));
    const refundById = byId(refunds), saleById = byId(sales);
    expect(time(refundById.get(refundIds.corrected)!.release_corrected_at)).toEqual(at(10));
    expect(refundById.get(refundIds.unaudited)!.release_corrected_at).toBeNull();
    expect(refundById.get(refundIds.otherAction)!.release_corrected_at).toBeNull();
    expect(refundById.get(refundIds.otherGym)!.release_corrected_at).toBeNull();
    expect(time(saleById.get(saleIds.notGranted)!.credits_not_granted_at)).toEqual(at(30));
    expect(saleById.get(saleIds.unaudited)!.credits_not_granted_at).toBeNull();
    expect(saleById.get(saleIds.otherGym)!.credits_not_granted_at).toBeNull();
  } finally { await maintenance.close(); }
});
