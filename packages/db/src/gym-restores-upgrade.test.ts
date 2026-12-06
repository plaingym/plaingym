// SPDX-License-Identifier: AGPL-3.0-only
import { desc } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { gymRestores } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0071_billing_markers', { applySecurity: true });
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 12, minute));

it('copies each restore.completed audit row into the gym restores, keeping its ID, each in its own gym', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7(), quietGymId = uuidv7();
  const first = uuidv7(), second = uuidv7(), foreign = uuidv7(), unrelated = uuidv7();
  const maintenance = openConnection(database.maintenanceUrl, 1);
  const audit = async (id: string, gym: string, action: string, minute: number) => {
    await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, occurred_at)
      values (${id}, ${gym}, 'system', ${action}, 'gym', ${gym}, ${at(minute).toISOString()}::timestamptz)`;
  };
  try {
    for (const id of [gymId, otherGymId, quietGymId]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${id}, 'Gym', ${id}, 'USD')`;
    await audit(first, gymId, 'restore.completed', 1);
    await audit(unrelated, gymId, 'setup.restore_completed', 2);
    await audit(second, gymId, 'restore.completed', 3);
    await audit(foreign, otherGymId, 'restore.completed', 2);
    await migrateDatabase(database.maintenanceUrl);

    const own = await database.forGym(gymId, tx => tx.select().from(gymRestores).orderBy(desc(gymRestores.completedAt), desc(gymRestores.id)));
    expect(own.map(row => ({ id: row.id, audit: row.restoreAuditId, completedAt: row.completedAt }))).toEqual([
      { id: second, audit: second, completedAt: at(3) },
      { id: first, audit: first, completedAt: at(1) }]);
    expect((await database.forGym(otherGymId, tx => tx.select().from(gymRestores))).map(row => row.id)).toEqual([foreign]);
    expect(await database.forGym(quietGymId, tx => tx.select().from(gymRestores))).toEqual([]);
    expect(await maintenance.sql`select count(*)::int as n from audit_events`).toEqual([{ n: 4 }]);
  } finally { await maintenance.close(); }
});
