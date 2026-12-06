// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import { asc } from 'drizzle-orm';
import { households, paymentMethods, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables, no-restricted-imports -- This upgrade fixture seeds the previous release's rows in its disposable database only.
import { openConnection } from '@plaingym/db/client';
// eslint-disable-next-line database/system-tables -- The upgrade test applies the real migrations to its isolated database.
import { migrateDatabase } from '@plaingym/db/migrate';
import { useUpgradeTestDatabase } from '@plaingym/db/testing/database-upgrade';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { TestClock } from '../../core/clock.js';
import { authConfig } from '../../infra/auth/config.js';
import { StripeFixtures } from '../../infra/payments/stripe-fixtures.js';
import { stripeProvisioner } from '../../infra/payments/setup.js';
import { createIntegrationsService } from './integrations.js';
import { stripeReference } from './integrations.query.js';

const database = useUpgradeTestDatabase('0060_stripe_state', { applySecurity: true });
const clock = new TestClock('2026-11-02T12:00:00Z'), key = Buffer.alloc(32, 7);
const env = { AUTH_SECRET: 'integration-upgrade-secret-with-32-characters', TENANCY: 'single', AUTH_PASSWORD_LOGIN: 'auto' };
/** A live key's account: Stripe marks its objects `livemode`. */
class LiveFixtures extends StripeFixtures {
  override async request(input: Parameters<StripeFixtures['request']>[0]) {
    const result = await super.request(input), stored = typeof result.id === 'string' ? this.objects.get(result.id) : undefined;
    if (stored) stored.livemode = true;
    return 'livemode' in result ? { ...result, livemode: true } : result;
  }
}
const accounts = new Map<string, StripeFixtures>();
const account = (apiKey: string) => {
  if (!accounts.has(apiKey)) accounts.set(apiKey, new (apiKey.startsWith('rk_live_') ? LiveFixtures : StripeFixtures)('provisioning', undefined,
    (accounts.size + 1) * 1000));
  return accounts.get(apiKey)!;
};
const service = createIntegrationsService({ key, env, config: authConfig(env, false), origin: async () => 'https://gym.invalid',
  hasPassword: async () => false, clock, scope: database.forGym, sendTest: vi.fn(async () => { assertNoTransaction('send'); }),
  requestSnapshot: vi.fn(async () => { assertNoTransaction('snapshot'); }), checkDestination: vi.fn(async () => { assertNoTransaction('check'); }),
  provisioner: (apiKey) => stripeProvisioner(account(apiKey), apiKey.startsWith('rk_live_') ? 'live' : 'test'), transport: (apiKey) => account(apiKey) });

it('counts and clears the customers and cards the test key made before the upgrade, and keeps the imported ones', async () => {
  const gymId = uuidv7(), userId = uuidv7();
  const created = uuidv7(), matched = uuidv7(), writtenBack = uuidv7(), adopted = uuidv7(), imported = uuidv7();
  const saved = uuidv7(), clearedImport = uuidv7(), keptImport = uuidv7();
  // The customers the app made or matched with the test key exist in its account, so the key reads them.
  const test = account('rk_test_upgrade');
  const customer = async () => String((await test.request({ method: 'POST', path: '/v1/customers', params: { email: 'payer@example.test' } })).id);
  const ids = { created: await customer(), matched: await customer(), writtenBack: await customer() };
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    await maintenance.sql`insert into gyms (id, name, slug) values (${gymId}, 'Upgraded Gym', ${gymId})`;
    await maintenance.sql`insert into auth_user (id, name, email) values (${userId}, 'Owner', ${userId + '@example.test'})`;
    await maintenance.sql`insert into staff_roles (id, gym_id, user_id, role) values (${uuidv7()}, ${gymId}, ${userId}, 'owner')`;
    for (const [id, customerId] of [[created, ids.created], [matched, ids.matched], [writtenBack, ids.writtenBack],
      [adopted, 'cus_UpgradeAdopted'], [imported, 'cus_UpgradeImported']] as const)
      await maintenance.sql`insert into households (id, gym_id, name, stripe_customer_id) values (${id}, ${gymId}, 'Family', ${customerId})`;
    for (const [id, householdId] of [[saved, imported], [clearedImport, created], [keptImport, imported]] as const)
      await maintenance.sql`insert into payment_methods (id, gym_id, household_id, processor_id) values (${id}, ${gymId}, ${householdId}, ${'pm_' + id.slice(-12)})`;
    const audit = (action: string, targetType: string, targetId: string, after: unknown) => maintenance.sql`insert into audit_events
      (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
      values (${uuidv7()}, ${gymId}, 'system', ${action}, ${targetType}, ${targetId}, ${JSON.stringify(after)}::jsonb, '2026-10-01T12:00:00Z')`;
    await audit('billing.customer.linked', 'household', created, { customerId: ids.created });
    await audit('link_campaign.customer_matched', 'household', matched, { matched: true, customerId: ids.matched, tagged: true });
    await audit('billing.customer.linked', 'household', writtenBack, { customerId: ids.writtenBack });
    await audit('billing.customer.unlinked', 'household', writtenBack, { customerId: null, reason: 'stripe_test_cleared' });
    await audit('billing.customer.adopted', 'household', adopted, { customerId: 'cus_UpgradeAdopted', source: 'checkout' });
    for (const id of [clearedImport, keptImport]) await audit('payment_method.created', 'payment_method', id, { importId: uuidv7() });
  } finally { await maintenance.close(); }
  await migrateDatabase(database.maintenanceUrl);

  const context = { gymId, actor: { kind: 'user', userId } } as const;
  let integrations = await service.saveStripe(context, { revision: 1, restrictedKey: 'rk_test_upgrade', clearTestData: false });
  expect(integrations.payments.testData).toEqual({ customers: 3, cards: 2, checkouts: 0, payments: 0, importedCustomers: 2, importedCards: 1, disputes: 0 });
  expect((await database.forGym(gymId, tx => stripeReference(tx, gymId)))?.own).toBe(true);

  integrations = await service.saveStripe(context, { revision: integrations.revision, restrictedKey: 'rk_live_upgrade', clearTestData: true });
  expect(integrations.payments).toMatchObject({ mode: 'live', testData: null });
  const after = await database.forGym(gymId, async tx => ({
    households: await tx.select({ id: households.id, customerId: households.stripeCustomerId }).from(households).orderBy(asc(households.id)),
    cards: await tx.select({ id: paymentMethods.id, revoked: paymentMethods.revokedAt }).from(paymentMethods).orderBy(asc(paymentMethods.id)) }));
  expect(Object.fromEntries(after.households.map(row => [row.id, row.customerId]))).toEqual({ [created]: null, [matched]: null,
    [writtenBack]: null, [adopted]: 'cus_UpgradeAdopted', [imported]: 'cus_UpgradeImported' });
  expect(Object.fromEntries(after.cards.map(row => [row.id, row.revoked !== null]))).toEqual({ [saved]: true, [clearedImport]: true, [keptImport]: false });
  expect(await database.forGym(gymId, tx => stripeReference(tx, gymId))).toEqual({ paths: ['/v1/customers/cus_UpgradeImported',
    '/v1/customers/cus_UpgradeAdopted', `/v1/payment_methods/pm_${keptImport.slice(-12)}`], customersOnly: false, own: false });
});
