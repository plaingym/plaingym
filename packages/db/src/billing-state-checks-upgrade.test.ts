// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0077_audit_catchup_marks', { applySecurity: true });

it('accepts every row the earlier backfills wrote, changing none, and adds its checks and indexes', async () => {
  const gymId = uuidv7(), householdId = uuidv7(), paymentId = uuidv7(), switchId = uuidv7();
  const invoiceIds = { days: uuidv7(), empty: uuidv7(), legacy: uuidv7(), unstarted: uuidv7() };
  const maintenance = openConnection(database.maintenanceUrl, 1);
  let minute = 0;
  const audit = (action: string, targetType: string, targetId: string, after: unknown) =>
    maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
      values (${uuidv7()}, ${gymId}, 'system', ${action}, ${targetType}, ${targetId}, ${JSON.stringify(after)}::text::jsonb,
        ${new Date(Date.UTC(2026, 10, 1, 12, ++minute)).toISOString()}::timestamptz)`;
  const onInvoice = (action: string, after: unknown, id = invoiceIds.days) => audit(action, 'invoice', id, after);
  const onHousehold = (action: string, after: unknown) => audit('billing.payment_method.' + action, 'household', householdId, after);
  const rows = async () => ({
    invoices: Array.from(await maintenance.sql`select * from invoices order by id`),
    intents: Array.from(await maintenance.sql`select * from invoice_payment_intents order by id`),
    methods: Array.from(await maintenance.sql`select * from unsaved_payment_methods order by id`),
    disputes: Array.from(await maintenance.sql`select * from invoice_dispute_records order by id`),
  });
  try {
    await maintenance.sql`insert into gyms (id, name, slug, currency) values (${gymId}, 'Gym', ${gymId}, 'USD')`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    for (const [index, id] of Object.values(invoiceIds).entries())
      await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
        values (${id}, ${gymId}, ${householdId}, 'one_off', 'past_due', ${index + 1}, '2026-11-01', 5000, 'USD')`;
    await maintenance.sql`insert into payments (id, gym_id, invoice_id, method, amount_cents, currency, paid_at)
      values (${paymentId}, ${gymId}, ${invoiceIds.days}, 'card', 5000, 'USD', now())`;

    await onInvoice('billing.invoice.dunning_started', { retryDays: [1, 4, 14, 28] });
    await onInvoice('billing.invoice.dunning_started', { retryDays: [] }, invoiceIds.empty);
    await onInvoice('billing.invoice.dunning_started', {}, invoiceIds.legacy);
    // Two debits can hold the same number until the audit catch-up renumbers them.
    for (const [paymentIntentId, sequence] of [['pi_a', 1], ['pi_b', 2], ['pi_c', 2]] as const)
      await onInvoice('billing.invoice.processing', { paymentIntentId, sequence });
    await onInvoice('billing.invoice.late_processing', { paymentIntentId: 'pi_late', stripeTestSwitchId: null });
    await onInvoice('billing.invoice.late_processing', { paymentIntentId: 'pi_late', stripeTestSwitchId: switchId });
    await onInvoice('billing.invoice.late_processing_resolved', { paymentIntentId: 'pi_late', code: 'canceled' });
    await onInvoice('billing.runner.checkout_debit_unresolved', { paymentIntentId: 'pi_a', reason: 'pending' });
    await onHousehold('incomplete_bank_skipped', { paymentMethodId: 'pm_both', mandateId: 'mandate_1', setupId: 'seti_1' });
    await onHousehold('incomplete_bank_skipped', { paymentMethodId: 'pm_setup', setupId: 'seti_2' });
    await onHousehold('incomplete_bank_skipped', { paymentMethodId: 'pm_bare' });
    await onHousehold('unsaved_revoked', { paymentMethodId: 'pm_revoked', invoiceId: invoiceIds.days });
    await onHousehold('deferred_collection_completed', { paymentMethodId: 'pm_collected' });
    await onInvoice('billing.invoice.disputed', { disputeId: 'dp_paid', paymentId });
    await onInvoice('billing.invoice.disputed', { disputeId: 'dp_old' }, invoiceIds.empty);
    for (const name of ['0070_unsaved_payment_methods', '0073_dunning_fields', '0074_stripe_switch_state', '0075_payment_intents_backfill'])
      await maintenance.sql.unsafe(await readFile(new URL('./migrations/' + name + '.sql', import.meta.url), 'utf8'));
    const before = await rows();
    expect([before.intents.length, before.methods.length, before.disputes.length]).toEqual([6, 5, 2]);
    expect(Array.from(await maintenance.sql`select dunning_retry_days::text as days from invoices order by number`, row => row.days as string | null))
      .toEqual(['[1, 4, 14, 28]', '[]', null, null]);
    // Each backfilled dispute names a payment of its own invoice, or none.
    expect(Array.from(await maintenance.sql`select d.dispute_id, d.invoice_id = p.invoice_id as own from invoice_dispute_records d
      left join payments p on p.gym_id = d.gym_id and p.id = d.payment_id order by d.dispute_id`))
      .toEqual([{ dispute_id: 'dp_old', own: null }, { dispute_id: 'dp_paid', own: true }]);

    await migrateDatabase(database.maintenanceUrl);
    // Every row and value from before; a later migration may add columns, and makes a processing row's `created_at` the
    // time its debit began.
    expect(await rows()).toMatchObject({ ...before,
      intents: before.intents.map(row => row.kind === 'processing' ? { ...row, created_at: row.recorded_at as string } : row) });
    const checks = ['invoice_payment_intents_processing_check', 'invoices_dunning_retry_days_check', 'unsaved_payment_methods_skipped_check'];
    expect(Array.from(await maintenance.sql`select conname, convalidated from pg_constraint where conname in ${maintenance.sql(checks)} order by conname`))
      .toEqual(checks.map(conname => ({ conname, convalidated: true })));
    expect(Array.from(await maintenance.sql`select indexdef from pg_indexes
      where indexname in ('invoice_dispute_records_payment_idx', 'invoice_payment_intents_invoice_idx') order by indexname`)).toEqual([
      { indexdef: 'CREATE INDEX invoice_dispute_records_payment_idx ON public.invoice_dispute_records USING btree (gym_id, payment_id)' },
      { indexdef: 'CREATE INDEX invoice_payment_intents_invoice_idx ON public.invoice_payment_intents USING btree (gym_id, invoice_id, payment_intent_id)' },
    ]);
  } finally { await maintenance.close(); }
});
