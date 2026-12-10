// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { assertCatalog } from './security/catalog.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0076_refund_fields', { applySecurity: true });

it('adds the audit read order and an empty mark table a gym sees only its own rows of, leaving audit rows as they were', async () => {
  const gymA = uuidv7(), gymB = uuidv7(), markId = uuidv7();
  const maintenance = openConnection(database.maintenanceUrl, 1), app = openConnection(database.appUrl, 1);
  const audits = async () => Array.from(await maintenance.sql`select * from audit_events order by id`);
  const inGym = <T>(gymId: string, run: (sql: typeof app.sql) => Promise<T>) => app.sql.begin(async (tx) => {
    await tx`select set_config('app.gym_id', ${gymId}, true)`;
    return run(tx as unknown as typeof app.sql);
  });
  try {
    for (const gym of [gymA, gymB]) {
      await maintenance.sql`insert into gyms (id, name, slug) values (${gym}, 'Gym', ${gym})`;
      await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, occurred_at)
        values (${uuidv7()}, ${gym}, 'system', 'gym.suspended', 'gym', ${gym}, now())`;
    }
    const before = await audits();
    await migrateDatabase(database.maintenanceUrl);
    expect(await audits()).toEqual(before);
    expect(Array.from(await maintenance.sql`select indexdef from pg_indexes where indexname = 'audit_events_gym_created_idx'`))
      .toEqual([{ indexdef: 'CREATE INDEX audit_events_gym_created_idx ON public.audit_events USING btree (gym_id, created_at, id)' }]);
    // No mark yet, so each step first reads the whole history.
    expect(Array.from(await maintenance.sql`select id from audit_catchup_marks`)).toEqual([]);
    expect(await assertCatalog(maintenance.sql)).toEqual({ tableCount: 114, tenantTableCount: 102 });

    await inGym(gymA, sql => sql`insert into audit_catchup_marks (id, gym_id, step, read_created_at, read_id) values (${markId}, ${gymA}, 'step', now(), ${uuidv7()})`);
    expect(Array.from(await inGym(gymA, sql => sql`select id from audit_catchup_marks`))).toEqual([{ id: markId }]);
    expect(Array.from(await inGym(gymB, sql => sql`select id from audit_catchup_marks`))).toEqual([]);
    expect(Array.from(await inGym(gymB, sql => sql`update audit_catchup_marks set read_created_at = now() returning id`))).toEqual([]);
    expect(Array.from(await inGym(gymB, sql => sql`delete from audit_catchup_marks returning id`))).toEqual([]);
    await expect(inGym(gymB, sql => sql`insert into audit_catchup_marks (id, gym_id, step, read_created_at, read_id)
      values (${uuidv7()}, ${gymA}, 'other', now(), ${uuidv7()})`)).rejects.toMatchObject({ code: '42501' });
    // One mark per gym and step.
    await expect(inGym(gymA, sql => sql`insert into audit_catchup_marks (id, gym_id, step, read_created_at, read_id)
      values (${uuidv7()}, ${gymA}, 'step', now(), ${uuidv7()})`)).rejects.toMatchObject({ constraint_name: 'audit_catchup_marks_step_key' });
  } finally { await app.close(); await maintenance.close(); }
});
