// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0072_gym_restores_backfill', { applySecurity: true });
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 12, minute));
const time = (value: string | null) => value === null ? null : new Date(value);

it('fills dunning schedules, attempt reservations and duplicate refund reservations from their first audit rows', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7(), householdId = uuidv7(), paymentId = uuidv7(), jobId = uuidv7();
  const invoiceIds = { saved: uuidv7(), legacy: uuidv7(), noAfter: uuidv7(), empty: uuidv7(), stopped: uuidv7(), stoppedOnly: uuidv7(),
    unaudited: uuidv7(), otherGym: uuidv7() };
  const attemptIds = { automatic: uuidv7(), staff: uuidv7(), retry: uuidv7(), retryNoJob: uuidv7(), retryBadJob: uuidv7(), staffJob: uuidv7(),
    unknownMode: uuidv7(), unaudited: uuidv7(), otherGym: uuidv7() };
  const refundIds = { duplicate: uuidv7(), unaudited: uuidv7(), otherGym: uuidv7() };
  const maintenance = openConnection(database.maintenanceUrl, 1);
  const audit = async (gym: string, action: string, targetType: string, targetId: string, minute: number, after: unknown = null) => {
    await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
      values (${uuidv7()}, ${gym}, 'system', ${action}, ${targetType}, ${targetId}, ${after === null ? null : JSON.stringify(after)}::text::jsonb,
        ${at(minute).toISOString()}::timestamptz)`;
  };
  const started = (id: string, minute: number, after: unknown, gym = gymId) => audit(gym, 'billing.invoice.dunning_started', 'invoice', id, minute, after);
  const stopped = (id: string, minute: number, gym = gymId) =>
    audit(gym, 'billing.invoice.retries_stopped', 'invoice', id, minute, { bankCode: 'payment_method_unusable' });
  const reserved = (id: string, after: unknown, gym = gymId, minute = 10) => audit(gym, 'billing.runner.reserved', 'payment_attempt', id, minute, after);
  try {
    for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${id}, 'Gym', ${id}, 'USD')`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    let number = 0;
    for (const id of Object.values(invoiceIds))
      await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
        values (${id}, ${gymId}, ${householdId}, 'one_off', 'past_due', ${++number}, '2026-11-01', 5000, 'USD')`;
    let attemptNumber = 0;
    for (const id of Object.values(attemptIds))
      await maintenance.sql`insert into payment_attempts (id, gym_id, invoice_id, attempt_number, amount_cents, currency, stripe_customer_id,
          saved_payment_method, status)
        values (${id}, ${gymId}, ${invoiceIds.saved}, ${++attemptNumber}, 5000, 'USD', 'cus_test', 'pm_test', 'failed')`;
    await maintenance.sql`insert into payments (id, gym_id, invoice_id, method, amount_cents, currency, paid_at)
      values (${paymentId}, ${gymId}, ${invoiceIds.saved}, 'cash', 5000, 'USD', ${at(0).toISOString()}::timestamptz)`;
    for (const id of Object.values(refundIds))
      await maintenance.sql`insert into refunds (id, gym_id, payment_id, amount_cents, currency, status) values (${id}, ${gymId}, ${paymentId}, 100, 'USD', 'failed')`;

    // A second start never moves the first one's time or days.
    await started(invoiceIds.saved, 20, { retryDays: [5] });
    await started(invoiceIds.saved, 10, { attemptId: attemptIds.automatic, retryDays: [1, 4, 14, 28] });
    await started(invoiceIds.legacy, 10, { attemptId: uuidv7() });
    await started(invoiceIds.noAfter, 10, null);
    await started(invoiceIds.empty, 10, { retryDays: [] });
    await started(invoiceIds.stopped, 10, { retryDays: [3, 7] });
    await stopped(invoiceIds.stopped, 40);
    await stopped(invoiceIds.stopped, 30);
    await stopped(invoiceIds.stoppedOnly, 30);
    await reserved(attemptIds.automatic, { mode: 'automatic' });
    await reserved(attemptIds.staff, { mode: 'staff' });
    await reserved(attemptIds.retry, { mode: 'retry', jobId });
    await reserved(attemptIds.retryNoJob, { mode: 'retry' });
    await reserved(attemptIds.retryBadJob, { mode: 'retry', jobId: 'job-1' });
    await reserved(attemptIds.staffJob, { mode: 'staff', jobId });
    await reserved(attemptIds.unknownMode, { mode: 'manual' });
    await audit(gymId, 'billing.refund.duplicate_reserved', 'refund', refundIds.duplicate, 20);
    await audit(gymId, 'billing.refund.duplicate_reserved', 'refund', refundIds.duplicate, 10);
    // Another gym's audit rows naming these IDs change nothing.
    await started(invoiceIds.otherGym, 10, { retryDays: [3] }, otherGymId);
    await stopped(invoiceIds.otherGym, 10, otherGymId);
    await reserved(attemptIds.otherGym, { mode: 'staff' }, otherGymId);
    await audit(otherGymId, 'billing.refund.duplicate_reserved', 'refund', refundIds.otherGym, 10);
    await migrateDatabase(database.maintenanceUrl);

    const invoices = await maintenance.sql<{ id: string; started: string | null; days: string | null; stopped: string | null }[]>`
      select id, dunning_started_at as started, dunning_retry_days::text as days, retries_stopped_at as stopped from invoices`;
    const none = { started: null, days: null, stopped: null };
    const expected = {
      saved: { ...none, started: at(10), days: [1, 4, 14, 28] }, legacy: { ...none, started: at(10) }, noAfter: { ...none, started: at(10) },
      empty: { ...none, started: at(10), days: [] }, stopped: { started: at(10), days: [3, 7], stopped: at(30) },
      stoppedOnly: { ...none, stopped: at(30) }, unaudited: none, otherGym: none,
    };
    for (const [name, id] of Object.entries(invoiceIds)) {
      const row = invoices.find(invoice => invoice.id === id)!;
      expect({ started: time(row.started), days: row.days === null ? null : JSON.parse(row.days) as number[], stopped: time(row.stopped) }, name)
        .toEqual(expected[name as keyof typeof expected]);
    }
    const attempts = await maintenance.sql<{ id: string; mode: string | null; job: string | null }[]>`
      select id, reserved_mode as mode, reserved_job_id as job from payment_attempts`;
    const modes = {
      automatic: ['automatic', null], staff: ['staff', null], retry: ['retry', jobId], retryNoJob: ['retry', null], retryBadJob: ['retry', null],
      staffJob: ['staff', null], unknownMode: [null, null], unaudited: [null, null], otherGym: [null, null],
    };
    for (const [name, id] of Object.entries(attemptIds)) {
      const row = attempts.find(attempt => attempt.id === id)!;
      expect([row.mode, row.job], name).toEqual(modes[name as keyof typeof modes]);
    }
    const refunds = await maintenance.sql<{ id: string; reserved: string | null }[]>`select id, duplicate_reserved_at as reserved from refunds`;
    const reservedAt = (id: string) => time(refunds.find(refund => refund.id === id)!.reserved);
    expect(reservedAt(refundIds.duplicate)).toEqual(at(10));
    expect(reservedAt(refundIds.unaudited)).toBeNull();
    expect(reservedAt(refundIds.otherGym)).toBeNull();
  } finally { await maintenance.close(); }
});
