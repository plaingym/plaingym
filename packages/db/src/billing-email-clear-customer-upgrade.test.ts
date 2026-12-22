// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { erasureBillingEmailClears } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const db = useUpgradeTestDatabase('0093_stop_declaring_open_mat_columns', { applySecurity: true });

it('adds a nullable Stripe customer to billing email clears and leaves earlier ones without', async () => {
  const maintenance = openConnection(db.maintenanceUrl, 1);
  const gymId = uuidv7(), householdId = uuidv7(), id = uuidv7(), erasureId = uuidv7();
  try {
    await maintenance.sql`insert into gyms (id, name, slug) values (${gymId}, 'Upgrade', ${gymId})`;
    await maintenance.sql`insert into households (id, gym_id, name, stripe_customer_id) values (${householdId}, ${gymId}, 'Family', 'cus_today')`;
    await maintenance.sql`insert into erasure_billing_email_clears (id, gym_id, erasure_id, household_id, abandoned_at, resets)
      values (${id}, ${gymId}, ${erasureId}, ${householdId}, '2026-10-01T12:00:00Z', 4)`;

    await migrateDatabase(db.maintenanceUrl);

    expect(await db.forGym(gymId, tx => tx.select().from(erasureBillingEmailClears))).toMatchObject([{ id, erasureId, householdId,
      abandonedAt: new Date('2026-10-01T12:00:00Z'), resets: 4, stripeCustomerId: null }]);
    const write = (stripeCustomerId: string) => db.forGym(gymId, tx => tx.update(erasureBillingEmailClears).set({ stripeCustomerId })
      .where(eq(erasureBillingEmailClears.id, id)).returning({ customer: erasureBillingEmailClears.stripeCustomerId }));
    expect(await write('cus_today')).toEqual([{ customer: 'cus_today' }]);
    await expect(write('../cus_x')).rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'erasure_billing_email_clears_customer_check' } });
  } finally { await maintenance.close(); }
});
