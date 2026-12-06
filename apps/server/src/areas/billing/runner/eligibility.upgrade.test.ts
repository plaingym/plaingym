// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables, no-restricted-imports -- This upgrade fixture seeds the previous release's rows in its disposable database only.
import { openConnection } from '@plaingym/db/client';
// eslint-disable-next-line database/system-tables -- The upgrade test applies the real migrations to its isolated database.
import { migrateDatabase } from '@plaingym/db/migrate';
import { useUpgradeTestDatabase } from '@plaingym/db/testing/database-upgrade';
import { createGymSettingsAccessor } from '../../settings/settings.js';
import { retryDeadlines } from './eligibility.js';

const database = useUpgradeTestDatabase('0072_gym_restores_backfill', { applySecurity: true });

it('keeps the retry dates of invoices whose dunning started before the upgrade', async () => {
  const gymId = uuidv7(), householdId = uuidv7();
  // Each failed at 23:30 on 10 March in Los Angeles, already the 11th in UTC; the clocks go forward on the 12th.
  const startedAt = '2028-03-11T07:30:00Z';
  const cases = [
    { name: 'saved days', after: { retryDays: [1, 4] }, stopped: false, dates: ['2028-03-11T17:00:00.000Z', '2028-03-14T16:00:00.000Z'] },
    { name: 'no saved days', after: { attemptId: uuidv7() }, stopped: false, dates: ['2028-03-13T16:00:00.000Z', '2028-03-17T16:00:00.000Z'] },
    { name: 'empty schedule', after: { retryDays: [] }, stopped: false, dates: [] },
    { name: 'stopped', after: { retryDays: [3, 7] }, stopped: true, dates: [] },
    { name: 'never failed', after: null, stopped: false, dates: [] },
  ].map(item => ({ ...item, id: uuidv7() }));
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    // The gym's current schedule differs from every invoice's own.
    await maintenance.sql`insert into gyms (id, name, slug, currency, timezone, retry_days)
      values (${gymId}, 'Upgraded Gym', ${gymId}, 'USD', 'America/Los_Angeles', '{2,5}')`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    const audit = async (id: string, action: string, after: unknown) => {
      await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
        values (${uuidv7()}, ${gymId}, 'system', ${action}, 'invoice', ${id}, ${JSON.stringify(after)}::text::jsonb, ${startedAt}::timestamptz)`;
    };
    for (const [index, { id, after, stopped }] of cases.entries()) {
      await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
        values (${id}, ${gymId}, ${householdId}, 'one_off', 'past_due', ${index + 1}, '2028-03-10', 5000, 'USD')`;
      if (after) await audit(id, 'billing.invoice.dunning_started', after);
      if (stopped) await audit(id, 'billing.invoice.retries_stopped', { bankCode: 'payment_method_unusable' });
    }
    await migrateDatabase(database.maintenanceUrl);
  } finally { await maintenance.close(); }
  const gym = await createGymSettingsAccessor({ scope: database.forGym }).get(gymId);
  for (const { name, id, dates } of cases)
    expect((await database.forGym(gymId, tx => retryDeadlines(tx, gym, id))).map(date => date.toISOString()), name).toEqual(dates);
});
