// SPDX-License-Identifier: AGPL-3.0-only
import { asc } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { invoicePaymentIntents, invoices } from './schema/index.js';
import { assertCatalog } from './security/catalog.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0089_held_debit_state', { applySecurity: true });

it('keeps stored payment intents and stuck invoices as they are, and accepts what the previous release still writes', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  const gymId = uuidv7(), householdId = uuidv7(), invoiceId = uuidv7(), recordedAt = '2026-12-01T10:00:00Z';
  const kinds = [['processing', 1, null], ['late', null, null], ['review', null, 'customer_mismatch'], ['review', null, 'pending'],
    ['review', null, 'attempt_resolved']] as const;
  const insert = async (paymentIntentId: string) => {
    for (const [kind, sequence, reason] of kinds)
      await maintenance.sql`insert into invoice_payment_intents (id, gym_id, invoice_id, payment_intent_id, kind, sequence, review_reason, recorded_at)
        values (${uuidv7()}, ${gymId}, ${invoiceId}, ${paymentIntentId}, ${kind}, ${sequence}, ${reason}, ${recordedAt}::timestamptz)`;
  };
  const stored = () => database.forGym(gymId, tx => tx.select().from(invoicePaymentIntents).orderBy(asc(invoicePaymentIntents.id)));
  try {
    await maintenance.sql`insert into gyms (id, name, slug, currency) values (${gymId}, 'Upgrade', ${gymId}, 'USD')`;
    await maintenance.sql`insert into households (id, gym_id, name) values (${householdId}, ${gymId}, 'Family')`;
    // A completed Checkout the previous release couldn't record: the invoice still stores its session.
    await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency, checkout_session_id, checkout_expires_at)
      values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', 'open', 1, '2026-12-01', 5000, 'USD', 'cs_stuck', ${recordedAt}::timestamptz)`;
    await insert('pi_before');

    await migrateDatabase(database.maintenanceUrl);
    await assertCatalog(maintenance.sql);
    // The previous release, running again after a rollback, names none of the new columns.
    await insert('pi_rolled_back');

    const rows = await stored();
    expect(rows.map(row => [row.paymentIntentId, row.kind, row.sequence, row.reviewReason]))
      .toEqual(['pi_before', 'pi_rolled_back'].flatMap(id => kinds.map(kind => [id, ...kind])));
    for (const row of rows) expect(row).toMatchObject({ checkoutSessionId: null, mismatch: null, reportedAmountCents: null, reportedCurrency: null,
      refundReportedAt: null, disputeId: null, disputeStatus: null, resolvedAt: null });
    expect(await database.forGym(gymId, tx => tx.select({ status: invoices.status, sessionId: invoices.checkoutSessionId }).from(invoices)))
      .toEqual([{ status: 'open', sessionId: 'cs_stuck' }]);

    await database.forGym(gymId, tx => tx.insert(invoicePaymentIntents).values({ id: uuidv7(), gymId, invoiceId, paymentIntentId: 'pi_before', kind: 'review',
      reviewReason: 'checkout_refused', recordedAt: new Date(recordedAt), checkoutSessionId: 'cs_stuck', mismatch: 'currency',
      reportedAmountCents: 4600, reportedCurrency: 'EUR' }));
    expect((await stored()).at(-1)).toMatchObject({ reviewReason: 'checkout_refused', reportedAmountCents: 4600, reportedCurrency: 'EUR' });
  } finally { await maintenance.close(); }
});
