// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { discounts, discountPlans, membershipDiscounts } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0030_member_address_index', { applySecurity: true });
it('adds three empty discount tables to a populated database without changing existing rows', async () => {
  const gymId = uuidv7(), householdId = uuidv7(), memberId = uuidv7(), planId = uuidv7(), membershipId = uuidv7(), invoiceId = uuidv7();
  const connection = openConnection(database.maintenanceUrl, 1);
  try {
    await connection.sql`insert into gyms (id, name, slug, currency) values (${gymId}, 'Gym', ${gymId}, 'USD')`;
    await connection.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    await connection.sql`insert into members (id, gym_id, household_id, first_name, last_name)
      values (${memberId}, ${gymId}, ${householdId}, 'Test', 'Member')`;
    await connection.sql`insert into plans (id, gym_id, name, amount_cents, currency, interval)
      values (${planId}, ${gymId}, 'Monthly', 10000, 'USD', 'monthly')`;
    await connection.sql`insert into memberships (id, gym_id, household_id, member_id, plan_id, status, interval, amount_cents, currency, next_due_on, starts_on)
      values (${membershipId}, ${gymId}, ${householdId}, ${memberId}, ${planId}, 'active', 'monthly', 10000, 'USD', '2026-12-01', '2026-11-01')`;
    await connection.sql`insert into invoices (id, gym_id, household_id, kind, due_on, amount_cents, currency)
      values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', '2026-12-01', 10000, 'USD')`;
    const before = await connection.sql`select row_to_json(g) as gym, row_to_json(h) as household, row_to_json(m) as member,
      row_to_json(p) as plan, row_to_json(ms) as membership, row_to_json(i) as invoice
      from gyms g, households h, members m, plans p, memberships ms, invoices i`;
    await migrateDatabase(database.maintenanceUrl);
    const after = await connection.sql`select row_to_json(g) as gym, row_to_json(h) as household, row_to_json(m) as member,
      row_to_json(p) as plan, row_to_json(ms) as membership, row_to_json(i) as invoice
      from gyms g, households h, members m, plans p, memberships ms, invoices i`;
    // Later migrations add nullable scheduling and consent fields, disabled settings defaults, an empty kiosk PIN lock,
    // automatic collection, a leaderboard flag that hides no one, a leaderboard photo opt-in that is off, and English with
    // no country and the language switcher on for the gym, with no language of the member's own, a member who joined their
    // household when they were created, and an invoice with no dunning or refund state that no lost dispute reversed.
    const consent = { phone_e164: null, sms_notices_consent_at: null, sms_notices_consent_source: null };
    expect(after).toEqual(before.map(row => ({ ...row,
      gym: { ...row.gym, sms_config_encrypted: null, member_sms_enabled: false, sms_daily_cap: 1000, bank_debits_enabled: false,
        private_lessons_enabled: false, private_booking_audience: 'anyone', private_payment_mode: 'online', private_waivers_required: true,
        private_late_cancel_keeps: true, private_booking_window_days: 30, private_min_notice_hours: 12, private_cancel_cutoff_hours: 24,
        private_start_step_minutes: 30, language: 'en', region: null, language_switcher: true },
      household: { ...row.household, ...consent, pin_failed_count: 0, pin_locked_until: null, pin_failed_at: null, collection: 'automatic' },
      member: { ...row.member, ...consent, sms_announcements_consent_at: null, sms_announcements_consent_source: null, leaderboard_hidden: false,
        leaderboard_photo: false, language: null, staff_notes: null, household_joined_at: row.member.created_at },
      membership: { ...row.membership, scheduled_origin: null },
      invoice: { ...row.invoice, dunning_started_at: null, dunning_retry_days: null, retries_stopped_at: null, first_refunded_at: null,
        reversed_cents: 0, collects_invoice_id: null },
    })));
    expect(await database.forGym(gymId, tx => tx.select().from(discounts))).toEqual([]);
    expect(await database.forGym(gymId, tx => tx.select().from(discountPlans))).toEqual([]);
    expect(await database.forGym(gymId, tx => tx.select().from(membershipDiscounts))).toEqual([]);
    const security = await connection.sql`select relname, relrowsecurity, relforcerowsecurity from pg_class
      where relnamespace = 'public'::regnamespace and relname in ('discounts', 'discount_plans', 'membership_discounts') order by relname`;
    expect(security).toEqual(['discount_plans', 'discounts', 'membership_discounts'].map(relname =>
      ({ relname, relrowsecurity: true, relforcerowsecurity: true })));
  } finally { await connection.close(); }
});
