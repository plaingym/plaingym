// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { assertCatalog } from './security/catalog.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0051_class_cover_requests', { applySecurity: true });
const gymId = uuidv7(), householdId = uuidv7(), adult = uuidv7(), child = uuidv7();

beforeAll(async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    await maintenance.sql`insert into gyms (id, name, slug) values (${gymId}, 'Displays upgrade', ${gymId})`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    await maintenance.sql`insert into members (id, gym_id, household_id, first_name, last_name, email, date_of_birth)
      values (${adult}, ${gymId}, ${householdId}, 'Ada', 'Lovelace', 'ada@example.test', '1990-05-01'),
        (${child}, ${gymId}, ${householdId}, 'Byron', 'Lovelace', null, null)`;
  } finally { await maintenance.close(); }
  await migrateDatabase(database.maintenanceUrl);
});

it('keeps every member\'s data, shows every member on the leaderboard, and adds no display rows', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    expect(Array.from(await maintenance.sql`select id, first_name, last_name, email, date_of_birth::text, leaderboard_hidden, revision
      from members where gym_id = ${gymId} order by first_name`)).toEqual([
      { id: adult, first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.test', date_of_birth: '1990-05-01', leaderboard_hidden: false, revision: 1 },
      { id: child, first_name: 'Byron', last_name: 'Lovelace', email: null, date_of_birth: null, leaderboard_hidden: false, revision: 1 },
    ]);
    for (const table of ['display_settings', 'display_documents', 'round_timers']) {
      expect(Array.from(await maintenance.sql`select count(*)::int as count from ${maintenance.sql(table)}`)).toEqual([{ count: 0 }]);
    }
    expect(await assertCatalog(maintenance.sql)).toEqual({ tableCount: 114, tenantTableCount: 102 });
  } finally { await maintenance.close(); }
});
