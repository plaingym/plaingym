// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { memberRanks } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const db = useUpgradeTestDatabase('0084_credentials', { applySecurity: true });

it('adds positive revision defaulting to 1 on member_ranks and keeps existing promotion data', async () => {
  const maintenance = openConnection(db.maintenanceUrl, 1);
  const gymId = uuidv7(), householdId = uuidv7(), memberId = uuidv7(), systemId = uuidv7(), programId = uuidv7(), rankId = uuidv7();
  const existingId = uuidv7(), rolledBackId = uuidv7();
  try {
    await maintenance.sql`insert into gyms (id, name, slug) values (${gymId}, 'Upgrade', ${gymId})`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    await maintenance.sql`insert into members (id, gym_id, household_id, first_name, last_name)
      values (${memberId}, ${gymId}, ${householdId}, 'Test', 'Member')`;
    await maintenance.sql`insert into rank_systems (id, gym_id, name) values (${systemId}, ${gymId}, 'Belts')`;
    await maintenance.sql`insert into programs (id, gym_id, name, rank_system_id) values (${programId}, ${gymId}, 'Judo', ${systemId})`;
    await maintenance.sql`insert into ranks (id, gym_id, rank_system_id, name, position) values (${rankId}, ${gymId}, ${systemId}, 'Black belt', 0)`;
    await maintenance.sql`insert into member_ranks (id, gym_id, member_id, program_id, rank_id, rank_system_id, sub_rank, promoted_at, notes)
      values (${existingId}, ${gymId}, ${memberId}, ${programId}, ${rankId}, ${systemId}, 0, '2026-10-01T12:00:00Z', 'Panel approved')`;

    await migrateDatabase(db.maintenanceUrl);

    const [before] = await db.forGym(gymId, tx => tx.select().from(memberRanks).where(eq(memberRanks.id, existingId)));
    expect(before).toMatchObject({ revision: 1, notes: 'Panel approved', certificateNumber: null });

    const [updated] = await db.forGym(gymId, tx => tx.update(memberRanks).set({ revision: 2, certificateNumber: 'REG-2026-01' })
      .where(eq(memberRanks.id, existingId)).returning());
    expect(updated).toMatchObject({ revision: 2, certificateNumber: 'REG-2026-01' });

    // An earlier release omits revision on insert and gets default 1, passing the check.
    await maintenance.sql`insert into member_ranks (id, gym_id, member_id, program_id, rank_id, rank_system_id, sub_rank, promoted_at)
      values (${rolledBackId}, ${gymId}, ${memberId}, ${programId}, ${rankId}, ${systemId}, 1, '2026-10-02T12:00:00Z')`;
    const [inserted] = await db.forGym(gymId, tx => tx.select().from(memberRanks).where(eq(memberRanks.id, rolledBackId)));
    expect(inserted!.revision).toBe(1);

    for (const invalid of [0, -1]) {
      await expect(db.forGym(gymId, tx => tx.update(memberRanks).set({ revision: invalid })
        .where(eq(memberRanks.id, existingId)))).rejects.toMatchObject({
        cause: { code: '23514', constraint_name: 'member_ranks_revision_check' },
      });
    }
  } finally { await maintenance.close(); }
});
