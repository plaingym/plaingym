// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { attendances, members, payments as paymentRows, privateBookingRefunds, privateCreditEntries, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { AppError } from '@plaingym/shared';
import { createPortalInvitationStore } from '../../infra/auth/portal-invitations.js';
import { createBillingAlerts, sendAlertJob } from '../billing/alerts/index.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import {
  createPrivateCancellation, privateBookingCancelled, privateCancelNoticeJob, privateCancelReason, privateCancelTerms, privateRefundJob,
  privateRefundOwedAction, privateVoidJob,
} from './cancel.js';
import { createPrivateCancelNotices } from './cancel.jobs.js';
import { cancelFixture, fixtureNow, hours, lessonStart, type CancelFixture } from './cancel.test-helper.js';
import {
  lockMemberPrivateCredits, privateCreditCancelGranted, returnPrivateCredit, spendPrivateCredit, usablePrivateLots,
} from './credits.js';
import { createPrivateCreditExpiry } from './packs.jobs.js';

const db = useTestDatabase();
const link = { kind: 'link' } as const;
const staff = (f: CancelFixture) => ({ kind: 'staff', userId: f.staffUser.id }) as const;
const at = (f: CancelFixture, beforeStart: number) => f.clock.set(new Date(lessonStart.getTime() - beforeStart));
const terms = (status: string, keeps = true) => ({ status, startsAt: lessonStart, endsAt: new Date(lessonStart.getTime() + hours(1)),
  ruleCutoffHours: 24, ruleLateCancelKeeps: keeps });
const before = (ms: number) => new Date(lessonStart.getTime() - ms);
/** The plain-text body with its line wrapping undone. */
const flat = (text: string) => text.replace(/\s+/g, ' ');

describe('the cancellation outcome', () => {
  it('cancels only confirmed bookings; a held one is released at its hold\'s end', () => {
    expect(privateCancelTerms(terms('held'), 'staff', fixtureNow)).toEqual({ refused: 'held' });
    for (const status of ['released', 'cancelled', 'attended', 'no_show'])
      expect(privateCancelTerms(terms(status), 'gym', fixtureNow)).toEqual({ refused: 'not_cancellable' });
  });
  it('lets the booker cancel only before the cutoff, and returns then', () => {
    expect(privateCancelTerms(terms('confirmed'), 'booker', before(hours(24) + 1))).toEqual({ refused: null, returns: true });
    expect(privateCancelTerms(terms('confirmed'), 'booker', before(hours(24)))).toEqual({ refused: 'past_cutoff' });
    expect(privateCancelTerms(terms('confirmed', false), 'booker', before(hours(1)))).toEqual({ refused: 'past_cutoff' });
  });
  it('lets staff cancel until the end; after the cutoff it keeps the payment only when the booking says so', () => {
    expect(privateCancelTerms(terms('confirmed'), 'staff', before(hours(30)))).toEqual({ refused: null, returns: true });
    expect(privateCancelTerms(terms('confirmed'), 'staff', before(hours(10)))).toEqual({ refused: null, returns: false });
    expect(privateCancelTerms(terms('confirmed', false), 'staff', before(hours(10)))).toEqual({ refused: null, returns: true });
    expect(privateCancelTerms(terms('confirmed', false), 'staff', lessonStart)).toEqual({ refused: null, returns: false });
    expect(privateCancelTerms(terms('confirmed', false), 'staff', before(-hours(1)))).toEqual({ refused: 'ended' });
  });
  it('always returns when the gym cancelled, until the lesson ends', () => {
    expect(privateCancelTerms(terms('confirmed'), 'gym', before(hours(10)))).toEqual({ refused: null, returns: true });
    expect(privateCancelTerms(terms('confirmed'), 'gym', before(-hours(0.5)))).toEqual({ refused: null, returns: true });
    expect(privateCancelTerms(terms('confirmed'), 'gym', before(-hours(1)))).toEqual({ refused: 'ended' });
  });
});

describe('cancelling a private lesson', () => {
  it('before the cutoff gives the booker\'s credit back once, and a second cancel is refused', async () => {
    const f = await cancelFixture(db), row = await f.creditBooking();
    const result = await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    expect(result).toMatchObject({ outcome: 'returned', booking: { status: 'cancelled', cancelledByKind: 'booker', cancelReturned: true, revision: row.revision + 1 } });
    await expect(f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link }))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['not_cancellable'] } });
    expect((await f.read.credits(row.id)).map(entry => entry.kind).sort()).toEqual(['return', 'use']);
    expect(await f.read.audits(privateBookingCancelled)).toMatchObject([{ targetId: row.id, after: { status: 'cancelled', by: 'booker', outcome: 'returned' } }]);
    expect(f.jobs.jobs.map(job => job.name)).toEqual([privateCancelNoticeJob]);
  });
  it('before the cutoff refunds a paid booking in full through the provider, once, even when the job runs again after a crash', async () => {
    const f = await cancelFixture(db), row = await f.invoiceBooking('paid');
    const result = await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    expect(result.outcome).toBe('refunded');
    expect(await f.read.commands(row.id)).toMatchObject([{ invoiceId: row.invoiceId, completedAt: null }]);
    const refund = vi.spyOn(f.provider, 'refund');
    await f.run(privateRefundJob);
    expect(await f.read.refunds(row.invoiceId!)).toMatchObject([{ amountCents: 8000, status: 'succeeded', reason: privateCancelReason }]);
    expect((await f.read.commands(row.id))[0]!.completedAt).toEqual(fixtureNow);
    expect((await f.read.invoice(row.invoiceId!)).status).toBe('refunded');
    // A crash after the refund but before the command was completed: the retry refunds nothing more.
    await db.forGym(f.gymId, tx => tx.update(privateBookingRefunds).set({ completedAt: null }).where(eq(privateBookingRefunds.bookingId, row.id)));
    await f.run(privateRefundJob, 2);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(await f.read.refunds(row.invoiceId!)).toHaveLength(1);
    expect((await f.read.commands(row.id))[0]!.completedAt).not.toBeNull();
  });
  it('before the cutoff leaves a cash payment as paid, tells the booker the gym refunds it in person and alerts staff once', async () => {
    const f = await cancelFixture(db), row = await f.invoiceBooking('open');
    await f.payments.manualPayment(f.context, row.invoiceId!, { amountCents: 8000, currency: 'USD', method: 'cash', reference: null, paidAt: fixtureNow.toISOString() });
    expect((await f.read.invoice(row.invoiceId!)).status).toBe('paid');
    const result = await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    expect(result.outcome).toBe('refunded');
    const refund = vi.spyOn(f.payments, 'refund');
    // Run again, as on a retry: the completed command records nothing and queues no second alert.
    await f.run(privateRefundJob, 2);
    expect(refund).not.toHaveBeenCalled();
    expect(await f.read.refunds(row.invoiceId!)).toEqual([]);
    expect((await f.read.invoice(row.invoiceId!)).status).toBe('paid');
    expect((await f.read.commands(row.id))[0]!.completedAt).not.toBeNull();
    expect(await f.read.audits(privateRefundOwedAction)).toMatchObject([{ targetId: row.id,
      after: { invoiceId: row.invoiceId, amountCents: 8000, currency: 'USD' } }]);
    const queued = f.jobs.jobs.filter(job => job.name === sendAlertJob);
    expect(queued).toMatchObject([{ payload: { kind: 'private_refund_owed', bookingId: row.id } }]);

    // The billing alert reaches the staff who record payments, once, naming the lesson and the amount.
    const roles: unknown[] = [];
    const alerts = createBillingAlerts({ scope: db.forGym, clock: f.clock, jobs: f.jobs, settings: createGymSettingsAccessor({ scope: db.forGym }),
      accounts: { staffLogins: async (_gymId, wanted) => { roles.push(wanted); return [{ userId: 'desk', email: 'desk@example.invalid' }]; } },
      prepare: async () => ({ email: f.email, origin: 'https://gym.example.com', gymName: 'Test Gym' }) });
    for (let attempt = 1; attempt <= 2; attempt++)
      await alerts.send(queued[0]!.payload, { jobId: queued[0]!.id, gymId: f.gymId, timezone: 'UTC', attempt, clock: f.clock });
    expect(roles[0]).toEqual(['owner', 'admin', 'front_desk']);
    const sent = f.email.messages.filter(message => message.to === 'desk@example.invalid');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe('Cash or check owed back for a cancelled private lesson');
    expect(flat(sent[0]!.text)).toContain('The private lesson for Robin Lee, One-to-one on');
    expect(flat(sent[0]!.text)).toContain('$80.00 of it was paid by cash, check or another way');
    expect(await f.read.audits('billing.alert.private_refund_owed.sent')).toMatchObject([{ targetId: row.invoiceId, after: { bookingId: row.id } }]);

    await f.run(privateCancelNoticeJob);
    const booker = f.email.messages.filter(message => message.to === 'robin@example.invalid').map(message => flat(message.text));
    expect(booker).toEqual([expect.stringContaining('The gym will refund your payment in person.')]);
    expect(booker[0]).not.toContain('refunded in full');
  });
  it('sends no alert once staff have recorded the cash refund', async () => {
    const f = await cancelFixture(db), row = await f.invoiceBooking('open');
    await f.payments.manualPayment(f.context, row.invoiceId!, { amountCents: 8000, currency: 'USD', method: 'check', reference: '1001', paidAt: fixtureNow.toISOString() });
    const [payment] = await db.forGym(f.gymId, tx => tx.select().from(paymentRows).where(eq(paymentRows.invoiceId, row.invoiceId!)));
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    await f.run(privateRefundJob);
    await f.payments.refund(f.context, payment!.id, { amountCents: 8000, currency: 'USD', reason: 'Handed back' });
    const alerts = createBillingAlerts({ scope: db.forGym, clock: f.clock, jobs: f.jobs, settings: createGymSettingsAccessor({ scope: db.forGym }),
      accounts: { staffLogins: async () => [{ userId: 'desk', email: 'desk@example.invalid' }] }, prepare: async () => ({ email: f.email, origin: 'https://gym.example.com' }) });
    const [queued] = f.jobs.jobs.filter(job => job.name === sendAlertJob);
    await alerts.send(queued!.payload, { jobId: queued!.id, gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock });
    expect(f.email.messages.filter(message => message.to === 'desk@example.invalid')).toEqual([]);
    // The student's email doesn't promise to hand back what staff already handed back.
    await f.run(privateCancelNoticeJob);
    const booker = f.email.messages.filter(message => message.to === 'robin@example.invalid').map(message => flat(message.text));
    expect(booker).toHaveLength(1);
    expect(booker[0]).not.toContain('in person');
    expect(booker[0]).not.toContain('will be refunded');
    expect(booker[0]).toContain('Your payment has already been refunded.');
  });
  it('still tells the booker the gym refunds in person while part of the cash is owed back', async () => {
    const f = await cancelFixture(db), row = await f.invoiceBooking('open');
    await f.payments.manualPayment(f.context, row.invoiceId!, { amountCents: 8000, currency: 'USD', method: 'cash', reference: null, paidAt: fixtureNow.toISOString() });
    const [cash] = await db.forGym(f.gymId, tx => tx.select().from(paymentRows).where(eq(paymentRows.invoiceId, row.invoiceId!)));
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    await f.run(privateRefundJob);
    // Staff hand back part of it before the notice goes; the rest is still owed back.
    await f.payments.refund(f.context, cash!.id, { amountCents: 3000, currency: 'USD', reason: 'Handed back' });
    await f.run(privateCancelNoticeJob);
    const booker = f.email.messages.filter(message => message.to === 'robin@example.invalid').map(message => flat(message.text));
    expect(booker).toEqual([expect.stringContaining('The gym will refund your payment in person.')]);
  });
  it('resends its own refund still pending after a lost answer under the same key, and never refunds twice', async () => {
    const f = await cancelFixture(db), row = await f.invoiceBooking('paid');
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    const refund = vi.spyOn(f.provider, 'refund').mockRejectedValueOnce(new Error('connection reset'));
    await expect(f.run(privateRefundJob)).rejects.toThrow();
    expect(await f.read.refunds(row.invoiceId!)).toMatchObject([{ status: 'pending', reason: privateCancelReason }]);
    await f.run(privateRefundJob);
    expect(refund).toHaveBeenCalledTimes(2);
    expect(refund.mock.calls[0]![0].idempotencyKey).toBe(refund.mock.calls[1]![0].idempotencyKey);
    expect(await f.read.refunds(row.invoiceId!)).toMatchObject([{ amountCents: 8000, status: 'succeeded' }]);
  });
  it('before the cutoff voids an open invoice after commit', async () => {
    const f = await cancelFixture(db), row = await f.invoiceBooking('open');
    const result = await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    expect(result.outcome).toBe('voided');
    expect((await f.read.invoice(row.invoiceId!)).status).toBe('void');
    expect(f.jobs.jobs.map(job => job.name).sort()).toEqual([privateCancelNoticeJob, privateVoidJob].sort());
    await f.run(privateVoidJob);
    expect((await f.read.invoice(row.invoiceId!)).status).toBe('void');
    expect(await f.read.commands(row.id)).toEqual([]);
  });
  it('refunds instead when a void left to the job finds the invoice paid meanwhile', async () => {
    const f = await cancelFixture(db), row = await f.invoiceBooking('open');
    vi.spyOn(f.payments, 'voidInvoice').mockRejectedValueOnce(new AppError('unavailable', 'Stripe is unavailable'));
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'staff', actor: staff(f) })).outcome).toBe('voided');
    expect((await f.read.invoice(row.invoiceId!)).status).toBe('open');
    await f.payments.charge(f.context, row.invoiceId!);
    await f.run(privateVoidJob);
    expect(await f.read.commands(row.id)).toHaveLength(1);
    await f.run(privateRefundJob);
    expect(await f.read.refunds(row.invoiceId!)).toMatchObject([{ amountCents: 8000, status: 'succeeded' }]);
    // The booker is told about the refund, not the void the cancellation first recorded.
    await f.run(privateCancelNoticeJob);
    expect(f.email.messages.filter(message => message.to === 'robin@example.invalid').map(message => flat(message.text)))
      .toEqual([expect.stringContaining('Your payment will be refunded in full.')]);
  });
  it('after the cutoff with a late cancellation kept: refuses the booker, and staff keep the credit, the payment and the invoice', async () => {
    const f = await cancelFixture(db), credit = await f.creditBooking();
    const paid = await f.invoiceBooking('paid', { startsAt: new Date(lessonStart.getTime() + hours(2)), endsAt: new Date(lessonStart.getTime() + hours(3)) });
    const open = await f.invoiceBooking('open', { instructorId: f.otherInstructor.id });
    at(f, hours(10));
    for (const row of [credit, paid, open])
      await expect(f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link }))
        .rejects.toMatchObject({ details: { reason: ['past_cutoff'] } });
    for (const row of [credit, paid, open]) {
      const result = await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'staff', actor: staff(f) });
      expect(result).toMatchObject({ outcome: 'kept', booking: { status: 'cancelled', cancelledByKind: 'staff', cancelReturned: false } });
    }
    expect((await f.read.credits(credit.id)).map(entry => entry.kind)).toEqual(['use']);
    expect(await f.read.commands(paid.id)).toEqual([]);
    expect((await f.read.invoice(paid.invoiceId!)).status).toBe('paid');
    expect((await f.read.invoice(open.invoiceId!)).status).toBe('open');
    expect(f.jobs.jobs.map(job => job.name)).toEqual([privateCancelNoticeJob, privateCancelNoticeJob, privateCancelNoticeJob]);
  });
  it('after the cutoff and before the start, a booking whose late cancellation doesn\'t keep the payment returns or refunds once', async () => {
    const f = await cancelFixture(db), credit = await f.creditBooking({ ruleLateCancelKeeps: false });
    const paid = await f.invoiceBooking('paid', { ruleLateCancelKeeps: false, instructorId: f.otherInstructor.id });
    at(f, hours(10));
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: credit.id, by: 'staff', actor: staff(f) })).outcome).toBe('returned');
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: paid.id, by: 'staff', actor: staff(f) })).outcome).toBe('refunded');
    await f.run(privateRefundJob, 2);
    expect((await f.read.credits(credit.id)).map(entry => entry.kind).sort()).toEqual(['return', 'use']);
    expect(await f.read.refunds(paid.invoiceId!)).toMatchObject([{ amountCents: 8000, status: 'succeeded' }]);
  });
  it('uses the booking\'s own rules, never the gym\'s current ones', async () => {
    // Booked under a 24-hour cutoff that keeps late payments; the gym has since moved to 2 hours that don't.
    const f = await cancelFixture(db, { privateCancelCutoffHours: 2, privateLateCancelKeeps: false });
    const row = await f.creditBooking({ ruleCutoffHours: 24, ruleLateCancelKeeps: true });
    at(f, hours(10));
    await expect(f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link }))
      .rejects.toMatchObject({ details: { reason: ['past_cutoff'] } });
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'staff', actor: staff(f) })).outcome).toBe('kept');
    expect((await f.read.credits(row.id)).map(entry => entry.kind)).toEqual(['use']);
  });
  it('returns or refunds once when the gym cancelled, after the cutoff and after the start', async () => {
    const f = await cancelFixture(db), credit = await f.creditBooking();
    const paid = await f.invoiceBooking('paid', { instructorId: f.otherInstructor.id });
    at(f, -hours(0.5));
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: credit.id, by: 'gym', actor: staff(f) })).outcome).toBe('returned');
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: paid.id, by: 'gym', actor: staff(f) })).outcome).toBe('refunded');
    await f.run(privateRefundJob, 2);
    expect((await f.read.credits(credit.id)).filter(entry => entry.kind === 'return')).toHaveLength(1);
    expect(await f.read.refunds(paid.invoiceId!)).toHaveLength(1);
    expect((await f.read.booking(credit.id))).toMatchObject({ cancelledByKind: 'gym', cancelReturned: true });
  });
  it('keeps the credit spent when the pack it came from was refunded', async () => {
    const f = await cancelFixture(db), row = await f.creditBooking();
    const [use] = await f.read.credits(row.id);
    const [lot] = await db.forGym(f.gymId, tx => tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.id, use!.lotId!)));
    await f.factory('privateCreditEntries', f.gymId, { memberId: f.member.id, lessonTypeId: f.type.id, kind: 'reverse', credits: -1, lotId: lot!.id, saleId: lot!.saleId });
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'gym', actor: staff(f) })).outcome).toBe('kept');
    expect((await f.read.booking(row.id)).cancelReturned).toBe(false);
  });
  it('returns nothing and answers expired when the credit\'s pack has expired, and tells the booker so', async () => {
    // The fixture's clock is 12:00 two days before the lesson; each credit's lot expires at 13:00 that day.
    const expiresAt = new Date(fixtureNow.getTime() + hours(1));
    const f = await cancelFixture(db), expired = await f.creditBooking({}, expiresAt);
    const usable = () => db.forGym(f.gymId, tx => usablePrivateLots(tx, f.member.id, f.type.id, f.clock.now()));
    at(f, hours(46));
    expect(await usable()).toEqual([]);
    const result = await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: expired.id, by: 'booker', actor: link });
    expect(result).toMatchObject({ outcome: 'expired', booking: { status: 'cancelled', cancelReturned: false } });
    expect((await f.read.credits(expired.id)).map(entry => entry.kind)).toEqual(['use']);
    expect(await usable()).toEqual([]);
    expect(await f.read.audits(privateBookingCancelled)).toMatchObject([{ targetId: expired.id, after: { outcome: 'expired' } }]);
    await f.run(privateCancelNoticeJob);
    const booker = f.email.messages.find(message => message.to === 'robin@example.invalid')!;
    expect(flat(booker.text)).toContain('The credit had expired, so it wasn\'t returned.');
    // Before the lot expired the credit comes back as before.
    at(f, hours(48));
    const fresh = await f.creditBooking({ instructorId: f.otherInstructor.id }, expiresAt);
    at(f, hours(47.5));
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: fresh.id, by: 'booker', actor: link })).outcome).toBe('returned');
    expect((await f.read.credits(fresh.id)).map(entry => entry.kind).sort()).toEqual(['return', 'use']);
    expect((await usable()).map(lot => lot.remaining)).toEqual([1]);
  });
  it('grants one fresh credit with the pack\'s expiry length when the gym cancels a credit whose pack has expired', async () => {
    // The fixture's clock is 12:00 two days before the lesson; each credit's lot expires at 13:00 that day, from a
    // 30-day pack. Each booking spends its own lot, so they are all made before any is cancelled.
    const expiresAt = new Date(fixtureNow.getTime() + hours(1)), timezone = 'America/New_York';
    const f = await cancelFixture(db, { timezone });
    const first = await f.creditBooking({}, expiresAt, 30), raced = await f.creditBooking({ instructorId: f.otherInstructor.id }, expiresAt, 30);
    const byStaff = await f.creditBooking({ startsAt: before(-hours(2)), endsAt: before(-hours(3)) }, expiresAt, 30);
    const refunded = await f.creditBooking({ startsAt: before(-hours(4)), endsAt: before(-hours(5)) }, expiresAt, 30);
    const [refundedUse] = await f.read.credits(refunded.id);
    const [refundedLot] = await db.forGym(f.gymId, tx => tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.id, refundedUse!.lotId!)));
    await f.factory('privateCreditEntries', f.gymId, { memberId: f.member.id, lessonTypeId: f.type.id, kind: 'reverse', credits: -1,
      lotId: refundedLot!.id, saleId: refundedLot!.saleId });
    const usable = () => db.forGym(f.gymId, tx => usablePrivateLots(tx, f.member.id, f.type.id, f.clock.now()));
    // 14:00 UTC is 09:00 on 8 March in New York; 30 days on is 7 April, whose midnight is 04:00 UTC (daylight time).
    at(f, hours(46));
    const freshExpiry = new Date('2027-04-07T04:00:00Z');
    expect(await usable()).toEqual([]);

    const result = await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: first.id, by: 'gym', actor: staff(f) });
    expect(result).toMatchObject({ outcome: 'returned', booking: { status: 'cancelled', cancelReturned: true } });
    const grants = async (bookingId: string) => (await f.read.credits(bookingId)).filter(entry => entry.kind === 'grant');
    const [fresh] = await grants(first.id);
    expect(fresh).toMatchObject({ lessonTypeId: f.type.id, credits: 1, saleId: null, lotId: null, expiresAt: freshExpiry });
    expect(await f.read.audits(privateCreditCancelGranted)).toMatchObject([{ targetId: fresh!.id, actorKind: 'user', actorUserId: f.staffUser.id,
      after: { bookingId: first.id, expiredLotId: expect.any(String) } }]);
    expect(await f.read.audits(privateBookingCancelled)).toMatchObject([{ targetId: first.id, after: { by: 'gym', outcome: 'returned' } }]);

    // Two returns racing for one booking grant once; a later cancellation finds it and grants nothing more.
    const returnAsGym = () => db.forGym(f.gymId, tx => returnPrivateCredit(tx, { gymId: f.gymId, bookingId: raced.id, now: f.clock.now(), by: 'gym', timezone }));
    expect(await Promise.all([returnAsGym(), returnAsGym()])).toEqual([true, true]);
    expect(await grants(raced.id)).toHaveLength(1);
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: raced.id, by: 'gym', actor: staff(f) })).outcome).toBe('returned');
    expect(await grants(raced.id)).toHaveLength(1);
    expect(await f.read.audits(privateCreditCancelGranted)).toHaveLength(2);

    // Staff cancelling for the booker give nothing back, as the booker's own cancellation; a refunded pack keeps it.
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: byStaff.id, by: 'staff', actor: staff(f) })).outcome).toBe('expired');
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: refunded.id, by: 'gym', actor: staff(f) })).outcome).toBe('kept');
    expect((await f.read.credits(byStaff.id)).map(entry => entry.kind)).toEqual(['use']);
    expect((await f.read.credits(refunded.id)).map(entry => entry.kind)).toEqual(['use']);

    // The fresh lots pay a later lesson.
    const freshLots = [fresh!.id, (await grants(raced.id))[0]!.id];
    expect((await usable()).map(lot => [lot.id, lot.remaining]).sort()).toEqual(freshLots.map(id => [id, 1]).sort());
    const later = await f.booking({ payment: 'credit', startsAt: new Date('2027-05-01T12:00:00Z'), endsAt: new Date('2027-05-01T13:00:00Z') });
    const spent = await db.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      return spendPrivateCredit(tx, { gymId: f.gymId, memberId: f.member.id, lessonTypeId: f.type.id, bookingId: later.id, now: f.clock.now() });
    });
    if (spent.outcome !== 'spent') throw new Error('The fresh credit did not pay the lesson');
    expect(freshLots).toContain(spent.entry.lotId);
    const unspent = freshLots.find(id => id !== spent.entry.lotId)!;

    // Once its time passes the expiry job expires the unspent one, and the gym cancelling the lesson its sibling paid
    // grants again, with the 30 days of the pack the first lot came from.
    f.clock.set(freshExpiry);
    expect(await createPrivateCreditExpiry({ scope: db.forGym, clock: f.clock }).run(f.gymId)).toBe(1);
    expect(await db.forGym(f.gymId, tx => tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.kind, 'expire'))))
      .toMatchObject([{ lotId: unspent, credits: -1 }]);
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: later.id, by: 'gym', actor: staff(f) })).outcome).toBe('returned');
    // 04:00 UTC on 7 April is midnight in New York; 30 days on is 7 May.
    expect(await grants(later.id)).toMatchObject([{ credits: 1, saleId: null, expiresAt: new Date('2027-05-07T04:00:00Z') }]);
  });
  it('grants an erased member no fresh credit when their erasure cancels a lesson whose pack has expired', async () => {
    const f = await cancelFixture(db), row = await f.creditBooking({}, new Date(fixtureNow.getTime() + hours(1)), 30);
    at(f, hours(46));
    await db.forGym(f.gymId, tx => tx.update(members).set({ anonymizedAt: f.clock.now() }).where(eq(members.id, f.member.id)));
    const result = await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'gym', actor: staff(f), erasure: true });
    expect(result).toMatchObject({ outcome: 'expired', booking: { status: 'cancelled', cancelReturned: false } });
    expect((await f.read.credits(row.id)).map(entry => entry.kind)).toEqual(['use']);
    expect(await f.read.audits(privateCreditCancelGranted)).toEqual([]);
  });
  it('refuses a held booking, a lesson that has ended, and a stale revision', async () => {
    const f = await cancelFixture(db);
    const invoice = await f.payments.createOneOff(f.context, { source: 'custom', householdId: f.home.id, dueOn: '2027-03-08',
      description: 'Held', amountCents: 8000, currency: 'USD' });
    const held = await f.booking({ status: 'held', payment: 'checkout', invoiceId: invoice.id, holdExpiresAt: new Date(fixtureNow.getTime() + hours(0.5)) });
    await expect(f.cancellation.cancel({ gymId: f.gymId }, { bookingId: held.id, by: 'staff', actor: staff(f) }))
      .rejects.toMatchObject({ details: { reason: ['held'] } });
    const row = await f.creditBooking({ instructorId: f.otherInstructor.id });
    await expect(f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'staff', actor: staff(f), revision: row.revision + 5 }))
      .rejects.toMatchObject({ name: 'RevisionConflictError' });
    at(f, -hours(1));
    await expect(f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'gym', actor: staff(f) }))
      .rejects.toMatchObject({ details: { reason: ['ended'] } });
    expect(f.jobs.jobs).toEqual([]);
  });
  it('answers a missing or refused booking before it needs its job queue', async () => {
    const f = await cancelFixture(db), unwired = createPrivateCancellation({ scope: db.forGym, clock: f.clock });
    await expect(unwired.cancel({ gymId: f.gymId }, { bookingId: uuidv7(), by: 'staff', actor: staff(f) })).rejects.toMatchObject({ code: 'not_found' });
    const row = await f.creditBooking();
    at(f, -hours(1));
    await expect(unwired.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'gym', actor: staff(f) })).rejects.toMatchObject({ details: { reason: ['ended'] } });
  });
  it('never writes class attendance', async () => {
    const f = await cancelFixture(db), row = await f.creditBooking();
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'staff', actor: staff(f) });
    expect(await db.forGym(f.gymId, tx => tx.select().from(attendances).where(eq(attendances.memberId, f.member.id)))).toEqual([]);
  });
});

describe('cancellation notices', () => {
  it.each([
    { gym: {}, own: 'pt-BR', booker: 'Aula particular cancelada: One-to-one', instructor: 'Private lesson cancelled: Robin' },
    { gym: { language: 'pt-BR', region: 'BR' }, own: 'en', booker: 'Private lesson cancelled: One-to-one', instructor: 'Aula particular cancelada: Robin' },
  ])('writes each email in its recipient\'s language: a student who chose $own, an instructor who follows the gym', async expected => {
    const f = await cancelFixture(db, expected.gym), row = await f.creditBooking();
    await db.forGym(f.gymId, tx => tx.update(members).set({ language: expected.own }).where(eq(members.id, f.member.id)));
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'gym', actor: staff(f) });
    await f.run(privateCancelNoticeJob);
    const to = (address: string) => f.email.messages.find(message => message.to === address)!;
    expect(to('robin@example.invalid').subject).toContain(expected.booker);
    expect(to('robin@example.invalid').html).toContain(`lang="${expected.own}"`);
    expect(flat(to('robin@example.invalid').text)).toContain(expected.own === 'pt-BR'
      ? 'Seu crédito de aula particular foi devolvido.' : 'Your private lesson credit has been returned.');
    expect(to('ana@example.invalid').subject).toContain(expected.instructor);
  });
  it('sends one booker email and one instructor notice, also when the job runs twice', async () => {
    const f = await cancelFixture(db), row = await f.creditBooking();
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'gym', actor: staff(f) });
    await f.run(privateCancelNoticeJob, 2);
    const sent = f.email.messages;
    expect(sent.map(message => message.to).sort()).toEqual(['ana@example.invalid', 'robin@example.invalid']);
    const booker = sent.find(message => message.to === 'robin@example.invalid')!;
    expect(booker.subject).toContain('Private lesson cancelled: One-to-one');
    expect(flat(booker.text)).toContain('Test Gym cancelled your private lesson, One-to-one with Ana Coach');
    expect(flat(booker.text)).toContain('Your private lesson credit has been returned.');
    const instructor = sent.find(message => message.to === 'ana@example.invalid')!;
    expect(flat(instructor.text)).toContain('The private lesson with Robin on');
    expect(instructor.subject + instructor.text).not.toContain('Lee');
  });
  it('tells the booker what happens to the payment', async () => {
    const f = await cancelFixture(db), paid = await f.invoiceBooking('paid');
    const open = await f.invoiceBooking('open', { instructorId: f.otherInstructor.id });
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: paid.id, by: 'booker', actor: link });
    at(f, hours(10));
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: open.id, by: 'staff', actor: staff(f) });
    await f.run(privateCancelNoticeJob);
    const texts = f.email.messages.filter(message => message.to === 'robin@example.invalid').map(message => flat(message.text));
    expect(texts.some(text => text.includes('Your payment will be refunded in full.'))).toBe(true);
    expect(texts.some(text => text.includes('the lesson\'s invoice is still owed'))).toBe(true);
    // Sam has no login address, so only Ana's lesson sends an instructor notice.
    expect(f.email.messages.filter(message => message.to === 'ana@example.invalid')).toHaveLength(1);
  });
  it('says only that the credit stays used when it was kept before the cutoff or by the gym, because its pack was refunded', async () => {
    const f = await cancelFixture(db);
    const refundedPack = async (overrides = {}) => {
      const row = await f.creditBooking(overrides);
      const [use] = await f.read.credits(row.id);
      const [lot] = await db.forGym(f.gymId, tx => tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.id, use!.lotId!)));
      await f.factory('privateCreditEntries', f.gymId, { memberId: f.member.id, lessonTypeId: f.type.id, kind: 'reverse', credits: -1, lotId: lot!.id, saleId: lot!.saleId });
      return row;
    };
    const early = await refundedPack(), byGym = await refundedPack({ instructorId: f.otherInstructor.id });
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: early.id, by: 'booker', actor: link })).outcome).toBe('kept');
    at(f, hours(10));
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: byGym.id, by: 'gym', actor: staff(f) })).outcome).toBe('kept');
    // A late cancellation by staff that keeps the payment still names the cutoff.
    const late = await f.creditBooking({ instructorId: f.otherInstructor.id, startsAt: new Date(lessonStart.getTime() + hours(2)),
      endsAt: new Date(lessonStart.getTime() + hours(3)) });
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: late.id, by: 'staff', actor: staff(f) })).outcome).toBe('kept');
    await f.run(privateCancelNoticeJob);
    const texts = f.email.messages.filter(message => message.to === 'robin@example.invalid').map(message => flat(message.text));
    expect(texts).toHaveLength(3);
    expect(texts.filter(text => text.includes('The credit stays used.'))).toHaveLength(2);
    expect(texts.filter(text => text.includes('The cancellation came after the cutoff, so the credit stays used.'))).toHaveLength(1);
  });
  /**
   * A paid invoice of $80 split between a card payment of $50 and $30 in cash: the fixture's card charge takes the whole
   * invoice, so its payment row is cut to $50 and a cash payment adds the rest.
   */
  async function mixedInvoiceBooking(f: CancelFixture) {
    const row = await f.invoiceBooking('paid');
    const [card] = await db.forGym(f.gymId, tx => tx.update(paymentRows).set({ amountCents: 5000 }).where(eq(paymentRows.invoiceId, row.invoiceId!)).returning());
    await f.factory('payments', f.gymId, { invoiceId: row.invoiceId!, method: 'cash', amountCents: 3000, currency: 'USD', paidAt: fixtureNow });
    return { row, card: card! };
  }
  const bookerTexts = (f: CancelFixture, to = 'robin@example.invalid') =>
    f.email.messages.filter(message => message.to === to).map(message => flat(message.text));
  it('says a mixed card and cash payment is refunded partly in person while the card part has money left', async () => {
    const f = await cancelFixture(db), { row } = await mixedInvoiceBooking(f);
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link })).outcome).toBe('refunded');
    await f.run(privateCancelNoticeJob);
    expect(bookerTexts(f)).toEqual([expect.stringContaining('What\'s left of your card or bank payment will be refunded, and the gym will refund the rest of your payment in person.')]);
    expect(bookerTexts(f)[0]).not.toContain('in full');
  });
  it('still says partly in person when staff refund the card part after the cancellation and before the notice', async () => {
    const f = await cancelFixture(db), { row, card } = await mixedInvoiceBooking(f);
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    f.clock.set(new Date(f.clock.now().getTime() + 60_000));
    await f.payments.refund(f.context, card.id, { amountCents: 5000, currency: 'USD', reason: 'Card refunded by hand' });
    await f.run(privateCancelNoticeJob);
    expect(bookerTexts(f)).toEqual([expect.stringContaining('the gym will refund the rest of your payment in person.')]);
  });
  it('says in person only when the card part was refunded in full before the cancellation', async () => {
    const f = await cancelFixture(db), { row, card } = await mixedInvoiceBooking(f);
    await f.payments.refund(f.context, card.id, { amountCents: 5000, currency: 'USD', reason: 'Card refunded by hand' });
    f.clock.set(new Date(f.clock.now().getTime() + 60_000));
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link })).outcome).toBe('refunded');
    await f.run(privateCancelNoticeJob);
    expect(bookerTexts(f)).toEqual([expect.stringContaining('The gym will refund your payment in person.')]);
    expect(bookerTexts(f)[0]).not.toContain('card');
  });
  it('tells a student who can\'t read the invoice only that the lesson is cancelled; the payer still reads the payment', async () => {
    const f = await cancelFixture(db);
    // Kim has a member-only login in the paying household; Robin, the payer's own member, reads the payment as before.
    const open = await f.invoiceBooking('open', { memberId: f.sibling.id });
    const paid = await f.invoiceBooking('paid', { memberId: f.sibling.id, instructorId: f.otherInstructor.id,
      startsAt: new Date(lessonStart.getTime() + hours(2)), endsAt: new Date(lessonStart.getTime() + hours(3)) });
    const payers = await f.invoiceBooking('paid', { startsAt: new Date(lessonStart.getTime() + hours(4)), endsAt: new Date(lessonStart.getTime() + hours(5)) });
    // A lesson another household paid for before Robin moved in: Robin can't read that household's invoice.
    const moved = await f.invoiceBooking('open', { householdId: f.otherHome.id, startsAt: new Date(lessonStart.getTime() + hours(6)),
      endsAt: new Date(lessonStart.getTime() + hours(7)) });
    // Nor whether that household's credit came back.
    const movedCredit = await f.creditBooking({ householdId: f.otherHome.id, startsAt: new Date(lessonStart.getTime() + hours(8)),
      endsAt: new Date(lessonStart.getTime() + hours(9)) });
    for (const row of [open, paid, payers, moved, movedCredit]) await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    await f.run(privateCancelNoticeJob);
    const kim = bookerTexts(f, 'kim@example.invalid');
    expect(kim).toHaveLength(2);
    for (const text of kim) {
      expect(text).toContain('is cancelled.');
      expect(text).not.toMatch(/invoice|refund|owed|payment|credit/i);
    }
    const robin = bookerTexts(f);
    expect(robin).toHaveLength(3);
    expect(robin.filter(text => text.includes('Your payment will be refunded in full.'))).toHaveLength(1);
    expect(robin.filter(text => /invoice|refund|owed|payment|credit/i.test(text))).toHaveLength(1);
  });
  it('tells a student without a login only that the lesson is cancelled when a payer login of the household has another address', async () => {
    const f = await cancelFixture(db);
    // Lou, an adult with an email and no login; Mia, whose address is a second payer login's, in other case and with spaces.
    const lou = await f.factory('members', f.gymId, { householdId: f.home.id, firstName: 'Lou', lastName: 'Lee', email: 'lou@example.invalid' });
    const mia = await f.factory('members', f.gymId, { householdId: f.home.id, firstName: 'Mia', lastName: 'Lee', email: '  MIA@Example.Invalid ' });
    const parent = await f.factory('authUser', f.gymId, { email: 'mia@example.invalid' });
    await f.factory('householdUsers', f.gymId, { householdId: f.home.id, userId: parent.id, scope: 'payer' });
    // Nia's household has no login at all.
    const third = await f.factory('households', f.gymId, { email: 'third@example.invalid' });
    const nia = await f.factory('members', f.gymId, { householdId: third.id, firstName: 'Nia', lastName: 'Ray', email: 'nia@example.invalid' });
    const slot = (index: number) => ({ startsAt: new Date(lessonStart.getTime() + hours(2 * index)), endsAt: new Date(lessonStart.getTime() + hours(2 * index + 1)) });
    const louPaid = await f.invoiceBooking('paid', { memberId: lou.id });
    const louCredit = await f.creditBooking({ memberId: lou.id, ...slot(1) });
    const miaPaid = await f.invoiceBooking('paid', { memberId: mia.id, ...slot(2) });
    const niaOpen = await f.invoiceBooking('open', { memberId: nia.id, householdId: third.id, ...slot(3) });
    for (const row of [louPaid, louCredit, miaPaid, niaOpen]) await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    await f.run(privateCancelNoticeJob);
    const louTexts = bookerTexts(f, 'lou@example.invalid');
    expect(louTexts).toHaveLength(2);
    // The invoiced lesson says only that it's cancelled; a lesson paid with their own credit still says the credit came back.
    expect(louTexts.filter(text => !/invoice|refund|owed|payment|credit/i.test(text))).toHaveLength(1);
    expect(louTexts.filter(text => text.includes('Your private lesson credit has been returned.'))).toHaveLength(1);
    expect(bookerTexts(f, 'MIA@Example.Invalid')).toEqual([expect.stringContaining('Your payment will be refunded in full.')]);
    expect(bookerTexts(f, 'nia@example.invalid')).toEqual([expect.stringContaining('Its invoice has been cancelled, so nothing is owed.')]);
  });
  const neutral = (texts: string[]) => {
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('is cancelled.');
    expect(texts[0]).not.toMatch(/invoice|refund|owed|payment|credit/i);
  };
  /**
   * A household whose billing address is Pat's (in other case and with spaces), with Max, and one payer login linked to
   * no member, whose account email is neither's: an open invoice lesson for each, both cancelled by the booker. Account
   * emails are unique across the file's gyms, so each test names its own.
   */
  async function billingAddressHousehold(f: CancelFixture, login = 'pat.login@example.invalid') {
    const home = await f.factory('households', f.gymId, { email: 'pat@example.invalid' });
    const pat = await f.factory('members', f.gymId, { householdId: home.id, firstName: 'Pat', lastName: 'Fox', email: ' PAT@Example.Invalid ' });
    const max = await f.factory('members', f.gymId, { householdId: home.id, firstName: 'Max', lastName: 'Fox', email: 'max@example.invalid' });
    const user = await f.factory('authUser', f.gymId, { email: login });
    await f.factory('householdUsers', f.gymId, { householdId: home.id, userId: user.id, scope: 'payer' });
    const patOpen = await f.invoiceBooking('open', { memberId: pat.id, householdId: home.id });
    const maxOpen = await f.invoiceBooking('open', { memberId: max.id, householdId: home.id,
      startsAt: new Date(lessonStart.getTime() + hours(2)), endsAt: new Date(lessonStart.getTime() + hours(3)) });
    return { home, patOpen, maxOpen };
  }
  it('tells a student without a login whose email is the household\'s billing address what happened to the payment', async () => {
    const f = await cancelFixture(db), { patOpen, maxOpen } = await billingAddressHousehold(f);
    for (const row of [patOpen, maxOpen]) await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    await f.run(privateCancelNoticeJob);
    expect(bookerTexts(f, 'PAT@Example.Invalid')).toEqual([expect.stringContaining('Its invoice has been cancelled, so nothing is owed.')]);
    neutral(bookerTexts(f, 'max@example.invalid'));
  });
  it('tells a student without a login only that the lesson is cancelled when the household has no billing address', async () => {
    const f = await cancelFixture(db), home = await f.factory('households', f.gymId);
    const quinn = await f.factory('members', f.gymId, { householdId: home.id, firstName: 'Quinn', lastName: 'Ray', email: 'quinn@example.invalid' });
    const user = await f.factory('authUser', f.gymId, { email: 'quinn.login@example.invalid' });
    await f.factory('householdUsers', f.gymId, { householdId: home.id, userId: user.id, scope: 'payer' });
    const row = await f.invoiceBooking('open', { memberId: quinn.id, householdId: home.id });
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    await f.run(privateCancelNoticeJob);
    neutral(bookerTexts(f, 'quinn@example.invalid'));
  });
  it('tells a student with a member login only that the lesson is cancelled, also at the billing address', async () => {
    const f = await cancelFixture(db);
    await db.forGym(f.gymId, tx => tx.update(members).set({ email: 'payer@example.invalid' }).where(eq(members.id, f.sibling.id)));
    const row = await f.invoiceBooking('paid', { memberId: f.sibling.id });
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    await f.run(privateCancelNoticeJob);
    neutral(bookerTexts(f, 'payer@example.invalid'));
  });
  it('reads the household\'s logins once for a student without a login, and not at all for a credit lesson', async () => {
    const f = await cancelFixture(db), { home, patOpen } = await billingAddressHousehold(f, 'pat.payer@example.invalid');
    const credit = await f.creditBooking({ startsAt: new Date(lessonStart.getTime() + hours(4)), endsAt: new Date(lessonStart.getTime() + hours(5)) });
    for (const row of [patOpen, credit]) await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
    const spy = vi.fn(createPortalInvitationStore(() => db.system.db).loginEmails);
    const notices = createPrivateCancelNotices({ scope: db.forGym, clock: f.clock, settings: createGymSettingsAccessor({ scope: db.forGym }),
      accounts: { userEmail: async () => null }, loginEmails: spy, prepare: async () => ({ email: f.email, gymName: 'Test Gym' }) });
    for (const job of f.jobs.jobs.filter(row => row.name === privateCancelNoticeJob))
      await notices.send(job.payload, { jobId: job.id, gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(f.gymId, home.id);
    expect(bookerTexts(f, 'PAT@Example.Invalid')).toEqual([expect.stringContaining('Its invoice has been cancelled, so nothing is owed.')]);
    expect(bookerTexts(f)).toEqual([expect.stringContaining('Your private lesson credit has been returned.')]);
  });
  it('says only what\'s left of a card payment is refunded when staff refunded part of it before the cancellation', async () => {
    const f = await cancelFixture(db), row = await f.invoiceBooking('paid');
    const [card] = await db.forGym(f.gymId, tx => tx.select().from(paymentRows).where(eq(paymentRows.invoiceId, row.invoiceId!)));
    await f.payments.refund(f.context, card!.id, { amountCents: 3000, currency: 'USD', reason: 'Part refunded by hand' });
    expect(await f.read.refunds(row.invoiceId!)).toMatchObject([{ amountCents: 3000, status: 'succeeded' }]);
    f.clock.set(new Date(f.clock.now().getTime() + 60_000));
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link })).outcome).toBe('refunded');
    await f.run(privateCancelNoticeJob);
    expect(bookerTexts(f)).toEqual([expect.stringContaining('What\'s left of your payment will be refunded.')]);
    expect(bookerTexts(f)[0]).not.toContain('refunded in full');
  });
  it('says only what\'s left is refunded when staff refunded another card payment of the invoice in full before the cancellation', async () => {
    const f = await cancelFixture(db), row = await f.invoiceBooking('paid');
    const earlier = await f.factory('payments', f.gymId, { invoiceId: row.invoiceId!, method: 'card', amountCents: 2000, currency: 'USD', paidAt: fixtureNow });
    await f.factory('refunds', f.gymId, { paymentId: earlier.id, amountCents: 2000, currency: 'USD', status: 'succeeded', reason: 'Refunded by hand', createdAt: fixtureNow });
    f.clock.set(new Date(f.clock.now().getTime() + 60_000));
    expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link })).outcome).toBe('refunded');
    await f.run(privateCancelNoticeJob);
    expect(bookerTexts(f)).toEqual([expect.stringContaining('What\'s left of your payment will be refunded.')]);
    expect(bookerTexts(f)[0]).not.toContain('refunded in full');
  });
  it('says a refund is under way while the earlier refund of the whole card payment is pending, and already made once it succeeded', async () => {
    for (const [status, sentence] of [['pending', 'A refund of your payment is already under way.'], ['succeeded', 'Your payment has already been refunded.']] as const) {
      const f = await cancelFixture(db), row = await f.invoiceBooking('paid');
      const [card] = await db.forGym(f.gymId, tx => tx.select().from(paymentRows).where(eq(paymentRows.invoiceId, row.invoiceId!)));
      await f.factory('refunds', f.gymId, { paymentId: card!.id, amountCents: 8000, currency: 'USD', status, reason: 'Refunded by hand', createdAt: fixtureNow });
      f.clock.set(new Date(f.clock.now().getTime() + 60_000));
      await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: link });
      await f.run(privateCancelNoticeJob);
      expect(bookerTexts(f)).toEqual([expect.stringContaining(sentence)]);
      expect(bookerTexts(f)[0]).not.toContain('will be refunded');
    }
  });
  it('tells the instructor of an erased student\'s lesson about "a student", and sends the student nothing', async () => {
    const f = await cancelFixture(db), row = await f.creditBooking();
    await db.forGym(f.gymId, tx => tx.update(members).set({ firstName: 'Anonymized', lastName: 'Member', email: null, anonymizedAt: fixtureNow })
      .where(eq(members.id, f.member.id)));
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'gym', actor: staff(f) });
    await f.run(privateCancelNoticeJob, 2);
    expect(f.email.messages.map(message => message.to)).toEqual(['ana@example.invalid']);
    const [notice] = f.email.messages;
    expect(flat(notice!.text)).toContain('The private lesson with a student on');
    expect(notice!.subject + notice!.text).not.toContain('Anonymized');
  });
  it('suppresses the booker email under the member-email switch, and still tells the instructor', async () => {
    const f = await cancelFixture(db, { memberEmailsEnabled: false }), row = await f.creditBooking();
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'staff', actor: staff(f) });
    await f.run(privateCancelNoticeJob, 2);
    expect(f.email.messages.map(message => message.to)).toEqual(['ana@example.invalid']);
  });
});
