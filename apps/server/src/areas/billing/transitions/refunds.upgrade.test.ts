// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { refunds, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables, no-restricted-imports -- This upgrade fixture seeds the previous release's rows in its disposable database only.
import { openConnection } from '@plaingym/db/client';
// eslint-disable-next-line database/system-tables -- The upgrade test applies the real migrations to its isolated database.
import { migrateDatabase } from '@plaingym/db/migrate';
import { useUpgradeTestDatabase } from '@plaingym/db/testing/database-upgrade';
import { TestClock } from '../../../core/clock.js';
import { findEffect } from './effect-rows.js';
import { createInvoiceTransitions } from './index.js';
import { knownRefundRelease } from './refunds.js';
import { duplicateReservation, hasCreditReversal, systemContext } from './store.js';

const database = useUpgradeTestDatabase('0075_payment_intents_backfill', { applySecurity: true });
const occurredAt = '2028-03-10T17:00:00Z';

it('classifies refunds recorded before the upgrade as their audit rows did', async () => {
  const gymId = uuidv7(), householdId = uuidv7(), accepted = uuidv7(), duplicate = uuidv7();
  const pending = { status: 'pending', processorId: null };
  // `inApp`: a cancellation tells staff, as the app created the refund. `worker`: a duplicate payment's own reservation.
  const cases = [
    { name: 'external', paymentId: accepted, reason: null, events: [['recorded', { status: 'pending', processorId: 're_external' }]], inApp: false, worker: false },
    { name: 'linked app reservation', paymentId: accepted, reason: null, events: [['recorded', pending]], inApp: true, worker: false },
    { name: 'staff request', paymentId: accepted, reason: 'Moved away', events: [['requested', {}]], inApp: true, worker: false },
    { name: 'staff reason on a duplicate', paymentId: duplicate, reason: 'duplicate_payment', events: [['requested', {}]], inApp: true, worker: false },
    { name: 'marked duplicate', paymentId: duplicate, reason: 'duplicate_payment', events: [['duplicate_reserved', {}]], inApp: true, worker: true },
    { name: 'unmarked duplicate', paymentId: duplicate, reason: 'duplicate_payment', events: [['recorded', { status: 'pending' }]], inApp: true, worker: true },
    { name: 'reason alone', paymentId: accepted, reason: 'duplicate_payment', events: [], inApp: false, worker: false },
  ].map((item, index) => ({ ...item, id: uuidv7(), processorId: `re_upgrade_${index}` }));
  const failures = [
    { name: 'flagged release', events: [['recorded', { status: 'failed', releasedMissing: true }]], released: true },
    { name: 'flagged failure', events: [['recorded', { status: 'failed', releasedMissing: false }]], released: false },
    { name: 'provenance', events: [['recorded', { status: 'failed' }], ['provenance', { releasedMissing: true }]], released: true },
    { name: 'no record', events: [['recorded', { status: 'failed' }]], released: null },
  ].map(item => ({ ...item, id: uuidv7() }));
  const invoices = [
    { name: 'reversed after its refund', refunded: true, effectAt: occurredAt, reversal: true },
    { name: 'command older than its refund', refunded: true, effectAt: '2028-03-10T16:59:59Z', reversal: false },
    { name: 'never refunded', refunded: false, effectAt: occurredAt, reversal: false },
  ].map(item => ({ ...item, id: uuidv7() }));
  const invoiceId = invoices[0]!.id;
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    await maintenance.sql`insert into gyms (id, name, slug, currency) values (${gymId}, 'Upgraded Gym', ${gymId}, 'USD')`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    const audit = async (targetType: string, id: string, action: string, after: unknown) => {
      await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
        values (${uuidv7()}, ${gymId}, 'system', ${action}, ${targetType}, ${id}, ${JSON.stringify(after)}::text::jsonb, ${occurredAt}::timestamptz)`;
    };
    for (const [index, { id, refunded, effectAt }] of invoices.entries()) {
      await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
        values (${id}, ${gymId}, ${householdId}, 'one_off', 'paid', ${index + 1}, '2028-03-10', 10000, 'USD')`;
      await maintenance.sql`insert into billing_transition_effects (id, gym_id, created_at, invoice_id, kind, work)
        values (${uuidv7()}, ${gymId}, ${effectAt}::timestamptz, ${id}, 'reverse_credits',
          ${JSON.stringify({ kind: 'reverse_credits', invoiceId: id })}::text::jsonb)`;
      if (refunded) await audit('invoice', id, 'billing.invoice.refunded', {});
    }
    for (const id of [accepted, duplicate])
      await maintenance.sql`insert into payments (id, gym_id, invoice_id, method, amount_cents, currency, payment_intent_id, charge_id, paid_at, accepted)
        values (${id}, ${gymId}, ${invoiceId}, 'card', 10000, 'USD', ${`pi_${id}`}, ${`ch_${id}`}, ${occurredAt}::timestamptz, ${id === accepted})`;
    for (const { id, paymentId, processorId, reason, events } of cases) {
      await maintenance.sql`insert into refunds (id, gym_id, payment_id, amount_cents, currency, status, processor_id, reason)
        values (${id}, ${gymId}, ${paymentId}, 100, 'USD', 'pending', ${processorId}, ${reason})`;
      for (const [action, after] of events) await audit('refund', id, `billing.refund.${String(action)}`, after);
    }
    for (const { id, events } of failures) {
      await maintenance.sql`insert into refunds (id, gym_id, payment_id, amount_cents, currency, status, processor_id)
        values (${id}, ${gymId}, ${accepted}, 100, 'USD', 'failed', ${`re_${id}`})`;
      for (const [action, after] of events) await audit('refund', id, `billing.refund.${String(action)}`, after);
    }
    await migrateDatabase(database.maintenanceUrl);
  } finally { await maintenance.close(); }

  for (const { name, id, released } of failures)
    expect(await database.forGym(gymId, tx => knownRefundRelease(tx, gymId, { id })), name).toBe(released);
  for (const { name, id, reversal } of invoices)
    expect(await database.forGym(gymId, tx => hasCreditReversal(tx, id)), name).toBe(reversal);
  const transitions = createInvoiceTransitions({ scope: database.forGym, clock: new TestClock(occurredAt) });
  for (const { name, id, paymentId, processorId, inApp, worker } of cases) {
    expect(await database.forGym(gymId, async tx =>
      duplicateReservation(tx, (await tx.select().from(refunds).where(eq(refunds.id, id)))[0]!)), name).toBe(worker);
    await transitions.processorRefund(systemContext(gymId), { invoiceId, paymentId, refundId: uuidv7(), pendingRefunds: [],
      processorRefund: { id: processorId, amount: 100, status: 'canceled', chargeId: `ch_${paymentId}`, currency: 'usd', metadata: { gymId } } });
    expect(Boolean(await database.forGym(gymId, tx => findEffect(tx, gymId,
      { kind: 'staff_notice', notice: 'refund_canceled', invoiceId, paymentId, refundId: id }))), name).toBe(inApp);
  }
});
