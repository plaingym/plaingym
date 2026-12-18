// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { attendances, auditEvents, memberRanks } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const db = useUpgradeTestDatabase('0091_dispute_reversals', { applySecurity: true });

it('adds a nullable override reason of 1 to 500 characters to visits and promotions, and leaves earlier reasons in the audit', async () => {
  const maintenance = openConnection(db.maintenanceUrl, 1);
  const gymId = uuidv7(), householdId = uuidv7(), memberId = uuidv7(), systemId = uuidv7(), programId = uuidv7(), rankId = uuidv7();
  const promotionId = uuidv7(), visitId = uuidv7(), auditId = uuidv7();
  const before = { memberId, reason: 'Renewal shown on paper', typeIds: [] };
  try {
    await maintenance.sql`insert into gyms (id, name, slug) values (${gymId}, 'Upgrade', ${gymId})`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    await maintenance.sql`insert into members (id, gym_id, household_id, first_name, last_name)
      values (${memberId}, ${gymId}, ${householdId}, 'Test', 'Member')`;
    await maintenance.sql`insert into rank_systems (id, gym_id, name) values (${systemId}, ${gymId}, 'Belts')`;
    await maintenance.sql`insert into programs (id, gym_id, name, rank_system_id) values (${programId}, ${gymId}, 'Judo', ${systemId})`;
    await maintenance.sql`insert into ranks (id, gym_id, rank_system_id, name, position) values (${rankId}, ${gymId}, ${systemId}, 'Black belt', 0)`;
    await maintenance.sql`insert into member_ranks (id, gym_id, member_id, program_id, rank_id, rank_system_id, sub_rank, promoted_at)
      values (${promotionId}, ${gymId}, ${memberId}, ${programId}, ${rankId}, ${systemId}, 0, '2026-10-01T12:00:00Z')`;
    await maintenance.sql`insert into attendances (id, gym_id, member_id, occurred_at, source)
      values (${visitId}, ${gymId}, ${memberId}, '2026-10-01T12:00:00Z', 'coach')`;
    await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, occurred_at, after)
      values (${auditId}, ${gymId}, 'system', 'attendance.credential_override', 'attendance', ${visitId}, '2026-10-01T12:00:00Z', ${JSON.stringify(before)}::jsonb)`;

    await migrateDatabase(db.maintenanceUrl);

    for (const [table, id, constraint] of [[memberRanks, promotionId, 'member_ranks_credential_override_reason_check'],
      [attendances, visitId, 'attendances_credential_override_reason_check']] as const) {
      const write = (credentialOverrideReason: string | null) => db.forGym(gymId, tx =>
        tx.update(table).set({ credentialOverrideReason }).where(eq(table.id, id)).returning({ reason: table.credentialOverrideReason }));
      expect(await db.forGym(gymId, tx => tx.select({ reason: table.credentialOverrideReason }).from(table).where(eq(table.id, id)))).toEqual([{ reason: null }]);
      expect(await write('🥋'.repeat(500))).toEqual([{ reason: '🥋'.repeat(500) }]);
      for (const invalid of ['', 'a'.repeat(501)])
        await expect(write(invalid)).rejects.toMatchObject({ cause: { code: '23514', constraint_name: constraint } });
      expect(await write(null)).toEqual([{ reason: null }]);
    }
    const [event] = await db.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.id, auditId)));
    expect(event!.after).toEqual(before);
  } finally { await maintenance.close(); }
});
