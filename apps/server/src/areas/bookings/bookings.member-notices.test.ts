// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditEvents, classBookings, invoices, members as memberRows, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createServerRegistry } from '../../core/registry.js';
import { setLogSink } from '../../core/log.js';
import { FakeEmail } from '../../infra/email/index.js';
import { FakeJobs, type Jobs } from '../../infra/jobs/index.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createMembersService } from '../members/members.js';
import { createMembershipService } from '../billing/memberships.js';
import { createPackCredits } from '../billing/packs/credits.js';
import { createCreditLedgerService } from '../billing/packs/ledger.service.js';
import { createBookingService, promoteWaitlist, promoteWaitlistForMember, type PromotionNotices } from './bookings.js';
import { createBookingDelivery } from './bookings.delivery.js';
import { createBookingJobs } from './bookings.jobs.js';

const db = useTestDatabase(), factory = createFactories(db);
let invoiceNumber = 900;

/**
 * A full session whose only booking is cancelled, behind which `memberId`'s portal waitlist entry is skipped because the
 * member can't book in the portal right now. The delivery's notice jobs run only when the test drains them.
 */
async function fixture() {
  const gymId = uuidv7(), clock = new TestClock('2026-10-29T16:00:00Z');
  await factory('gyms', gymId, { timezone: 'America/Vancouver', bookingWindowDays: 7, cancellationCutoffMinutes: 60, memberEmailsEnabled: true });
  const user = await factory('authUser', gymId), holder = await factory('members', gymId);
  const session = await factory('classSessions', gymId, { startsAt: new Date('2026-10-30T18:00:00Z'), endsAt: new Date('2026-10-30T19:00:00Z'), capacity: 1 });
  const program = await factory('programs', gymId);
  await factory('classSessionPrograms', gymId, { sessionId: session.id, programId: program.id });
  const actor = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  const options = { scope: db.forGym, clock }, service = createBookingService(options);
  const email = new FakeEmail(), jobs = new FakeJobs(clock);
  const delivery = createBookingDelivery({ ...options, jobs, mailer: async () => email });
  createServerRegistry({ jobs: createBookingJobs(() => delivery) }).registerJobs(jobs, new Set());
  const { booking: held } = await service.book(actor, { sessionId: session.id, memberId: holder.id, allowWaitlist: true });
  const drain = async () => { for (let n = 0; n < 20; n++) if (!await jobs.runNext()) return; throw new Error('Unexpected job loop'); };
  return { gymId, clock, actor, session, options, service, email, jobs, delivery, held, drain,
    sweep: async () => { await delivery.sweep(gymId); await drain(); } };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A payer login on the member's own household books the entry, which then waits behind the held place. */
async function portalEntry(f: Fixture, memberId: string) {
  const [member] = await db.forGym(f.gymId, tx => tx.select().from(memberRows).where(eq(memberRows.id, memberId)));
  const userId = (await factory('authUser', f.gymId)).id;
  await factory('householdUsers', f.gymId, { householdId: member!.householdId, userId, memberId, scope: 'payer' });
  const portal = { gymId: f.gymId, householdId: member!.householdId, userId };
  const { booking } = await f.service.book({ gymId: f.gymId, actor: { kind: 'user', userId }, portal },
    { sessionId: f.session.id, memberId, allowWaitlist: true });
  expect(booking).toMatchObject({ status: 'waitlisted', bookedByKind: 'member' });
  return booking;
}
/** Frees the held place while the entry's member can't book: the session's own promotion skips the entry. */
async function freeSkippedPlace(f: Fixture, entryId: string) {
  await f.service.cancel(f.actor, f.held.id);
  expect(await promoteWaitlist(f.gymId, f.session.id, f.options)).toEqual([]);
  expect(await rowOf(f, entryId)).toMatchObject({ status: 'waitlisted' });
}
const setStatus = (f: Fixture, memberId: string, status: string) =>
  db.forGym(f.gymId, tx => tx.update(memberRows).set({ status }).where(eq(memberRows.id, memberId)));
const rowOf = async (f: Fixture, id: string) =>
  (await db.forGym(f.gymId, tx => tx.select().from(classBookings).where(eq(classBookings.id, id))))[0]!;
const sentAudits = (f: Fixture, bookingId: string) => db.forGym(f.gymId, tx => tx.$count(auditEvents,
  and(eq(auditEvents.targetId, bookingId), eq(auditEvents.action, 'booking.notice_sent'))));
const memberships = (f: Fixture, notices?: PromotionNotices) =>
  createMembershipService({ ...f.options, settings: createGymSettingsAccessor({ scope: db.forGym }), promotionNotices: notices });
async function frozenMember(f: Fixture, email: string) {
  const member = await factory('members', f.gymId, { status: 'active', email }), plan = await factory('plans', f.gymId);
  const membership = await factory('memberships', f.gymId, { householdId: member.householdId, memberId: member.id, planId: plan.id,
    status: 'frozen', startsOn: '2026-10-01', nextDueOn: '2026-11-01', frozenAt: new Date('2026-10-20T16:00:00Z') });
  const entry = await portalEntry(f, member.id);
  await setStatus(f, member.id, 'frozen');
  await freeSkippedPlace(f, entry.id);
  return { member, membership, entry };
}
/** A prospect whose pack bought the entry, and whose sale was then refunded in full: no usable credits remain. */
async function emptiedPackHolder(f: Fixture, email: string) {
  const prospect = await factory('members', f.gymId, { status: 'prospect', email }), pack = await factory('classPacks', f.gymId);
  const invoice = await factory('invoices', f.gymId, { householdId: prospect.householdId, status: 'paid', number: ++invoiceNumber });
  const sale = await factory('classPackSales', f.gymId, { invoiceId: invoice.id, householdId: prospect.householdId, memberId: prospect.id, packId: pack.id });
  await factory('classCreditEntries', f.gymId, { memberId: prospect.id, kind: 'grant', credits: 10, saleId: sale.id, adjustmentId: null, reason: null });
  const entry = await portalEntry(f, prospect.id);
  await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'refunded' }).where(eq(invoices.id, invoice.id)));
  await freeSkippedPlace(f, entry.id);
  return { prospect, pack, entry };
}
/** The notice goes out from the jobs the call queued, with no sweep; a sweep afterwards sends nothing more. */
async function expectNoticeAtOnce(f: Fixture, entryId: string, address: string) {
  expect(await rowOf(f, entryId)).toMatchObject({ status: 'booked', waitlistPosition: null });
  await f.drain();
  expect(f.email.messages.map(message => message.to)).toEqual([address]);
  await f.sweep(); await f.sweep();
  expect(f.email.messages.map(message => message.to)).toEqual([address]);
  expect(await sentAudits(f, entryId)).toBe(1);
}

describe('promotion notices when a member can book again', () => {
  it('sends the notice of a resumed membership\'s promotion at once, and a sweep afterwards sends nothing more', async () => {
    const f = await fixture(), { membership, entry } = await frozenMember(f, 'resumed@example.invalid');
    expect(f.jobs.jobs).toHaveLength(0);
    await memberships(f, f.delivery).activate({ gymId: f.gymId, actor: { kind: 'system' } }, { membershipId: membership.id, revision: membership.revision });
    await expectNoticeAtOnce(f, entry.id, 'resumed@example.invalid');
  });

  it('leaves a notice whose queueing fails to the next sweep, with the booking kept', async () => {
    const f = await fixture(), { membership, entry } = await frozenMember(f, 'retried@example.invalid'), lines: string[] = [];
    const down = { async enqueue() { throw new Error('queue unavailable'); } } as unknown as Jobs;
    const broken = createBookingDelivery({ ...f.options, jobs: down, mailer: async () => f.email });
    const previous = setLogSink(line => lines.push(line));
    try {
      await memberships(f, broken).activate({ gymId: f.gymId, actor: { kind: 'system' } }, { membershipId: membership.id, revision: membership.revision });
    } finally { setLogSink(previous); }
    expect(lines.map(line => (JSON.parse(line) as { event: string }).event)).toContain('bookings.notice_enqueue_failed');
    expect(await rowOf(f, entry.id)).toMatchObject({ status: 'booked' });
    await f.drain();
    expect(f.email.messages).toEqual([]);
    await f.sweep();
    expect(f.email.messages.map(message => message.to)).toEqual(['retried@example.invalid']);
    await f.sweep();
    expect(await sentAudits(f, entry.id)).toBe(1);
  });

  it('keeps the promotion and logs when the notices themselves throw', async () => {
    const f = await fixture(), { member, entry } = await frozenMember(f, 'thrown@example.invalid'), lines: string[] = [];
    await setStatus(f, member.id, 'active');
    const previous = setLogSink(line => lines.push(line));
    try {
      const failing: PromotionNotices = { async enqueueNotices() { throw new Error('queue unavailable'); } };
      expect((await promoteWaitlistForMember(f.gymId, member.id, { ...f.options, notices: failing })).map(row => row.id)).toEqual([entry.id]);
    } finally { setLogSink(previous); }
    expect(lines.map(line => (JSON.parse(line) as { event: string }).event)).toEqual(['bookings.notice_enqueue_failed']);
    await f.sweep();
    expect(f.email.messages.map(message => message.to)).toEqual(['thrown@example.invalid']);
  });

  it('sends at once when a catalog assignment starts a trial', async () => {
    const f = await fixture(), member = await factory('members', f.gymId, { status: 'active', email: 'assigned@example.invalid' });
    const entry = await portalEntry(f, member.id);
    await setStatus(f, member.id, 'cancelled');
    await freeSkippedPlace(f, entry.id);
    const plan = await factory('plans', f.gymId, { trialDays: 7 });
    await memberships(f, f.delivery).assignFromCatalog(f.actor, { memberId: member.id, householdId: member.householdId, planId: plan.id,
      startsOn: '2026-10-29', nextDueOn: '2026-10-29', firstPeriod: 'next_billing_date' });
    await expectNoticeAtOnce(f, entry.id, 'assigned@example.invalid');
  });

  it('sends at once when staff set the member to a status the portal accepts', async () => {
    const f = await fixture(), { member, entry } = await frozenMember(f, 'reactivated@example.invalid');
    const [row] = await db.forGym(f.gymId, tx => tx.select().from(memberRows).where(eq(memberRows.id, member.id)));
    await createMembersService({ ...f.options, promotionNotices: f.delivery }).updateMember(f.actor, member.id, { revision: row!.revision, status: 'active' });
    await expectNoticeAtOnce(f, entry.id, 'reactivated@example.invalid');
  });

  it('sends at once when a pack sale grants credits', async () => {
    const f = await fixture(), { prospect, pack, entry } = await emptiedPackHolder(f, 'granted@example.invalid');
    const paid = await factory('invoices', f.gymId, { householdId: prospect.householdId, status: 'paid', paidAt: f.clock.now(), number: ++invoiceNumber });
    await factory('classPackSales', f.gymId, { invoiceId: paid.id, householdId: prospect.householdId, memberId: prospect.id, packId: pack.id });
    await createPackCredits({ ...f.options, settings: createGymSettingsAccessor({ scope: db.forGym }), promotionNotices: f.delivery }).grant(f.gymId, paid.id);
    await expectNoticeAtOnce(f, entry.id, 'granted@example.invalid');
  });

  it('sends at once when staff add credits', async () => {
    const f = await fixture(), { prospect, entry } = await emptiedPackHolder(f, 'adjusted@example.invalid');
    await createCreditLedgerService({ ...f.options, promotionNotices: f.delivery })
      .adjust(f.actor, { memberId: prospect.id, credits: 2, reason: 'Goodwill', adjustmentId: uuidv7() });
    await expectNoticeAtOnce(f, entry.id, 'adjusted@example.invalid');
  });

  it('queues only the resumed member\'s own notice, never another gym\'s', async () => {
    const f = await fixture(), g = await fixture();
    const { membership, entry } = await frozenMember(f, 'own@example.invalid');
    // Another gym's skipped entry, behind a place of its own, stays where it is.
    const { entry: elsewhere } = await frozenMember(g, 'elsewhere@example.invalid');
    await memberships(f, f.delivery).activate({ gymId: f.gymId, actor: { kind: 'system' } }, { membershipId: membership.id, revision: membership.revision });
    expect(f.jobs.jobs.map(job => job.payload)).toEqual([{ bookingId: entry.id }]);
    await expectNoticeAtOnce(f, entry.id, 'own@example.invalid');
    expect(await rowOf(g, elsewhere.id)).toMatchObject({ status: 'waitlisted' });
    expect(g.jobs.jobs).toHaveLength(0);
    expect(g.email.messages).toEqual([]);
  });
});
