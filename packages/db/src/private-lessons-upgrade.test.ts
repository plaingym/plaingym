// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { assertCatalog } from './security/catalog.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0047_class_credit_entries_lot_idx', { applySecurity: true });
const gymId = uuidv7(), householdId = uuidv7(), memberId = uuidv7(), leadId = uuidv7();

beforeAll(async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    await maintenance.sql`insert into gyms (id, name, slug, booking_window_days) values (${gymId}, 'Private lessons upgrade', ${gymId}, 21)`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    await maintenance.sql`insert into members (id, gym_id, household_id, first_name, last_name) values (${memberId}, ${gymId}, ${householdId}, 'Ada', 'Lovelace')`;
    await maintenance.sql`insert into leads (id, gym_id, member_id, source) values (${leadId}, ${gymId}, ${memberId}, 'walk_in')`;
  } finally { await maintenance.close(); }
  await migrateDatabase(database.maintenanceUrl);
});

it('turns private lessons off with the default rules and keeps existing gym settings and leads', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    expect(Array.from(await maintenance.sql`select booking_window_days, private_lessons_enabled, private_booking_audience,
      private_payment_mode, private_waivers_required, private_late_cancel_keeps, private_booking_window_days,
      private_min_notice_hours, private_cancel_cutoff_hours, private_start_step_minutes from gyms where id = ${gymId}`))
      .toEqual([{ booking_window_days: 21, private_lessons_enabled: false, private_booking_audience: 'anyone',
        private_payment_mode: 'online', private_waivers_required: true, private_late_cancel_keeps: true,
        private_booking_window_days: 30, private_min_notice_hours: 12, private_cancel_cutoff_hours: 24, private_start_step_minutes: 30 }]);
    expect(Array.from(await maintenance.sql`select source from leads where id = ${leadId}`)).toEqual([{ source: 'walk_in' }]);
    await maintenance.sql`update leads set source = 'private_lesson' where id = ${leadId}`;
    expect(Array.from(await maintenance.sql`select count(*)::int as count from private_bookings`)).toEqual([{ count: 0 }]);
    expect(await assertCatalog(maintenance.sql)).toEqual({ tableCount: 114, tenantTableCount: 102 });
  } finally { await maintenance.close(); }
});
