// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { classCreditEntries, invoices, members, privateBookings, privateInstructorRates, signedLinks } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { AppError } from '@plaingym/shared';
import { localDate } from '@plaingym/shared/time';
import { checkoutReviewAction } from '../billing/runner/reconciliation.js';
import { readPrivateLessonRules } from '../settings/private-lessons.js';
import { holdReleaseJob, holdSweepJob, privateHoldMs } from './booking.js';
import { bookingFixture, clearJobs, portalPaths, type BookingFixture } from './booking.fixture.test-helper.js';
import { listOpenTimes } from './open-times.js';

const db = useTestDatabase();
beforeEach(() => clearJobs(db));
const member = { kind: 'member' as const, checkout: portalPaths };
const visitor = { kind: 'public' as const, checkout: { successPath: '/privates/return', cancelPath: '/privates/released' } };
const staff = { kind: 'staff' as const };
const confirmedSubject = 'Your private lesson is booked';

async function holdOnline(f: BookingFixture) {
  const result = await f.booking().book(f.memberContext, f.request({ pay: 'online' }), member);
  const [session] = f.sessions();
  return { ...result, sessionId: String(session!.id) };
}
async function openStarts(f: BookingFixture) {
  return f.db.forGym(f.gymId, async tx => {
    const rules = await readPrivateLessonRules(tx, f.gymId), date = localDate(f.startsAt(), f.timezone);
    return (await listOpenTimes(tx, { gymId: f.gymId, lessonTypeId: f.type.id, from: date, to: date, now: f.clock.now(), rules }))
      .map(time => time.startsAt.toISOString());
  });
}
const pastHold = (f: BookingFixture, holdExpiresAt: string | null) => f.clock.set(new Date(Date.parse(holdExpiresAt!) + 1000));

describe('payment choice', () => {
  it('books a member with no membership at the gym: confirmed with an open invoice at the instructor\'s price and the type\'s taxes', async () => {
    const f = await bookingFixture(db);
    const result = await f.booking().book(f.staffContext, f.request(), staff);
    expect(result).toMatchObject({ replayed: false, checkoutUrl: null, booking: { status: 'confirmed', payment: 'invoice', amountCents: 8000,
      currency: 'USD', memberFirstName: 'Rae', instructorDisplayName: 'Ana Coach', lessonTypeName: 'One-to-one', holdExpiresAt: null } });
    const state = await f.read();
    expect(state.invoices).toMatchObject([{ id: result.booking.invoiceId, status: 'open', amountCents: 8400, householdId: f.home.id,
      kind: 'one_off', dueOn: '2028-03-01' }]);
    const charge = state.lines.find(line => line.kind === 'charge')!;
    expect(charge).toMatchObject({ amountCents: 8000 });
    expect(charge.description).toMatch(/^One-to-one with Ana Coach, Mar 3, 2028, 10:00\sAM$/u);
    expect(state.lines.find(line => line.kind === 'tax')).toMatchObject({ amountCents: 400 });
    expect(state.bookings[0]).toMatchObject({ bookedByKind: 'staff', bookedBy: f.staff.id, rulePaymentMode: 'online' });
    expect(f.sessions()).toEqual([]);
    expect(state.jobs.filter(job => job.name === holdReleaseJob)).toEqual([]);
  });

  it('spends one private credit and issues no invoice', async () => {
    const f = await bookingFixture(db);
    await f.grantCredits(2);
    const before = (await f.read()).invoices.length;
    const credits = async () => (await f.booking().options(f.gymId, f.member.id)).lessonTypes.find(type => type.id === f.type.id)?.credits;
    expect(await credits()).toBe(2);
    const result = await f.booking().book(f.staffContext, f.request({ pay: 'credit' }), staff);
    expect(result.booking).toMatchObject({ status: 'confirmed', payment: 'credit', invoiceId: null });
    const state = await f.read();
    expect(state.invoices).toHaveLength(before);
    expect(state.credits.filter(row => row.kind === 'use')).toMatchObject([{ bookingId: result.booking.id, credits: -1 }]);
    expect(await credits()).toBe(1);
  });

  it('refuses a credit booking with only class pack credits, leaving the class balance and the time as they were', async () => {
    const f = await bookingFixture(db);
    const sale = await f.factory('classPackSales', f.gymId, { householdId: f.home.id, memberId: f.member.id });
    await f.factory('classCreditEntries', f.gymId, { memberId: f.member.id, kind: 'grant', credits: 5, saleId: sale.id, adjustmentId: null, reason: null });
    await expect(f.booking().book(f.staffContext, f.request({ pay: 'credit' }), staff))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['insufficient_credits'] } });
    const state = await f.read();
    expect(state.bookings).toEqual([]);
    expect(state.credits).toEqual([]);
    expect(await f.db.forGym(f.gymId, tx => tx.select().from(classCreditEntries).where(eq(classCreditEntries.memberId, f.member.id))))
      .toMatchObject([{ kind: 'grant', credits: 5 }]);
    expect(await openStarts(f)).toContain(f.startsAt().toISOString());
  });

  it.each(['credit', 'gym'] as const)('books a retried %s request once and answers with the first booking', async pay => {
    const f = await bookingFixture(db);
    await f.grantCredits(3);
    const before = (await f.read()).invoices.length, body = f.request({ pay });
    const first = await f.booking().book(f.staffContext, body, staff);
    const again = await f.booking().book(f.staffContext, body, staff);
    expect(again).toEqual({ ...first, replayed: true });
    const state = await f.read();
    expect(state.bookings).toHaveLength(1);
    expect(state.credits.filter(row => row.kind === 'use')).toHaveLength(pay === 'credit' ? 1 : 0);
    expect(state.invoices).toHaveLength(before + (pay === 'gym' ? 1 : 0));
    await expect(f.booking().book(f.staffContext, { ...body, startsAt: f.startsAt(3).toISOString() }, staff))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['request_id_reused'] } });
    await expect(f.booking().book(f.staffContext, { ...body, pay: pay === 'gym' ? 'credit' : 'gym' }, staff))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['request_id_reused'] } });
  });

  it('holds an online booking with one Checkout session that expires with the hold, and returns its URL', async () => {
    const f = await bookingFixture(db), now = f.clock.now().getTime();
    const result = await holdOnline(f);
    expect(result).toMatchObject({ replayed: false, checkoutUrl: 'https://checkout.invalid/fixture',
      booking: { status: 'held', payment: 'checkout', holdExpiresAt: new Date(now + privateHoldMs).toISOString() } });
    expect(f.sessions()).toHaveLength(1);
    expect(f.sessions()[0]).toMatchObject({ mode: 'payment', expires_at: Math.floor((now + privateHoldMs) / 1000),
      success_url: 'https://gym.example.invalid/portal/privates', cancel_url: 'https://gym.example.invalid/portal/privates/book' });
    const state = await f.read();
    expect(state.invoices).toMatchObject([{ id: result.booking.invoiceId, status: 'open', amountCents: 8400, checkoutSessionId: result.sessionId }]);
    expect(state.bookings[0]).toMatchObject({ bookedByKind: 'member', bookedBy: null });
    expect(state.jobs.filter(job => job.name === holdReleaseJob)).toMatchObject([{ runAt: new Date(now + privateHoldMs), status: 'pending' }]);
    // The held time is taken until the hold ends.
    expect(await openStarts(f)).not.toContain(f.startsAt().toISOString());
    // A retried request gets the same booking and the same session back.
    const again = await f.booking().book(f.memberContext, { ...f.request({ pay: 'online' }), requestId: state.bookings[0]!.requestId }, member);
    expect(again).toMatchObject({ replayed: true, checkoutUrl: 'https://checkout.invalid/fixture', booking: { id: result.booking.id } });
    expect(f.sessions()).toHaveLength(1);
  });

  it('confirms at the gym in online-or-gym mode with no session, and refuses online payment in gym mode', async () => {
    const f = await bookingFixture(db, { paymentMode: 'online_or_gym' });
    const atGym = await f.booking().book(f.memberContext, f.request({ pay: 'gym' }), member);
    expect(atGym.booking).toMatchObject({ status: 'confirmed', payment: 'invoice' });
    expect((await f.read()).invoices).toMatchObject([{ status: 'open' }]);
    await f.setRules({ privatePaymentMode: 'gym' });
    await expect(f.booking().book(f.memberContext, f.request({ pay: 'online', startsAt: f.startsAt(3).toISOString() }), member))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['payment_mode'] } });
    await f.setRules({ privatePaymentMode: 'online' });
    await expect(f.booking().book(f.memberContext, f.request({ pay: 'gym', startsAt: f.startsAt(3).toISOString() }), member))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['payment_mode'] } });
    await expect(f.booking().book(f.staffContext, f.request({ pay: 'online', startsAt: f.startsAt(3).toISOString() }), staff))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['payment_mode'] } });
    expect(f.sessions()).toEqual([]);
    expect((await f.read()).bookings).toHaveLength(1);
  });

  it.each([{ billingEnabled: false }, { provider: false }])('confirms an online booking with an open invoice while billing is not live (%o)', async options => {
    const f = await bookingFixture(db, options);
    const result = await f.booking().book(f.memberContext, f.request({ pay: 'online' }), member);
    expect(result).toMatchObject({ checkoutUrl: null, booking: { status: 'confirmed', payment: 'invoice' } });
    expect((await f.read()).invoices).toMatchObject([{ status: 'open', amountCents: 8400, checkoutSessionId: null }]);
    expect(f.sessions()).toEqual([]);
  });

  it('settles a zero-price lesson at once instead of holding it', async () => {
    const f = await bookingFixture(db);
    await f.db.forGym(f.gymId, tx => tx.update(privateInstructorRates).set({ amountCents: 0 })
      .where(eq(privateInstructorRates.lessonTypeId, f.type.id)));
    const result = await f.booking().book(f.memberContext, f.request({ pay: 'online' }), member);
    expect(result.booking).toMatchObject({ status: 'confirmed', payment: 'invoice', amountCents: 0 });
    expect((await f.read()).invoices).toMatchObject([{ status: 'paid', amountCents: 0 }]);
    expect(f.sessions()).toEqual([]);
  });

  it('tells the booker a free lesson is paid even while its zero invoice is still open', async () => {
    const f = await bookingFixture(db);
    await f.db.forGym(f.gymId, tx => tx.update(privateInstructorRates).set({ amountCents: 0 })
      .where(eq(privateInstructorRates.lessonTypeId, f.type.id)));
    vi.spyOn(f.billing.transitions, 'settleZero').mockRejectedValueOnce(new Error('settle failed'));
    await f.booking().book(f.staffContext, f.request(), staff);
    expect((await f.read()).invoices).toMatchObject([{ status: 'open', amountCents: 0 }]);
    await f.drain();
    const [message] = f.emailsTo('student@example.invalid').filter(sent => sent.subject === confirmedSubject);
    expect(message!.text).toContain('Paid.');
    expect(message!.text).not.toContain('Pay at the gym.');
  });

  it('refuses a time already taken, a past time and a gym with private lessons off', async () => {
    const f = await bookingFixture(db);
    await f.booking().book(f.staffContext, f.request(), staff);
    await expect(f.booking().book(f.staffContext, f.request(), staff)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['time_taken'] } });
    await expect(f.booking().book(f.staffContext, f.request({ startsAt: new Date(f.clock.now().getTime() - 3_600_000).toISOString() }), staff))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['time_unavailable'] } });
    await f.setRules({ privateLessonsEnabled: false });
    await expect(f.booking().book(f.staffContext, f.request({ startsAt: f.startsAt(4).toISOString() }), staff))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['private_lessons_off'] } });
    expect((await f.read()).invoices).toHaveLength(1);
  });

  it('lets staff book inside the notice, which members can\'t', async () => {
    const f = await bookingFixture(db, { paymentMode: 'online_or_gym' });
    const soon = f.startsAt(0, '14:00').toISOString();
    await expect(f.booking().book(f.memberContext, f.request({ startsAt: soon }), member))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['time_unavailable'] } });
    expect((await f.booking().book(f.staffContext, f.request({ startsAt: soon }), staff)).booking.status).toBe('confirmed');
    expect((await f.booking().staffOpenTimes(f.gymId, { lessonTypeId: f.type.id, from: '2028-03-01', to: '2028-03-01' }))
      .every(time => Date.parse(time.startsAt) > f.clock.now().getTime())).toBe(true);
  });
});

describe('the Checkout hold', () => {
  it('confirms once its Checkout is paid, once across a replayed event, with one notice per recipient', async () => {
    const f = await bookingFixture(db);
    const { booking, sessionId } = await holdOnline(f);
    f.transport.completeCheckout(sessionId);
    const event = await f.deliver('checkout.session.completed', sessionId); await f.drain();
    await f.deliver('checkout.session.completed', sessionId, event); await f.drain();
    const state = await f.read();
    expect(state.bookings).toMatchObject([{ id: booking.id, status: 'confirmed', holdExpiresAt: null }]);
    expect(state.invoices).toMatchObject([{ status: 'paid' }]);
    expect(state.payments).toHaveLength(1);
    expect(state.audits.filter(row => row.action === 'privates.booking.confirmed')).toHaveLength(1);
    const confirmations = f.emailsTo('student@example.invalid').filter(message => message.subject === confirmedSubject);
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]!.text).toContain('One-to-one with Ana Coach on Friday, March 3, 2028');
    expect(confirmations[0]!.text).toContain('Paid.');
    expect(confirmations[0]!.html).not.toContain('/privates/cancel/');
    expect(f.emailsTo(f.teacher.email)).toHaveLength(1);
    // The release job finds the booking confirmed and changes nothing.
    pastHold(f, booking.holdExpiresAt); await f.drain();
    expect((await f.read()).bookings[0]).toMatchObject({ status: 'confirmed' });
    expect((await f.read()).invoices[0]).toMatchObject({ status: 'paid' });
    await f.booking().notices.sendConfirmation(f.gymId, { bookingId: booking.id });
    expect(f.emailsTo('student@example.invalid').filter(message => message.subject === confirmedSubject)).toHaveLength(1);
    expect(f.emailsTo(f.teacher.email)).toHaveLength(1);
  });

  /** A held booking whose Checkout was paid by a debit under another Stripe customer, which the sweep flagged for the owner. */
  async function paidUnderAnotherCustomer(f: BookingFixture) {
    const { booking, sessionId } = await holdOnline(f), intent = f.transport.completeCheckout(sessionId), [bill] = (await f.read()).invoices;
    f.transport.objects.get(sessionId)!.customer = 'cus_payer'; intent.customer = 'cus_payer';
    await f.billing.transitions.paymentProcessing(f.memberContext, { invoiceId: bill!.id, paymentIntentId: String(intent.id) });
    await f.factory('auditEvents', f.gymId, { action: checkoutReviewAction, targetType: 'invoice', targetId: bill!.id,
      after: { reason: 'customer_mismatch', paymentIntentId: intent.id } });
    const confirm = { paymentIntentId: String(intent.id), stripeCustomerId: 'cus_payer' };
    const lateEvents = async () => {
      await f.deliver('payment_intent.succeeded', String(intent.id)); await f.deliver('checkout.session.completed', sessionId); await f.drain();
    };
    return { booking, lateEvents, record: () => f.paymentService.recordFlaggedDebit(f.staffContext, bill!.id, { confirm }) };
  }
  const completed = async (f: BookingFixture) => {
    const state = await f.read(), count = (action: string) => state.audits.filter(row => row.action === action).length;
    return { bookings: state.bookings.map(row => row.status), invoices: state.invoices.map(row => row.status), payments: state.payments.length,
      linkUsed: state.links.map(row => row.usedAt !== null), confirmed: count('privates.booking.confirmed'), used: count('signed_link.used'),
      told: f.emailsTo('student@example.invalid').filter(message => message.subject === confirmedSubject).length, taught: f.emailsTo(f.teacher.email).length };
  };
  const once = { bookings: ['confirmed'], invoices: ['paid'], payments: 1, linkUsed: [true], confirmed: 1, used: 1, told: 1, taught: 1 };

  it('confirms once and completes its link when the owner records its debit, with nothing more from the late events', async () => {
    const f = await bookingFixture(db), { record, lateEvents } = await paidUnderAnotherCustomer(f);
    await record(); await f.drain();
    expect(await completed(f)).toEqual(once);
    await lateEvents();
    expect(await completed(f)).toEqual(once);
  });

  it('completes once when the app stopped after the record and the late events came before its follow-up work', async () => {
    const f = await bookingFixture(db), { record, lateEvents } = await paidUnderAnotherCustomer(f);
    const publish = vi.spyOn(f.billing.effects, 'publish').mockResolvedValue(0);
    await record(); await f.drain();
    expect(await completed(f)).toMatchObject({ bookings: ['held'], invoices: ['paid'], linkUsed: [false], confirmed: 0, told: 0 });
    await lateEvents();
    expect(await completed(f)).toMatchObject({ linkUsed: [true], used: 1 });
    publish.mockRestore();
    await f.billing.effects.publish(f.gymId); await f.drain();
    expect(await completed(f)).toEqual(once);
  });

  it.each(['expired', 'revoked'] as const)('confirms the lesson and leaves its link alone when that link has %s by the time the debit is recorded', async state => {
    const f = await bookingFixture(db), { record, lateEvents } = await paidUnderAnotherCustomer(f);
    await f.db.forGym(f.gymId, tx => tx.update(signedLinks).set(state === 'expired' ? { expiresAt: f.clock.now() } : { revokedAt: f.clock.now() }));
    await record(); await f.drain(); await lateEvents();
    expect(await completed(f)).toEqual({ ...once, linkUsed: [false], used: 0 });
  });

  it('releases at the hold\'s end: voids the invoice, expires the session and offers the time again, writing nothing else', async () => {
    const f = await bookingFixture(db);
    const { booking, sessionId } = await holdOnline(f);
    const sentBefore = f.email.messages.length;
    pastHold(f, booking.holdExpiresAt); await f.drain();
    const state = await f.read();
    expect(state.bookings).toMatchObject([{ id: booking.id, status: 'released', holdExpiresAt: null }]);
    expect(state.invoices).toMatchObject([{ status: 'void' }]);
    expect(f.transport.objects.get(sessionId)).toMatchObject({ status: 'expired' });
    expect(state.audits.filter(row => row.action === 'privates.booking.released')).toHaveLength(1);
    expect(state.credits).toEqual([]);
    expect(state.payments).toEqual([]);
    expect(f.email.messages).toHaveLength(sentBefore);
    expect(state.jobs.filter(job => job.name.startsWith('privates.booking.'))).toEqual([]);
    expect(await openStarts(f)).toContain(f.startsAt().toISOString());
    // Releasing again changes nothing.
    expect(await f.booking().releaseHold(f.gymId, booking.id)).toBe('ignored');
  });

  it('refunds a Checkout paid after the release once, keeps the booking released and tells the booker once', async () => {
    const f = await bookingFixture(db);
    const { booking, sessionId } = await holdOnline(f);
    pastHold(f, booking.holdExpiresAt); await f.drain();
    // The payer's payment reached the provider as the time was released.
    f.transport.objects.get(sessionId)!.status = 'open';
    f.transport.completeCheckout(sessionId);
    const event = await f.deliver('checkout.session.completed', sessionId); await f.drain();
    await f.deliver('checkout.session.completed', sessionId, event); await f.drain();
    const state = await f.read();
    expect(state.bookings).toMatchObject([{ id: booking.id, status: 'released' }]);
    expect(state.invoices).toMatchObject([{ status: 'void' }]);
    expect(state.payments).toHaveLength(1);
    expect(state.refunds).toMatchObject([{ reason: 'duplicate_payment', amountCents: 8400 }]);
    const late = f.emailsTo('student@example.invalid');
    expect(late.map(message => message.subject)).toEqual(['Your private lesson payment was refunded']);
    expect(late[0]!.text).toContain('Your payment arrived after the time was released, so it has been refunded in full.');
    expect(f.emailsTo('owner@example.invalid').length).toBeGreaterThan(0);
    expect(state.audits.filter(row => row.action === 'privates.booking.confirmed')).toEqual([]);
    await f.booking().afterCheckout(f.gymId, state.links[0]!.id); await f.drain();
    expect(f.emailsTo('student@example.invalid')).toHaveLength(1);
    expect((await f.read()).refunds).toHaveLength(1);
  });

  it('releases the hold and answers 503 when the Checkout can\'t start', async () => {
    const f = await bookingFixture(db);
    vi.spyOn(f.checkout, 'start').mockRejectedValueOnce(new Error('provider down'));
    const refused = await f.booking().book(f.memberContext, f.request({ pay: 'online' }), member).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(AppError);
    expect(refused).toMatchObject({ status: 503, details: { reason: ['checkout_unavailable'] } });
    const state = await f.read();
    expect(state.bookings).toMatchObject([{ status: 'released' }]);
    expect(state.invoices).toMatchObject([{ status: 'void' }]);
    expect(f.sessions()).toEqual([]);
    expect(await openStarts(f)).toContain(f.startsAt().toISOString());
  });

  it('keeps the hold and its open session when a retried request can\'t resume the Checkout', async () => {
    const f = await bookingFixture(db);
    const { booking, sessionId } = await holdOnline(f);
    const { requestId } = (await f.read()).bookings[0]!;
    vi.spyOn(f.checkout, 'start').mockRejectedValueOnce(new Error('provider down'));
    await expect(f.booking().book(f.memberContext, { ...f.request({ pay: 'online' }), requestId }, member))
      .rejects.toMatchObject({ status: 503, details: { reason: ['checkout_unavailable'] } });
    const state = await f.read();
    expect(state.bookings).toMatchObject([{ id: booking.id, status: 'held' }]);
    expect(state.invoices).toMatchObject([{ status: 'open', checkoutSessionId: sessionId }]);
    expect(f.transport.objects.get(sessionId)).toMatchObject({ status: 'open' });
    // The hold still ends with its release job.
    pastHold(f, booking.holdExpiresAt); await f.drain();
    expect((await f.read()).bookings[0]).toMatchObject({ status: 'released' });
  });

  it('keeps the time held while the void is refused, and the sweep releases it later', async () => {
    const f = await bookingFixture(db);
    const { booking } = await holdOnline(f);
    vi.spyOn(f.paymentService, 'voidInvoice').mockRejectedValueOnce(new AppError('conflict', 'Payment is processing', { reason: ['processing'] }));
    pastHold(f, booking.holdExpiresAt); await f.drain();
    expect((await f.read()).bookings[0]).toMatchObject({ status: 'held' });
    await f.queue.enqueue(holdSweepJob, {}, { gymId: f.gymId, timezone: f.timezone }); await f.drain();
    expect((await f.read()).bookings[0]).toMatchObject({ status: 'released' });
  });

  it('leaves a hold extended past its release job to the sweep', async () => {
    const f = await bookingFixture(db);
    const { booking } = await holdOnline(f);
    const later = new Date(Date.parse(booking.holdExpiresAt!) + 10 * 60_000);
    await f.db.forGym(f.gymId, tx => tx.update(privateBookings).set({ holdExpiresAt: later }).where(eq(privateBookings.id, booking.id)));
    pastHold(f, booking.holdExpiresAt); await f.drain();
    expect((await f.read()).bookings[0]).toMatchObject({ status: 'held' });
    await f.booking().sweepHolds(f.gymId);
    expect((await f.read()).bookings[0]).toMatchObject({ status: 'held' });
    f.clock.set(new Date(later.getTime() + 1000));
    await f.booking().sweepHolds(f.gymId);
    expect((await f.read()).bookings[0]).toMatchObject({ status: 'released' });
  });

  it('confirms a held booking whose invoice was paid when the release finds it', async () => {
    const f = await bookingFixture(db);
    const { booking } = await holdOnline(f);
    const hook = vi.spyOn(f.booking(), 'afterInvoicePaid');
    await f.db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'paid', paidAt: f.clock.now(), checkoutSessionId: null,
      checkoutExpiresAt: null }).where(eq(invoices.id, booking.invoiceId!)));
    expect(await f.booking().releaseHold(f.gymId, booking.id)).toBe('confirmed');
    expect(hook).not.toHaveBeenCalled();
    expect((await f.read()).bookings[0]).toMatchObject({ status: 'confirmed' });
  });
});

describe('notices', () => {
  it('suppresses and logs the booker\'s confirmation while member emails are off; the instructor is still told', async () => {
    const f = await bookingFixture(db, { memberEmails: false });
    const { booking } = await f.booking().book(f.staffContext, f.request(), staff);
    await f.drain();
    expect(f.emailsTo('student@example.invalid')).toEqual([]);
    expect(f.suppressed).toMatchObject([{ event: 'email.suppressed', gymId: f.gymId, memberId: f.member.id, reason: 'disabled' }]);
    const notice = f.emailsTo(f.teacher.email);
    expect(notice).toHaveLength(1);
    expect(notice[0]!.text).toContain('Rae booked a private lesson with you on Friday, March 3, 2028');
    expect(notice[0]!.text).not.toContain('Student');
    expect(booking.status).toBe('confirmed');
  });

  it('sends an instructor without a login no notice, and says how the lesson is paid', async () => {
    const f = await bookingFixture(db, { instructorLogin: false });
    await f.grantCredits(1);
    await f.booking().book(f.staffContext, f.request({ pay: 'credit' }), staff);
    await f.booking().book(f.staffContext, f.request({ startsAt: f.startsAt(3).toISOString() }), staff);
    await f.drain();
    expect(f.emailsTo(f.teacher.email)).toEqual([]);
    const texts = f.emailsTo('student@example.invalid').map(message => message.text);
    expect(texts).toHaveLength(2);
    expect(texts.filter(text => text.includes('Paid with a private lesson credit.'))).toHaveLength(1);
    expect(texts.filter(text => text.includes('Pay at the gym.'))).toHaveLength(1);
  });

  it('gives a visitor the cancel link, and writes to the payer when the student has no address', async () => {
    const f = await bookingFixture(db, { paymentMode: 'gym' });
    const child = await f.factory('members', f.gymId, { householdId: f.home.id, firstName: 'Kit', lastName: 'Student', email: null });
    await f.factory('members', f.gymId, { householdId: f.home.id, firstName: 'Pat', lastName: 'Payer', email: 'Payer@example.invalid' });
    const { booking } = await f.booking().book(f.memberContext, f.request({ memberId: child.id }), visitor);
    await f.drain();
    const [message] = f.email.messages.filter(sent => sent.subject === confirmedSubject);
    expect(message).toMatchObject({ to: 'Payer@example.invalid' });
    expect(message!.html).toContain('https://gym.example.invalid/privates/cancel/' + f.cancelLinks.sign(f.gymId, booking.id));
    expect(f.cancelLinks.verify(f.gymId, f.cancelLinks.sign(f.gymId, booking.id))).toBe(booking.id);
    expect(f.emailsTo(f.teacher.email)[0]!.text).toContain('Kit booked');
  });
});

describe('languages', () => {
  it('writes the confirmation and the invoice line in a pt-BR student\'s language at an English gym, the instructor\'s notice in English', async () => {
    const f = await bookingFixture(db);
    await f.db.forGym(f.gymId, tx => tx.update(members).set({ language: 'pt-BR' }).where(eq(members.id, f.member.id)));
    await f.booking().book(f.staffContext, f.request(), staff);
    await f.drain();
    expect((await f.read()).lines.find(line => line.kind === 'charge')!.description)
      .toMatch(/^One-to-one com Ana Coach, 3 de mar\. de 2028,? 10:00$/u);
    const [message] = f.emailsTo('student@example.invalid');
    expect(message!.subject).toBe('Sua aula particular está reservada');
    expect(message!.html).toContain('lang="pt-BR"');
    expect(message!.text).toContain('Pague na academia.');
    expect(f.emailsTo(f.teacher.email).map(sent => sent.subject)).toEqual(['New private lesson booked']);
  });

  it('writes in English to a student who chose it at a pt-BR gym, and in Portuguese to an instructor who follows the gym', async () => {
    const f = await bookingFixture(db);
    await f.setRules({ language: 'pt-BR', region: 'BR' });
    await f.db.forGym(f.gymId, tx => tx.update(members).set({ language: 'en' }).where(eq(members.id, f.member.id)));
    await f.booking().book(f.staffContext, f.request(), staff);
    await f.drain();
    expect((await f.read()).lines.find(line => line.kind === 'charge')!.description).toMatch(/^One-to-one with Ana Coach, /u);
    expect(f.emailsTo('student@example.invalid').map(sent => sent.subject)).toEqual([confirmedSubject]);
    expect(f.emailsTo(f.teacher.email).map(sent => sent.subject)).toEqual(['Nova aula particular reservada']);
  });
});

describe('cross-gym', () => {
  it('answers 404 for another gym\'s member, lesson type or instructor, and lists only the gym\'s own options', async () => {
    const f = await bookingFixture(db), other = await bookingFixture(db);
    for (const foreign of [{ memberId: other.member.id }, { lessonTypeId: other.type.id }, { instructorId: other.instructor.id }])
      await expect(f.booking().book(f.staffContext, f.request(foreign), staff)).rejects.toMatchObject({ code: 'not_found' });
    await expect(f.booking().options(f.gymId, other.member.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(f.booking().staffOpenTimes(f.gymId, { lessonTypeId: other.type.id, from: '2028-03-03', to: '2028-03-03' }))
      .rejects.toMatchObject({ code: 'not_found' });
    expect((await f.booking().options(f.gymId, f.member.id)).lessonTypes.map(type => type.id)).toEqual([f.type.id]);
    expect((await f.booking().staffOpenTimes(f.gymId, { lessonTypeId: f.type.id, from: '2028-03-03', to: '2028-03-03' }))
      .flatMap(time => time.instructors.map(row => row.instructorId))).not.toContain(other.instructor.id);
    expect((await f.read()).bookings).toEqual([]);
    expect((await other.read()).bookings).toEqual([]);
  });
});
