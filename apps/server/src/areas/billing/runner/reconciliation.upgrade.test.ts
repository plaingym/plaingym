// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { expect, it, vi } from 'vitest';
import { uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables, no-restricted-imports -- This upgrade fixture seeds the previous release's rows in its disposable database only.
import { openConnection } from '@plaingym/db/client';
// eslint-disable-next-line database/system-tables -- The upgrade test applies the real migrations to its isolated database.
import { migrateDatabase } from '@plaingym/db/migrate';
import { useUpgradeTestDatabase } from '@plaingym/db/testing/database-upgrade';
import { TestClock } from '../../../core/clock.js';
import { FakeJobs } from '../../../infra/jobs/index.js';
import { FakePayments } from '../../../infra/payments/index.js';
import { createGymSettingsAccessor } from '../../settings/settings.js';
import { createInvoiceTransitions } from '../transitions/index.js';
import { createChargeRunner } from './index.js';

const database = useUpgradeTestDatabase('0074_stripe_switch_state', { applySecurity: true });

it('finds the same stale and late Checkout debits after an upgrade', async () => {
  const householdId = uuidv7(), switchedHouseholdId = uuidv7(), gymId = uuidv7(), switchedGymId = uuidv7();
  const switchId = uuidv7(), earlierSwitchId = uuidv7();
  const stale = '2028-03-01T12:00:00Z', later = '2028-03-01T13:00:00Z', recent = '2028-03-10T12:00:00Z';
  const maintenance = openConnection(database.maintenanceUrl, 1);
  let number = 0;
  async function invoice(gym: string, status: string, events: [action: string, after: unknown, at: string][]) {
    const id = uuidv7();
    await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
      values (${id}, ${gym}, ${gym === gymId ? householdId : switchedHouseholdId}, 'one_off', ${status}, ${++number}, '2028-03-01', 5000, 'USD')`;
    for (const [action, after, occurredAt] of events)
      await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
        values (${uuidv7()}, ${gym}, 'system', ${action}, 'invoice', ${id}, ${JSON.stringify(after)}::text::jsonb, ${occurredAt}::timestamptz)`;
    return id;
  }
  const processing = (paymentIntentId: string, sequence: number, at: string): [string, unknown, string] =>
    ['billing.invoice.processing', { status: 'processing', paymentIntentId, sequence }, at];
  const late = (paymentIntentId: string, at: string, stripeTestSwitchId: string | null = null): [string, unknown, string] =>
    ['billing.invoice.late_processing', { paymentIntentId, stripeTestSwitchId }, at];
  const failed = (paymentIntentId: string): [string, unknown, string] =>
    ['billing.invoice.late_processing_resolved', { paymentIntentId, code: 'canceled' }, later];
  try {
    for (const [gym, home] of [[gymId, householdId], [switchedGymId, switchedHouseholdId]] as const) {
      await maintenance.sql`insert into gyms (id, name, slug, currency) values (${gym}, 'Upgraded Gym', ${gym}, 'USD')`;
      await maintenance.sql`insert into households (id, gym_id, name) values (${home}, ${gym}, 'Family')`;
    }
    await maintenance.sql`insert into gym_stripe_states (id, gym_id, test_switch_id, test_switched_at)
      values (${uuidv7()}, ${switchedGymId}, ${switchId}, ${stale}::timestamptz)`;

    await invoice(gymId, 'processing', [processing('pi_stale', 1, stale)]);
    await invoice(gymId, 'processing', [processing('pi_tied_last', 2, stale), processing('pi_tied_first', 1, stale)]);
    await invoice(gymId, 'processing', [processing('pi_replaced', 1, stale), processing('pi_recent', 2, recent)]);
    await invoice(gymId, 'past_due', [processing('pi_left_processing', 1, stale)]);
    const charging = await invoice(gymId, 'processing', [processing('pi_attempt', 1, stale)]);
    // The runner's own in-flight attempt is read separately, here not yet stale.
    await maintenance.sql`insert into payment_attempts (id, gym_id, invoice_id, attempt_number, amount_cents, currency, status, processing_at,
        stripe_customer_id, saved_payment_method, payment_intent_id)
      values (${uuidv7()}, ${gymId}, ${charging}, 1, 5000, 'USD', 'processing', ${recent}::timestamptz, 'cus_test', 'pm_test', 'pi_attempt')`;
    await invoice(gymId, 'paid', [late('pi_late', stale), late('pi_late_recent', recent)]);
    await invoice(gymId, 'void', [late('pi_late_void', stale)]);
    await invoice(gymId, 'paid', [late('pi_late_failed', stale), failed('pi_late_failed')]);
    const paid = await invoice(gymId, 'paid', [late('pi_late_paid', stale)]);
    await maintenance.sql`insert into payments (id, gym_id, invoice_id, method, amount_cents, currency, payment_intent_id, charge_id, paid_at)
      values (${uuidv7()}, ${gymId}, ${paid}, 'bank_debit', 5000, 'USD', 'pi_late_paid', 'ch_late_paid', ${stale}::timestamptz)`;
    // Only the latest switch's generation is read, and an intent resolved before it stays resolved.
    await invoice(switchedGymId, 'paid', [late('pi_before', stale), late('pi_earlier', stale, earlierSwitchId), late('pi_current', stale, switchId)]);
    await invoice(switchedGymId, 'paid', [late('pi_both', stale), late('pi_both', later, switchId)]);
    await invoice(switchedGymId, 'paid', [late('pi_failed_before', stale), failed('pi_failed_before'), late('pi_failed_before', later, switchId)]);
    await migrateDatabase(database.maintenanceUrl);
  } finally { await maintenance.close(); }

  const clock = new TestClock('2028-03-12T12:00:00Z');
  const options = { scope: database.forGym, clock, settings: createGymSettingsAccessor({ scope: database.forGym }), jobs: new FakeJobs(clock) };
  async function read(gym: string) {
    const provider = new FakePayments(gym, clock), find = vi.spyOn(provider, 'findCharge').mockRejectedValue(new Error('Read only'));
    const runner = createChargeRunner({ ...options, transitions: createInvoiceTransitions(options), async payments() { return provider; } });
    await runner.reconcile(gym);
    return find.mock.calls.map(([reference]) => reference.id).sort();
  }
  expect(await read(gymId)).toEqual(['pi_late', 'pi_late_void', 'pi_stale', 'pi_tied_last']);
  expect(await read(switchedGymId)).toEqual(['pi_both', 'pi_current']);
});
