// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { assertCatalog } from './security/catalog.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0061_erasure_redactions', { applySecurity: true });
const gymA = uuidv7(), gymB = uuidv7(), gymC = uuidv7(), imageX = uuidv7(), imageY = uuidv7();
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 12, minute));
/** The audit rows the earlier release wrote, by name, so the test can name the row each marker comes from. */
const audits = new Map<string, { gymId: string; action: string; targetType: string; targetId: string; at: Date; id: string }>();

beforeAll(async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    await maintenance.sql`insert into gyms (id, name, slug, status) values (${gymA}, 'A', ${gymA}, 'suspended'),
      (${gymB}, 'B', ${gymB}, 'deleting'), (${gymC}, 'C', ${gymC}, 'active')`;
    const audit = async (name: string, gymId: string, action: string, targetType: string, targetId: string, minute: number) => {
      const row = { gymId, action, targetType, targetId, at: at(minute), id: uuidv7() };
      audits.set(name, row);
      await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, occurred_at)
        values (${row.id}, ${gymId}, 'system', ${action}, ${targetType}, ${targetId}, ${row.at.toISOString()}::timestamptz)`;
    };
    // Gym A ran the staff password cleanup twice (a lost race in an earlier release): the marker keeps the first run.
    await audit('checkedLater', gymA, 'auth.leftover_staff_passwords_checked', 'gym', gymA, 30);
    await audit('checkedFirst', gymA, 'auth.leftover_staff_passwords_checked', 'gym', gymA, 10);
    // An audit row naming another target isn't the gym's run.
    await audit('checkedElsewhere', gymC, 'auth.leftover_staff_passwords_checked', 'gym', uuidv7(), 10);
    // Image X was claimed twice (the latest counts), image Y deleted twice (the first decision counts, as at run time);
    // gym B's image row with gym A's image ID stays gym B's.
    await audit('claimX1', gymA, 'waiver.signature_image.claimed', 'waiver_signature_image', imageX, 5);
    await audit('claimX2', gymA, 'waiver.signature_image.claimed', 'waiver_signature_image', imageX, 20);
    await audit('deleteYLater', gymA, 'waiver.signature_image.deleted', 'waiver_signature_image', imageY, 35);
    await audit('deleteY', gymA, 'waiver.signature_image.deleted', 'waiver_signature_image', imageY, 15);
    await audit('deleteXinB', gymB, 'waiver.signature_image.deleted', 'waiver_signature_image', imageX, 25);
    // Gym A: suspended, then a deletion started. Gym B: a deletion started twice, never suspended. Gym C: suspended only.
    await audit('suspendA', gymA, 'gym.suspended', 'gym', gymA, 40);
    await audit('startA', gymA, 'gym.deletion_started', 'gym', gymA, 40);
    await audit('startB1', gymB, 'gym.deletion_started', 'gym', gymB, 1);
    await audit('startB2', gymB, 'gym.deletion_started', 'gym', gymB, 2);
    await audit('suspendC1', gymC, 'gym.suspended', 'gym', gymC, 3);
    await audit('suspendC2', gymC, 'gym.suspended', 'gym', gymC, 4);
    // Other actions on the same targets are history only.
    await audit('resumedC', gymC, 'gym.resumed', 'gym', gymC, 5);
  } finally { await maintenance.close(); }
  await migrateDatabase(database.maintenanceUrl);
});

it('backfills each gym\'s markers from its audit rows, each with the ID of the row it comes from', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    type Row = { id: string; gym_id: string; key: string; subject_id: string; set_at: Date };
    const byId = (left: Row, right: Row) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    const rows = await maintenance.sql<Row[]>`select id, gym_id, key, subject_id, set_at from gym_markers`;
    const marker = (name: string): Row => {
      const audit = audits.get(name)!;
      return { id: audit.id, gym_id: audit.gymId, key: audit.action, subject_id: audit.targetId, set_at: audit.at };
    };
    const expected = ['checkedFirst', 'startA', 'suspendA', 'claimX2', 'deleteY', 'startB2', 'deleteXinB', 'suspendC2'].map(marker);
    // This raw connection reads a timestamptz as text.
    expect(Array.from(rows, row => ({ ...row, set_at: new Date(row.set_at) })).sort(byId)).toEqual(expected.sort(byId));
    expect(await assertCatalog(maintenance.sql)).toEqual({ tableCount: 114, tenantTableCount: 102 });
  } finally { await maintenance.close(); }
});

it('lets the app read only its own gym\'s markers, never delete one, and change only a marker\'s time', async () => {
  const app = openConnection(database.appUrl, 1);
  try {
    const inGym = <T>(gymId: string, run: (sql: typeof app.sql) => Promise<T>) => app.sql.begin(async (tx) => {
      await tx`select set_config('app.gym_id', ${gymId}, true)`;
      return run(tx as unknown as typeof app.sql);
    });
    expect(Array.from(await inGym(gymC, sql => sql`select key from gym_markers`))).toEqual([{ key: 'gym.suspended' }]);
    expect(Array.from(await inGym(gymB, sql => sql`select key, subject_id from gym_markers order by key`))).toEqual([
      { key: 'gym.deletion_started', subject_id: gymB }, { key: 'waiver.signature_image.deleted', subject_id: imageX },
    ]);
    await expect(inGym(gymA, sql => sql`delete from gym_markers`)).rejects.toMatchObject({ code: '42501' });
    await expect(inGym(gymA, sql => sql`update gym_markers set key = 'gym.suspended'`)).rejects.toMatchObject({ code: '42501' });
    // Gym A's transaction can't write a marker in gym B's name, nor a gym marker whose subject isn't its own gym.
    await expect(inGym(gymA, sql => sql`insert into gym_markers (id, gym_id, key, subject_id, set_at)
      values (${uuidv7()}, ${gymB}, 'gym.suspended', ${gymB}, now())`)).rejects.toMatchObject({ code: '42501' });
    await expect(inGym(gymA, sql => sql`insert into gym_markers (id, gym_id, key, subject_id, set_at)
      values (${uuidv7()}, ${gymA}, 'gym.suspended', ${gymB}, now())`)).rejects.toMatchObject({ constraint_name: 'gym_markers_gym_subject_check' });
    await expect(inGym(gymA, sql => sql`insert into gym_markers (id, gym_id, key, subject_id, set_at)
      values (${uuidv7()}, ${gymA}, 'gym.paused', ${gymA}, now())`)).rejects.toMatchObject({ constraint_name: 'gym_markers_key_check' });
    // Gym A's update reaches none of gym B's markers.
    expect(Array.from(await inGym(gymA, sql => sql`update gym_markers set set_at = now() where subject_id = ${gymB} returning id`))).toEqual([]);
    expect(Array.from(await inGym(gymA, sql => sql`update gym_markers set set_at = now() where key = 'gym.suspended' returning key`)))
      .toEqual([{ key: 'gym.suspended' }]);
  } finally { await app.close(); }
});
