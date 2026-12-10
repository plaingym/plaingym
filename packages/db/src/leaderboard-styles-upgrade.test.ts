// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { assertCatalog } from './security/catalog.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0052_gym_displays', { applySecurity: true });
const gymId = uuidv7(), otherGym = uuidv7(), settingsId = uuidv7(), householdId = uuidv7(), adult = uuidv7(), child = uuidv7();

beforeAll(async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    await maintenance.sql`insert into gyms (id, name, slug) values (${gymId}, 'Leaderboard upgrade', ${gymId}), (${otherGym}, 'No settings', ${otherGym})`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    await maintenance.sql`insert into members (id, gym_id, household_id, first_name, last_name, date_of_birth, leaderboard_hidden)
      values (${adult}, ${gymId}, ${householdId}, 'Ada', 'Lovelace', '1990-05-01', true),
        (${child}, ${gymId}, ${householdId}, 'Byron', 'Lovelace', null, false)`;
    await maintenance.sql`insert into display_settings (id, gym_id, leaderboard_enabled, leaderboard_include_minors, revision)
      values (${settingsId}, ${gymId}, true, true, 3)`;
  } finally { await maintenance.close(); }
  await migrateDatabase(database.maintenanceUrl);
});

it('reads Podium with photos on for a gym\'s settings, and every member\'s photo opt-in off, changing nothing else', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    expect(Array.from(await maintenance.sql`select id, leaderboard_enabled, leaderboard_include_minors, leaderboard_style, leaderboard_photos,
      revision from display_settings`)).toEqual([{ id: settingsId, leaderboard_enabled: true, leaderboard_include_minors: true,
      leaderboard_style: 'podium', leaderboard_photos: true, revision: 3 }]);
    expect(Array.from(await maintenance.sql`select id, first_name, leaderboard_hidden, leaderboard_photo, revision
      from members where gym_id = ${gymId} order by first_name`)).toEqual([
      { id: adult, first_name: 'Ada', leaderboard_hidden: true, leaderboard_photo: false, revision: 1 },
      { id: child, first_name: 'Byron', leaderboard_hidden: false, leaderboard_photo: false, revision: 1 },
    ]);
    // A gym that saves its settings for the first time gets the same defaults.
    const [created] = await maintenance.sql`insert into display_settings (id, gym_id) values (${uuidv7()}, ${otherGym})
      returning leaderboard_style, leaderboard_photos`;
    expect(created).toEqual({ leaderboard_style: 'podium', leaderboard_photos: true });
    for (const style of ['list', 'pips', 'week_grid', 'race', 'pulse']) {
      await maintenance.sql`update display_settings set leaderboard_style = ${style} where id = ${settingsId}`;
    }
    await expect(maintenance.sql`update display_settings set leaderboard_style = 'carousel' where id = ${settingsId}`)
      .rejects.toMatchObject({ constraint_name: 'display_settings_leaderboard_style_check' });
    expect(await assertCatalog(maintenance.sql)).toEqual({ tableCount: 114, tenantTableCount: 102 });
  } finally { await maintenance.close(); }
});
