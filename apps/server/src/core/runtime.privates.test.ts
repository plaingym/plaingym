// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { invoices, privateBookings, privateCreditEntries, refunds, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { addDays, localDate } from '@plaingym/shared/time';
import { SmtpEmail } from '../infra/email/index.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { StripeFixtures } from '../infra/payments/stripe-fixtures.js';
import { StripePayments } from '../infra/payments/stripe.js';
import * as paymentRoutes from '../areas/billing/payments.routes.js';
import type { PaymentService } from '../areas/billing/payments.js';
import { configuredPrivateBookings } from '../areas/privates/booking.js';
import { cancelPrivateBooking } from '../areas/privates/cancel.js';
import * as packRoutes from '../areas/privates/packs.routes.js';
import type { PrivatePackSalesService } from '../areas/privates/packs.sales.js';
import * as portalPackRoutes from '../areas/privates/portal-packs.routes.js';
import { configuredPortalPrivateBooking } from '../areas/privates/portal-booking.js';
import { encryptSmtpConfig } from '../areas/settings/smtp.js';
import * as stripeStep from '../areas/setup/stripe-step.js';
import * as joinRoutes from '../public/pages/join.routes.js';
import { clock } from './clock.js';
import { parseEncryptionKey } from './secrets.js';
import { startRuntime, type Runtime } from './runtime.js';

const db = useTestDatabase(), factory = createFactories(db);
let runtime: Runtime | undefined, directory: string | undefined;
afterAll(async () => {
  await runtime?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it('grants paid private lesson packs and confirms, refunds or cancels private bookings through the runtime', async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  const register = PostgresJobs.prototype.handle;
  let queue: PostgresJobs | undefined;
  vi.spyOn(PostgresJobs.prototype, 'handle').mockImplementation(function (this: PostgresJobs, name, handler, options) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- Drains the runtime's own queue, as its stopped worker would.
    queue = this; register.call(this, name, handler, options);
  });
  // The runtime's own services, captured where it hands them to the routes.
  let payments: PaymentService | undefined, packSales: PrivatePackSalesService | undefined;
  let portalSales: PrivatePackSalesService | undefined;
  let joins: ReturnType<typeof joinRoutes.configureJoin> | undefined;
  const configurePayments = paymentRoutes.configurePayments, configurePackSales = packRoutes.configurePrivatePackSales,
    configurePortalSales = portalPackRoutes.configurePortalPrivatePackSales, configureJoin = joinRoutes.configureJoin;
  vi.spyOn(paymentRoutes, 'configurePayments').mockImplementation(service => { payments = service; configurePayments(service); });
  vi.spyOn(packRoutes, 'configurePrivatePackSales').mockImplementation(service => { packSales = service; configurePackSales(service); });
  vi.spyOn(portalPackRoutes, 'configurePortalPrivatePackSales')
    .mockImplementation(service => { portalSales = service; configurePortalSales(service); });
  vi.spyOn(joinRoutes, 'configureJoin').mockImplementation(options => (joins = configureJoin(options)));
  const send = vi.spyOn(SmtpEmail.prototype, 'sendEmail').mockResolvedValue({ status: 'sent', messageId: 'privates' });

  directory = await mkdtemp(join(tmpdir(), 'plaingym-privates-runtime-'));
  const origin = 'https://gym.example.test', key = 'ab'.repeat(32), webhookSecret = 'whsec_privates_runtime';
  const env = { DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: key, AUTH_SECRET: 'privates-runtime-secret-at-least-32-characters',
    TENANCY: 'single', PUBLIC_ORIGIN: origin, NODE_ENV: 'production', UPLOADS_DIR: join(directory, 'uploads') };
  const gymId = uuidv7();
  await factory('gyms', gymId, { currency: 'USD', timezone: 'UTC', billingEnabled: true, memberEmailsEnabled: true, websiteEnabled: false,
    privateLessonsEnabled: true, privatePaymentMode: 'online', privateWaiversRequired: false,
    smtpConfig: encryptSmtpConfig(parseEncryptionKey(key), gymId, { host: 'smtp.example.invalid', port: 587, security: 'starttls',
      from: 'desk@example.invalid', username: 'gym', password: 'private-smtp-secret' }) });
  const home = await factory('households', gymId, { billingDay: 1, stripeCustomerId: 'cus_fixture', email: 'payer@example.invalid' });
  const member = await factory('members', gymId, { householdId: home.id, email: 'student@example.invalid' });
  const staff = await factory('authUser', gymId, { email: 'owner@example.invalid' });
  await factory('staffRoles', gymId, { userId: staff.id, role: 'owner' });
  const teacher = await factory('authUser', gymId, { email: 'coach@example.invalid' });
  // The instructor's notice goes to their login, which is a staff account of this gym.
  await factory('staffRoles', gymId, { userId: teacher.id, role: 'coach' });
  const profile = await factory('staffProfiles', gymId, { userId: teacher.id });
  const instructor = await factory('privateInstructors', gymId, { staffProfileId: profile.id });
  const type = await factory('privateLessonTypes', gymId, { durationMinutes: 60, currency: 'USD' });
  await factory('privateInstructorRates', gymId, { instructorId: instructor.id, lessonTypeId: type.id, amountCents: 8000 });
  for (let weekday = 0; weekday < 7; weekday++)
    await factory('privateAvailabilityWindows', gymId, { instructorId: instructor.id, weekday, startMinute: 0, endMinute: 1440 });
  const freePack = await factory('privateLessonPacks', gymId, { lessonTypeId: type.id, amountCents: 0, lessons: 3, expiryDays: null });
  const paidPack = await factory('privateLessonPacks', gymId, { lessonTypeId: type.id, amountCents: 35000, lessons: 5, expiryDays: null });

  const transport = new StripeFixtures(gymId, Math.floor(clock.now().getTime() / 1000));
  const provider = new StripePayments(gymId, { clock, webhookSecret, transport });
  const resolvePayments = vi.fn(async (): Promise<StripePayments | null> => provider);
  vi.spyOn(stripeStep, 'createPaymentsResolver').mockReturnValue(resolvePayments);
  runtime = await startRuntime(env);
  const app = runtime.app;
  const get = (path: string) => app.request(origin + path, { headers: { host: 'gym.example.test' } });

  // The portal's booking and `/privates` are wired with the payment key check: a gym without keys offers the desk only.
  const payerLogin = await factory('authUser', gymId, { email: 'payer-login@example.invalid' });
  await factory('householdUsers', gymId, { householdId: home.id, userId: payerLogin.id, memberId: member.id, scope: 'payer' });
  const portalPay = async () => (await configuredPortalPrivateBooking()
    .options({ gymId, userId: payerLogin.id, householdId: home.id })).pay;
  expect(await portalPay()).toEqual(['online']);
  resolvePayments.mockResolvedValueOnce(null);
  expect(await portalPay()).toEqual(['gym']);
  expect((await get('/privates')).status).toBe(200);
  const offered = async () => (await (await get('/api/public/privates/options')).json() as { data: unknown }).data;
  expect(await offered()).toMatchObject({ state: 'open', pay: ['online'] });
  resolvePayments.mockResolvedValueOnce(null);
  expect(await offered()).toMatchObject({ state: 'open', pay: ['gym'] });
  const drain = async () => { while (await queue!.runNext()) { /* every due job, including the transition effects */ } };
  const context = { gymId, actor: { kind: 'user' as const, userId: staff.id } };
  const today = localDate(clock.now(), 'UTC');
  const grants = async () => (await db.forGym(gymId, tx => tx.select().from(privateCreditEntries)))
    .filter(entry => entry.kind === 'grant').map(entry => entry.credits).sort();

  // A free pack settles through the runtime's publishing transitions, so its effect is queued at once and grants it.
  const free = await packSales!.sell(context, freePack.id, { memberId: member.id, dueOn: today });
  expect(free.status).toBe('paid');
  await drain();
  expect(await grants()).toEqual([3]);

  // A pack paid at the desk is granted by the paid-invoice hook, which runs even when the hook before it fails.
  const sold = await packSales!.sell(context, paidPack.id, { memberId: member.id, dueOn: today });
  const joinHook = vi.spyOn(joins!, 'afterInvoicePaid').mockRejectedValueOnce(new Error('join hook down'));
  await payments!.manualPayment(context, sold.id,
    { amountCents: sold.amountCents, currency: 'USD', method: 'cash', reference: null, paidAt: clock.now().toISOString() });
  await drain();
  expect(joinHook).toHaveBeenCalledWith(gymId, sold.id);
  expect(await grants()).toEqual([3, 5]);

  const bookings = configuredPrivateBookings()!;
  const visitor = { kind: 'public' as const, checkout: { successPath: '/portal', cancelPath: '/portal' } };
  const hold = async (time: string) => {
    const { booking } = await bookings.book({ gymId, actor: { kind: 'system' } }, { requestId: uuidv7(), memberId: member.id,
      lessonTypeId: type.id, instructorId: instructor.id, startsAt: `${addDays(today, 2)}T${time}:00.000Z`, pay: 'online' }, visitor);
    expect(booking.status).toBe('held');
    const [invoice] = await db.forGym(gymId, tx => tx.select().from(invoices).where(eq(invoices.id, booking.invoiceId!)));
    return { booking, sessionId: invoice!.checkoutSessionId! };
  };
  const completed = async (sessionId: string) => {
    transport.completeCheckout(sessionId);
    const body = JSON.stringify({ id: 'evt_' + uuidv7(), object: 'event', type: 'checkout.session.completed', livemode: false,
      data: { object: { ...transport.objects.get(sessionId), id: sessionId, metadata: { gym_id: gymId } } } });
    const timestamp = Math.floor(clock.now().getTime() / 1000);
    const signature = `t=${timestamp},v1=${createHmac('sha256', webhookSecret).update(timestamp + '.' + body).digest('hex')}`;
    const response = await app.request(origin + '/webhooks/stripe', { method: 'POST', body,
      headers: { host: 'gym.example.test', 'stripe-signature': signature } });
    expect(response.status, await response.clone().text()).toBe(200);
    await drain();
  };
  const statusOf = async (id: string) =>
    (await db.forGym(gymId, tx => tx.select().from(privateBookings).where(eq(privateBookings.id, id))))[0]!.status;
  const mail = (to: string, subject: string) => send.mock.calls.map(([message]) => message)
    .filter(message => message.to === to && message.subject === subject);

  // A paid hold is confirmed; the visitor's email carries the signed cancel link and the instructor is told.
  const paid = await hold('10:00');
  await completed(paid.sessionId);
  expect(await statusOf(paid.booking.id)).toBe('confirmed');
  const confirmations = mail('student@example.invalid', 'Your private lesson is booked');
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0]!.html).toContain(origin + '/privates/cancel/');
  expect((await get(/\/privates\/cancel\/[^"<\s]+/.exec(confirmations[0]!.html)![0])).status).toBe(200);
  expect(send.mock.calls.filter(([message]) => message.to === 'coach@example.invalid')).toHaveLength(1);

  // A payment that arrives after the release is refunded, and the Checkout hook tells the booker.
  const late = await hold('12:00');
  await bookings.releaseHold(gymId, late.booking.id);
  expect(await statusOf(late.booking.id)).toBe('released');
  transport.objects.get(late.sessionId)!.status = 'open';
  await completed(late.sessionId);
  expect(await statusOf(late.booking.id)).toBe('released');
  expect(await db.forGym(gymId, tx => tx.select().from(refunds))).toMatchObject([{ reason: 'duplicate_payment' }]);
  expect(mail('student@example.invalid', 'Your private lesson payment was refunded')).toHaveLength(1);

  // The portal sells packs through the same sale service as the staff routes.
  expect(portalSales).toBe(packSales);

  // A cancellation refunds through the runtime's payment service from its job and tells the booker and the instructor.
  const cancelled = await cancelPrivateBooking({ gymId }, { bookingId: paid.booking.id, by: 'gym', actor: { kind: 'staff', userId: staff.id } });
  expect(cancelled.outcome).toBe('refunded');
  await drain();
  expect(await statusOf(paid.booking.id)).toBe('cancelled');
  expect(await db.forGym(gymId, tx => tx.select().from(refunds))).toHaveLength(2);
  const cancellations = (to: string) => send.mock.calls.map(([message]) => message)
    .filter(message => message.to === to && message.subject.startsWith('Private lesson cancelled:'));
  expect(cancellations('student@example.invalid')).toHaveLength(1);
  expect(cancellations('coach@example.invalid')).toHaveLength(1);
});
