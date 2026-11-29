// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0049_private_credit_reinstate', { applySecurity: true });
const gymId = uuidv7(), householdId = uuidv7();

beforeAll(async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    await maintenance.sql`insert into gyms (id, name, slug) values (${gymId}, 'Collection upgrade', ${gymId})`;
    await maintenance.sql`insert into households (id, gym_id, name, billing_day, family_discount_basis_points)
      values (${householdId}, ${gymId}, 'Family', 5, 1500)`;
  } finally { await maintenance.close(); }
  await migrateDatabase(database.maintenanceUrl);
});

it('keeps an existing household billed automatically and accepts only the two collections', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    expect(Array.from(await maintenance.sql`select billing_day, family_discount_basis_points, collection from households where id = ${householdId}`))
      .toEqual([{ billing_day: 5, family_discount_basis_points: 1500, collection: 'automatic' }]);
    // An insert from the previous release names no collection and gets the default.
    const older = uuidv7();
    await maintenance.sql`insert into households (id, gym_id, name) values (${older}, ${gymId}, 'Older insert')`;
    expect(Array.from(await maintenance.sql`select collection from households where id = ${older}`)).toEqual([{ collection: 'automatic' }]);
    await maintenance.sql`update households set collection = 'manual' where id = ${householdId}`;
    await expect(maintenance.sql`update households set collection = 'other' where id = ${householdId}`)
      .rejects.toMatchObject({ code: '23514' });
  } finally { await maintenance.close(); }
});
