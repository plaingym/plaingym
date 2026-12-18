// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { invoicePaymentIntents, members } from './schema/index.js';
import { assertCatalog } from './security/catalog.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0088_website_designs', { applySecurity: true });

it('gives members their created time as the household join, leaves old debits without a code, and keeps when each debit began', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  const gymId = uuidv7(), otherGymId = uuidv7(), householdId = uuidv7(), otherHouseholdId = uuidv7(), invoiceId = uuidv7();
  const old = uuidv7(), erased = uuidv7(), foreign = uuidv7(), live = uuidv7(), backfilled = uuidv7(), late = uuidv7();
  const began = new Date('2026-12-01T10:00:00Z'), added = new Date('2026-12-05T10:00:00Z');
  try {
    for (const [gym, home] of [[gymId, householdId], [otherGymId, otherHouseholdId]] as const) {
      await maintenance.sql`insert into gyms (id, name, slug, currency) values (${gym}, 'Upgrade', ${gym}, 'USD')`;
      await maintenance.sql`insert into households (id, gym_id, name) values (${home}, ${gym}, 'Family')`;
    }
    for (const [id, gym, home, createdAt, erasedAt] of [[old, gymId, householdId, '2025-03-01T09:00:00Z', null],
      [erased, gymId, householdId, '2025-04-01T09:00:00Z', '2026-12-02T10:00:00Z'],
      [foreign, otherGymId, otherHouseholdId, '2025-05-01T09:00:00Z', null]] as const)
      await maintenance.sql`insert into members (id, gym_id, household_id, first_name, last_name, created_at, anonymized_at)
        values (${id}, ${gym}, ${home}, 'Test', 'Member', ${createdAt}::timestamptz, ${erasedAt}::timestamptz)`;
    await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency)
      values (${invoiceId}, ${gymId}, ${householdId}, 'one_off', 'processing', 1, '2026-12-01', 5000, 'USD')`;
    // One debit whose transaction waited for the invoice's lock, one filled in days later from history, and a late one.
    for (const [id, kind, sequence, createdAt] of [[live, 'processing', 1, new Date(began.getTime() - 5_000)], [backfilled, 'processing', 2, added],
      [late, 'late', null, added]] as const)
      await maintenance.sql`insert into invoice_payment_intents (id, gym_id, invoice_id, payment_intent_id, kind, sequence, recorded_at, created_at)
        values (${id}, ${gymId}, ${invoiceId}, ${'pi_' + id}, ${kind}, ${sequence}, ${began.toISOString()}::timestamptz, ${createdAt.toISOString()}::timestamptz)`;

    await migrateDatabase(database.maintenanceUrl);

    const joined = async (gym: string) => new Map((await database.forGym(gym, tx => tx.select().from(members))).map(row => [row.id, row.householdJoinedAt]));
    expect(await joined(gymId)).toEqual(new Map([[old, new Date('2025-03-01T09:00:00Z')], [erased, new Date('2025-04-01T09:00:00Z')]]));
    expect(await joined(otherGymId)).toEqual(new Map([[foreign, new Date('2025-05-01T09:00:00Z')]]));
    const intents = new Map((await database.forGym(gymId, tx => tx.select().from(invoicePaymentIntents))).map(row => [row.id, row]));
    expect([...intents.values()].every(row => row.failureCode === null && !row.staffReleased && row.recordedAt.getTime() === began.getTime())).toBe(true);
    expect([live, backfilled, late].map(id => intents.get(id)!.createdAt)).toEqual([began, began, added]);
    await assertCatalog(maintenance.sql);

    // The previous release names none of the new columns: its rows get their defaults, and the checks accept every kind.
    const before = new Date(Date.now() - 60_000), rolledBack = uuidv7();
    await maintenance.sql`insert into members (id, gym_id, household_id, first_name, last_name, created_at)
      values (${rolledBack}, ${gymId}, ${householdId}, 'Rolled', 'Back', '2025-06-01T09:00:00Z')`;
    for (const [kind, sequence, reason] of [['processing', 3, null], ['late', null, null], ['review', null, 'pending']] as const)
      await maintenance.sql`insert into invoice_payment_intents (id, gym_id, invoice_id, payment_intent_id, kind, sequence, review_reason, recorded_at)
        values (${uuidv7()}, ${gymId}, ${invoiceId}, 'pi_rolled_back', ${kind}, ${sequence}, ${reason}, ${began.toISOString()}::timestamptz)`;
    expect((await joined(gymId)).get(rolledBack)!.getTime()).toBeGreaterThan(before.getTime());
    expect(await database.forGym(gymId, tx => tx.select({ code: invoicePaymentIntents.failureCode, released: invoicePaymentIntents.staffReleased })
      .from(invoicePaymentIntents).where(eq(invoicePaymentIntents.paymentIntentId, 'pi_rolled_back')))).toEqual(Array(3).fill({ code: null, released: false }));
  } finally { await maintenance.close(); }
});
