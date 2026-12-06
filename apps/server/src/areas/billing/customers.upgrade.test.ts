// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { auditEvents, households, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables, no-restricted-imports -- This upgrade fixture seeds the previous release's rows in its disposable database only.
import { openConnection } from '@plaingym/db/client';
// eslint-disable-next-line database/system-tables -- The upgrade test applies the real migrations to its isolated database.
import { migrateDatabase } from '@plaingym/db/migrate';
import { useUpgradeTestDatabase } from '@plaingym/db/testing/database-upgrade';
import { TestClock } from '../../core/clock.js';
import { FakePayments } from '../../infra/payments/index.js';
import { campaignCreationLease, campaignCustomerHolds, matchCampaignCustomer } from '../links/campaigns.customers.js';
import { createCustomersService, currentReservation, customerRequestHash } from './customers.js';

const database = useUpgradeTestDatabase('0065_stripe_customer_links', { applySecurity: true });
const clock = new TestClock('2026-11-02T12:00:00Z');
const minutes = (count: number) => new Date(clock.now().getTime() - count * 60 * 1000);

it('creates and matches customers from reservations, leases and holds recorded before the upgrade as it did then', async () => {
  const gymId = uuidv7();
  const kinds = ['active', 'expired', 'released', 'changed', 'held', 'ambiguous', 'unlinked'] as const;
  const homes = Object.fromEntries(kinds.map(kind => [kind, { id: uuidv7(), name: 'Family ' + kind, email: `${kind}@example.test` }])) as
    Record<typeof kinds[number], { id: string; name: string; email: string }>;
  const provider = new FakePayments(gymId, clock), paymentsFor = vi.fn(async () => provider);
  const request = (home: { id: string; name: string; email: string }, unlinked: string | null) => ({ email: home.email, name: home.name,
    householdId: home.id, idempotencyKey: `household:${home.id}:customer` + (unlinked ? ':after:' + unlinked : '') });
  const ids: Record<string, string> = Object.create(null) as Record<string, string>;
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    await maintenance.sql`insert into gyms (id, name, slug) values (${gymId}, 'Upgraded Gym', ${gymId})`;
    for (const home of Object.values(homes))
      await maintenance.sql`insert into households (id, gym_id, name, email) values (${home.id}, ${gymId}, ${home.name}, ${home.email})`;
    const audit = async (name: string, action: string, home: { id: string }, after: unknown, at: Date) => {
      ids[name] = uuidv7();
      await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at, created_at)
        values (${ids[name]}, ${gymId}, 'system', ${action}, 'household', ${home.id}, ${JSON.stringify(after)}::jsonb,
          ${at.toISOString()}, ${at.toISOString()})`;
      return ids[name];
    };
    const reserve = (name: string, home: typeof homes.active, at: Date, unlinked: string | null = null, hash?: string) =>
      audit(name, 'billing.customer.creation_reserved', home, { requestHash: hash ?? customerRequestHash(home, unlinked),
        ...(unlinked ? { unlinked } : {}) }, at);
    // Reserved five minutes ago: its lease holds off matching, and Stripe made the customer though its reply was lost.
    await reserve('active', homes.active, minutes(5));
    // Reserved an hour ago, with no release: matching looks for the customer it may have made.
    await reserve('expired', homes.expired, minutes(60));
    // Retried after its reservation, and that retry released.
    const released = await reserve('released', homes.released, minutes(180));
    const retry = await audit('retry', 'billing.customer.creation_retried', homes.released, { reservation: released }, minutes(120));
    await audit('release', 'billing.customer.creation_released', homes.released, { reservation: released, attempt: retry }, minutes(60));
    // Reserved for details the household no longer has; one of them already holds matching with its audit.
    await reserve('changed', homes.changed, minutes(60), null, 'stale');
    const held = await reserve('held', homes.held, minutes(60), null, 'stale');
    await audit('heldAudit', 'link_campaign.customer_match_held', homes.held, { reservation: held }, minutes(30));
    // Two customers named the household after its lease ran out.
    const ambiguous = await reserve('ambiguous', homes.ambiguous, minutes(60));
    await audit('ambiguousAudit', 'link_campaign.customer_match_ambiguous', homes.ambiguous, { reservation: ambiguous }, minutes(30));
    // A switch unlinked the household after its first reservation and an ambiguous match, and a new creation reserved since.
    await reserve('oldReservation', homes.unlinked, minutes(3 * 24 * 60));
    await audit('oldAmbiguous', 'link_campaign.customer_match_ambiguous', homes.unlinked, { reservation: null }, minutes(2 * 24 * 60 + 60));
    const unlink = await audit('unlink', 'billing.customer.unlinked', homes.unlinked, { customerId: null, reason: 'stripe_test_cleared' },
      minutes(2 * 24 * 60));
    await reserve('unlinked', homes.unlinked, minutes(10), unlink);
  } finally { await maintenance.close(); }
  // The calls whose replies were lost, each with its reservation's own key.
  const lost = { active: (await provider.createCustomer(request(homes.active, null))).id,
    unlinked: (await provider.createCustomer(request(homes.unlinked, ids.unlink!))).id };
  provider.seedCustomer({ id: 'cus_released', email: homes.released.email, householdId: homes.released.id });
  for (const id of ['cus_first', 'cus_second']) provider.seedCustomer({ id, email: homes.ambiguous.email, householdId: homes.ambiguous.id });
  await migrateDatabase(database.maintenanceUrl);

  const state = () => database.forGym(gymId, async tx => {
    const rows = await tx.select().from(households);
    const leases = Object.fromEntries(await Promise.all(rows.map(async home => [home.id, await campaignCreationLease(tx, home, clock.now())])));
    const reservations = Object.fromEntries(await Promise.all(rows.map(async home => {
      const { reservation, unlinked } = await currentReservation(tx, home.id);
      return [home.id, { reservation: reservation?.id ?? null, unlinked }];
    })));
    return { leases, reservations, held: [...await campaignCustomerHolds(tx, rows.map(home => home.id), clock.now())].sort() };
  });
  const before = await state();
  expect(before.reservations).toEqual(Object.fromEntries(kinds.map(kind => [homes[kind].id,
    { reservation: ids[kind], unlinked: kind === 'unlinked' ? ids.unlink : null }])));
  expect(before.leases).toEqual({
    [homes.active.id]: { state: 'active', reservation: ids.active, attempt: ids.active, matchesRequest: true },
    [homes.expired.id]: { state: 'expired', reservation: ids.expired, attempt: ids.expired, matchesRequest: true },
    [homes.released.id]: { state: 'released', reservation: ids.released, attempt: ids.retry, matchesRequest: true },
    [homes.changed.id]: { state: 'expired', reservation: ids.changed, attempt: ids.changed, matchesRequest: false },
    [homes.held.id]: { state: 'expired', reservation: ids.held, attempt: ids.held, matchesRequest: false },
    [homes.ambiguous.id]: { state: 'expired', reservation: ids.ambiguous, attempt: ids.ambiguous, matchesRequest: true },
    // The ambiguous match before the unlink no longer holds.
    [homes.unlinked.id]: { state: 'active', reservation: ids.unlinked, attempt: ids.unlinked, matchesRequest: true },
  });
  expect(before.held).toEqual([homes.changed.id, homes.held.id, homes.ambiguous.id].sort());

  // Matching: the leased households wait, a changed-details hold is audited once, an ambiguous one skips the lookup, the expired
  // lease is released (no customer names the household), and the released one links the customer naming it.
  for (const kind of kinds) await matchCampaignCustomer({ scope: database.forGym, clock, paymentsFor }, gymId, homes[kind].id);
  const audits = (action: string) => database.forGym(gymId, tx => tx.select({ targetId: auditEvents.targetId, after: auditEvents.after })
    .from(auditEvents).where(and(eq(auditEvents.action, action), inArray(auditEvents.targetId, Object.values(homes).map(home => home.id)))));
  expect((await audits('link_campaign.customer_match_held')).map(row => row.targetId).sort()).toEqual([homes.changed.id, homes.held.id].sort());
  expect((await audits('link_campaign.customer_match_ambiguous')).map(row => row.targetId).sort())
    .toEqual([homes.ambiguous.id, homes.unlinked.id].sort());
  expect((await audits('billing.customer.creation_released')).map(row => [row.targetId, row.after]).sort()).toEqual([
    [homes.released.id, { reservation: ids.released, attempt: ids.retry }],
    [homes.expired.id, { reservation: ids.expired, attempt: ids.expired }]].sort());
  const customers = async () => Object.fromEntries((await database.forGym(gymId, tx => tx.select().from(households)))
    .map(home => [home.id, home.stripeCustomerId]));
  expect(await customers()).toEqual({ ...Object.fromEntries(kinds.map(kind => [homes[kind].id, null])), [homes.released.id]: 'cus_released' });
  expect((await state()).leases[homes.expired.id]).toMatchObject({ state: 'released' });

  // Creation: each reservation replays its own idempotency key, so the lost replies' customers are linked and no second one is made.
  const create = vi.spyOn(provider, 'createCustomer'), service = createCustomersService({ scope: database.forGym, clock, paymentsFor });
  expect(await service.ensureCustomer(gymId, homes.active.id)).toBe(lost.active);
  expect(await service.ensureCustomer(gymId, homes.unlinked.id)).toBe(lost.unlinked);
  expect(create.mock.calls.map(([call]) => call.idempotencyKey)).toEqual([request(homes.active, null).idempotencyKey,
    request(homes.unlinked, ids.unlink!).idempotencyKey]);
  await expect(service.ensureCustomer(gymId, homes.changed.id)).rejects.toMatchObject({ reason: 'details_changed' });
  for (const kind of ['active', 'unlinked'] as const) expect(await provider.findCustomerByEmail(homes[kind].email)).toHaveLength(1);
  expect(await customers()).toMatchObject({ [homes.active.id]: lost.active, [homes.unlinked.id]: lost.unlinked, [homes.changed.id]: null });
});
