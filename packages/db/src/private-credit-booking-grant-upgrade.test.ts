// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { openConnection } from './client.js';
import { migrateDatabase } from './migrate.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0055_languages', { applySecurity: true });

beforeAll(async () => { await migrateDatabase(database.maintenanceUrl); });

it('lets a private credit grant name a booking instead of a sale, with one grant per booking', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    expect(Array.from(await maintenance.sql`select indexdef from pg_indexes
      where schemaname = 'public' and indexname = 'private_credit_entries_grant_booking_key'`)).toEqual([{
      indexdef: 'CREATE UNIQUE INDEX private_credit_entries_grant_booking_key ON public.private_credit_entries USING btree (gym_id, booking_id) WHERE (kind = \'grant\'::text)',
    }]);
    const [check] = await maintenance.sql<{ definition: string }[]>`select pg_get_constraintdef(oid) as definition from pg_constraint
      where conname = 'private_credit_entries_source_check'`;
    expect(check!.definition).toContain('(kind = \'grant\'::text) AND (booking_id IS NOT NULL) AND (sale_id IS NULL)');
    // The sale grant's own index stays.
    expect(Array.from(await maintenance.sql`select count(*)::int as count from pg_indexes
      where schemaname = 'public' and indexname = 'private_credit_entries_grant_sale_key'`)).toEqual([{ count: 1 }]);
  } finally { await maintenance.close(); }
});
