// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0074_stripe_switch_state', { applySecurity: true });
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 12, minute));

it('fills an invoice\'s processing, late and review payment intents from their audit rows', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7(), householdId = uuidv7(), invoiceId = uuidv7(), switchId = uuidv7();
  const maintenance = openConnection(database.maintenanceUrl, 1);
  const audit = async (action: string, after: unknown, minute: number, target: { gym?: string; type?: string; id?: string } = {}) => {
    const id = uuidv7();
    await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
      values (${id}, ${target.gym ?? gymId}, 'system', ${action}, ${target.type ?? 'invoice'}, ${target.id ?? invoiceId},
        ${JSON.stringify(after)}::text::jsonb, ${at(minute).toISOString()}::timestamptz)`;
    return id;
  };
  const processing = 'billing.invoice.processing', late = 'billing.invoice.late_processing';
  const resolved = 'billing.invoice.late_processing_resolved', review = 'billing.runner.checkout_debit_unresolved';
  try {
    for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${id}, 'Gym', ${id}, 'USD')`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
      values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', 'paid', 1, '2026-11-01', 5000, 'USD')`;

    // Two intents that began processing at the same instant keep their own sequences.
    const second = await audit(processing, { status: 'processing', paymentIntentId: 'pi_b', sequence: 2 }, 1);
    const first = await audit(processing, { status: 'processing', paymentIntentId: 'pi_a', sequence: 1 }, 1);
    // One intent recorded late in two Stripe generations, and an intent whose audit has no generation and came twice.
    const lateSwitched = await audit(late, { paymentIntentId: 'pi_open', stripeTestSwitchId: switchId }, 12);
    const lateLive = await audit(late, { paymentIntentId: 'pi_open', stripeTestSwitchId: null }, 11);
    await audit(late, { paymentIntentId: 'pi_twice', stripeTestSwitchId: null }, 14);
    const lateFirst = await audit(late, { paymentIntentId: 'pi_twice' }, 13);
    // A resolution names no generation, so it resolves the intent in both.
    const failedLive = await audit(late, { paymentIntentId: 'pi_failed', stripeTestSwitchId: null }, 15);
    const failedSwitched = await audit(late, { paymentIntentId: 'pi_failed', stripeTestSwitchId: switchId }, 18);
    await audit(resolved, { paymentIntentId: 'pi_failed', code: 'provider_error' }, 17);
    await audit(resolved, { paymentIntentId: 'pi_failed', code: 'canceled' }, 16);
    await audit(resolved, { paymentIntentId: 'pi_unknown', code: 'canceled' }, 16);
    await audit(review, { reason: 'pending', paymentIntentId: 'pi_b' }, 22);
    const pending = await audit(review, { reason: 'pending', paymentIntentId: 'pi_b' }, 21);
    const mismatch = await audit(review, { reason: 'customer_mismatch', paymentIntentId: 'pi_b' }, 23);
    const otherIntent = await audit(review, { reason: 'attempt_resolved', paymentIntentId: 'pi_a' }, 24);
    // Skipped: another gym's audit naming this invoice, an invoice that doesn't exist, another target, no intent, an
    // unknown reason and another action.
    for (const [action, after] of [[processing, { paymentIntentId: 'pi_skip', sequence: 3 }], [late, { paymentIntentId: 'pi_skip' }],
      [resolved, { paymentIntentId: 'pi_open', code: 'canceled' }], [review, { reason: 'pending', paymentIntentId: 'pi_skip' }]] as const) {
      await audit(action, after, 30, { gym: otherGymId });
      await audit(action, after, 30, { id: uuidv7() });
      await audit(action, after, 30, { type: 'payment_attempt' });
      await audit(action, { ...after, paymentIntentId: null }, 30);
    }
    await audit(review, { reason: 'other', paymentIntentId: 'pi_skip' }, 30);
    await audit('billing.invoice.processing_released', { paymentIntentId: 'pi_skip', code: 'canceled' }, 30);
    await migrateDatabase(database.maintenanceUrl);

    const read = async () => (await maintenance.sql<{ id: string; resolved_at: string | null; recorded_at: string }[]>`
      select id, gym_id, invoice_id, payment_intent_id, kind, sequence, stripe_test_switch_id, review_reason, resolved_at,
        resolved_code, recorded_at from invoice_payment_intents order by recorded_at, sequence`)
      .map(row => ({ ...row, recorded_at: new Date(row.recorded_at), resolved_at: row.resolved_at && new Date(row.resolved_at) }));
    const row = (id: string, paymentIntentId: string, kind: string, minute: number, values: Record<string, unknown> = {}) => ({
      id, gym_id: gymId, invoice_id: invoiceId, payment_intent_id: paymentIntentId, kind, sequence: null, stripe_test_switch_id: null,
      review_reason: null, resolved_at: null, resolved_code: null, recorded_at: at(minute), ...values });
    const outcome = { resolved_at: at(16), resolved_code: 'canceled' };
    const expected = [
      row(first, 'pi_a', 'processing', 1, { sequence: 1 }),
      row(second, 'pi_b', 'processing', 1, { sequence: 2 }),
      row(lateLive, 'pi_open', 'late', 11),
      row(lateSwitched, 'pi_open', 'late', 12, { stripe_test_switch_id: switchId }),
      row(lateFirst, 'pi_twice', 'late', 13),
      row(failedLive, 'pi_failed', 'late', 15, outcome),
      row(failedSwitched, 'pi_failed', 'late', 18, { stripe_test_switch_id: switchId, ...outcome }),
      row(pending, 'pi_b', 'review', 21, { review_reason: 'pending' }),
      row(mismatch, 'pi_b', 'review', 23, { review_reason: 'customer_mismatch' }),
      row(otherIntent, 'pi_a', 'review', 24, { review_reason: 'attempt_resolved' }),
    ];
    expect(await read()).toEqual(expected);

    // Running it again changes nothing.
    const backfill = await readFile(new URL('./migrations/0075_payment_intents_backfill.sql', import.meta.url), 'utf8');
    await maintenance.sql.unsafe(backfill);
    expect(await read()).toEqual(expected);
  } finally { await maintenance.close(); }
});
