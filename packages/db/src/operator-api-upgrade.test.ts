// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { assertCatalog } from './security/catalog.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0053_leaderboard_styles', { applySecurity: true });
const active = uuidv7(), beingDeleted = uuidv7(), unverified = uuidv7(), verified = uuidv7();
const verifiedAt = new Date('2026-11-01T10:00:00Z');
let before: Date;

beforeAll(async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    // Before 0054 only a deletion wrote `suspended`: one that was under way or failed partway when the install upgraded.
    await maintenance.sql`insert into gyms (id, name, slug, status, revision) values (${active}, 'Active', ${active}, 'active', 2),
      (${beingDeleted}, 'Being deleted', ${beingDeleted}, 'suspended', 5)`;
    await maintenance.sql`insert into gym_domains (id, gym_id, hostname, kind, verified_at) values
      (${unverified}, ${active}, 'custom.example.test', 'custom', null),
      (${verified}, ${active}, 'active.example.test', 'default', ${verifiedAt.toISOString()}::timestamptz)`;
  } finally { await maintenance.close(); }
  before = new Date();
  await migrateDatabase(database.maintenanceUrl);
});

it('moves a gym a deletion left suspended to deleting, and keeps every other gym and its revision as it was', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    expect(Array.from(await maintenance.sql`select id, status, revision from gyms order by name`)).toEqual([
      { id: active, status: 'active', revision: 2 }, { id: beingDeleted, status: 'deleting', revision: 5 },
    ]);
    for (const status of ['suspended', 'deleting', 'active']) await maintenance.sql`update gyms set status = ${status} where id = ${active}`;
    await expect(maintenance.sql`update gyms set status = 'paused' where id = ${active}`)
      .rejects.toMatchObject({ constraint_name: 'gyms_status_check' });
    expect(await assertCatalog(maintenance.sql)).toEqual({ tableCount: 114, tenantTableCount: 102 });
  } finally { await maintenance.close(); }
});

it('marks every hostname stored without a verified time as verified, so it keeps resolving, and adds an empty check token', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    // The earlier verified time is kept; the backfilled one is the migration's time (the database's clock, give or take a minute).
    expect(Array.from(await maintenance.sql`select id, verified_at = ${verifiedAt.toISOString()}::timestamptz as kept,
      verified_at between ${before.toISOString()}::timestamptz - interval '1 minute' and now() + interval '1 minute' as migrated,
      verification_token from gym_domains order by hostname`)).toEqual([
      { id: verified, kept: true, migrated: false, verification_token: null },
      { id: unverified, kept: false, migrated: true, verification_token: null },
    ]);
    await maintenance.sql`update gym_domains set verification_token = 'pending-check', verified_at = null where id = ${unverified}`;
  } finally { await maintenance.close(); }
});

it('accepts the operator actor with no user and no device, and refuses it with either', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    const event = (actor: string, reference: { user?: string; device?: string } = {}) => maintenance.sql`insert into audit_events
      (id, gym_id, actor_kind, actor_user_id, actor_device_id, action, target_type, target_id, occurred_at)
      values (${uuidv7()}, ${active}, ${actor}, ${reference.user ?? null}, ${reference.device ?? null}, 'gym.test', 'gym', ${active}, now())`;
    await event('operator');
    await event('system');
    await expect(event('robot')).rejects.toMatchObject({ constraint_name: 'audit_events_actor_check' });
    // The checks run before the references are looked up, so an unknown user or device is refused by the check.
    for (const reference of [{ user: uuidv7() }, { device: uuidv7() }])
      await expect(event('operator', reference)).rejects.toMatchObject({ constraint_name: 'audit_events_actor_reference_check' });
    expect(Array.from(await maintenance.sql`select actor_kind from audit_events order by actor_kind`))
      .toEqual([{ actor_kind: 'operator' }, { actor_kind: 'system' }]);
  } finally { await maintenance.close(); }
});
