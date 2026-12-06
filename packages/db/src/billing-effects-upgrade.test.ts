// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { and, asc, isNotNull, isNull, type SQL } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { auditEvents, billingTransitionEffects, payments } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0056_private_credit_booking_grant', { applySecurity: true });
/** An install at the table's own migration, whose app still recorded follow-ups only as audit rows. */
const atTable = useUpgradeTestDatabase('0057_billing_transition_effects', { applySecurity: true });
/** An install whose app recorded follow-ups in the table, but their recovery and dismissal only as audit rows. */
const beforeRecovery = useUpgradeTestDatabase('0067_billing_transition_effects_resync', { applySecurity: true });
/** An install that has the `payments.accepted` column, whose app still recorded a duplicate payment only in its audit row. */
const atColumn = useUpgradeTestDatabase('0057_billing_transition_effects', { applySecurity: true });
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

it('copies the follow-ups recorded only as audit rows after the table was added, and running it again changes nothing', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7(), householdId = uuidv7(), invoiceId = uuidv7();
  const ids = { backfilled: uuidv7(), publishedLater: uuidv7(), created: uuidv7(), published: uuidv7(), completed: uuidv7(),
    missingInvoice: uuidv7() };
  const work = (kind: string) => ({ kind, invoiceId });
  const maintenance = openConnection(atTable.maintenanceUrl, 1);
  const audit = async (gym: string, action: string, targetId: string, after: unknown, minute: number) => {
    await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
      values (${uuidv7()}, ${gym}, 'system', ${effect + action}, 'invoice_effect', ${targetId}, ${JSON.stringify(after)}::jsonb,
      ${at(minute).toISOString()}::timestamptz)`;
  };
  try {
    for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${id}, 'Gym', ${id}, 'USD')`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
      values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', 'paid', 1, '2026-11-01', 5000, 'USD')`;
    // Rows the table's own migration copied: one with its recovery state, one published and completed since only as
    // audit rows.
    await maintenance.sql`insert into billing_transition_effects (id, gym_id, created_at, invoice_id, kind, work, published_at,
      exhausted_at, recovery_resets) values (${ids.backfilled}, ${gymId}, ${at(1).toISOString()}::timestamptz, ${invoiceId}, 'receipt',
      ${JSON.stringify(work('receipt'))}::jsonb, ${at(2).toISOString()}::timestamptz, ${at(4).toISOString()}::timestamptz, 5)`;
    await maintenance.sql`insert into billing_transition_effects (id, gym_id, created_at, invoice_id, kind, work)
      values (${ids.publishedLater}, ${gymId}, ${at(1).toISOString()}::timestamptz, ${invoiceId}, 'dunning',
      ${JSON.stringify(work('dunning'))}::jsonb)`;
    await audit(gymId, 'created', ids.backfilled, work('receipt'), 1);
    for (const minute of [2, 3]) await audit(gymId, 'published', ids.backfilled, { invoiceId }, minute);
    for (let reset = 0; reset < 5; reset++) await audit(gymId, 'retried', ids.backfilled, { invoiceId }, 3);
    await audit(gymId, 'recovery_exhausted', ids.backfilled, { invoiceId, kind: 'receipt' }, 4);
    await audit(gymId, 'created', ids.publishedLater, work('dunning'), 1);
    await audit(gymId, 'published', ids.publishedLater, { invoiceId }, 10);
    await audit(gymId, 'completed', ids.publishedLater, { invoiceId }, 11);
    // Recorded only as audit rows after the table's migration ran.
    await audit(gymId, 'created', ids.created, work('retry'), 5);
    // Another gym's audit row naming this effect changes nothing.
    await audit(otherGymId, 'published', ids.created, { invoiceId }, 6);
    await audit(gymId, 'created', ids.published, work('receipt'), 6);
    for (const minute of [7, 8]) await audit(gymId, 'published', ids.published, { invoiceId }, minute);
    await audit(gymId, 'created', ids.completed, work('activate_memberships'), 7);
    await audit(gymId, 'published', ids.completed, { invoiceId }, 8);
    await audit(gymId, 'completed', ids.completed, { invoiceId }, 9);
    await audit(gymId, 'created', ids.missingInvoice, { kind: 'receipt', invoiceId: uuidv7() }, 9);
  } finally { await maintenance.close(); }

  await migrateDatabase(atTable.maintenanceUrl);

  const read = () => atTable.forGym(gymId, tx => tx.select().from(billingTransitionEffects)
    .orderBy(asc(billingTransitionEffects.createdAt), asc(billingTransitionEffects.kind)));
  const blank = { gymId, invoiceId, publishedAt: null, completedAt: null, dismissedAt: null, exhaustedAt: null, staffRetriedAt: null,
    recoveryResets: 0 };
  const rows = await read();
  expect(rows).toEqual([
    { ...blank, id: ids.publishedLater, createdAt: at(1), kind: 'dunning', work: work('dunning'), publishedAt: at(10),
      completedAt: at(11) },
    { ...blank, id: ids.backfilled, createdAt: at(1), kind: 'receipt', work: work('receipt'), publishedAt: at(2), exhaustedAt: at(4),
      recoveryResets: 5 },
    { ...blank, id: ids.created, createdAt: at(5), kind: 'retry', work: work('retry') },
    { ...blank, id: ids.published, createdAt: at(6), kind: 'receipt', work: work('receipt'), publishedAt: at(7) },
    { ...blank, id: ids.completed, createdAt: at(7), kind: 'activate_memberships', work: work('activate_memberships'),
      publishedAt: at(8), completedAt: at(9) },
  ]);
  expect(await atTable.forGym(otherGymId, tx => tx.select().from(billingTransitionEffects))).toEqual([]);

  // Run this migration and the recovery re-sync after it a second time.
  await rerunMigration(atTable.maintenanceUrl, 'billing_transition_effects_resync');
  await rerunMigration(atTable.maintenanceUrl, 'billing_transition_effects_recovery_resync');
  expect(await read()).toEqual(rows);
});

it('re-syncs recovery and dismissal recorded only as audit rows after the table was added, and running it again changes nothing', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7(), householdId = uuidv7(), invoiceId = uuidv7();
  const ids = { reset: uuidv7(), exhausted: uuidv7(), staffRetried: uuidv7(), dismissed: uuidv7(), untouched: uuidv7() };
  const maintenance = openConnection(beforeRecovery.maintenanceUrl, 1);
  const audit = async (gym: string, action: string, targetId: string, after: unknown, minute: number, id = uuidv7()) => {
    await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
      values (${id}, ${gym}, 'system', ${effect + action}, 'invoice_effect', ${targetId}, ${JSON.stringify(after)}::jsonb,
      ${at(minute).toISOString()}::timestamptz)`;
    return id;
  };
  /** A published effect as the table's migration copied it, with the recovery state its audit rows held then. */
  const copied = async (id: string, kind: string, state: { resets?: number; exhaustedAt?: number } = {}) => {
    await maintenance.sql`insert into billing_transition_effects (id, gym_id, created_at, invoice_id, kind, work, published_at,
      exhausted_at, recovery_resets) values (${id}, ${gymId}, ${at(0).toISOString()}::timestamptz, ${invoiceId}, ${kind},
      ${JSON.stringify({ kind, invoiceId })}::jsonb, ${at(1).toISOString()}::timestamptz,
      ${state.exhaustedAt === undefined ? null : at(state.exhaustedAt).toISOString()}::timestamptz, ${state.resets ?? 0})`;
    for (let reset = 0; reset < (state.resets ?? 0); reset++) await audit(gymId, 'retried', id, { invoiceId }, 2);
    return state.exhaustedAt === undefined ? undefined : audit(gymId, 'recovery_exhausted', id, { invoiceId, kind }, state.exhaustedAt);
  };
  try {
    for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${id}, 'Gym', ${id}, 'USD')`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
      values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', 'paid', 1, '2026-11-01', 5000, 'USD')`;
    await copied(ids.reset, 'receipt', { resets: 1 });
    await copied(ids.exhausted, 'dunning', { resets: 4 });
    const closed = await copied(ids.staffRetried, 'staff_notice', { resets: 5, exhaustedAt: 5 });
    await copied(ids.dismissed, 'retry', { resets: 5, exhaustedAt: 5 });
    await copied(ids.untouched, 'reverse_credits');
    // Recorded only as audit rows after the table's migration ran: a reset, an exhaustion, a staff retry (with a reset
    // after it) and a dismissal.
    await audit(gymId, 'retried', ids.reset, { invoiceId, delayMs: 1_800_000 }, 20);
    await audit(gymId, 'retried', ids.exhausted, { invoiceId }, 20);
    await audit(gymId, 'recovery_exhausted', ids.exhausted, { invoiceId, kind: 'dunning', resets: 5 }, 30);
    await audit(gymId, 'staff_retried', ids.staffRetried, { invoiceId, kind: 'staff_notice', exhaustedId: closed }, 40);
    await audit(gymId, 'retried', ids.staffRetried, { invoiceId }, 41);
    await audit(gymId, 'dismissed', ids.dismissed, { invoiceId, kind: 'retry', reason: 'handled_by_hand' }, 50);
    // Another gym's audit rows naming these effects change nothing.
    await audit(otherGymId, 'dismissed', ids.untouched, { invoiceId }, 60);
    await audit(otherGymId, 'recovery_exhausted', ids.reset, { invoiceId }, 60);
  } finally { await maintenance.close(); }

  await migrateDatabase(beforeRecovery.maintenanceUrl);

  const effects = billingTransitionEffects;
  const read = () => beforeRecovery.forGym(gymId, tx => tx.select({ id: effects.id, dismissedAt: effects.dismissedAt,
    staffRetriedAt: effects.staffRetriedAt, exhaustedAt: effects.exhaustedAt, recoveryResets: effects.recoveryResets })
    .from(effects).orderBy(asc(effects.id)));
  const blank = { dismissedAt: null, staffRetriedAt: null, exhaustedAt: null, recoveryResets: 0 };
  const rows = await read();
  const byName = Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, rows.find(row => row.id === id)]));
  expect(rows).toHaveLength(5);
  expect(byName).toEqual({
    reset: { ...blank, id: ids.reset, recoveryResets: 2 },
    exhausted: { ...blank, id: ids.exhausted, exhaustedAt: at(30), recoveryResets: 5 },
    staffRetried: { ...blank, id: ids.staffRetried, staffRetriedAt: at(40), recoveryResets: 1 },
    dismissed: { ...blank, id: ids.dismissed, dismissedAt: at(50), exhaustedAt: at(5), recoveryResets: 5 },
    untouched: { ...blank, id: ids.untouched },
  });
  // Health lists the open exhaustion alone; recovery goes on with the published, unfinished effects without one.
  const unfinished = and(isNull(effects.completedAt), isNull(effects.dismissedAt));
  const select = (where: SQL | undefined) => beforeRecovery.forGym(gymId, tx => tx.select({ id: effects.id }).from(effects)
    .where(where)).then(found => found.map(row => row.id).sort());
  expect(await select(and(isNotNull(effects.exhaustedAt), unfinished))).toEqual([ids.exhausted]);
  expect(await select(and(isNotNull(effects.publishedAt), isNull(effects.exhaustedAt), unfinished)))
    .toEqual([ids.reset, ids.staffRetried, ids.untouched].sort());

  await rerunMigration(beforeRecovery.maintenanceUrl, 'billing_transition_effects_recovery_resync');
  expect(await read()).toEqual(rows);
});

it('marks a duplicate payment recorded after the column was added as not accepted, and running it again changes nothing', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7(), householdId = uuidv7(), invoiceId = uuidv7();
  const paymentIds = { settled: uuidv7(), duplicate: uuidv7(), unmarked: uuidv7(), foreignMark: uuidv7() };
  const maintenance = openConnection(atColumn.maintenanceUrl, 1);
  const audit = async (gym: string, targetId: string, after: unknown, minute: number) => {
    await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
      values (${uuidv7()}, ${gym}, 'system', 'billing.payment.recorded', 'payment', ${targetId}, ${JSON.stringify(after)}::jsonb,
      ${at(minute).toISOString()}::timestamptz)`;
  };
  try {
    for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${id}, 'Gym', ${id}, 'USD')`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
      values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', 'paid', 1, '2026-11-01', 5000, 'USD')`;
    // The app at this release writes the audit row only: every payment keeps the column's default.
    for (const [id, minute] of Object.values(paymentIds).map((id, index) => [id, index] as const))
      await maintenance.sql`insert into payments (id, gym_id, invoice_id, method, amount_cents, currency, paid_at)
        values (${id}, ${gymId}, ${invoiceId}, 'card', 5000, 'USD', ${at(minute).toISOString()}::timestamptz)`;
    const recorded = (accepted?: boolean) => ({ invoiceId, method: 'card', amountCents: 5000, currency: 'USD',
      ...(accepted === undefined ? {} : { accepted }) });
    await audit(gymId, paymentIds.settled, recorded(true), 0);
    await audit(gymId, paymentIds.duplicate, recorded(false), 1);
    await audit(gymId, paymentIds.unmarked, recorded(), 2);
    // Another gym's audit row naming this payment changes nothing.
    await audit(otherGymId, paymentIds.foreignMark, recorded(false), 3);
  } finally { await maintenance.close(); }
  const auditCount = await atColumn.forGym(gymId, tx => tx.select().from(auditEvents)).then(rows => rows.length);

  await migrateDatabase(atColumn.maintenanceUrl);

  const read = async () => {
    const accepted = new Map((await atColumn.forGym(gymId, tx => tx.select().from(payments))).map(row => [row.id, row.accepted]));
    return Object.fromEntries(Object.entries(paymentIds).map(([name, id]) => [name, accepted.get(id)]));
  };
  const expected = { settled: true, duplicate: false, unmarked: true, foreignMark: true };
  expect(await read()).toEqual(expected);
  // The audit rows stay as they were.
  expect(await atColumn.forGym(gymId, tx => tx.select().from(auditEvents)).then(rows => rows.length)).toBe(auditCount);

  await rerunMigration(atColumn.maintenanceUrl, 'payment_accepted_resync');
  expect(await read()).toEqual(expected);
});

/**
 * Runs the SQL of the migration whose tag ends with `name` a second time, on the install that already applied it. The
 * migrator only runs migrations newer than the last one applied, so a migration that isn't the newest can't be run
 * again through it, and the migrations that came after it needn't be able to run twice.
 */
async function rerunMigration(url: string, name: string) {
  const journal = JSON.parse(readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url), 'utf8')) as
    { entries: { tag: string }[] };
  const tag = journal.entries.find(entry => entry.tag.endsWith(`_${name}`))!.tag;
  const statements = readFileSync(new URL(`./migrations/${tag}.sql`, import.meta.url), 'utf8').split('--> statement-breakpoint');
  const connection = openConnection(url, 1);
  try { for (const statement of statements) await connection.sql.unsafe(statement); }
  finally { await connection.close(); }
}
