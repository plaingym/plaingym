// SPDX-License-Identifier: AGPL-3.0-only
import { asc } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { householdStripeCustomers, paymentMethodImports } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0060_stripe_state', { applySecurity: true });

it('fills customer links, adoptions and imported cards from the audit rows of the same gym', async () => {
  const gymId = uuidv7(), otherGymId = uuidv7();
  const created = uuidv7(), matched = uuidv7(), adopted = uuidv7(), importedOnly = uuidv7(), relinked = uuidv7(), otherHome = uuidv7();
  const savedCard = uuidv7(), importedCard = uuidv7(), otherCard = uuidv7();
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    for (const id of [gymId, otherGymId]) await maintenance.sql`insert into gyms (id, name, slug) values (${id}, 'Gym', ${id})`;
    const home = (id: string, customerId: string | null, gym = gymId) => maintenance.sql`insert into households (id, gym_id, name, stripe_customer_id)
      values (${id}, ${gym}, 'Family', ${customerId})`;
    await home(created, 'cus_created'); await home(matched, 'cus_matched'); await home(adopted, 'cus_adopted');
    await home(importedOnly, 'cus_imported'); await home(relinked, 'cus_second'); await home(otherHome, 'cus_other', otherGymId);
    const card = (id: string, householdId: string, gym = gymId) => maintenance.sql`insert into payment_methods (id, gym_id, household_id, processor_id)
      values (${id}, ${gym}, ${householdId}, ${'pm_' + id})`;
    await card(savedCard, created); await card(importedCard, importedOnly); await card(otherCard, otherHome, otherGymId);
    const audit = (action: string, targetType: string, targetId: string, after: unknown, at: string, gym = gymId) => maintenance.sql`
      insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
      values (${uuidv7()}, ${gym}, 'system', ${action}, ${targetType}, ${targetId}, ${JSON.stringify(after)}::jsonb, ${at})`;
    await audit('billing.customer.linked', 'household', created, { customerId: 'cus_created' }, '2026-10-01T12:00:00Z');
    await audit('link_campaign.customer_matched', 'household', matched, { matched: true, customerId: 'cus_matched', tagged: true }, '2026-10-02T12:00:00Z');
    // An adopted customer was imported first: adoption alone is no link.
    await audit('billing.customer.adopted', 'household', adopted, { customerId: 'cus_adopted', source: 'checkout' }, '2026-10-03T12:00:00Z');
    await audit('billing.customer.adopted', 'household', adopted, { customerId: 'cus_adopted', source: 'detach' }, '2026-10-04T12:00:00Z');
    // A household linked twice to one customer keeps its first link; one later unlinked keeps the old customer's link too.
    await audit('billing.customer.linked', 'household', relinked, { customerId: 'cus_first' }, '2026-10-05T12:00:00Z');
    await audit('billing.customer.unlinked', 'household', relinked, { customerId: null, reason: 'stripe_test_cleared' }, '2026-10-06T12:00:00Z');
    await audit('billing.customer.linked', 'household', relinked, { customerId: 'cus_second' }, '2026-10-07T12:00:00Z');
    await audit('link_campaign.customer_matched', 'household', relinked, { matched: true, customerId: 'cus_second' }, '2026-10-08T12:00:00Z');
    await audit('billing.customer.adopted', 'household', relinked, { customerId: 'cus_second' }, '2026-10-09T12:00:00Z');
    // Only the import writes this audit for a card; a card saved through Stripe has none.
    await audit('payment_method.created', 'payment_method', importedCard, { importId: uuidv7() }, '2026-10-10T12:00:00Z');
    // Skipped: no customer ID, a household or card that no longer exists, another gym's audit naming this gym's rows.
    await audit('link_campaign.customer_matched', 'household', importedOnly, { matched: false }, '2026-10-11T12:00:00Z');
    await audit('billing.customer.linked', 'household', uuidv7(), { customerId: 'cus_deleted' }, '2026-10-11T12:00:00Z');
    await audit('payment_method.created', 'payment_method', uuidv7(), {}, '2026-10-11T12:00:00Z');
    await audit('billing.customer.linked', 'household', importedOnly, { customerId: 'cus_imported' }, '2026-10-11T12:00:00Z', otherGymId);
    await audit('payment_method.created', 'payment_method', savedCard, {}, '2026-10-11T12:00:00Z', otherGymId);
    // The other gym's own link and imported card are its own.
    await audit('link_campaign.customer_matched', 'household', otherHome, { customerId: 'cus_other' }, '2026-10-12T12:00:00Z', otherGymId);
    await audit('payment_method.created', 'payment_method', otherCard, {}, '2026-10-12T12:00:00Z', otherGymId);
    const before = await maintenance.sql`select id, action, target_id, after::text, occurred_at from audit_events order by id`;

    await migrateDatabase(database.maintenanceUrl);

    // Audit rows stay as history.
    expect(await maintenance.sql`select id, action, target_id, after::text, occurred_at from audit_events order by id`).toEqual(before);
    const links = (gym: string) => database.forGym(gym, tx => tx.select({ householdId: householdStripeCustomers.householdId,
      customerId: householdStripeCustomers.customerId, linkSource: householdStripeCustomers.linkSource, linkedAt: householdStripeCustomers.linkedAt,
      adoptedAt: householdStripeCustomers.adoptedAt }).from(householdStripeCustomers).orderBy(asc(householdStripeCustomers.customerId)));
    const at = (value: string) => new Date(value);
    expect(await links(gymId)).toEqual([
      { householdId: adopted, customerId: 'cus_adopted', linkSource: null, linkedAt: null, adoptedAt: at('2026-10-03T12:00:00Z') },
      { householdId: created, customerId: 'cus_created', linkSource: 'created', linkedAt: at('2026-10-01T12:00:00Z'), adoptedAt: null },
      { householdId: relinked, customerId: 'cus_first', linkSource: 'created', linkedAt: at('2026-10-05T12:00:00Z'), adoptedAt: null },
      { householdId: matched, customerId: 'cus_matched', linkSource: 'matched', linkedAt: at('2026-10-02T12:00:00Z'), adoptedAt: null },
      { householdId: relinked, customerId: 'cus_second', linkSource: 'created', linkedAt: at('2026-10-07T12:00:00Z'), adoptedAt: at('2026-10-09T12:00:00Z') },
    ]);
    expect(await links(otherGymId)).toEqual([
      { householdId: otherHome, customerId: 'cus_other', linkSource: 'matched', linkedAt: at('2026-10-12T12:00:00Z'), adoptedAt: null }]);
    const imports = (gym: string) => database.forGym(gym, tx => tx.select({ paymentMethodId: paymentMethodImports.paymentMethodId,
      importedAt: paymentMethodImports.importedAt }).from(paymentMethodImports));
    expect(await imports(gymId)).toEqual([{ paymentMethodId: importedCard, importedAt: at('2026-10-10T12:00:00Z') }]);
    expect(await imports(otherGymId)).toEqual([{ paymentMethodId: otherCard, importedAt: at('2026-10-12T12:00:00Z') }]);
    // Each row keeps the same gym as the rows it names.
    await expect(maintenance.sql`insert into household_stripe_customers (id, gym_id, household_id, customer_id)
      values (${uuidv7()}, ${otherGymId}, ${created}, 'cus_cross')`).rejects.toMatchObject({ code: '23503' });
  } finally { await maintenance.close(); }
});
