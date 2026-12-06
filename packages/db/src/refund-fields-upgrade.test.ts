// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0075_payment_intents_backfill', { applySecurity: true });
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 12, minute));
const time = (value: string | null) => value === null ? null : new Date(value);
type Event = readonly [action: string, minute: number, after?: unknown];

it('fills refund provenance, markers and the first refund time from their audit rows', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7(), householdId = uuidv7(), paymentId = uuidv7();
  const none = { released: null as boolean | null, found: null as Date | null, foundFailed: null as Date | null,
    failedFirst: null as Date | null, reversed: null as Date | null, requested: null as Date | null, legacy: false };
  const recorded = 'billing.refund.recorded', reversed = 'billing.refund.reversed', provenance = 'billing.refund.provenance';
  const cases: { name: string; events: Event[]; expected: Partial<typeof none>; tagged?: boolean; gym?: string }[] = [
    { name: 'released', events: [[recorded, 10, { status: 'failed', releasedMissing: true }]], expected: { released: true } },
    { name: 'ordinary failure', events: [[recorded, 10, { status: 'failed', releasedMissing: false }]], expected: { released: false } },
    { name: 'failure flag before provenance', events: [[recorded, 10, { status: 'failed', releasedMissing: false }],
      [provenance, 20, { releasedMissing: true }]], expected: { released: false } },
    { name: 'older failure with provenance', events: [[recorded, 10, { status: 'failed' }], [provenance, 20, { releasedMissing: true }]],
      expected: { released: true } },
    { name: 'older ordinary failure with provenance', events: [[recorded, 10, { status: 'failed' }],
      [provenance, 20, { releasedMissing: false }]], expected: { released: false } },
    { name: 'newest failure without a flag', events: [[recorded, 10, { status: 'failed', releasedMissing: true }],
      [recorded, 20, { status: 'failed' }], [provenance, 30, { releasedMissing: false }]], expected: { released: false } },
    { name: 'older failure with no record', events: [[recorded, 10, { status: 'failed' }]], expected: {} },
    { name: 'flags that are not booleans', events: [[recorded, 10, { status: 'failed', releasedMissing: 'true' }], [provenance, 20, null]],
      expected: {} },
    { name: 'flag on a success', events: [[recorded, 10, { status: 'succeeded', releasedMissing: true }]], expected: {} },
    { name: 'reversed twice', events: [[reversed, 30, { status: 'failed', releasedMissing: false }],
      [reversed, 20, { status: 'failed', releasedMissing: false }]], expected: { released: false, reversed: at(20) } },
    { name: 'found, then failed', events: [['billing.refund.missing_found', 25], ['billing.refund.missing_found', 20],
      ['billing.refund.missing_found_failed', 30]], expected: { found: at(20), foundFailed: at(30) } },
    { name: 'failed before found', events: [['billing.refund.missing_failed_before_found', 20]], expected: { failedFirst: at(20) } },
    { name: 'app reservation, later linked', events: [[recorded, 10, { status: 'pending', processorId: null }],
      [recorded, 20, { status: 'pending', processorId: 're_linked' }], ['billing.refund.requested', 15]],
      expected: { legacy: true, requested: at(15) } },
    { name: 'tagged reservation', tagged: true, events: [[recorded, 10, { status: 'pending', processorId: null }]], expected: {} },
    { name: 'external pending', events: [[recorded, 10, { status: 'pending', processorId: 're_external' }]], expected: {} },
    // A duplicate payment's reservation audit names no processor at all.
    { name: 'duplicate reservation', events: [[recorded, 10, { status: 'pending' }]], expected: {} },
    { name: 'no audit rows', events: [], expected: {} },
    { name: 'another gym\'s audit rows', gym: otherGymId, events: [[recorded, 10, { status: 'pending', processorId: null }],
      [reversed, 20, { status: 'failed', releasedMissing: true }], [provenance, 20, { releasedMissing: true }],
      ['billing.refund.missing_found', 20], ['billing.refund.missing_found_failed', 20],
      ['billing.refund.missing_failed_before_found', 20], ['billing.refund.requested', 20]], expected: {} },
  ];
  const rows = cases.map(item => ({ ...item, id: uuidv7() }));
  const invoiceIds = { refunded: uuidv7(), unaudited: uuidv7(), otherGym: uuidv7() };
  const maintenance = openConnection(database.maintenanceUrl, 1);
  const audit = async (gym: string, targetType: string, targetId: string, [action, minute, after = null]: Event) => {
    await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
      values (${uuidv7()}, ${gym}, 'system', ${action}, ${targetType}, ${targetId}, ${after === null ? null : JSON.stringify(after)}::text::jsonb,
        ${at(minute).toISOString()}::timestamptz)`;
  };
  try {
    for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${id}, 'Gym', ${id}, 'USD')`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    for (const [index, id] of Object.values(invoiceIds).entries())
      await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
        values (${id}, ${gymId}, ${householdId}, 'one_off', 'paid', ${index + 1}, '2026-11-01', 5000, 'USD')`;
    await maintenance.sql`insert into payments (id, gym_id, invoice_id, method, amount_cents, currency, paid_at)
      values (${paymentId}, ${gymId}, ${invoiceIds.refunded}, 'cash', 5000, 'USD', ${at(0).toISOString()}::timestamptz)`;
    for (const { id, tagged, gym, events } of rows) {
      await maintenance.sql`insert into refunds (id, gym_id, payment_id, amount_cents, currency, status, tagged_at)
        values (${id}, ${gymId}, ${paymentId}, 100, 'USD', 'failed', ${tagged ? at(0).toISOString() : null}::timestamptz)`;
      for (const event of events) await audit(gym ?? gymId, 'refund', id, event);
    }
    await audit(gymId, 'invoice', invoiceIds.refunded, ['billing.invoice.refunded', 40, { status: 'refunded' }]);
    await audit(gymId, 'invoice', invoiceIds.refunded, ['billing.invoice.refunded', 30, { status: 'partially_refunded' }]);
    await audit(gymId, 'invoice', invoiceIds.unaudited, ['billing.invoice.refund_reversed', 30, { status: 'paid' }]);
    await audit(otherGymId, 'invoice', invoiceIds.otherGym, ['billing.invoice.refunded', 30]);
    await migrateDatabase(database.maintenanceUrl);

    const migrated = await maintenance.sql<{ id: string; released: boolean | null; found: string | null; found_failed: string | null;
      failed_first: string | null; reversed: string | null; requested: string | null; legacy: boolean }[]>`
      select id, released_missing as released, missing_found_at as found, missing_found_failed_at as found_failed,
        missing_failed_before_found_at as failed_first, reversed_at as reversed, staff_requested_at as requested,
        legacy_app_reservation as legacy from refunds`;
    for (const { id, name, expected } of rows) {
      const row = migrated.find(refund => refund.id === id)!;
      expect({ released: row.released, found: time(row.found), foundFailed: time(row.found_failed), failedFirst: time(row.failed_first),
        reversed: time(row.reversed), requested: time(row.requested), legacy: row.legacy }, name).toEqual({ ...none, ...expected });
    }
    const invoices = await maintenance.sql<{ id: string; refunded: string | null }[]>`select id, first_refunded_at as refunded from invoices`;
    const refundedAt = (id: string) => time(invoices.find(invoice => invoice.id === id)!.refunded);
    expect(refundedAt(invoiceIds.refunded)).toEqual(at(30));
    expect(refundedAt(invoiceIds.unaudited)).toBeNull();
    expect(refundedAt(invoiceIds.otherGym)).toBeNull();
  } finally { await maintenance.close(); }
});
