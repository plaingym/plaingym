// SPDX-License-Identifier: AGPL-3.0-only
// The runtime tells staff at once about a completed Checkout that doesn't match its invoice, whoever finds it: the payer's
// link and a Stripe disconnect are built before the billing transitions and reach them through a reference.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { and, eq, isNull } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Composition test switches billing and reads the queued jobs in real PostgreSQL.
import { billingTransitionEffects, gyms, invoicePaymentIntents, invoices, jobs, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createSignedLinksService } from '../areas/links/service.js';
import { createAccountService } from '../infra/auth/accounts.js';
import { authConfig } from '../infra/auth/config.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import * as stripeAdapter from '../infra/payments/stripe.js';
import { StripeFixtures } from '../infra/payments/stripe-fixtures.js';
import { clock } from './clock.js';
import { startRuntime, type Runtime } from './runtime.js';
import { encryptSecret, parseEncryptionKey } from './secrets.js';

const db = useTestDatabase(), factory = createFactories(db);
const origin = 'https://gym.example.test', gymId = uuidv7(), context = { gymId, actor: { kind: 'system' as const } };
let runtime: Runtime | undefined, directory: string | undefined, transport: StripeFixtures, householdId: string, cookie: string, numbers = 0;

const request = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => runtime!.app.request(origin + path, { method,
  headers: { host: 'gym.example.test', origin, 'sec-fetch-site': 'same-origin', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
  ...(body ? { body: JSON.stringify(body) } : {}) });
const billing = (billingEnabled: boolean) => db.forGym(gymId, tx => tx.update(gyms).set({ billingEnabled }).where(eq(gyms.id, gymId)));

beforeAll(async () => {
  // No worker runs, so nothing here can come from the hourly sweep.
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  directory = await mkdtemp(join(tmpdir(), 'plaingym-checkout-review-'));
  const env = { DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: 'ab'.repeat(32), AUTH_SECRET: 'runtime-checkout-review-secret-32-characters',
    AUTH_PASSWORD_LOGIN: 'on', TENANCY: 'single', PUBLIC_ORIGIN: origin, NODE_ENV: 'production', UPLOADS_DIR: join(directory, 'uploads') };
  transport = new StripeFixtures(gymId, Math.floor(clock.now().getTime() / 1000));
  vi.spyOn(stripeAdapter, 'stripeTransport').mockReturnValue(transport);
  await factory('gyms', gymId, { stripeConfig: encryptSecret(parseEncryptionKey(env.APP_ENCRYPTION_KEY), { secretClass: 'stripe_config', owner: gymId },
    JSON.stringify({ apiKey: 'rk_test_RUNTIME', mode: 'test', endpointId: 'we_runtime', webhookSecret: 'whsec_runtime' })) });
  householdId = (await factory('households', gymId, { stripeCustomerId: 'cus_fixture', email: 'payer@example.test' })).id;
  const owner = await createAccountService(authConfig(env), () => db.system.db)
    .createPasswordUser(gymId, 'owner@example.test', 'Owner', 'original-owner-password', clock);
  await factory('staffRoles', gymId, { userId: owner.userId, role: 'owner' });
  runtime = await startRuntime(env);
  const login = await request('POST', '/api/auth/sign-in/email', { email: 'owner@example.test', password: 'original-owner-password' });
  expect(login.status, await login.clone().text()).toBe(200);
  cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
}, 60_000);
// A Checkout that already waits for staff would answer the next disconnect by itself.
afterEach(() => db.forGym(gymId, async tx => {
  await tx.update(invoicePaymentIntents).set({ resolvedAt: clock.now(), resolvedCode: 'released' }).where(isNull(invoicePaymentIntents.resolvedAt));
  await tx.update(invoices).set({ checkoutSessionId: null, checkoutExpiresAt: null });
}));
afterAll(async () => {
  await runtime?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** An invoice of 100.00 whose payment page, opened from its link, Stripe completed for 90.00. No event has reported it. */
async function completedPage() {
  await billing(true);
  const invoice = await factory('invoices', gymId, { householdId, kind: 'one_off', status: 'open', number: ++numbers, amountCents: 10000, currency: 'USD' });
  const link = await createSignedLinksService({ scope: db.forGym, clock }).create(context, { purpose: 'pay_invoice', invoiceId: invoice.id, householdId,
    expiresAt: new Date(clock.now().getTime() + 86_400_000).toISOString() });
  const open = () => request('POST', '/api/links/pay-invoice/checkout', {}, { authorization: 'Bearer ' + link.token });
  const opened = await open();
  expect(opened.status, await opened.clone().text()).toBe(200);
  const [stored] = await db.forGym(gymId, tx => tx.select().from(invoices).where(eq(invoices.id, invoice.id)));
  const intent = transport.completeCheckout(stored!.checkoutSessionId!);
  intent.amount = 9000;
  return { invoice, open, paymentIntentId: String(intent.id) };
}
/** The invoice waits for staff, and the one notice about it is queued already. */
async function toldStaff(invoiceId: string, paymentIntentId: string) {
  expect(await db.forGym(gymId, tx => tx.select().from(invoicePaymentIntents).where(eq(invoicePaymentIntents.invoiceId, invoiceId))))
    .toMatchObject([{ reviewReason: 'checkout_refused', mismatch: 'amount', paymentIntentId, resolvedAt: null }]);
  const notices = await db.forGym(gymId, tx => tx.select().from(billingTransitionEffects).where(eq(billingTransitionEffects.invoiceId, invoiceId)));
  expect(notices).toMatchObject([{ kind: 'staff_notice', work: { notice: 'checkout_refused', paymentIntentId } }]);
  expect(notices[0]!.publishedAt).not.toBeNull();
  const queued = await db.forGym(gymId, tx => tx.select().from(jobs).where(and(eq(jobs.gymId, gymId), eq(jobs.name, 'billing.transitions.effect'))));
  expect(queued.filter(job => (job.payload as { value: { effectId: string } }).value.effectId === notices[0]!.id)).toHaveLength(1);
}

it('when the payer opens the link again', async () => {
  const { invoice, open, paymentIntentId } = await completedPage();
  const again = await open();
  expect(again.status, await again.clone().text()).toBe(409);
  expect(await again.json()).toMatchObject({ error: { details: { reason: ['checkout_review'] } } });
  await toldStaff(invoice.id, paymentIntentId);
});

it('when an owner disconnects Stripe', async () => {
  const { invoice, paymentIntentId } = await completedPage();
  await billing(false);
  const read = await request('GET', '/api/settings/integrations', undefined, { cookie });
  expect(read.status, await read.clone().text()).toBe(200);
  const refused = await request('DELETE', '/api/settings/integrations/stripe', { revision: (await read.json()).data.revision }, { cookie });
  expect(refused.status, await refused.clone().text()).toBe(409);
  const { error } = await refused.json();
  expect(error.details).toEqual({ stripe: ['checkout_review'], invoices: [String(invoice.number)] });
  await toldStaff(invoice.id, paymentIntentId);
});
