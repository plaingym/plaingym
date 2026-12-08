// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { auditEvents, invoices, privateBookingRefunds, privateBookings, privateCreditEntries, refunds, payments as paymentRows, uuidv7 } from '@plaingym/db';
import type { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createPortalInvitationStore } from '../../infra/auth/portal-invitations.js';
import { FakeEmail } from '../../infra/email/index.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakePayments } from '../../infra/payments/index.js';
import { createPaymentService } from '../billing/payments.js';
import { createChargeRunner } from '../billing/runner/index.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createPrivateCancellation } from './cancel.js';
import { createPrivateCancelJobs, createPrivateCancelNotices } from './cancel.jobs.js';
import { lockMemberPrivateCredits, spendPrivateCredit } from './credits.js';

type Database = ReturnType<typeof useTestDatabase>;
type BookingOverrides = Partial<typeof privateBookings.$inferInsert>;
/** The lesson every fixture booking is for: 48 hours after the fixture's clock starts, for an hour. */
export const lessonStart = new Date('2027-03-10T12:00:00Z');
export const fixtureNow = new Date('2027-03-08T12:00:00Z');
export const hours = (count: number) => count * 3_600_000;

/**
 * A gym with private lessons on, billing live through a fake provider, a lesson type and two instructors (Ana, who has
 * a login, and Sam). The paying household has two members with portal logins: Robin (the payer's own member) and Kim
 * (an adult with a member-only login); another household has Out and its payer.
 */
export async function cancelFixture(db: Database, gym: Record<string, unknown> = {}) {
  const factory = createFactories(db), gymId = uuidv7(), clock = new TestClock(fixtureNow);
  await factory('gyms', gymId, { privateLessonsEnabled: true, billingEnabled: true, memberEmailsEnabled: true, ...gym });
  const home = await factory('households', gymId, { stripeCustomerId: 'cus_fixture', email: 'payer@example.invalid' });
  await factory('paymentMethods', gymId, { householdId: home.id, processorId: 'pm_4242', isDefault: true });
  const member = await factory('members', gymId, { householdId: home.id, firstName: 'Robin', lastName: 'Lee', email: 'robin@example.invalid' });
  const sibling = await factory('members', gymId, { householdId: home.id, firstName: 'Kim', lastName: 'Lee', email: 'kim@example.invalid' });
  const otherHome = await factory('households', gymId, { email: 'other@example.invalid' });
  const outsider = await factory('members', gymId, { householdId: otherHome.id, firstName: 'Out', lastName: 'Sider', email: 'out@example.invalid' });
  const staffUser = await factory('authUser', gymId), coachUser = await factory('authUser', gymId), otherCoachUser = await factory('authUser', gymId);
  const payerUser = await factory('authUser', gymId), siblingUser = await factory('authUser', gymId), otherUser = await factory('authUser', gymId);
  await factory('householdUsers', gymId, { householdId: home.id, userId: payerUser.id, memberId: member.id, scope: 'payer' });
  await factory('householdUsers', gymId, { householdId: home.id, userId: siblingUser.id, memberId: sibling.id, scope: 'member' });
  await factory('householdUsers', gymId, { householdId: otherHome.id, userId: otherUser.id, memberId: outsider.id, scope: 'payer' });
  const profile = await factory('staffProfiles', gymId, { displayName: 'Ana Coach', userId: coachUser.id });
  const otherProfile = await factory('staffProfiles', gymId, { displayName: 'Sam Coach', userId: otherCoachUser.id });
  const instructor = await factory('privateInstructors', gymId, { staffProfileId: profile.id });
  const otherInstructor = await factory('privateInstructors', gymId, { staffProfileId: otherProfile.id });
  const type = await factory('privateLessonTypes', gymId, { name: 'One-to-one' });

  const provider = new FakePayments(gymId, clock);
  provider.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid' });
  const settings = createGymSettingsAccessor({ scope: db.forGym });
  /** Set `connected` to false to leave the payment service without a provider, as a gym with no Stripe key has. */
  const stripe = { connected: true };
  const billing = { scope: db.forGym, clock, settings, jobs: new FakeJobs(clock), paymentsFor: async () => stripe.connected ? provider : null,
    transitions: createInvoiceTransitions({ scope: db.forGym, clock }) };
  const payments = createPaymentService({ ...billing, runner: createChargeRunner({ ...billing, payments: async () => provider }) });
  const context = { gymId, actor: { kind: 'user' as const, userId: staffUser.id } };
  const jobs = new FakeJobs(clock), email = new FakeEmail();
  const cancellation = createPrivateCancellation({ scope: db.forGym, clock, jobs: () => jobs, payments: () => payments });
  const notices = createPrivateCancelNotices({ scope: db.forGym, clock, settings,
    accounts: { userEmail: async (_gymId, userId) => userId === coachUser.id ? 'ana@example.invalid' : null },
    loginEmails: createPortalInvitationStore(() => db.system.db).loginEmails,
    prepare: async () => ({ email, gymName: 'Test Gym' }) });
  const handlers = new Map(createPrivateCancelJobs({ cancellation: () => cancellation, notices: () => notices }).map(job => [job.id, job.handler]));

  /** Runs every queued job of this name `times` times, as the worker would on retries. */
  async function run(name: string, times = 1) {
    for (const job of jobs.jobs.filter(row => row.name === name)) for (let attempt = 1; attempt <= times; attempt++)
      await handlers.get(name)!(job.payload, { jobId: job.id, gymId, timezone: 'UTC', attempt, clock });
  }
  const booking = (overrides: BookingOverrides = {}) => factory('privateBookings', gymId, { memberId: member.id, householdId: home.id,
    instructorId: instructor.id, lessonTypeId: type.id, startsAt: lessonStart, endsAt: new Date(lessonStart.getTime() + hours(1)),
    ruleCutoffHours: 24, ruleLateCancelKeeps: true, createdAt: fixtureNow, ...overrides });
  /**
   * A confirmed booking paid with the member's one private credit, from a lot that expires at `lotExpiresAt` (never by
   * default), of a pack sold with `expiryDays` (none by default).
   */
  async function creditBooking(overrides: BookingOverrides = {}, lotExpiresAt: Date | null = null, expiryDays: number | null = null) {
    const memberId = overrides.memberId ?? member.id, householdId = overrides.householdId ?? home.id;
    const sale = await factory('privateLessonPackSales', gymId, { memberId, householdId, lessonTypeId: type.id, lessons: 1, expiryDays });
    await factory('privateCreditEntries', gymId, { memberId, lessonTypeId: type.id, kind: 'grant', credits: 1, saleId: sale.id,
      expiresAt: lotExpiresAt, createdAt: fixtureNow });
    const row = await booking({ payment: 'credit', ...overrides });
    await db.forGym(gymId, async tx => {
      await lockMemberPrivateCredits(tx, memberId);
      await spendPrivateCredit(tx, { gymId, memberId, lessonTypeId: type.id, bookingId: row.id, now: fixtureNow });
    });
    return row;
  }
  /** A confirmed booking with its own invoice: open, or paid by card through the fake provider. */
  async function invoiceBooking(state: 'open' | 'paid', overrides: BookingOverrides = {}) {
    const invoice = await payments.createOneOff(context, { source: 'custom', householdId: overrides.householdId ?? home.id, dueOn: '2027-03-08',
      description: 'One-to-one with Ana Coach', amountCents: 8000, currency: 'USD' });
    if (state === 'paid') {
      const result = await payments.charge(context, invoice.id);
      if (result.status !== 'succeeded') throw new Error('The fixture charge did not succeed');
    }
    return booking({ payment: 'invoice', invoiceId: invoice.id, ...overrides });
  }
  const read = {
    booking: async (id: string) => (await db.forGym(gymId, tx => tx.select().from(privateBookings).where(eq(privateBookings.id, id))))[0]!,
    invoice: async (id: string) => (await db.forGym(gymId, tx => tx.select().from(invoices).where(eq(invoices.id, id))))[0]!,
    credits: (bookingId: string) => db.forGym(gymId, tx => tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.bookingId, bookingId))),
    commands: (bookingId: string) => db.forGym(gymId, tx => tx.select().from(privateBookingRefunds).where(eq(privateBookingRefunds.bookingId, bookingId))),
    refunds: async (invoiceId: string) => db.forGym(gymId, tx => tx.select({ refund: refunds }).from(refunds)
      .innerJoin(paymentRows, eq(paymentRows.id, refunds.paymentId)).where(eq(paymentRows.invoiceId, invoiceId))).then(rows => rows.map(row => row.refund)),
    audits: (action: string) => db.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, action))),
  };
  return { gymId, clock, factory, home, member, sibling, otherHome, outsider, staffUser, coachUser, otherCoachUser, payerUser, siblingUser, otherUser,
    profile, instructor, otherInstructor, type, provider, payments, context, jobs, email, cancellation, notices, run, booking, creditBooking,
    invoiceBooking, stripe, read };
}
export type CancelFixture = Awaited<ReturnType<typeof cancelFixture>>;
