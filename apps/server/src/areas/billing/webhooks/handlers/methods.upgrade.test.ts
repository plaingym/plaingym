// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditEvents, invoices, paymentMethods, unsavedPaymentMethods, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables, no-restricted-imports -- This upgrade fixture seeds historical SQL in its disposable database only.
import { openConnection } from '@plaingym/db/client';
// eslint-disable-next-line database/system-tables -- Exercise the production migration runner against the historical fixture.
import { migrateDatabase } from '@plaingym/db/migrate';
import { useUpgradeTestDatabase } from '@plaingym/db/testing/database-upgrade';
import { TestClock } from '../../../../core/clock.js';
import type { BankPaymentMethod, Payments } from '../../../../infra/payments/index.js';
import { revokeBankMethod } from '../../transitions/bank.js';
import { createCardHandlers } from './methods.js';

// An unsaved bank method's revocation, skip and completed collection, recorded by an earlier release as audit rows
// only, still decide what the card handlers do after the upgrade copies them into the household's records.
const db = useUpgradeTestDatabase('0069_payment_accepted_resync', { applySecurity: true });
const gymId = uuidv7(), householdId = uuidv7(), invoiceId = uuidv7(), customerId = 'cus_upgrade';
const clock = new TestClock('2026-11-20T12:00:00Z');
const bank = (id: string): BankPaymentMethod => ({ id, type: 'us_bank_account', customerId, last4: '6789', bankName: 'Upgrade Bank',
  createdAt: new Date('2026-11-01T00:00:00Z') });
const found = (method: BankPaymentMethod) => ({
  async readPaymentObject() { return { status: 'found', value: { kind: 'payment_method', object: method } }; },
}) as unknown as Payments;
const incomplete = {
  async readPaymentObject(reference: { kind: 'payment_method'; id: string }) {
    return { status: 'unknown', reference: { ...reference }, incompleteBankMethod: { customerId } };
  },
} as unknown as Payments;
const handlers = createCardHandlers({ scope: db.forGym, clock });
const saved = (processorId: string) => db.forGym(gymId, tx => tx.select().from(paymentMethods).where(eq(paymentMethods.processorId, processorId)));
const audits = (action: string) => db.forGym(gymId, tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, householdId))));

beforeAll(async () => {
  const maintenance = openConnection(db.maintenanceUrl, 1);
  try {
    await maintenance.sql`insert into gyms (id, name, slug, currency, billing_enabled) values (${gymId}, 'Gym', ${gymId}, 'USD', true)`;
    await maintenance.sql`insert into households (id, gym_id, name, stripe_customer_id) values (${householdId}, ${gymId}, 'Family', ${customerId})`;
    await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, due_on, amount_cents, currency)
      values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', '2026-11-01', 1000, 'USD')`;
    const audit = async (action: string, after: object) => maintenance.sql`insert into audit_events
      (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
      values (${uuidv7()}, ${gymId}, 'system', ${action}, 'household', ${householdId}, ${JSON.stringify(after)}::jsonb,
        '2026-11-10T12:00:00Z'::timestamptz)`;
    await audit('billing.payment_method.unsaved_revoked', { invoiceId, paymentMethodId: 'pm_revoked' });
    await audit('billing.payment_method.incomplete_bank_skipped', { paymentMethodId: 'pm_skipped', mandateId: 'mandate_up', setupId: 'seti_up' });
    await audit('billing.payment_method.incomplete_bank_skipped', { paymentMethodId: 'pm_done', setupId: 'seti_done' });
    await audit('billing.payment_method.deferred_collection_completed', { paymentMethodId: 'pm_done', setupId: 'seti_done' });
  } finally { await maintenance.close(); }
  await migrateDatabase(db.maintenanceUrl);
});

it('never saves a bank method revoked before the upgrade, from an update or a collection, nor revokes it twice', async () => {
  expect(await handlers.update(gymId, bank('pm_revoked'))).toBeUndefined();
  await handlers.collect(gymId, found(bank('pm_revoked')), customerId, 'pm_revoked', 'mandate_late');
  expect(await saved('pm_revoked')).toEqual([]);
  await db.forGym(gymId, async tx => {
    const [invoice] = await tx.select().from(invoices).where(eq(invoices.id, invoiceId));
    await revokeBankMethod(tx, { gymId, actor: { kind: 'system' } }, clock, invoice!, 'pm_revoked');
  });
  expect(await audits('billing.payment_method.unsaved_revoked')).toHaveLength(1);
  expect(await db.forGym(gymId, tx => tx.select().from(unsavedPaymentMethods)
    .where(eq(unsavedPaymentMethods.processorId, 'pm_revoked')))).toMatchObject([
    { householdId, revokedAt: new Date('2026-11-10T12:00:00Z'), revokedInvoiceId: invoiceId }]);
});

it('finishes a collection skipped before the upgrade with its mandate, and completes it once', async () => {
  // A second skip keeps the first one's mandate, setup and time.
  await handlers.collect(gymId, incomplete, customerId, 'pm_skipped', 'mandate_other', 'seti_other');
  expect(await audits('billing.payment_method.incomplete_bank_skipped')).toHaveLength(2);
  expect(await handlers.update(gymId, bank('pm_skipped'))).toEqual({ setupId: 'seti_up' });
  expect(await saved('pm_skipped')).toMatchObject([{ householdId, mandateId: 'mandate_up', isDefault: true }]);
  expect(await handlers.markCollectionCompleted(gymId, customerId, 'pm_skipped', 'seti_up')).toBe(true);
  expect(await handlers.markCollectionCompleted(gymId, customerId, 'pm_skipped', 'seti_up')).toBe(false);
  expect(await handlers.update(gymId, bank('pm_skipped'))).toBeUndefined();
});

it('keeps a collection completed before the upgrade completed', async () => {
  expect(await handlers.update(gymId, bank('pm_done'))).toBeUndefined();
  expect(await saved('pm_done')).toHaveLength(1);
  expect(await handlers.markCollectionCompleted(gymId, customerId, 'pm_done', 'seti_done', 'abandoned')).toBe(false);
  expect((await audits('billing.payment_method.deferred_collection_completed'))
    .filter(row => (row.after as { paymentMethodId: string }).paymentMethodId === 'pm_done')).toHaveLength(1);
});
