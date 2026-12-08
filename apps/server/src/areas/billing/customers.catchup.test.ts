// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Ages the test gym's catch-up marks with the database's own clock.
import { sql } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, households, householdStripeCustomers, paymentMethodImports, paymentMethods, stripeCustomerCreations,
  uuidv7, writeAudit } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- One test checks that a refused switch leaves the gym row as it was.
import { gyms } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createAuditCatchup } from '../../core/audit-catchup.js';
import { TestClock } from '../../core/clock.js';
import { authConfig } from '../../infra/auth/config.js';
import { FakePayments } from '../../infra/payments/index.js';
import { stripeProvisioner } from '../../infra/payments/setup.js';
import { StripeFixtures } from '../../infra/payments/stripe-fixtures.js';
import { auditCatchupSteps } from '../health/audit-catchup.steps.js';
import { oldMarks, withFailingStep } from '../health/audit-catchup.test-helper.js';
import { gymMarkersCatchup } from '../health/markers.catchup.js';
import { ambiguousMatchAction, campaignCreationLease, campaignCustomerHolds, matchCampaignCustomer, matchHeldAction } from '../links/campaigns.customers.js';
import { createIntegrationsService } from '../settings/integrations.js';
import { customerAdoptedAction, recordCustomerAdoption } from './customer-adoption.js';
import { stripeCustomerCreationsCatchup, stripeCustomerLinksCatchup } from './customers.catchup.js';
import { createCustomersService, creationReleasedAction, creationRetriedAction, customerRequestHash, customerUnlinkedAction, recordCustomerUnlinks,
  reservationAction } from './customers.js';

const database = useTestDatabase(), factory = createFactories(database);
const start = '2026-11-02T12:00:00Z', clock = new TestClock(start);
const minutes = (count: number) => new Date(Date.parse(start) + count * 60 * 1000);
let gymId: string, provider: FakePayments;
const paymentsFor = async () => provider;
const customers = createCustomersService({ scope: database.forGym, clock, paymentsFor });
beforeEach(async () => {
  clock.set(start);
  gymId = uuidv7();
  await factory('gyms', gymId);
  provider = new FakePayments(gymId, clock);
});

/** Runs both steps for the gym, with any marks aged so the run isn't skipped. */
async function catchUp(gym = gymId, pageSize?: number) {
  await database.forGym(gym, tx => tx.update(auditCatchupMarks).set({ readCreatedAt: sql`now() - interval '5 minutes'` }));
  await createAuditCatchup({ steps: () => [stripeCustomerLinksCatchup, stripeCustomerCreationsCatchup], scope: database.forGym,
    ...(pageSize ? { pageSize } : {}) }).run(gym);
}
/** What the earlier release wrote: the audit row alone. */
async function audited(action: string, targetId: string, after: unknown = null, at = clock.now(),
  extra: Partial<typeof auditEvents.$inferInsert> = {}, gym = gymId) {
  return (await database.forGym(gym, tx => writeAudit(tx, { gymId: gym, actorKind: 'system', action,
    targetType: action === 'payment_method.created' ? 'payment_method' : 'household', targetId, after, occurredAt: at, ...extra }))).id;
}
const state = (gym = gymId) => database.forGym(gym, async tx => ({
  links: await tx.select().from(householdStripeCustomers).orderBy(asc(householdStripeCustomers.id)),
  imports: await tx.select().from(paymentMethodImports).orderBy(asc(paymentMethodImports.id)),
  creations: await tx.select().from(stripeCustomerCreations).orderBy(asc(stripeCustomerCreations.id)) }));
const creation = async (householdId: string) => (await state()).creations.find(row => row.householdId === householdId);
const home = (name: string) => factory('households', gymId, { name, email: name.toLowerCase() + '@example.test', stripeCustomerId: null });
const lease = (household: typeof households.$inferSelect) => database.forGym(gymId, tx => campaignCreationLease(tx, household, clock.now()));
const match = (householdId: string) => matchCampaignCustomer({ scope: database.forGym, clock, paymentsFor }, gymId, householdId);

/** A live key's account: Stripe marks its objects `livemode`. */
class LiveFixtures extends StripeFixtures {
  override async request(input: Parameters<StripeFixtures['request']>[0]) {
    const result = await super.request(input), stored = typeof result.id === 'string' ? this.objects.get(result.id) : undefined;
    if (stored) stored.livemode = true;
    return 'livemode' in result ? { ...result, livemode: true } : result;
  }
}
/**
 * Saves a test key, and returns a live key's first save, which the server refuses with the offer to switch, the counts
 * the owner then confirms, and the save that clears test data.
 */
async function testMode(caughtUp?: () => Promise<readonly string[]>) {
  const env = { AUTH_SECRET: 'customer-catchup-secret-with-32-characters', TENANCY: 'single', AUTH_PASSWORD_LOGIN: 'auto' };
  const test = new StripeFixtures('provisioning', undefined, 1000), live = new LiveFixtures('provisioning', undefined, 2000);
  const transport = (key: string) => key.startsWith('rk_live_') ? live : test;
  // Each save has its own service and scope, like a request to another app process.
  const open = () => createIntegrationsService({ key: Buffer.alloc(32, 7), env, config: authConfig(env, false), origin: async () => 'https://gym.invalid',
    hasPassword: async () => false, clock, requestSnapshot: async () => undefined, checkDestination: async () => undefined,
    scope: (id, fn) => database.forGym(id, fn), sendTest: async () => undefined, transport, ...(caughtUp ? { caughtUp } : {}),
    provisioner: key => stripeProvisioner(transport(key), key.startsWith('rk_live_') ? 'live' : 'test') });
  const actor = { kind: 'user' as const, userId: (await factory('authUser', gymId)).id };
  const save = async (restrictedKey: string, clearTestData = false) => {
    const service = open();
    return service.saveStripe({ gymId, actor }, { revision: (await service.get(gymId, actor.userId)).revision, restrictedKey, clearTestData });
  };
  await save('rk_test_catchup');
  return { firstLiveKey: () => save('rk_live_catchup'), counts: async () => (await open().get(gymId, actor.userId)).payments.testData,
    switchToLive: () => save('rk_live_catchup', true), liveRequests: vi.spyOn(live, 'request') };
}
const stillFinishing = { code: 'unavailable', details: { restrictedKey: ['catchup_failed'] } };

describe('customer links and imported cards', () => {
  it('keeps a card the earlier release imported, and clears a test customer it linked, at a switch to live', async () => {
    const { switchToLive } = await testMode();
    const imported = await factory('households', gymId, { stripeCustomerId: 'cus_ImportedLive' });
    const kept = await factory('paymentMethods', gymId, { householdId: imported.id, processorId: 'pm_ImportedLive' });
    await audited('payment_method.created', kept.id, null, minutes(1));
    // Saved through Stripe, which writes no such audit.
    const saved = await factory('paymentMethods', gymId, { householdId: imported.id, processorId: 'pm_SavedTest' });
    const created = await factory('households', gymId, { stripeCustomerId: 'cus_CreatedTest' });
    await audited('billing.customer.linked', created.id, { customerId: 'cus_CreatedTest' }, minutes(2));
    const matched = await factory('households', gymId, { stripeCustomerId: 'cus_MatchedTest' });
    await audited('link_campaign.customer_matched', matched.id, { matched: true, customerId: 'cus_MatchedTest', tagged: true }, minutes(3));

    await catchUp();
    const after = await state();
    expect(after.imports).toMatchObject([{ paymentMethodId: kept.id, importedAt: minutes(1) }]);
    expect(after.links.map(row => [row.householdId, row.customerId, row.linkSource, row.linkedAt])).toEqual(expect.arrayContaining([
      [created.id, 'cus_CreatedTest', 'created', minutes(2)], [matched.id, 'cus_MatchedTest', 'matched', minutes(3)]]));
    await catchUp();
    expect(await state()).toEqual(after);

    await switchToLive();
    const now = await database.forGym(gymId, async tx => ({ homes: await tx.select().from(households), cards: await tx.select().from(paymentMethods) }));
    expect(Object.fromEntries(now.homes.map(row => [row.id, row.stripeCustomerId])))
      .toEqual({ [imported.id]: 'cus_ImportedLive', [created.id]: null, [matched.id]: null });
    expect(now.cards.find(row => row.id === kept.id)!.revokedAt).toBeNull();
    expect(now.cards.find(row => row.id === saved.id)!.revokedAt).not.toBeNull();
  });

  it('catches up before a switch to live, which answers 503 and changes nothing while a step it reads fails', async () => {
    const { firstLiveKey, switchToLive, liveRequests } = await testMode();
    const household = await factory('households', gymId, { stripeCustomerId: 'cus_ImportedLive' });
    await oldMarks(database.forGym, gymId);
    const kept = await factory('paymentMethods', gymId, { householdId: household.id, processorId: 'pm_ImportedLive' });
    await audited('payment_method.created', kept.id, null, minutes(1));
    const saved = await factory('paymentMethods', gymId, { householdId: household.id, processorId: 'pm_SavedTest' });
    const rows = () => database.forGym(gymId, async tx => ({ gym: await tx.select().from(gyms), homes: await tx.select().from(households),
      cards: await tx.select().from(paymentMethods).orderBy(asc(paymentMethods.id)), audits: await tx.select().from(auditEvents).orderBy(asc(auditEvents.id)) }));

    const before = await rows();
    for (const send of [firstLiveKey, switchToLive])
      await withFailingStep(stripeCustomerLinksCatchup, () => expect(send()).rejects.toMatchObject(stillFinishing));
    expect(await rows()).toEqual(before);
    expect(liveRequests).not.toHaveBeenCalled();

    await switchToLive();
    const { cards } = await rows();
    expect(cards.find(row => row.id === kept.id)!.revokedAt).toBeNull();
    expect(cards.find(row => row.id === saved.id)!.revokedAt).not.toBeNull();
  });

  it.each(auditCatchupSteps().map(step => step.key))('a switch to live is refused only when it reads the unfinished step: %s', async key => {
    const { switchToLive } = await testMode(async () => [key]);
    await factory('households', gymId, { stripeCustomerId: 'cus_ImportedLive' });
    if (['stripe_state', 'stripe_customer_links', 'stripe_customer_creations', 'signed_link_sessions'].includes(key))
      await expect(switchToLive()).rejects.toMatchObject(stillFinishing);
    else expect((await switchToLive()).payments.mode).toBe('live');
  });

  it('counts a card the earlier release imported as kept once the first live key is refused, also while an unrelated step fails', async () => {
    const { firstLiveKey, counts, switchToLive, liveRequests } = await testMode();
    const household = await factory('households', gymId, { stripeCustomerId: 'cus_ImportedLive' });
    await oldMarks(database.forGym, gymId);
    const kept = await factory('paymentMethods', gymId, { householdId: household.id, processorId: 'pm_ImportedLive' });
    await audited('payment_method.created', kept.id, null, minutes(1));
    await audited('waiver.signature_image.claimed', uuidv7());
    expect(await counts()).toMatchObject({ cards: 1, importedCards: 0 });

    await withFailingStep(gymMarkersCatchup, async () => {
      await expect(firstLiveKey()).rejects.toMatchObject({ code: 'conflict', details: { restrictedKey: ['mode_locked'] } });
      expect(liveRequests).not.toHaveBeenCalled();
      expect(await counts()).toMatchObject({ cards: 0, importedCards: 1 });
      expect((await switchToLive()).payments.mode).toBe('live');
    });
    expect(await database.forGym(gymId, tx => tx.select().from(paymentMethods))).toMatchObject([{ id: kept.id, revokedAt: null }]);
  });

  it('saves a live key without offering a switch when only test data the earlier release already cleared is left', async () => {
    const { firstLiveKey, counts } = await testMode();
    const household = await factory('households', gymId, { stripeCustomerId: null });
    await factory('paymentMethods', gymId, { householdId: household.id, processorId: 'pm_ClearedTest', revokedAt: clock.now() });
    await oldMarks(database.forGym, gymId);
    // The earlier release's switch to live, before its owner saved a test key again.
    await audited('integrations.stripe_test_cleared', gymId, {}, minutes(1), { targetType: 'gym' });
    expect(await counts()).not.toBeNull();
    expect((await firstLiveKey()).payments.mode).toBe('live');
  });

  it('fills an empty adoption or link and leaves the ones already there', async () => {
    const adopted = await home('Adopted'), linked = await home('Linked'), both = await home('Both');
    await factory('householdStripeCustomers', gymId, { householdId: adopted.id, customerId: 'cus_a', linkedAt: null, linkSource: null, adoptedAt: minutes(1) });
    await factory('householdStripeCustomers', gymId, { householdId: linked.id, customerId: 'cus_l', linkedAt: minutes(1), linkSource: 'matched', adoptedAt: null });
    for (const [household, customerId] of [[adopted, 'cus_a'], [linked, 'cus_l'], [both, 'cus_b']] as const) {
      await audited(customerAdoptedAction, household.id, { customerId, source: 'checkout' }, minutes(6));
      await audited(customerAdoptedAction, household.id, { customerId, source: 'checkout' }, minutes(5));
      await audited('billing.customer.linked', household.id, { customerId }, minutes(7));
    }
    // Names no customer, so no link.
    await audited('link_campaign.customer_matched', both.id, { matched: true });
    await catchUp();
    const rows = Object.fromEntries((await state()).links.map(row => [row.customerId, [row.linkSource, row.linkedAt, row.adoptedAt]]));
    expect(rows).toEqual({ cus_a: ['created', minutes(7), minutes(1)], cus_l: ['matched', minutes(1), minutes(5)],
      cus_b: ['created', minutes(7), minutes(5)] });
    // The adoption counts as audited.
    const write = vi.fn(async () => undefined);
    expect(await recordCustomerAdoption(database.forGym, gymId, both.id, 'cus_b', write)).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });
});

describe('customer creations', () => {
  it("replays the earlier release's reservation under its unlink's generation, and a later switch counts it", async () => {
    const { switchToLive } = await testMode();
    const household = await home('Payer');
    // This release's creation, whose reply was lost.
    vi.spyOn(provider, 'createCustomer').mockRejectedValueOnce(new Error('lost'));
    await expect(customers.ensureCustomer(gymId, household.id)).rejects.toThrow('lost');
    clock.set(minutes(60));
    const unlinked = await audited(customerUnlinkedAction, household.id, { customerId: null, reason: 'stripe_test_cleared' });
    const requestHash = customerRequestHash(household, unlinked);
    const reserved = await audited(reservationAction, household.id, { requestHash, unlinked });

    await catchUp();
    const row = await creation(household.id);
    expect(row).toMatchObject({ generationId: unlinked, reservationId: reserved, requestHash, reservedAt: minutes(60), attemptId: reserved,
      attemptAt: minutes(60), releasedAttemptId: null, ambiguousAt: null, heldReservationId: null, lastReservedAt: minutes(60) });
    await catchUp();
    expect(await creation(household.id)).toEqual(row);
    expect(await lease(household)).toEqual({ state: 'active', reservation: reserved, attempt: reserved, matchesRequest: true });
    const lookup = vi.spyOn(provider, 'findCustomerByEmail');
    await match(household.id);
    expect(lookup).not.toHaveBeenCalled();

    // The replay is refused too: the household still has no customer when the switch comes.
    const create = vi.spyOn(provider, 'createCustomer').mockRejectedValueOnce(new Error('lost again'));
    create.mockClear();
    await expect(customers.ensureCustomer(gymId, household.id)).rejects.toThrow('lost again');
    expect(create.mock.calls.map(([request]) => request.idempotencyKey)).toEqual([`household:${household.id}:customer:after:${unlinked}`]);
    const replayed = await creation(household.id);
    expect(replayed).toMatchObject({ generationId: unlinked, reservationId: reserved, requestHash });
    expect(replayed!.attemptId).not.toBe(reserved);

    await switchToLive();
    const switched = await creation(household.id);
    expect(switched).toMatchObject({ reservationId: null, lastReservedAt: minutes(60) });
    expect(switched!.generationId).not.toBe(unlinked);
  });

  it('counts a household only the earlier release reserved for at a later switch', async () => {
    const { switchToLive } = await testMode();
    const household = await home('New');
    await audited(reservationAction, household.id, { requestHash: customerRequestHash(household) });
    await catchUp();
    await switchToLive();
    expect((await creation(household.id))!.generationId).not.toBeNull();
  });

  it('takes the retries, release and holds the earlier release recorded', async () => {
    const [released, held, ambiguous] = [await home('Released'), await home('Held'), await home('Ambiguous')];
    const reserve = (household: typeof released, requestHash = customerRequestHash(household)) => audited(reservationAction, household.id, { requestHash });
    const first = await reserve(released), stale = await reserve(held, 'stale'), third = await reserve(ambiguous);
    const retry = await audited(creationRetriedAction, released.id, { reservation: first }, minutes(5));
    await audited(creationReleasedAction, released.id, { reservation: first, attempt: retry }, minutes(30));
    await audited(matchHeldAction, held.id, { reservation: stale }, minutes(30));
    await audited(ambiguousMatchAction, ambiguous.id, { reservation: third }, minutes(30));
    await catchUp();
    clock.set(minutes(40));
    expect(await lease(released)).toMatchObject({ state: 'released', attempt: retry });
    expect(await creation(held.id)).toMatchObject({ heldReservationId: stale });
    expect(await creation(ambiguous.id)).toMatchObject({ ambiguousAt: minutes(30), ambiguousReservationId: third });
    expect([...await database.forGym(gymId, tx => campaignCustomerHolds(tx, [released.id, held.id, ambiguous.id], clock.now()))].sort())
      .toEqual([held.id, ambiguous.id].sort());
  });

  it('leaves what this release wrote as it is, on a first run over all history and again', async () => {
    const [retried, held, ambiguous, unlinked, linked] = [await home('Retried'), await home('Held'), await home('Ambiguous'), await home('Unlinked'),
      await home('Linked')];
    const create = vi.spyOn(provider, 'createCustomer');
    const fail = async (householdId: string) => {
      create.mockRejectedValueOnce(new Error('lost'));
      await expect(customers.ensureCustomer(gymId, householdId)).rejects.toThrow('lost');
    };
    const naming = (householdId: string, email: string, id: string) => ({ id, email, householdId });
    // An ambiguous match before any reservation, which a reservation then ends without clearing it.
    const lookup = vi.spyOn(provider, 'findCustomerByEmail')
      .mockResolvedValueOnce([naming(ambiguous.id, ambiguous.email!, 'cus_1'), naming(ambiguous.id, ambiguous.email!, 'cus_2')]);
    await match(ambiguous.id);
    for (const household of [retried, held, ambiguous, unlinked]) await fail(household.id);
    await customers.ensureCustomer(gymId, linked.id);
    await database.forGym(gymId, tx => tx.update(households).set({ email: 'changed@example.test' }).where(eq(households.id, held.id)));
    clock.set(minutes(20));
    lookup.mockResolvedValue([]);
    await match(retried.id);
    await match(held.id);
    // The retry comes after the release, which stays on the row naming the earlier attempt.
    await fail(retried.id);
    await database.forGym(gymId, async tx => {
      const audit = await writeAudit(tx, { gymId, actorKind: 'system', action: customerUnlinkedAction, targetType: 'household', targetId: unlinked.id,
        after: { customerId: null, reason: 'unreadable' }, occurredAt: clock.now() });
      await recordCustomerUnlinks(tx, gymId, [{ householdId: unlinked.id, generationId: audit.id }]);
    });
    await fail(unlinked.id);

    const before = await state();
    const row = (householdId: string) => before.creations.find(creation => creation.householdId === householdId)!;
    expect(row(retried.id).releasedAttemptId).toBe(row(retried.id).reservationId);
    expect(row(retried.id).attemptId).not.toBe(row(retried.id).reservationId);
    expect(row(held.id).heldReservationId).toBe(row(held.id).reservationId);
    expect(row(ambiguous.id)).toMatchObject({ ambiguousAt: minutes(0), ambiguousReservationId: null });
    expect(row(unlinked.id).generationId).not.toBeNull();
    await catchUp(gymId, 3);
    expect(await state()).toEqual(before);
    await catchUp();
    expect(await state()).toEqual(before);
  });

  it('keeps the order the household lock gave when a later writer began its transaction first', async () => {
    const began = (seconds: number) => ({ createdAt: new Date(Date.now() - 60_000 + seconds * 1000) });
    const [retries, unlinks, match] = [await home('Retries'), await home('Unlinks'), await home('Match')];
    const row = (householdId: string, values: Partial<typeof stripeCustomerCreations.$inferInsert>) => factory('stripeCustomerCreations', gymId, {
      householdId, generationId: null, reservationId: null, requestHash: null, reservedAt: null, attemptId: null, attemptAt: null,
      releasedAttemptId: null, ambiguousAt: null, ambiguousReservationId: null, heldReservationId: null, lastReservedAt: null, ...values });
    // Each pair was written in this order, the second writer having waited for the lock since before the first began.
    const reservation = await audited(reservationAction, retries.id, { requestHash: 'hash' }, minutes(0), began(0));
    await audited(creationRetriedAction, retries.id, { reservation }, minutes(1), began(20));
    const second = await audited(creationRetriedAction, retries.id, { reservation }, minutes(2), began(10));
    await audited(creationReleasedAction, retries.id, { reservation, attempt: second }, minutes(30), began(30));
    await row(retries.id, { reservationId: reservation, requestHash: 'hash', reservedAt: minutes(0), attemptId: second, attemptAt: minutes(2),
      releasedAttemptId: second, lastReservedAt: minutes(0) });
    await audited(customerUnlinkedAction, unlinks.id, { customerId: null }, minutes(1), began(20));
    const generationId = await audited(customerUnlinkedAction, unlinks.id, { customerId: null }, minutes(2), began(10));
    const inGeneration = await audited(reservationAction, unlinks.id, { requestHash: 'hash', unlinked: generationId }, minutes(3), began(30));
    await row(unlinks.id, { generationId, reservationId: inGeneration, requestHash: 'hash', reservedAt: minutes(3), attemptId: inGeneration,
      attemptAt: minutes(3), lastReservedAt: minutes(3) });
    await audited(ambiguousMatchAction, match.id, { reservation: null }, minutes(1), began(20));
    await row(match.id, { generationId: await audited(customerUnlinkedAction, match.id, { customerId: null }, minutes(2), began(10)) });
    const before = await state();
    await catchUp();
    expect(await state()).toEqual(before);
  });

  it('gives a deleted household no row and leaves another gym alone', async () => {
    const other = uuidv7();
    await factory('gyms', other);
    const theirs = await factory('households', other, { email: 'other@example.test', stripeCustomerId: null });
    const card = await factory('paymentMethods', other, { householdId: theirs.id });
    await audited(reservationAction, theirs.id, { requestHash: 'theirs' }, clock.now(), {}, other);
    await audited('billing.customer.linked', theirs.id, { customerId: 'cus_theirs' }, clock.now(), {}, other);
    await audited('payment_method.created', card.id, null, clock.now(), {}, other);
    // This gym's audit rows naming a deleted household or card, and the other gym's.
    for (const householdId of [uuidv7(), theirs.id]) {
      await audited(reservationAction, householdId, { requestHash: 'gone' });
      await audited('billing.customer.linked', householdId, { customerId: 'cus_gone' });
    }
    for (const methodId of [uuidv7(), card.id]) await audited('payment_method.created', methodId);
    const empty = { links: [], imports: [], creations: [] };
    await catchUp();
    expect(await state()).toEqual(empty);
    expect(await state(other)).toEqual(empty);
    await catchUp(other);
    expect(await state(other)).toMatchObject({ links: [{ customerId: 'cus_theirs' }], imports: [{ paymentMethodId: card.id }],
      creations: [{ householdId: theirs.id, requestHash: 'theirs' }] });
    expect(await state()).toEqual(empty);
  });
});
