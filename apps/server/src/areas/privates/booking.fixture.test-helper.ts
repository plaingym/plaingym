// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { createHmac } from 'node:crypto';
import { expect } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { auditEvents, invoiceLineItems, invoices, payments, privateBookings, privateCreditEntries, refunds, signedLinks,
  uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- Test-only: jobs, webhook events and the gym's rules live in the isolated database.
import { gyms, jobs, stripeEvents } from '@plaingym/db';
import type { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError } from '@plaingym/shared';
import type { PrivatePaymentMode } from '@plaingym/shared/contracts';
import { addDays, localDate, zonedInstant } from '@plaingym/shared/time';
import { createApp } from '../../app.js';
import { TestClock } from '../../core/clock.js';
import { FakeEmail, type EmailSuppression } from '../../infra/email/index.js';
import { PostgresJobs } from '../../infra/jobs/index.js';
import { StripePayments } from '../../infra/payments/stripe.js';
import { StripeFixtures } from '../../infra/payments/stripe-fixtures.js';
import { createPaymentService } from '../billing/payments.js';
import { createSignedLinkCheckout } from '../billing/signed-link-checkout.js';
import { createTransitionJobs } from '../billing/transitions/transitions.jobs.js';
import { composeBillingWebhooks } from '../billing/webhooks/handlers/composition.js';
import { createWebhookInbox } from '../billing/webhooks/inbox.js';
import { createWebhookInboxJobs } from '../billing/webhooks/inbox.jobs.js';
import { createWebhookInboxRoutes } from '../billing/webhooks/inbox.routes.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { authorize } from '../staff/auth.permissions.js';
import { createPrivateBookingService, type PrivateBookingService } from './booking.js';
import { createPrivateBookingJobs } from './booking.jobs.js';
import { createPrivateCancelLinks } from './cancel-link.js';

export const origin = 'https://gym.example.invalid';
export const portalPaths = { successPath: '/portal/privates', cancelPath: '/portal/privates/book' } as const;
const secret = 'whsec_privates_synthetic';
type Database = ReturnType<typeof useTestDatabase>;

/**
 * A gym with private lessons on, one 60-minute lesson type with a 5% tax, one instructor with a login, open every day,
 * and one member with no membership. Payments go through the synthetic Stripe transport, its webhooks through the
 * inbox, and paid invoices through the transitions to the booking service, as the runtime wires them.
 */
export async function bookingFixture(db: Database, options: {
  paymentMode?: PrivatePaymentMode; billingEnabled?: boolean; provider?: boolean; memberEmails?: boolean; instructorLogin?: boolean;
} = {}) {
  const factory = createFactories(db), gymId = uuidv7(), timezone = 'America/Vancouver';
  const clock = new TestClock('2028-03-01T17:00:00Z');
  await factory('gyms', gymId, { currency: 'USD', timezone, billingEnabled: options.billingEnabled ?? true,
    memberEmailsEnabled: options.memberEmails ?? true, privateLessonsEnabled: true, privatePaymentMode: options.paymentMode ?? 'online' });
  const home = await factory('households', gymId, { billingDay: 1, stripeCustomerId: 'cus_fixture', email: 'payer@example.invalid' });
  const member = await factory('members', gymId, { householdId: home.id, firstName: 'Rae', lastName: 'Student', email: 'student@example.invalid' });
  const staff = await factory('authUser', gymId);
  const teacher = await factory('authUser', gymId, { email: `coach-${gymId}@example.invalid` });
  const profile = await factory('staffProfiles', gymId, { displayName: 'Ana Coach', ...(options.instructorLogin === false ? {} : { userId: teacher.id }) });
  const instructor = await factory('privateInstructors', gymId, { staffProfileId: profile.id });
  const type = await factory('privateLessonTypes', gymId, { name: 'One-to-one', durationMinutes: 60, currency: 'USD' });
  const tax = await factory('taxRates', gymId, { name: 'Sales tax', rateMillionths: 50000, inclusive: false });
  await factory('privateLessonTypeTaxRates', gymId, { lessonTypeId: type.id, taxRateId: tax.id });
  await factory('privateInstructorRates', gymId, { instructorId: instructor.id, lessonTypeId: type.id, amountCents: 8000 });
  for (let weekday = 0; weekday < 7; weekday++)
    await factory('privateAvailabilityWindows', gymId, { instructorId: instructor.id, weekday, startMinute: 0, endMinute: 1440 });

  const transport = new StripeFixtures(gymId, Math.floor(clock.now().getTime() / 1000));
  const provider = new StripePayments(gymId, { clock, webhookSecret: secret, transport });
  const queue = new PostgresJobs({ database: db, clock }), email = new FakeEmail(), suppressed: EmailSuppression[] = [];
  const settings = createGymSettingsAccessor({ scope: db.forGym }), paymentsFor = async () => provider;
  const common = { scope: db.forGym, clock, settings, jobs: queue };
  const checkout = createSignedLinkCheckout({ ...common, paymentsFor, originFor: async () => origin });
  const inbox = createWebhookInbox({ ...common, system: db.forSystem, gymSettings: settings, paymentsFor });
  // The transitions' hooks reach the booking service, which needs the payment service built on those transitions.
  const holder: { service?: PrivateBookingService } = {};
  const booking = () => holder.service!;
  const billing = composeBillingWebhooks({ ...common, inbox, paymentsFor,
    prepare: async () => ({ email, origin }), staffRecipients: async () => ['owner@example.invalid'],
    async afterCheckoutRecorded(gym, link, session) {
      try { await checkout.complete(gym, link, session); }
      catch (error) { if (!(error instanceof AppError && error.code === 'not_found')) throw error; }
      await booking().afterCheckout(gym, link);
    },
    afterInvoicePaid: (gym, invoice) => booking().afterInvoicePaid(gym, invoice),
  });
  const paymentService = createPaymentService({ ...common, paymentsFor, transitions: billing.transitions });
  const cancelLinks = createPrivateCancelLinks(new Uint8Array(32).fill(7));
  holder.service = createPrivateBookingService({ ...common, checkout, payments: paymentService, transitions: billing.transitions,
    paymentsConfigured: async () => options.provider ?? true, cancelLinks,
    accounts: { userEmail: async (_gym, userId) => userId === teacher.id ? teacher.email : null },
    mail: async () => ({ email, gymName: 'Harbor Gym', origin }), logSuppression: event => suppressed.push(event) });
  for (const job of [...createWebhookInboxJobs(inbox), ...createTransitionJobs(() => billing.effects), ...createPrivateBookingJobs(booking, db.forGym)])
    queue.handle(job.id, job.handler, job.lane ? { lane: job.lane } : undefined);
  const app = createApp({ clock, authorize, skipSetup: true,
    contributions: { routes: createWebhookInboxRoutes(inbox) },
    resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId, timezone, enabledModules: new Set(['privates']) } }); await next(); },
    session: async (_c, next) => { await next(); } });

  const staffContext = { gymId, actor: { kind: 'user' as const, userId: staff.id } };
  const memberContext = { gymId, actor: { kind: 'system' as const } };
  /** A start two days ahead at 10:00 local, outside the notice and inside the booking window. */
  const startsAt = (days = 2, time = '10:00') => zonedInstant(addDays(localDate(clock.now(), timezone), days), time, timezone, { gap: 'shift' })!;
  const request = (extra: Record<string, unknown> = {}) => ({ requestId: uuidv7(), memberId: member.id, lessonTypeId: type.id,
    instructorId: instructor.id, startsAt: startsAt().toISOString(), pay: 'gym', ...extra });
  const read = () => db.forGym(gymId, async tx => ({
    bookings: await tx.select().from(privateBookings).orderBy(asc(privateBookings.id)),
    invoices: await tx.select().from(invoices).orderBy(asc(invoices.id)), lines: await tx.select().from(invoiceLineItems),
    payments: await tx.select().from(payments), refunds: await tx.select().from(refunds),
    credits: await tx.select().from(privateCreditEntries), links: await tx.select().from(signedLinks),
    audits: await tx.select().from(auditEvents).orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id)),
    jobs: await tx.select().from(jobs), events: await tx.select().from(stripeEvents),
  }));
  const sessions = () => [...transport.objects.values()].filter(object => object.object === 'checkout.session');
  async function drain() {
    for (let n = 0; n < 80; n++) if (!await queue.runNext()) {
      const failed = (await read()).jobs.filter(j => j.status === 'failed' || j.status === 'pending' && j.attempts > 0);
      expect(failed, 'No job may silently back off after an unexpected failure').toEqual([]);
      return;
    }
    throw new Error('Queue exceeded 80 jobs');
  }
  async function deliver(type: string, id: string, eventId = 'evt_' + uuidv7()) {
    const body = JSON.stringify({ id: eventId, object: 'event', type, livemode: false,
      data: { object: { ...transport.objects.get(id), id, metadata: { gym_id: gymId } } } });
    const timestamp = Math.floor(clock.now().getTime() / 1000);
    const signature = `t=${timestamp},v1=${createHmac('sha256', secret).update(timestamp + '.' + body).digest('hex')}`;
    const response = await app.request(origin + '/webhooks/stripe', { method: 'POST', body, headers: { 'stripe-signature': signature } });
    expect(response.status, await response.clone().text()).toBe(200);
    return eventId;
  }
  const setRules = (changes: Partial<typeof gyms.$inferInsert>) => db.forGym(gymId, tx => tx.update(gyms).set(changes).where(eq(gyms.id, gymId)));
  /** A private lesson pack sale's credits for the member, of the fixture's type unless another is named. */
  async function grantCredits(credits: number, lessonTypeId = type.id) {
    const sale = await factory('privateLessonPackSales', gymId, { memberId: member.id, householdId: home.id, lessonTypeId, lessons: credits });
    return factory('privateCreditEntries', gymId, { memberId: member.id, lessonTypeId, kind: 'grant', credits, saleId: sale.id });
  }
  const emailsTo = (to: string) => email.messages.filter(message => message.to === to);
  return { db, factory, gymId, timezone, clock, home, member, staff, teacher, profile, instructor, type, tax, transport, provider, queue,
    email, suppressed, settings, checkout, billing, paymentService, booking, cancelLinks, staffContext, memberContext, startsAt, request,
    read, sessions, drain, deliver, setRules, grantCredits, emailsTo };
}
export type BookingFixture = Awaited<ReturnType<typeof bookingFixture>>;
/** Each fixture's queue claims any gym's job in the file's database: clear them before each test. */
export async function clearJobs(db: Database) { await db.forSystem(tx => tx.delete(jobs)); }
