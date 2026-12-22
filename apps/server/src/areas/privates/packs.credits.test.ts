// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { invoices, leads, members, privateBookings, privateLessonPackSales, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { drawCredits, lockMemberCredits, usableLots } from '../billing/packs/ledger.js';
import { seedEffectEvent } from '../billing/transitions/effects.test-helper.js';
import { lockInvoice } from '../billing/transitions/store.js';
import { createPrivateCancellation } from './cancel.js';
import { lockMemberPrivateCredits, privateCreditCancelGranted, privateCreditReturnWithheld, returnPrivateCredit, spendPrivateCredit,
  usablePrivateLots } from './credits.js';
import { packsFixture, type PacksFixture } from './packs.fixture.test-helper.js';
import { createPrivatePackCredits, privateCreditsNotGranted, privateCreditsReinstated, privateCreditsReversed, privateCreditsWithheldReturned,
  reinstatePrivateCredits } from './packs.credits.js';
import { createPrivatePackReversal, grantCandidates, reinstateCandidates, reversalCandidates } from './packs.jobs.js';
import { setLogSink } from '../../core/log.js';
import { FakeJobs } from '../../infra/jobs/index.js';

const database = useTestDatabase();

/** Sells the fixture's pack, pays it in full by cash and runs the paid effect, as the runtime would. */
async function bought(f: PacksFixture) {
  const invoice = await f.sell();
  const paymentId = await f.pay(invoice.id, invoice.amountCents);
  await f.run('activate_memberships');
  return { invoice, paymentId };
}
/** Books and spends `count` of the member's credits, on lessons a week apart from `from` when it is given. */
async function spend(f: PacksFixture, count: number, from?: Date) {
  const bookings = [];
  for (let n = 0; n < count; n++) {
    const at = from && new Date(from.getTime() + n * 7 * 86_400_000);
    const booking = await f.factory('privateBookings', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId: f.type.id,
      ...(at ? { startsAt: at, endsAt: new Date(at.getTime() + 3_600_000) } : {}) });
    const spent = await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      return spendPrivateCredit(tx, { gymId: f.gymId, memberId: f.member.id, lessonTypeId: f.type.id, bookingId: booking.id, now: f.clock.now() });
    });
    expect(spent.outcome).toBe('spent');
    bookings.push(booking);
  }
  return bookings;
}
const balance = async (f: PacksFixture) => (await database.forGym(f.gymId, tx => usablePrivateLots(tx, f.member.id, f.type.id, f.clock.now())))
  .reduce((total, lot) => total + lot.remaining, 0);
const reverse = (f: PacksFixture) => createPrivatePackReversal(f.base).run(f.gymId);
const status = async (f: PacksFixture, invoiceId: string) =>
  (await database.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, invoiceId))))[0]!.status;
const cardPayment = (f: PacksFixture, invoice: { id: string; amountCents: number }, paymentId: string) => ({ invoiceId: invoice.id, paymentId,
  amountCents: invoice.amountCents, currency: 'USD', paidAt: f.clock.now().toISOString(), method: 'card' as const,
  paymentIntentId: 'pi_' + uuidv7(), chargeId: 'ch_' + uuidv7() });
/** Sells the fixture's pack, pays it by card and runs the paid effect. */
async function cardBought(f: PacksFixture) {
  const invoice = await f.sell(), paymentId = uuidv7();
  await f.transitions.cardSucceeded(f.context, cardPayment(f, invoice, paymentId));
  await f.run('activate_memberships');
  return { invoice, paymentId };
}
/** A processor refund of the whole invoice, reported successful. */
const processorRefund = (invoice: { id: string; amountCents: number }, paymentId: string) => ({ invoiceId: invoice.id, paymentId,
  refundId: uuidv7(), amountCents: invoice.amountCents, currency: 'USD', status: 'succeeded' as const, processorId: 're_' + uuidv7() });
/** The staff notices the effects sent for `reason`. */
const staffNotices = (f: PacksFixture, reason: string) => f.notifications.staffNotice.mock.calls
  .map(([notice]) => notice as unknown as Record<string, unknown>).filter(notice => notice.reason === reason);
/** Cancels a lesson as the app does: the gym's cancellation, or the member's own. */
const cancel = (f: PacksFixture, bookingId: string, by: 'gym' | 'booker') =>
  createPrivateCancellation({ scope: database.forGym, clock: f.clock, jobs: () => new FakeJobs(f.clock) })
    .cancel({ gymId: f.gymId }, { bookingId, by, actor: by === 'gym' ? { kind: 'staff', userId: f.user.id } : { kind: 'link' } });
/** When the lessons the tests below cancel take place: after every pack in them has expired. */
const later = new Date('2027-09-01T12:00:00Z');
/** A 30-day pack paid by card, `count` lessons booked with it, then refunded in full and its credits taken back. */
async function refundedPack(count: number, lessons = 5) {
  const f = await packsFixture(database, { expiryDays: 30, lessons }), sold = await cardBought(f);
  const booked = await spend(f, count, later);
  const refund = processorRefund(sold.invoice, sold.paymentId);
  await f.transitions.refund(f.context, refund);
  await reverse(f);
  return { f, ...sold, booked, refund };
}
/** The refund is reported failed, a minute later and after `days` more. */
async function fail(f: PacksFixture, refund: ReturnType<typeof processorRefund>, days = 0) {
  f.clock.advance(days * 86_400_000 + 60_000);
  await f.transitions.refund(f.context, { ...refund, status: 'failed' });
}
/** The fresh lots granted to lessons. */
const freshLots = async (f: PacksFixture) => (await f.ledger()).filter(row => row.kind === 'grant' && row.bookingId !== null);
const bookingsOf = async (f: PacksFixture, ids: readonly string[]) => {
  const rows = await database.forGym(f.gymId, tx => tx.select().from(privateBookings).where(inArray(privateBookings.id, [...ids])));
  return ids.map(id => rows.find(row => row.id === id)!);
};

describe('private lesson pack credits', () => {
  it('grants a paid sale\'s lessons once to its member, however often the paid effect or the grant runs', async () => {
    const f = await packsFixture(database), { invoice } = await bought(f);
    await f.run('activate_memberships');
    await f.credits.grant(f.gymId, invoice.id);
    await f.credits.grant(f.gymId, invoice.id);
    const [sale] = await database.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, invoice.id)));
    expect(sale!.status).toBe('paid');
    expect(await f.ledger()).toMatchObject([{ kind: 'grant', credits: 5, lessonTypeId: f.type.id, expiresAt: null, lotId: null, createdAt: f.clock.now() }]);
    expect(await f.audits('privates.credits.granted')).toMatchObject([{ actorKind: 'system', targetType: 'private_credit_entry' }]);
    expect(f.afterInvoicePaid).toHaveBeenCalledWith(f.gymId, invoice.id);
    expect(await balance(f)).toBe(5);
  });

  it('leaves an invoice that isn\'t a pack sale\'s alone', async () => {
    const f = await packsFixture(database);
    const other = await f.factory('invoices', f.gymId, { householdId: f.home.id, amountCents: 1000, status: 'open', number: 7 });
    await f.pay(other.id, 1000);
    await f.run('activate_memberships');
    expect(f.afterInvoicePaid).toHaveBeenCalledWith(f.gymId, other.id);
    expect(await f.ledger()).toEqual([]);
  });

  it('counts expiry from the later of the local paid date and the grant\'s, to local midnight', async () => {
    const f = await packsFixture(database, { timezone: 'America/New_York', expiryDays: 30, now: '2027-03-01T17:00:00Z' });
    const invoice = await f.sell();
    // A payment recorded late, dated a month back, still gets 30 days from the grant.
    await f.pay(invoice.id, invoice.amountCents, '2027-02-01T17:00:00Z');
    await f.run('activate_memberships');
    // 2027-03-31 starts at 04:00Z: New York is on daylight time after 2027-03-14.
    expect(await f.ledger()).toMatchObject([{ kind: 'grant', expiresAt: new Date('2027-03-31T04:00:00Z') }]);
  });

  it('grants an erased member nothing and audits that once', async () => {
    const f = await packsFixture(database), invoice = await f.sell();
    await database.forGym(f.gymId, tx => tx.update(members).set({ anonymizedAt: f.clock.now() }).where(eq(members.id, f.member.id)));
    await f.pay(invoice.id, invoice.amountCents);
    await f.run('activate_memberships');
    await f.credits.grant(f.gymId, invoice.id);
    expect(await f.ledger()).toEqual([]);
    expect(await f.audits(privateCreditsNotGranted)).toMatchObject([{ targetType: 'private_lesson_pack_sale', after: { invoiceId: invoice.id, lessons: 5 } }]);
  });

  it('tells staff once about an erased member\'s paid sale, with its own text', async () => {
    const f = await packsFixture(database), invoice = await f.sell();
    await database.forGym(f.gymId, tx => tx.update(members).set({ anonymizedAt: f.clock.now() }).where(eq(members.id, f.member.id)));
    await f.pay(invoice.id, invoice.amountCents);
    await f.run('activate_memberships');
    await f.credits.grant(f.gymId, invoice.id);
    const notices = () => f.recordedEffects({ notice: 'private_credits_not_granted' });
    expect(await notices()).toMatchObject([{ work: { kind: 'staff_notice', invoiceId: invoice.id } }]);
    await f.run('staff_notice');
    await f.run('staff_notice');
    await f.credits.grant(f.gymId, invoice.id);
    expect(await notices()).toHaveLength(1);
    expect(staffNotices(f, 'private_credits_not_granted')).toMatchObject([{ credits: 5, invoice: { id: invoice.id } }]);
  });

  it('marks a prospect\'s lead won once when their pack is paid', async () => {
    const f = await packsFixture(database);
    await database.forGym(f.gymId, tx => tx.update(members).set({ status: 'prospect' }).where(eq(members.id, f.member.id)));
    const { invoice } = await bought(f);
    await f.credits.grant(f.gymId, invoice.id);
    await f.run('activate_memberships');
    expect(await database.forGym(f.gymId, tx => tx.select().from(leads).where(eq(leads.memberId, f.member.id))))
      .toMatchObject([{ stage: 'won', wonAt: f.clock.now() }]);
    expect((await f.audits('lead.stage_changed')).filter(row => (row.after as { stage: string }).stage === 'won')).toHaveLength(1);
  });

  it('puts back once what a full refund took when that refund later fails, and names the credits in the notice', async () => {
    const f = await packsFixture(database), invoice = await f.sell(), paymentId = uuidv7();
    await f.transitions.cardSucceeded(f.context, { invoiceId: invoice.id, paymentId, amountCents: invoice.amountCents, currency: 'USD',
      paidAt: f.clock.now().toISOString(), method: 'card', paymentIntentId: 'pi_' + uuidv7(), chargeId: 'ch_' + uuidv7() });
    await f.run('activate_memberships');
    const [booking] = await spend(f, 1);
    const refund = { invoiceId: invoice.id, paymentId, refundId: uuidv7(), amountCents: invoice.amountCents, currency: 'USD',
      status: 'succeeded' as const, processorId: 're_' + uuidv7() };
    await f.transitions.refund(f.context, refund);
    expect(await reverse(f)).toBe(1);
    expect((await f.ledger()).filter(row => row.kind === 'reverse')).toMatchObject([{ credits: -4 }]);
    const giveBack = () => database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      return returnPrivateCredit(tx, { gymId: f.gymId, bookingId: booking!.id, now: f.clock.now() });
    });
    expect(await balance(f)).toBe(0);
    f.clock.advance(60_000);
    await f.transitions.refund(f.context, { ...refund, status: 'failed' });
    const status = async () => (await database.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, invoice.id))))[0]!.status;
    expect(await status()).toBe('paid');
    await f.run('staff_notice');
    const grant = (await f.ledger()).find(row => row.kind === 'grant')!;
    expect((await f.ledger()).filter(row => row.kind === 'reinstate'))
      .toMatchObject([{ credits: 4, lotId: grant.id, saleId: grant.saleId, lessonTypeId: f.type.id, createdAt: f.clock.now() }]);
    expect(await balance(f)).toBe(4);
    expect(await f.audits(privateCreditsReinstated)).toMatchObject([{ actorKind: 'system', targetType: 'private_lesson_pack_sale',
      targetId: grant.saleId, after: { invoiceId: invoice.id, lotId: grant.id, credits: 4 } }]);
    expect(staffNotices(f, 'refund_failed')).toMatchObject([{ reversed: true, privateCredits: { credits: 4, reinstated: true } }]);
    expect(staffNotices(f, 'refund_failed')[0]).not.toHaveProperty('reversedCredits');
    // Replaying the effect, the reinstatement, the grant or the reversal sweep changes nothing.
    const before = await f.ledger();
    await f.run('staff_notice');
    await database.forGym(f.gymId, async tx => {
      const locked = await lockInvoice(tx, invoice.id);
      expect(await reinstatePrivateCredits(tx, f.gymId, f.clock, locked, refund.refundId)).toEqual({ credits: 4, reinstated: true, expired: false });
      expect(await reinstatePrivateCredits(tx, f.gymId, f.clock, locked)).toBeUndefined();
    });
    await f.credits.grant(f.gymId, invoice.id);
    expect(await reverse(f)).toBe(0);
    expect(await f.ledger()).toEqual(before);
    expect(await f.audits(privateCreditsReinstated)).toHaveLength(1);
    expect(await balance(f)).toBe(4);
    // The credit used before the reversal stayed used; with the payment kept, a cancelled lesson gives it back once.
    expect(await giveBack()).toBe(true);
    expect(await giveBack()).toBe(true);
    expect(await balance(f)).toBe(5);
    // A later refund that never succeeded took nothing: its notice names no private credits.
    await f.transitions.refund(f.context, { ...refund, refundId: uuidv7(), amountCents: 1000, status: 'failed', processorId: 're_' + uuidv7() });
    await f.run('staff_notice');
    expect(staffNotices(f, 'refund_failed')).toHaveLength(2);
    expect(staffNotices(f, 'refund_failed')[1]).not.toHaveProperty('privateCredits');
    expect(await f.audits(privateCreditsReinstated)).toHaveLength(1);
  });

  it('reverses again when the payer is refunded in full after a reinstatement, and puts that back if it fails too', async () => {
    const f = await packsFixture(database), { invoice, paymentId } = await cardBought(f);
    await spend(f, 1);
    const first = processorRefund(invoice, paymentId);
    await f.transitions.refund(f.context, first);
    expect(await reverse(f)).toBe(1);
    f.clock.advance(60_000);
    await f.transitions.refund(f.context, { ...first, status: 'failed' });
    await f.run('staff_notice');
    expect(await balance(f)).toBe(4);
    // Staff refund the payer another way: the sale is refunded in full again, so the sweep takes the credits again.
    f.clock.advance(60_000);
    const second = processorRefund(invoice, paymentId);
    await f.transitions.refund(f.context, second);
    expect(await status(f, invoice.id)).toBe('refunded');
    expect(await reverse(f)).toBe(1);
    expect(await reverse(f)).toBe(0);
    expect(await balance(f)).toBe(0);
    const kinds = async () => (await f.ledger()).filter(row => row.kind === 'reverse' || row.kind === 'reinstate')
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).map(row => row.kind);
    expect(await kinds()).toEqual(['reverse', 'reinstate', 'reverse']);
    // While that reversal stands, a grant writes nothing.
    await f.credits.grant(f.gymId, invoice.id);
    expect((await f.ledger()).filter(row => row.kind === 'grant')).toHaveLength(1);
    // That refund fails as well: the second reversal is put back, once.
    f.clock.advance(60_000);
    await f.transitions.refund(f.context, { ...second, status: 'failed' });
    await f.run('staff_notice');
    await f.run('staff_notice');
    expect(await kinds()).toEqual(['reverse', 'reinstate', 'reverse', 'reinstate']);
    expect(await balance(f)).toBe(4);
    expect(staffNotices(f, 'refund_failed')).toMatchObject([{ privateCredits: { credits: 4, reinstated: true } },
      { privateCredits: { credits: 4, reinstated: true } }]);
    expect((await f.audits(privateCreditsReinstated)).map(row => (row.after as { refundId: string }).refundId).sort())
      .toEqual([first.refundId, second.refundId].sort());
  });

  it('gives back with the reinstatement the credit of a lesson cancelled while the reversal stood', async () => {
    const f = await packsFixture(database), { invoice, paymentId } = await cardBought(f);
    const [booking] = await spend(f, 1);
    const refund = processorRefund(invoice, paymentId);
    await f.transitions.refund(f.context, refund);
    expect(await reverse(f)).toBe(1);
    const giveBack = () => database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      return returnPrivateCredit(tx, { gymId: f.gymId, bookingId: booking!.id, now: f.clock.now() });
    });
    // Cancelled while the reversal stands: the credit is withheld, recorded once.
    expect(await giveBack()).toBe(false);
    expect(await giveBack()).toBe(false);
    expect(await f.audits(privateCreditReturnWithheld)).toMatchObject([{ targetType: 'private_booking', targetId: booking!.id }]);
    expect(await balance(f)).toBe(0);
    await f.transitions.refund(f.context, { ...refund, status: 'failed' });
    await f.run('staff_notice');
    expect(await balance(f)).toBe(5);
    expect((await f.ledger()).filter(row => row.kind === 'return')).toMatchObject([{ bookingId: booking!.id, credits: 1 }]);
    expect(await f.audits(privateCreditsReinstated)).toMatchObject([{ after: { credits: 4, returned: 1, expired: false } }]);
    // The booking's credit came back once.
    expect(await giveBack()).toBe(true);
    await f.run('staff_notice');
    expect(await balance(f)).toBe(5);
  });

  it('marks a withheld lesson returned once its credit comes back, without telling the member again', async () => {
    const f = await packsFixture(database), { invoice, paymentId } = await cardBought(f);
    const [booking] = await spend(f, 1);
    const refund = processorRefund(invoice, paymentId);
    await f.transitions.refund(f.context, refund);
    expect(await reverse(f)).toBe(1);
    // Cancelled while the reversal stands, as the cancellation records it: the credit is withheld and kept.
    await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      expect(await returnPrivateCredit(tx, { gymId: f.gymId, bookingId: booking!.id, now: f.clock.now() })).toBe(false);
      await tx.update(privateBookings).set({ status: 'cancelled', cancelledAt: f.clock.now(), cancelledByKind: 'booker', cancelReturned: false })
        .where(eq(privateBookings.id, booking!.id));
    });
    const read = async () => (await database.forGym(f.gymId, tx => tx.select().from(privateBookings).where(eq(privateBookings.id, booking!.id))))[0]!;
    const before = await read();
    await f.transitions.refund(f.context, { ...refund, status: 'failed' });
    await f.run('staff_notice');
    expect(await read()).toMatchObject({ status: 'cancelled', cancelReturned: true, revision: before.revision + 1 });
    expect(await f.audits(privateCreditsReinstated)).toMatchObject([{ after: { returned: 1, bookingIds: [booking!.id] } }]);
    // The reinstatement tells staff only: no member notice goes out, and a replay changes nothing.
    await f.run('staff_notice');
    await reverse(f);
    expect(await read()).toMatchObject({ cancelReturned: true, revision: before.revision + 1 });
    expect(f.notifications.receipt).not.toHaveBeenCalled();
    expect(f.notifications.dunning).not.toHaveBeenCalled();
    expect(f.notifications.staffNotice.mock.calls.map(([notice]) => notice.reason)).toEqual(['refund_failed']);
    expect(await balance(f)).toBe(5);
  });

  it('puts the credits back in the reversal sweep when the failed refund\'s notice was dismissed', async () => {
    const f = await packsFixture(database), { invoice, paymentId } = await cardBought(f);
    await spend(f, 1);
    const refund = processorRefund(invoice, paymentId);
    await f.transitions.refund(f.context, refund);
    expect(await reverse(f)).toBe(1);
    f.clock.advance(60_000);
    await f.transitions.refund(f.context, { ...refund, status: 'failed' });
    expect(await status(f, invoice.id)).toBe('paid');
    // Staff dismissed the notice before its effect ever ran.
    const failed = await f.recordedEffects({ notice: 'refund_failed' });
    expect(failed).toHaveLength(1);
    await seedEffectEvent(database.forGym, f.gymId, failed[0]!.id, 'dismissed',
      { at: f.clock.now(), after: { invoiceId: invoice.id, kind: 'staff_notice', reason: 'handled_by_hand' } });
    await f.run('staff_notice');
    expect(await balance(f)).toBe(0);
    expect(await database.forGym(f.gymId, tx => reinstateCandidates(tx, f.clock.now()))).toMatchObject({ due: [expect.any(String)] });
    expect(await reverse(f)).toBe(0);
    expect(await balance(f)).toBe(4);
    expect((await f.ledger()).filter(row => row.kind === 'reinstate')).toMatchObject([{ credits: 4 }]);
    expect(await f.audits(privateCreditsReinstated)).toMatchObject([{ actorKind: 'system', after: { refundId: refund.refundId, credits: 4 } }]);
    // Once put back, the sale leaves the sweep's query: another run puts nothing back twice.
    expect(await database.forGym(f.gymId, tx => reinstateCandidates(tx, f.clock.now()))).toEqual({ last: undefined, due: [] });
    await reverse(f);
    expect((await f.ledger()).filter(row => row.kind === 'reinstate')).toHaveLength(1);
    expect(await balance(f)).toBe(4);
    expect(staffNotices(f, 'refund_failed')).toEqual([]);
  });

  it('names the credits on the reversed refund\'s notice only, whoever put them back', async () => {
    const f = await packsFixture(database), { invoice, paymentId } = await cardBought(f);
    await spend(f, 1);
    const refund = processorRefund(invoice, paymentId);
    await f.transitions.refund(f.context, refund);
    expect(await reverse(f)).toBe(1);
    // A second refund that never succeeded fails while the reversal stands, then the first fails too: the second's notice
    // runs first, with the invoice paid again.
    f.clock.advance(60_000);
    const never = { ...refund, refundId: uuidv7(), amountCents: 1000, status: 'failed' as const, processorId: 're_' + uuidv7() };
    await f.transitions.refund(f.context, never);
    f.clock.advance(60_000);
    await f.transitions.refund(f.context, { ...refund, status: 'failed' });
    await f.run('staff_notice');
    await f.run('staff_notice');
    const notices = staffNotices(f, 'refund_failed');
    expect(notices).toHaveLength(2);
    const of = (refundId: string) => notices.find(notice => (notice.refund as { id: string }).id === refundId)!;
    expect(notices[0]).toBe(of(never.refundId));
    expect(of(never.refundId)).not.toHaveProperty('privateCredits');
    expect(of(refund.refundId)).toMatchObject({ reversed: true, privateCredits: { credits: 4, reinstated: true, expired: false } });
    expect(await f.audits(privateCreditsReinstated)).toMatchObject([{ after: { refundId: refund.refundId, credits: 4 } }]);
    expect(await balance(f)).toBe(4);
    // Put back by the sweep before the notice ran: the reversed refund's notice still names them.
    const g = await packsFixture(database), bought = await cardBought(g), other = processorRefund(bought.invoice, bought.paymentId);
    await g.transitions.refund(g.context, other);
    await createPrivatePackReversal(g.base).run(g.gymId);
    g.clock.advance(60_000);
    await g.transitions.refund(g.context, { ...other, status: 'failed' });
    await createPrivatePackReversal(g.base).run(g.gymId);
    await g.run('staff_notice');
    expect(staffNotices(g, 'refund_failed')).toMatchObject([{ reversed: true, privateCredits: { credits: 5, reinstated: true } }]);
    expect((await g.ledger()).filter(row => row.kind === 'reinstate')).toHaveLength(1);
  });

  it('leaves settled sales out of the reversal sweep\'s query', async () => {
    const f = await packsFixture(database), { invoice, paymentId } = await cardBought(f);
    await f.transitions.refund(f.context, processorRefund(invoice, paymentId));
    const [sale] = await database.forGym(f.gymId, tx => tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.invoiceId, invoice.id)));
    expect(await database.forGym(f.gymId, tx => reversalCandidates(tx))).toEqual({ last: sale!.id, due: [sale!.id] });
    expect(await reverse(f)).toBe(1);
    // Its reversal stands and the invoice stays refunded: the query no longer returns the sale at all.
    expect(await database.forGym(f.gymId, tx => reversalCandidates(tx))).toEqual({ last: undefined, due: [] });
    expect(await database.forGym(f.gymId, tx => reinstateCandidates(tx, f.clock.now()))).toEqual({ last: undefined, due: [] });
  });

  it('grants the pack when a full refund that ran before the grant fails', async () => {
    const f = await packsFixture(database), invoice = await f.sell(), paymentId = uuidv7();
    await f.transitions.cardSucceeded(f.context, cardPayment(f, invoice, paymentId));
    const refund = processorRefund(invoice, paymentId);
    await f.transitions.refund(f.context, refund);
    await f.run('activate_memberships');
    expect(await reverse(f)).toBe(0);
    expect(await f.audits(privateCreditsReversed)).toMatchObject([{ after: { credits: 0, entryId: null, lotId: null } }]);
    expect(await f.ledger()).toEqual([]);
    await f.transitions.refund(f.context, { ...refund, status: 'failed' });
    expect(await status(f, invoice.id)).toBe('paid');
    await f.run('staff_notice');
    await f.run('staff_notice');
    await f.credits.grant(f.gymId, invoice.id);
    expect((await f.ledger()).map(row => row.kind)).toEqual(['grant']);
    expect(await balance(f)).toBe(5);
    expect(staffNotices(f, 'refund_failed')).toHaveLength(1);
    expect(staffNotices(f, 'refund_failed')[0]).not.toHaveProperty('privateCredits');
  });

  it('says the credits had expired when the lot expired before the reinstatement', async () => {
    const f = await packsFixture(database, { expiryDays: 30 }), { invoice, paymentId } = await cardBought(f);
    await spend(f, 1);
    const refund = processorRefund(invoice, paymentId);
    await f.transitions.refund(f.context, refund);
    expect(await reverse(f)).toBe(1);
    f.clock.advance(31 * 86_400_000);
    await f.transitions.refund(f.context, { ...refund, status: 'failed' });
    await f.run('staff_notice');
    expect((await f.ledger()).filter(row => row.kind === 'reinstate')).toMatchObject([{ credits: 4 }]);
    expect(await balance(f)).toBe(0);
    expect(staffNotices(f, 'refund_failed')).toMatchObject([{ privateCredits: { credits: 4, reinstated: true, expired: true } }]);
    expect(await f.audits(privateCreditsReinstated)).toMatchObject([{ after: { credits: 4, expired: true } }]);
  });

  it('gives a fresh credit for each lesson the gym cancelled when the refund fails after the pack expired', async () => {
    for (const byGym of [1, 2]) {
      const { f, refund, booked } = await refundedPack(3);
      const gym = booked.slice(0, byGym).map(row => row.id), own = booked[2]!.id;
      for (const id of gym) expect((await cancel(f, id, 'gym')).outcome).toBe('kept');
      expect((await cancel(f, own, 'booker')).outcome).toBe('kept');
      await fail(f, refund, 31);
      // Reported twice, the notice effect replayed and the sweep run: one credit for each of the gym's lessons.
      await f.transitions.refund(f.context, { ...refund, status: 'failed' });
      await f.run('staff_notice');
      await f.run('staff_notice');
      await reverse(f);
      const fresh = await freshLots(f);
      expect(fresh.map(row => row.bookingId).sort()).toEqual([...gym].sort());
      // The pack's 30 days, counted from the day the credit is given.
      expect(fresh.map(row => row.expiresAt)).toEqual(gym.map(() => new Date('2027-05-01T00:00:00Z')));
      expect(fresh).toMatchObject(gym.map(() => ({ credits: 1, saleId: null, lessonTypeId: f.type.id })));
      expect(await balance(f)).toBe(byGym);
      expect((await bookingsOf(f, [...gym, own])).map(row => row.cancelReturned)).toEqual([...gym.map(() => true), false]);
      expect(await f.audits(privateCreditCancelGranted)).toHaveLength(byGym);
      expect(await f.audits(privateCreditsReinstated)).toMatchObject([{ after: { credits: 2, returned: byGym, expired: true } }]);
      expect(staffNotices(f, 'refund_failed')).toMatchObject([{ privateCredits: { credits: 2, reinstated: true, expired: true, fresh: byGym } }]);
      // The notice effect running after the sweep still names them.
      const invoiceId = refund.invoiceId;
      await database.forGym(f.gymId, async tx => {
        expect(await reinstatePrivateCredits(tx, f.gymId, f.clock, await lockInvoice(tx, invoiceId), refund.refundId))
          .toEqual({ credits: 2, reinstated: true, expired: true, fresh: byGym });
      });
      expect(await freshLots(f)).toHaveLength(byGym);
    }
  });

  it('takes an unused fresh credit back with a later full refund, and puts it back if that one fails too', async () => {
    // Every credit is spent, so the refunds find nothing left on the pack itself.
    const { f, invoice, paymentId, refund, booked } = await refundedPack(5);
    const [first, second] = booked.map(row => row.id);
    await cancel(f, first!, 'gym');
    await cancel(f, second!, 'gym');
    await fail(f, refund, 31);
    const [failed] = await f.recordedEffects({ notice: 'refund_failed' });
    await seedEffectEvent(database.forGym, f.gymId, failed!.id, 'dismissed',
      { at: f.clock.now(), after: { invoiceId: invoice.id, kind: 'staff_notice', reason: 'handled_by_hand' } });
    const candidates = () => database.forGym(f.gymId, tx => reinstateCandidates(tx, f.clock.now()));
    expect((await candidates()).due).toHaveLength(1);
    await reverse(f);
    expect(await balance(f)).toBe(2);
    expect(await f.audits(privateCreditsWithheldReturned)).toMatchObject([{ after: { returned: 2 } }]);
    expect((await candidates()).due).toEqual([]);
    // One fresh credit is used on a new lesson; a later refund takes only the other.
    await spend(f, 1, new Date('2027-11-01T12:00:00Z'));
    f.clock.advance(60_000);
    const again = processorRefund(invoice, paymentId);
    await f.transitions.refund(f.context, again);
    expect(await reverse(f)).toBe(1);
    expect(await reverse(f)).toBe(0);
    expect(await balance(f)).toBe(0);
    const [sale] = await database.forGym(f.gymId, tx => tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.invoiceId, invoice.id)));
    const taken = (await f.ledger()).filter(row => row.kind === 'reverse');
    expect(taken).toMatchObject([{ credits: -1, saleId: sale!.id }]);
    expect((await freshLots(f)).map(row => row.id)).toContain(taken[0]!.lotId);
    await fail(f, again);
    await f.run('staff_notice');
    expect(await balance(f)).toBe(1);
    expect((await f.ledger()).filter(row => row.kind === 'reinstate')).toMatchObject([{ credits: 1, lotId: taken[0]!.lotId }]);
    expect(await freshLots(f)).toHaveLength(2);
    expect(staffNotices(f, 'refund_failed')).toMatchObject([{ privateCredits: { credits: 1, reinstated: true, expired: false } }]);
    expect(staffNotices(f, 'refund_failed')[0]!.privateCredits).not.toHaveProperty('fresh');
  });

  it('takes back only the fresh credit when the pack\'s expired ones are not yet written off', async () => {
    const { f, invoice, paymentId, refund, booked } = await refundedPack(2);
    await cancel(f, booked[0]!.id, 'gym');
    await fail(f, refund, 31);
    await f.run('staff_notice');
    f.clock.advance(60_000);
    const again = processorRefund(invoice, paymentId);
    await f.transitions.refund(f.context, again);
    expect(await reverse(f)).toBe(1);
    expect((await f.ledger()).filter(row => row.kind === 'reverse' && row.createdAt.getTime() === f.clock.now().getTime()))
      .toMatchObject([{ credits: -1, lotId: (await freshLots(f))[0]!.id }]);
    await fail(f, again);
    await f.run('staff_notice');
    expect(staffNotices(f, 'refund_failed')[1]!.privateCredits).toEqual({ credits: 1, reinstated: true, expired: false });
    expect(await balance(f)).toBe(1);
  });

  it('gives the lesson\'s credit back to a pack that hasn\'t expired, with no fresh one', async () => {
    const { f, refund, booked } = await refundedPack(2);
    await cancel(f, booked[0]!.id, 'gym');
    await fail(f, refund);
    await f.run('staff_notice');
    expect(await freshLots(f)).toEqual([]);
    expect((await f.ledger()).filter(row => row.kind === 'return')).toMatchObject([{ bookingId: booked[0]!.id }]);
    expect(await balance(f)).toBe(4);
    expect(staffNotices(f, 'refund_failed')[0]!.privateCredits).toEqual({ credits: 3, reinstated: true, expired: false });
  });

  it('leaves the fresh credit a gym cancellation gave itself when the old pack is refunded afterwards', async () => {
    const f = await packsFixture(database, { expiryDays: 30 }), { invoice, paymentId } = await cardBought(f);
    const [booking] = await spend(f, 1, later);
    f.clock.advance(31 * 86_400_000);
    expect((await cancel(f, booking!.id, 'gym')).outcome).toBe('returned');
    f.clock.advance(60_000);
    await f.transitions.refund(f.context, processorRefund(invoice, paymentId));
    await reverse(f);
    expect(await balance(f)).toBe(1);
    expect((await f.ledger()).filter(row => row.kind === 'reverse').map(row => row.lotId)).not.toContain((await freshLots(f))[0]!.id);
  });

  it('gives no fresh credit through another gym', async () => {
    const { f, invoice, refund, booked } = await refundedPack(1);
    const other = await packsFixture(database);
    await cancel(f, booked[0]!.id, 'gym');
    await fail(f, refund, 31);
    const [sale] = await database.forGym(f.gymId, tx => tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.invoiceId, invoice.id)));
    const before = await f.ledger();
    expect(await other.credits.reinstate(other.gymId, sale!.id)).toBe(0);
    await reverse(other);
    expect(await f.ledger()).toEqual(before);
    expect(await other.ledger()).toEqual([]);
    expect(await f.credits.reinstate(f.gymId, sale!.id)).toBe(1);
    expect(await freshLots(f)).toHaveLength(1);
    expect(await other.ledger()).toEqual([]);
  });

  it('puts nothing back for a failed refund that took no credits, or for a member erased since', async () => {
    const f = await packsFixture(database), invoice = await f.sell(), paymentId = uuidv7();
    await f.transitions.cardSucceeded(f.context, { invoiceId: invoice.id, paymentId, amountCents: invoice.amountCents, currency: 'USD',
      paidAt: f.clock.now().toISOString(), method: 'card', paymentIntentId: 'pi_' + uuidv7(), chargeId: 'ch_' + uuidv7() });
    await f.run('activate_memberships');
    const refund = { invoiceId: invoice.id, paymentId, refundId: uuidv7(), amountCents: invoice.amountCents, currency: 'USD',
      status: 'succeeded' as const, processorId: 're_' + uuidv7() };
    await f.transitions.refund(f.context, refund);
    expect(await reverse(f)).toBe(1);
    await database.forGym(f.gymId, tx => tx.update(members).set({ anonymizedAt: f.clock.now() }).where(eq(members.id, f.member.id)));
    await f.transitions.refund(f.context, { ...refund, status: 'failed' });
    await f.run('staff_notice');
    expect((await f.ledger()).filter(row => row.kind === 'reinstate')).toEqual([]);
    expect(await f.audits(privateCreditsReinstated)).toEqual([]);
    expect(staffNotices(f, 'refund_failed')).toMatchObject([{ privateCredits: { credits: 5, reinstated: false } }]);
    // A refund that failed before it ever succeeded reversed nothing, so the notice names no private credits.
    const g = await packsFixture(database), other = await g.sell(), otherPayment = uuidv7();
    await g.transitions.cardSucceeded(g.context, { invoiceId: other.id, paymentId: otherPayment, amountCents: other.amountCents, currency: 'USD',
      paidAt: g.clock.now().toISOString(), method: 'card', paymentIntentId: 'pi_' + uuidv7(), chargeId: 'ch_' + uuidv7() });
    await g.run('activate_memberships');
    await g.transitions.refund(g.context, { invoiceId: other.id, paymentId: otherPayment, refundId: uuidv7(), amountCents: other.amountCents,
      currency: 'USD', status: 'failed', processorId: 're_' + uuidv7() });
    await g.run('staff_notice');
    expect(staffNotices(g, 'refund_failed')).toHaveLength(1);
    expect(staffNotices(g, 'refund_failed')[0]).not.toHaveProperty('privateCredits');
    expect((await g.ledger()).map(row => row.kind)).toEqual(['grant']);
  });

  it('takes back what is left after a full refund within one run, once, and keeps used credits used', async () => {
    const f = await packsFixture(database), { invoice, paymentId } = await bought(f);
    await spend(f, 2);
    await f.refund(invoice.id, paymentId, invoice.amountCents);
    expect((await database.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, invoice.id))))[0]!.status).toBe('refunded');
    expect(await reverse(f)).toBe(1);
    const reversed = (await f.ledger()).filter(row => row.kind === 'reverse');
    expect(reversed).toMatchObject([{ credits: -3 }]);
    expect((await f.ledger()).filter(row => row.kind === 'use')).toHaveLength(2);
    expect(await balance(f)).toBe(0);
    const before = { ledger: await f.ledger(), audits: await f.audits(privateCreditsReversed) };
    expect(await reverse(f)).toBe(0);
    expect({ ledger: await f.ledger(), audits: await f.audits(privateCreditsReversed) }).toEqual(before);
    expect(before.audits).toMatchObject([{ targetType: 'private_lesson_pack_sale', after: { invoiceId: invoice.id, credits: -3 } }]);
    // A grant replayed after the refund writes nothing, and a returned credit stays spent.
    await f.credits.grant(f.gymId, invoice.id);
    const [use] = (await f.ledger()).filter(row => row.kind === 'use');
    expect(await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      return returnPrivateCredit(tx, { gymId: f.gymId, bookingId: use!.bookingId!, now: f.clock.now() });
    })).toBe(false);
    expect(await f.ledger()).toEqual(before.ledger);
  });

  it('changes nothing for a partial refund', async () => {
    const f = await packsFixture(database), { invoice, paymentId } = await bought(f);
    await f.refund(invoice.id, paymentId, 1000);
    expect((await database.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, invoice.id))))[0]!.status).toBe('partially_refunded');
    expect(await reverse(f)).toBe(0);
    expect((await f.ledger()).map(row => row.kind)).toEqual(['grant']);
    expect(await f.audits(privateCreditsReversed)).toEqual([]);
    expect(await balance(f)).toBe(5);
  });

  it('grants nothing once the sale was refunded in full before its grant ran', async () => {
    const f = await packsFixture(database), invoice = await f.sell();
    const paymentId = await f.pay(invoice.id, invoice.amountCents);
    await f.refund(invoice.id, paymentId, invoice.amountCents);
    await f.run('activate_memberships');
    await f.credits.grant(f.gymId, invoice.id);
    expect(await f.ledger()).toEqual([]);
    expect(await reverse(f)).toBe(0);
    expect(await reverse(f)).toBe(0);
    expect(await f.audits(privateCreditsReversed)).toMatchObject([{ after: { credits: 0, entryId: null, lotId: null } }]);
    await f.credits.grant(f.gymId, invoice.id);
    expect(await f.ledger()).toEqual([]);
  });

  it('settles a refunded, used-up pack: no credit back for a cancelled lesson, and the sweep\'s query leaves it out', async () => {
    const f = await packsFixture(database, { lessons: 2 }), { invoice, paymentId } = await cardBought(f);
    const [first] = await spend(f, 2);
    const refund = processorRefund(invoice, paymentId);
    await f.transitions.refund(f.context, refund);
    expect(await reverse(f)).toBe(0);
    expect(await f.audits(privateCreditsReversed)).toMatchObject([{ after: { credits: 0, entryId: null } }]);
    expect((await f.ledger()).filter(row => row.kind === 'reverse')).toEqual([]);
    expect(await database.forGym(f.gymId, tx => reversalCandidates(tx))).toEqual({ last: undefined, due: [] });
    // With no reverse entry, the refunded invoice alone keeps the credit spent, once per booking.
    for (let n = 0; n < 2; n++) expect(await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      return returnPrivateCredit(tx, { gymId: f.gymId, bookingId: first!.id, now: f.clock.now() });
    })).toBe(false);
    expect((await f.ledger()).filter(row => row.kind === 'return')).toEqual([]);
    expect(await f.audits(privateCreditReturnWithheld)).toMatchObject([{ targetId: first!.id }]);
    expect(await balance(f)).toBe(0);
    expect(await database.forGym(f.gymId, tx => reversalCandidates(tx))).toEqual({ last: undefined, due: [] });
    expect(await reverse(f)).toBe(0);
    expect(await f.audits(privateCreditsReversed)).toHaveLength(1);
    // The refund fails: its notice gives the withheld credit back, once.
    f.clock.advance(60_000);
    await f.transitions.refund(f.context, { ...refund, status: 'failed' });
    await f.run('staff_notice');
    await f.run('staff_notice');
    expect((await f.ledger()).filter(row => row.kind === 'return')).toMatchObject([{ bookingId: first!.id, credits: 1 }]);
    expect(await f.audits(privateCreditsWithheldReturned)).toMatchObject([{ targetType: 'private_lesson_pack_sale', after: { returned: 1 } }]);
    expect(await f.audits(privateCreditsReinstated)).toEqual([]);
    expect(await balance(f)).toBe(1);
    expect(staffNotices(f, 'refund_failed')[0]).not.toHaveProperty('privateCredits');
  });

  it('gives a used-up pack\'s withheld credit back in the sweep when its failed refund\'s notice was dismissed', async () => {
    const f = await packsFixture(database, { lessons: 2, expiryDays: 30 }), { invoice, paymentId } = await cardBought(f);
    const [first] = await spend(f, 2);
    const refund = processorRefund(invoice, paymentId);
    await f.transitions.refund(f.context, refund);
    expect(await reverse(f)).toBe(0);
    expect(await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      return returnPrivateCredit(tx, { gymId: f.gymId, bookingId: first!.id, now: f.clock.now() });
    })).toBe(false);
    // While the invoice stays refunded the withheld credit isn't the reinstate pass's.
    expect(await database.forGym(f.gymId, tx => reinstateCandidates(tx, f.clock.now()))).toEqual({ last: undefined, due: [] });
    f.clock.advance(60_000);
    await f.transitions.refund(f.context, { ...refund, status: 'failed' });
    const failed = await f.recordedEffects({ notice: 'refund_failed' });
    expect(failed).toHaveLength(1);
    await seedEffectEvent(database.forGym, f.gymId, failed[0]!.id, 'dismissed',
      { at: f.clock.now(), after: { invoiceId: invoice.id, kind: 'staff_notice', reason: 'handled_by_hand' } });
    await f.run('staff_notice');
    expect((await f.ledger()).filter(row => row.kind === 'return')).toEqual([]);
    const [sale] = await database.forGym(f.gymId, tx => tx.select().from(privateLessonPackSales)
      .where(eq(privateLessonPackSales.invoiceId, invoice.id)));
    expect(await database.forGym(f.gymId, tx => reinstateCandidates(tx, f.clock.now()))).toEqual({ last: sale!.id, due: [sale!.id] });
    // A lot past its expiry takes no credit back, so its sale isn't a candidate then.
    const expired = new Date(f.clock.now().getTime() + 31 * 86_400_000);
    expect(await database.forGym(f.gymId, tx => reinstateCandidates(tx, expired))).toEqual({ last: undefined, due: [] });
    expect(await reverse(f)).toBe(0);
    expect((await f.ledger()).filter(row => row.kind === 'return')).toMatchObject([{ bookingId: first!.id, credits: 1 }]);
    expect(await f.audits(privateCreditsWithheldReturned)).toMatchObject([{ targetId: sale!.id, after: { returned: 1 } }]);
    expect(await balance(f)).toBe(1);
    // Given back, the sale leaves the query, and another run gives nothing twice.
    expect(await database.forGym(f.gymId, tx => reinstateCandidates(tx, f.clock.now()))).toEqual({ last: undefined, due: [] });
    await reverse(f);
    expect((await f.ledger()).filter(row => row.kind === 'return')).toHaveLength(1);
    expect(await f.audits(privateCreditsReinstated)).toEqual([]);
  });

  it('grants the pack in the sweep when a full refund that ran before the grant fails and its notice was dismissed', async () => {
    const f = await packsFixture(database), invoice = await f.sell(), paymentId = uuidv7();
    await f.transitions.cardSucceeded(f.context, cardPayment(f, invoice, paymentId));
    const refund = processorRefund(invoice, paymentId);
    await f.transitions.refund(f.context, refund);
    await f.run('activate_memberships');
    expect(await reverse(f)).toBe(0);
    expect(await database.forGym(f.gymId, tx => grantCandidates(tx))).toEqual({ last: undefined, due: [] });
    f.clock.advance(60_000);
    await f.transitions.refund(f.context, { ...refund, status: 'failed' });
    expect(await status(f, invoice.id)).toBe('paid');
    const failed = await f.recordedEffects({ notice: 'refund_failed' });
    expect(failed).toHaveLength(1);
    await seedEffectEvent(database.forGym, f.gymId, failed[0]!.id, 'dismissed',
      { at: f.clock.now(), after: { invoiceId: invoice.id, kind: 'staff_notice', reason: 'handled_by_hand' } });
    await f.run('staff_notice');
    expect(await f.ledger()).toEqual([]);
    expect(await database.forGym(f.gymId, tx => grantCandidates(tx))).toMatchObject({ due: [invoice.id] });
    await reverse(f);
    await reverse(f);
    expect((await f.ledger()).map(row => row.kind)).toEqual(['grant']);
    expect(await f.audits('privates.credits.granted')).toHaveLength(1);
    expect(await balance(f)).toBe(5);
    expect(await database.forGym(f.gymId, tx => grantCandidates(tx))).toEqual({ last: undefined, due: [] });
    // An erased member's paid sale is never a candidate.
    const g = await packsFixture(database), other = await g.sell();
    await database.forGym(g.gymId, tx => tx.update(members).set({ anonymizedAt: g.clock.now() }).where(eq(members.id, g.member.id)));
    await g.transitions.cardSucceeded(g.context, cardPayment(g, other, uuidv7()));
    expect(await database.forGym(g.gymId, tx => grantCandidates(tx))).toEqual({ last: undefined, due: [] });
  });

  it('keeps putting back and granting when one sale\'s reversal throws, logs it, then fails the run', async () => {
    const f = await packsFixture(database);
    const broken = await cardBought(f), kept = await cardBought(f);
    const keptRefund = processorRefund(kept.invoice, kept.paymentId);
    await f.transitions.refund(f.context, keptRefund);
    expect(await reverse(f)).toBe(1);
    f.clock.advance(60_000);
    await f.transitions.refund(f.context, { ...keptRefund, status: 'failed' });
    await f.transitions.refund(f.context, processorRefund(broken.invoice, broken.paymentId));
    // A paid sale whose grant never ran: the grant pass still grants it after the failure.
    const ungranted = await f.sell();
    await f.transitions.cardSucceeded(f.context, cardPayment(f, ungranted, uuidv7()));
    const credits = createPrivatePackCredits(f.base), failure = new Error('reversal failed');
    const lines: string[] = [], previous = setLogSink(line => lines.push(line));
    try {
      await expect(createPrivatePackReversal(f.base, { ...credits, reverse: async () => { throw failure; } }).run(f.gymId)).rejects.toBe(failure);
    } finally { setLogSink(previous); }
    const [brokenSale] = await database.forGym(f.gymId, tx => tx.select().from(privateLessonPackSales)
      .where(eq(privateLessonPackSales.invoiceId, broken.invoice.id)));
    expect(lines.map(line => JSON.parse(line) as Record<string, unknown>)).toMatchObject([{ level: 'error',
      event: 'privates.packs.sweep_failed', gymId: f.gymId, pass: 'reverse', id: brokenSale!.id, error: { name: 'Error' } }]);
    expect((await f.ledger()).filter(row => row.kind === 'reinstate')).toMatchObject([{ credits: 5 }]);
    expect((await f.ledger()).filter(row => row.kind === 'reverse')).toHaveLength(1);
    const [ungrantedSale] = await database.forGym(f.gymId, tx => tx.select().from(privateLessonPackSales)
      .where(eq(privateLessonPackSales.invoiceId, ungranted.id)));
    expect((await f.ledger()).filter(row => row.kind === 'grant' && row.saleId === ungrantedSale!.id)).toMatchObject([{ credits: 5 }]);
    // The next run without the failure reverses the other sale.
    expect(await reverse(f)).toBe(1);
    expect(await balance(f)).toBe(10);
  });

  it('keeps class credits and their balance apart from every private credit change', async () => {
    const f = await packsFixture(database, { expiryDays: 1 });
    const classLot = await f.factory('classCreditEntries', f.gymId, { memberId: f.member.id, kind: 'adjust', credits: 3, createdAt: f.clock.now() });
    const classBefore = await f.classLedger();
    const { invoice, paymentId } = await bought(f);
    await spend(f, 1);
    // Class booking and kiosk check-in draw class credits only; the private lot is never one of them.
    await database.forGym(f.gymId, async tx => {
      await lockMemberCredits(tx, f.member.id);
      expect((await usableLots(tx, f.member.id, f.clock.now())).map(lot => lot.id)).toEqual([classLot.id]);
    });
    expect((await database.forGym(f.gymId, tx => usablePrivateLots(tx, f.member.id, f.type.id, f.clock.now()))).map(lot => lot.kind)).toEqual(['grant']);
    await f.refund(invoice.id, paymentId, invoice.amountCents);
    await reverse(f);
    expect(await f.classLedger()).toEqual(classBefore);
    const other = await f.factory('members', f.gymId, { householdId: f.home.id });
    const onlyPrivate = await f.sales.sell(f.context, f.pack.id, { memberId: other.id, dueOn: '2027-03-01' });
    await f.pay(onlyPrivate.id, onlyPrivate.amountCents);
    await f.run('activate_memberships');
    const drawn = await database.forGym(f.gymId, async tx => {
      await lockMemberCredits(tx, other.id);
      return drawCredits(tx, { gymId: f.gymId, memberId: other.id, credits: 1, now: f.clock.now(), kind: 'use', attendanceId: crypto.randomUUID() });
    });
    expect(drawn).toEqual({ outcome: 'insufficient_credits', balance: 0 });
    expect(await f.classLedger()).toEqual(classBefore);
  });
});
