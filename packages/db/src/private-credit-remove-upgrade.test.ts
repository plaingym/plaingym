// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

// Applying security before the migration also covers a ledger that has no `reason` column yet.
const database = useUpgradeTestDatabase('0077_audit_catchup_marks', { applySecurity: true });
const gymId = uuidv7(), householdId = uuidv7(), memberId = uuidv7(), typeId = uuidv7(), packId = uuidv7(), invoiceId = uuidv7(), saleId = uuidv7();
const lotId = uuidv7(), expireId = uuidv7();

beforeAll(async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    const { sql } = maintenance;
    await sql`insert into gyms (id, name, slug, timezone, currency) values (${gymId}, 'Gym', ${'gym-' + gymId}, 'UTC', 'USD')`;
    await sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Home')`;
    await sql`insert into members (id, gym_id, household_id, first_name, last_name) values (${memberId}, ${gymId}, ${householdId}, 'Ana', 'Silva')`;
    await sql`insert into private_lesson_types (id, gym_id, name, duration_minutes, currency) values (${typeId}, ${gymId}, 'One-to-one', 60, 'USD')`;
    await sql`insert into private_lesson_packs (id, gym_id, lesson_type_id, name, lessons, amount_cents, currency)
      values (${packId}, ${gymId}, ${typeId}, 'Five', 5, 1000, 'USD')`;
    await sql`insert into invoices (id, gym_id, household_id, kind, status, amount_cents, currency, due_on)
      values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', 'draft', 1000, 'USD', '2026-12-01')`;
    await sql`insert into private_lesson_pack_sales (id, gym_id, invoice_id, household_id, member_id, pack_id, lesson_type_id, lessons)
      values (${saleId}, ${gymId}, ${invoiceId}, ${householdId}, ${memberId}, ${packId}, ${typeId}, 5)`;
    await sql`insert into private_credit_entries (id, gym_id, member_id, lesson_type_id, kind, credits, sale_id)
      values (${lotId}, ${gymId}, ${memberId}, ${typeId}, 'grant', 5, ${saleId})`;
    await sql`insert into private_credit_entries (id, gym_id, member_id, lesson_type_id, kind, credits, lot_id)
      values (${expireId}, ${gymId}, ${memberId}, ${typeId}, 'expire', -1, ${lotId})`;
  } finally { await maintenance.close(); }
  await migrateDatabase(database.maintenanceUrl);
});

it('keeps existing credit entries, with no reason, and takes a removal with one', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    const { sql } = maintenance;
    expect(Array.from(await sql`select id, kind, credits, reason from private_credit_entries order by credits desc`)).toEqual([
      { id: lotId, kind: 'grant', credits: 5, reason: null }, { id: expireId, kind: 'expire', credits: -1, reason: null }]);
    const remove = (credits: number, reason: string | null) => sql`insert into private_credit_entries (id, gym_id, member_id, lesson_type_id, kind, credits, lot_id, reason)
      values (${uuidv7()}, ${gymId}, ${memberId}, ${typeId}, 'remove', ${credits}, ${lotId}, ${reason})`;
    await remove(-2, 'Entered twice');
    await expect(remove(2, 'Added')).rejects.toMatchObject({ code: '23514' });
    await expect(remove(-1, null)).rejects.toMatchObject({ code: '23514' });
    expect(Array.from(await sql`select column_name from information_schema.column_privileges
      where table_name = 'private_credit_entries' and grantee = 'app' and privilege_type = 'UPDATE'`)).toEqual([{ column_name: 'reason' }]);
  } finally { await maintenance.close(); }
});
