// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, signedLinks, signedLinkSessions, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createAuditCatchup } from '../../core/audit-catchup.js';
import { TestClock } from '../../core/clock.js';
import { authConfig } from '../../infra/auth/config.js';
import type { PaymentEvent } from '../../infra/payments/index.js';
import { stripeProvisioner } from '../../infra/payments/setup.js';
import { StripeFixtures } from '../../infra/payments/stripe-fixtures.js';
import { StripePayments } from '../../infra/payments/stripe.js';
import { createIntegrationsService } from '../settings/integrations.js';
import { createSignedLinkCheckout } from './signed-link-checkout.js';
import { signedLinkSessionsCatchup } from './signed-link-sessions.catchup.js';
import { createInvoiceTransitions } from './transitions/index.js';
import { registerBillingWebhookHandlers } from './webhooks/handlers/index.js';
import type { WebhookHandler } from './webhooks/inbox.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-01T12:00:00Z');
const catchup = createAuditCatchup({ steps: () => [signedLinkSessionsCatchup], scope: db.forGym });
const origin = 'https://gym.example.invalid', customerId = 'cus_fixture';
/** A live key's account: Stripe marks its objects `livemode`. */
class LiveFixtures extends StripeFixtures {
  override async request(input: Parameters<StripeFixtures['request']>[0]) {
    const result = await super.request(input), stored = typeof result.id === 'string' ? this.objects.get(result.id) : undefined;
    if (stored) stored.livemode = true;
    return 'livemode' in result ? { ...result, livemode: true } : result;
  }
}
/** Reads the gym's whole history again, as a first run does. */
async function catchUp(gymId: string) {
  await db.forGym(gymId, tx => tx.delete(auditCatchupMarks));
  await catchup.run(gymId);
}
async function fixture() {
  const gymId = uuidv7();
  await factory('gyms', gymId, { currency: 'USD', billingEnabled: true });
  const household = await factory('households', gymId, { stripeCustomerId: customerId });
  const link = () => factory('signedLinks', gymId, { householdId: household.id, purpose: 'update_card', expiresAt: new Date('2027-01-01T00:00:00Z') });
  /** A start audit as the earlier release wrote it, with no session row beside it. */
  const started = async (linkId: string, sessionId: unknown, kind: 'checkout' | 'card_setup' = 'card_setup', at = clock.now(), targetType = 'signed_link') => {
    await db.forGym(gymId, tx => tx.insert(auditEvents).values({ gymId, actorKind: 'system', action: `billing.${kind}.started`, targetType,
      targetId: linkId, after: { sessionId, customerId }, occurredAt: at }));
  };
  const setup = (provider: StripePayments, linkId: string) => provider.createCheckout({ mode: 'setup', customerId, linkId, successUrl: origin,
    cancelUrl: origin, saveForOffSession: true, idempotencyKey: 'setup:' + linkId });
  return { gymId, household, link, started, setup,
    sessions: () => db.forGym(gymId, tx => tx.select().from(signedLinkSessions).orderBy(asc(signedLinkSessions.sessionId))) };
}

it('completes a link by webhook whose card setup an earlier release started', async () => {
  const f = await fixture(), link = await f.link(), transport = new StripeFixtures(f.gymId, clock.now().getTime() / 1000);
  const provider = new StripePayments(f.gymId, { clock, transport, webhookSecret: 'whsec_SYNTHETIC' });
  const checkout = createSignedLinkCheckout({ scope: db.forGym, clock, paymentsFor: async () => provider, originFor: async () => origin });
  const handlers = new Map<string, WebhookHandler>();
  registerBillingWebhookHandlers({ register(type, handler) { handlers.set(type, handler); } }, { scope: db.forGym, clock,
    transitions: createInvoiceTransitions({ scope: db.forGym, clock }),
    afterCheckoutRecorded: async (gymId, linkId, sessionId) => { await checkout.complete(gymId, linkId, sessionId); } });
  const session = await f.setup(provider, link.id);
  transport.completeCheckout(session.id);
  await f.started(link.id, session.id);
  const found = await provider.readPaymentObject({ kind: 'checkout', id: session.id });
  if (found.status !== 'found' || found.value.kind !== 'checkout') throw new Error('Checkout missing');
  const event: PaymentEvent = { id: 'evt_setup', gymId: f.gymId, type: 'setup_intent.succeeded', objectId: found.value.object.setupId!, objectKind: 'setup' };
  const deliver = () => handlers.get(event.type)!(event, { gymId: f.gymId, clock, timezone: 'UTC', attempt: 1, jobId: uuidv7(), payments: provider });
  const usedAt = async () => (await db.forGym(f.gymId, tx => tx.select().from(signedLinks).where(eq(signedLinks.id, link.id))))[0]!.usedAt;

  await expect(deliver()).rejects.toThrow('Checkout link association is unresolved');
  expect(await usedAt()).toBeNull();
  await catchUp(f.gymId);
  await deliver();
  expect(await usedAt()).toEqual(clock.now());
});

it('lets a switch to live find and expire a card setup an earlier release started', async () => {
  const f = await fixture(), link = await f.link(), user = await factory('authUser', f.gymId);
  const accounts = new Map([['rk_test_old', new StripeFixtures('provisioning', undefined, 1000)], ['rk_live_new', new LiveFixtures('provisioning', undefined, 2000)]]);
  const env = { AUTH_SECRET: 'catchup-link-session-secret-of-32-characters', TENANCY: 'single', AUTH_PASSWORD_LOGIN: 'auto' };
  const service = createIntegrationsService({ key: Buffer.alloc(32, 7), env, config: authConfig(env, false), origin: async () => origin,
    hasPassword: async () => true, clock, scope: db.forGym, sendTest: vi.fn(),
    provisioner: key => stripeProvisioner(accounts.get(key)!, key.startsWith('rk_live_') ? 'live' : 'test'), transport: key => accounts.get(key)! });
  const context = { gymId: f.gymId, actor: { kind: 'user' as const, userId: user.id } };
  const test = accounts.get('rk_test_old')!;
  test.objects.set(customerId, { id: customerId, object: 'customer', metadata: { gym_id: f.gymId } });
  await factory('householdStripeCustomers', f.gymId, { householdId: f.household.id, customerId, linkSource: 'created', linkedAt: clock.now() });
  const saved = await service.saveStripe(context, { revision: (await service.get(f.gymId, user.id)).revision, restrictedKey: 'rk_test_old', clearTestData: false });
  const session = await f.setup(new StripePayments(f.gymId, { clock, transport: test, webhookSecret: 'whsec_SYNTHETIC', mode: 'test' }), link.id);
  await f.started(link.id, session.id, 'card_setup', new Date(clock.now().getTime() - 3_600_000));
  expect((await service.get(f.gymId, user.id)).payments.testData).toMatchObject({ checkouts: 0 });
  await catchUp(f.gymId);
  expect((await service.get(f.gymId, user.id)).payments.testData).toMatchObject({ checkouts: 1 });
  await service.saveStripe(context, { revision: saved.revision, restrictedKey: 'rk_live_new', clearTestData: true });
  expect(test.objects.get(session.id)).toMatchObject({ status: 'expired' });
});

it('gives a session to the link that started it first, once, and keeps what the running release wrote', async () => {
  const f = await fixture(), first = await f.link(), second = await f.link(), at = clock.now(), later = new Date(at.getTime() + 1_000);
  await f.started(second.id, 'cs_shared', 'checkout', later);
  await f.started(first.id, 'cs_shared', 'checkout', at);
  await factory('signedLinkSessions', f.gymId, { linkId: second.id, sessionId: 'cs_kept', kind: 'card_setup', startedAt: later });
  await f.started(first.id, 'cs_kept', 'checkout', at);
  await catchUp(f.gymId);
  const rows = await f.sessions();
  expect(rows).toMatchObject([{ sessionId: 'cs_kept', linkId: second.id, kind: 'card_setup', startedAt: later },
    { sessionId: 'cs_shared', linkId: first.id, kind: 'checkout', startedAt: at }]);
  await catchUp(f.gymId);
  expect(await f.sessions()).toEqual(rows);
});

it('never brings back a session removed with its link, even when another link started it later', async () => {
  const f = await fixture(), gone = await f.link(), other = await f.link();
  await f.started(gone.id, 'cs_gone');
  await f.started(other.id, 'cs_gone', 'card_setup', new Date(clock.now().getTime() + 1_000));
  await f.started(gone.id, 'cs_only');
  await catchUp(f.gymId);
  expect(await f.sessions()).toHaveLength(2);
  await db.forGym(f.gymId, async tx => {
    await tx.delete(signedLinkSessions).where(eq(signedLinkSessions.linkId, gone.id));
    await tx.delete(signedLinks).where(eq(signedLinks.id, gone.id));
  });
  await catchUp(f.gymId);
  expect(await f.sessions()).toEqual([]);
});

it("doesn't wait for a revocation of the link, so an erasure can't deadlock with it", async () => {
  const f = await fixture(), link = await f.link();
  await f.started(link.id, 'cs_revoked');
  const updated = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const revocation = db.forGym(f.gymId, async tx => {
    await tx.update(signedLinks).set({ revokedAt: clock.now() }).where(eq(signedLinks.id, link.id));
    updated.resolve();
    await release.promise;
  });
  await updated.promise;
  const running = catchUp(f.gymId);
  try {
    await expect.poll(() => f.sessions(), { timeout: 5_000 }).toMatchObject([{ sessionId: 'cs_revoked', linkId: link.id }]);
  } finally {
    release.resolve();
    await Promise.allSettled([revocation, running]);
  }
  await Promise.all([revocation, running]);
});

it('skips starts naming no session or no link of the gym, and leaves another gym alone', async () => {
  const f = await fixture(), other = await fixture(), link = await f.link(), foreign = await other.link();
  for (const sessionId of [7, '', null]) await f.started(link.id, sessionId);
  await f.started(link.id, 'cs_household', 'card_setup', clock.now(), 'household');
  await f.started(foreign.id, 'cs_foreign');
  await other.started(foreign.id, 'cs_same');
  await f.started(link.id, 'cs_same');
  await catchUp(f.gymId);
  expect(await f.sessions()).toMatchObject([{ gymId: f.gymId, sessionId: 'cs_same', linkId: link.id }]);
  expect(await other.sessions()).toEqual([]);
});
