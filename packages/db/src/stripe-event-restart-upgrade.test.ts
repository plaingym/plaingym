// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { stripeEventRecovery } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0081_stripe_disconnects', { applySecurity: true });

it('adds a null restart time to every webhook recovery row and leaves the rest as it was', async () => {
  const gymId = uuidv7(), maintenance = openConnection(database.maintenanceUrl, 1);
  const exhaustedAt = new Date('2026-11-20T09:00:00Z'), stamp = new Date('2026-11-20T10:00:00Z');
  // An open row whose exhaustion a reset reopened, and a closed one.
  const rows = [
    { id: uuidv7(1), eventId: uuidv7(11), resets: 1, exhaustedAt, lastDispatchStamp: stamp },
    { id: uuidv7(2), eventId: uuidv7(12), resets: 0, exhaustedAt: stamp, lastDispatchStamp: stamp },
  ];
  try {
    await maintenance.sql`insert into gyms (id, name, slug) values (${gymId}, 'Webhook restart upgrade', ${gymId})`;
    for (const row of rows) await maintenance.sql`
      insert into stripe_event_recovery (id, gym_id, event_id, resets, exhausted_at, last_dispatch_stamp)
      values (${row.id}, ${gymId}, ${row.eventId}, ${row.resets}, ${row.exhaustedAt.toISOString()}, ${row.lastDispatchStamp.toISOString()})`;
    await migrateDatabase(database.maintenanceUrl);
    const migrated = await database.forGym(gymId, tx => tx.select().from(stripeEventRecovery).orderBy(stripeEventRecovery.id));
    expect(migrated).toMatchObject(rows.map(row => ({ ...row, gymId, lastResetAt: null, lastResetStamp: null, restartedAt: null })));
    const columns = await maintenance.sql`select is_nullable, data_type, column_default from information_schema.columns
      where table_schema = 'public' and table_name = 'stripe_event_recovery' and column_name = 'restarted_at'`;
    expect(columns).toEqual([{ is_nullable: 'YES', data_type: 'timestamp with time zone', column_default: null }]);
  } finally { await maintenance.close(); }
});
