// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { openConnection } from './client.js';
import { migrateDatabase } from './migrate.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0046_household_pin_failed_at', { applySecurity: true });

beforeAll(async () => { await migrateDatabase(database.maintenanceUrl); });

it('adds the partial lot index to the class credit ledger', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    expect(Array.from(await maintenance.sql`select indexdef from pg_indexes
      where schemaname = 'public' and indexname = 'class_credit_entries_lot_idx'`)).toEqual([{
      indexdef: 'CREATE INDEX class_credit_entries_lot_idx ON public.class_credit_entries USING btree (gym_id, lot_id) WHERE (lot_id IS NOT NULL)',
    }]);
  } finally { await maintenance.close(); }
});
