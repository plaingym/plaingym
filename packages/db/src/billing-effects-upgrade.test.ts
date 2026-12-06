// SPDX-License-Identifier: AGPL-3.0-only
import { asc } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { auditEvents, billingTransitionEffects, payments } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0056_private_credit_booking_grant', { applySecurity: true });
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 12, minute));
const effect = 'billing.transition.effect.';

it('copies each recorded follow-up and payment acceptance from the audit rows', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7(), householdId = uuidv7(), otherHouseholdId = uuidv7();
  const invoiceId = uuidv7(), otherInvoiceId = uuidv7();
  const maintenance = openConnection(database.maintenanceUrl, 1);
  const audit = async (gym: string, action: string, targetId: string, after: unknown, minute: number, id = uuidv7()) => {
    await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
      values (${id}, ${gym}, 'system', ${action}, ${action.startsWith(effect) ? 'invoice_effect' : 'payment'}, ${targetId},
      ${JSON.stringify(after)}::jsonb, ${at(minute).toISOString()}::timestamptz)`;
    return id;
  };
  const ids = { created: uuidv7(), published: uuidv7(), completed: uuidv7(), dismissed: uuidv7(), reset: uuidv7(), exhausted: uuidv7(),
    retried: uuidv7(), exhaustedAgain: uuidv7(), otherGym: uuidv7(), missingInvoice: uuidv7(), unknownKind: uuidv7() };
  const work = (kind: string, extra: object = {}) => ({ kind, invoiceId, ...extra });
  const paymentIds = { accepted: uuidv7(), duplicate: uuidv7(), unmarked: uuidv7(), unaudited: uuidv7(), foreignMark: uuidv7() };
  try {
    for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${id}, 'Gym', ${id}, 'USD')`;
    for (const [id, gym] of [[householdId, gymId], [otherHouseholdId, otherGymId]] as const)
      await maintenance.sql`insert into households (id, gym_id, name) values (${id}, ${gym}, 'Family')`;
    for (const [id, gym, household] of [[invoiceId, gymId, householdId], [otherInvoiceId, otherGymId, otherHouseholdId]] as const)
      await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
        values (${id}, ${gym}, ${household}, 'one_off', 'paid', 1, '2026-11-01', 5000, 'USD')`;
    const created = async (id: string, after: object, minute = 0, gym = gymId) => audit(gym, effect + 'created', id, after, minute);
    await created(ids.created, work('retry', { retryDay: 3 }), 1);
    // Another gym's audit row naming this effect changes nothing.
    await audit(otherGymId, effect + 'published', ids.created, { invoiceId }, 2);
    await created(ids.published, work('receipt', { paymentId: paymentIds.accepted }), 2);
    await audit(gymId, effect + 'published', ids.published, { invoiceId }, 3);
    await audit(gymId, effect + 'published', ids.published, { invoiceId }, 4);
    await created(ids.completed, work('activate_memberships'), 3);
    await audit(gymId, effect + 'published', ids.completed, { invoiceId }, 4);
    await audit(gymId, effect + 'completed', ids.completed, { invoiceId }, 5);
    await created(ids.dismissed, work('dunning'), 4);
    await audit(gymId, effect + 'published', ids.dismissed, { invoiceId }, 5);
    await audit(gymId, effect + 'recovery_exhausted', ids.dismissed, { invoiceId, kind: 'dunning' }, 6);
    await audit(gymId, effect + 'dismissed', ids.dismissed, { invoiceId, kind: 'dunning', reason: 'handled_by_hand' }, 7);
    await created(ids.reset, work('reverse_credits'), 5);
    for (const minute of [10, 11]) await audit(gymId, effect + 'retried', ids.reset, { invoiceId, delayMs: 900000 }, minute);
    await created(ids.exhausted, work('refund_duplicate', { paymentId: paymentIds.duplicate }), 6);
    for (const minute of [10, 11, 12, 13, 14]) await audit(gymId, effect + 'retried', ids.exhausted, { invoiceId }, minute);
    await audit(gymId, effect + 'recovery_exhausted', ids.exhausted, { invoiceId, kind: 'refund_duplicate', resets: 5 }, 20);
    // Staff retried after an exhaustion, then one automatic reset: the exhaustion is closed and the budget restarted.
    await created(ids.retried, work('staff_notice', { notice: 'refund_failed' }), 7);
    for (const minute of [10, 11]) await audit(gymId, effect + 'retried', ids.retried, { invoiceId }, minute);
    const closed = await audit(gymId, effect + 'recovery_exhausted', ids.retried, { invoiceId, kind: 'staff_notice' }, 20);
    await audit(gymId, effect + 'staff_retried', ids.retried, { invoiceId, kind: 'staff_notice', exhaustedId: closed }, 30);
    await audit(gymId, effect + 'retried', ids.retried, { invoiceId }, 40);
    // Exhausted again after a staff retry: the new exhaustion is open.
    await created(ids.exhaustedAgain, work('dunning', { staffCharge: true }), 8);
    const first = await audit(gymId, effect + 'recovery_exhausted', ids.exhaustedAgain, { invoiceId }, 20);
    await audit(gymId, effect + 'staff_retried', ids.exhaustedAgain, { invoiceId, exhaustedId: first }, 30);
    for (const minute of [31, 32, 33, 34, 35, 36]) await audit(gymId, effect + 'retried', ids.exhaustedAgain, { invoiceId }, minute);
    await audit(gymId, effect + 'recovery_exhausted', ids.exhaustedAgain, { invoiceId }, 50);
    await created(ids.otherGym, { kind: 'receipt', invoiceId: otherInvoiceId }, 9, otherGymId);
    await created(ids.missingInvoice, { kind: 'receipt', invoiceId: uuidv7() }, 9);
    await created(ids.unknownKind, work('unknown'), 9);

    for (const [id, minute] of Object.values(paymentIds).map((id, index) => [id, index] as const))
      await maintenance.sql`insert into payments (id, gym_id, invoice_id, method, amount_cents, currency, paid_at)
        values (${id}, ${gymId}, ${invoiceId}, 'card', 5000, 'USD', ${at(minute).toISOString()}::timestamptz)`;
    const recorded = (accepted?: boolean) => ({ invoiceId, method: 'card', amountCents: 5000, currency: 'USD',
      ...(accepted === undefined ? {} : { accepted }) });
    await audit(gymId, 'billing.payment.recorded', paymentIds.accepted, recorded(true), 0);
    await audit(gymId, 'billing.payment.recorded', paymentIds.duplicate, recorded(false), 1);
    await audit(gymId, 'billing.payment.recorded', paymentIds.unmarked, recorded(), 2);
    await audit(otherGymId, 'billing.payment.recorded', paymentIds.foreignMark, recorded(false), 3);
  } finally { await maintenance.close(); }
  const auditCount = await database.forGym(gymId, tx => tx.select().from(auditEvents)).then(rows => rows.length);

  await migrateDatabase(database.maintenanceUrl);

  const rows = await database.forGym(gymId, tx => tx.select().from(billingTransitionEffects).orderBy(asc(billingTransitionEffects.createdAt)));
  const blank = { gymId, invoiceId, publishedAt: null, completedAt: null, dismissedAt: null, exhaustedAt: null, staffRetriedAt: null,
    recoveryResets: 0 };
  expect(rows).toEqual([
    { ...blank, id: ids.created, createdAt: at(1), kind: 'retry', work: work('retry', { retryDay: 3 }) },
    { ...blank, id: ids.published, createdAt: at(2), kind: 'receipt', work: work('receipt', { paymentId: paymentIds.accepted }),
      publishedAt: at(3) },
    { ...blank, id: ids.completed, createdAt: at(3), kind: 'activate_memberships', work: work('activate_memberships'),
      publishedAt: at(4), completedAt: at(5) },
    { ...blank, id: ids.dismissed, createdAt: at(4), kind: 'dunning', work: work('dunning'), publishedAt: at(5), dismissedAt: at(7),
      exhaustedAt: at(6) },
    { ...blank, id: ids.reset, createdAt: at(5), kind: 'reverse_credits', work: work('reverse_credits'), recoveryResets: 2 },
    { ...blank, id: ids.exhausted, createdAt: at(6), kind: 'refund_duplicate',
      work: work('refund_duplicate', { paymentId: paymentIds.duplicate }), exhaustedAt: at(20), recoveryResets: 5 },
    { ...blank, id: ids.retried, createdAt: at(7), kind: 'staff_notice', work: work('staff_notice', { notice: 'refund_failed' }),
      staffRetriedAt: at(30), recoveryResets: 1 },
    { ...blank, id: ids.exhaustedAgain, createdAt: at(8), kind: 'dunning', work: work('dunning', { staffCharge: true }),
      exhaustedAt: at(50), staffRetriedAt: at(30), recoveryResets: 6 },
  ]);
  expect(await database.forGym(otherGymId, tx => tx.select().from(billingTransitionEffects))).toMatchObject([
    { id: ids.otherGym, gymId: otherGymId, invoiceId: otherInvoiceId, kind: 'receipt', createdAt: at(9), publishedAt: null },
  ]);
  const accepted = new Map((await database.forGym(gymId, tx => tx.select().from(payments))).map(row => [row.id, row.accepted]));
  expect(Object.fromEntries(Object.entries(paymentIds).map(([name, id]) => [name, accepted.get(id)]))).toEqual({
    accepted: true, duplicate: false, unmarked: true, unaudited: true, foreignMark: true });
  // The audit rows stay as they were.
  expect(await database.forGym(gymId, tx => tx.select().from(auditEvents)).then(rows => rows.length)).toBe(auditCount);
});
