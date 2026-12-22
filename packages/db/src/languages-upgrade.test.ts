// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { assertCatalog } from './security/catalog.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0054_operator_api', { applySecurity: true });

it('keeps an upgraded gym in English with no country and the switcher on, and its people following the gym', async () => {
  const gymId = uuidv7(), householdId = uuidv7(), memberId = uuidv7(), staffId = uuidv7(), leadId = uuidv7();
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    await maintenance.sql`insert into gyms (id, name, slug, currency) values (${gymId}, 'Gym', ${gymId}, 'USD')`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    await maintenance.sql`insert into members (id, gym_id, household_id, first_name, last_name)
      values (${memberId}, ${gymId}, ${householdId}, 'Test', 'Member')`;
    await maintenance.sql`insert into staff_profiles (id, gym_id, display_name) values (${staffId}, ${gymId}, 'Coach')`;
    await maintenance.sql`insert into leads (id, gym_id, member_id, source) values (${leadId}, ${gymId}, ${memberId}, 'phone')`;
    const read = () => maintenance.sql`select row_to_json(g) as gym, row_to_json(m) as member, row_to_json(s) as staff,
      row_to_json(l) as lead from gyms g, members m, staff_profiles s, leads l`;
    const before = await read();
    await migrateDatabase(database.maintenanceUrl);
    expect(await read()).toEqual(before.map(row => ({ ...row,
      gym: { ...row.gym, language: 'en', region: null, language_switcher: true },
      member: { ...row.member, language: null, staff_notes: null, household_joined_at: row.member.created_at }, staff: { ...row.staff, language: null }, lead: { ...row.lead, language: null } })));
    await maintenance.sql`update gyms set language = 'pt-BR', region = 'BR', language_switcher = false where id = ${gymId}`;
    for (const region of ['br', 'BRA', ''])
      await expect(maintenance.sql`update gyms set region = ${region} where id = ${gymId}`)
        .rejects.toMatchObject({ constraint_name: 'gyms_region_check' });
    expect(await assertCatalog(maintenance.sql)).toEqual({ tableCount: 116, tenantTableCount: 104 });
  } finally { await maintenance.close(); }
});
