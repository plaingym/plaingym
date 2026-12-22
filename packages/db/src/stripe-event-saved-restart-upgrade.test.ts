// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { stripeEventRecovery } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0096_debit_started_at', { applySecurity: true });

it('adds a null saved restart time to every webhook recovery row and leaves the rest as it was', async () => {
  const gymId = uuidv7(), maintenance = openConnection(database.maintenanceUrl, 1);
  const restartedAt = new Date('2026-12-01T09:00:00Z'), stamp = new Date('2026-12-01T10:00:00Z');
  // A row a saved key started again, and one never restarted.
  const rows = [
    { id: uuidv7(1), eventId: uuidv7(11), resets: 1, restartedAt, lastDispatchStamp: stamp },
    { id: uuidv7(2), eventId: uuidv7(12), resets: 2, restartedAt: null, lastDispatchStamp: stamp },
  ];
  try {
    await maintenance.sql`insert into gyms (id, name, slug) values (${gymId}, 'Webhook saved restart upgrade', ${gymId})`;
    for (const row of rows) await maintenance.sql`
      insert into stripe_event_recovery (id, gym_id, event_id, resets, restarted_at, last_dispatch_stamp)
      values (${row.id}, ${gymId}, ${row.eventId}, ${row.resets}, ${row.restartedAt?.toISOString() ?? null}, ${row.lastDispatchStamp.toISOString()})`;
    await migrateDatabase(database.maintenanceUrl);
    const migrated = await database.forGym(gymId, tx => tx.select().from(stripeEventRecovery).orderBy(stripeEventRecovery.id));
    expect(migrated).toMatchObject(rows.map(row => ({ ...row, gymId, savedRestartAt: null })));
    const columns = await maintenance.sql`select is_nullable, data_type, column_default from information_schema.columns
      where table_schema = 'public' and table_name = 'stripe_event_recovery' and column_name = 'saved_restart_at'`;
    expect(columns).toEqual([{ is_nullable: 'YES', data_type: 'timestamp with time zone', column_default: null }]);
  } finally { await maintenance.close(); }
});
