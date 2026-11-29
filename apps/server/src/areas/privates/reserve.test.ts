// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { auditEvents, privateBookings, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { reservePrivateTime, type ReservePrivateTimeInput } from './reserve.js';
import { backendPid, privatesFixture, waitForWaiter } from './fixture.test-helper.js';

const database = useTestDatabase();
const wednesday = { weekday: 3, startMinute: 9 * 60, endMinute: 12 * 60 };
const now = new Date('2027-03-01T00:00:00Z');
const at = (iso: string) => new Date(iso);
const refused = (reason: string) => ({ code: 'conflict', details: { reason: [reason] } });
type Fixture = Awaited<ReturnType<typeof privatesFixture>>;

/** Reserves in a transaction that stays open, holding the instructor's lock, until `commit` sees another one wait on it. */
async function heldReservation(f: Fixture, input: Pick<ReservePrivateTimeInput, 'instructorId' | 'startsAt'>) {
  const locked = Promise.withResolvers<number>(), gate = Promise.withResolvers<void>();
  const done = database.forGym(f.gymId, async tx => {
    const reserved = await reservePrivateTime(tx, { gymId: f.gymId, requestId: uuidv7(), lessonTypeId: f.type.id, memberId: f.member.id,
      householdId: f.home.id, payment: 'credit', bookedByKind: 'staff', bookedBy: null, now, ...input });
    locked.resolve(await backendPid(tx));
    await gate.promise;
    return reserved;
  });
  done.catch(() => locked.resolve(0));
  const holder = await locked.promise;
  return { done, commitOnceWaited: async () => { try { await waitForWaiter(database, holder); } finally { gate.resolve(); } return done; } };
}

describe('reserving an instructor for a private lesson', () => {
  it('lets exactly one of two concurrent bookings of the same instructor and start in', async () => {
    const f = await privatesFixture(database), coach = await f.instructor('Robin', [wednesday]);
    const first = await heldReservation(f, { instructorId: coach.id, startsAt: at('2027-03-03T10:00:00Z') });
    const second = f.reserve({ instructorId: coach.id, startsAt: at('2027-03-03T10:00:00Z'), now });
    const settled = second.then(() => 'inserted', (error: unknown) => error);
    expect((await first.commitOnceWaited()).replayed).toBe(false);
    expect(await settled).toMatchObject(refused('time_taken'));
    expect(await f.bookings()).toHaveLength(1);
  });

  it('refuses an overlapping start while the instructor is locked, and books two instructors at the same start', async () => {
    const f = await privatesFixture(database), coach = await f.instructor('Robin', [wednesday]), other = await f.instructor('Sam', [wednesday]);
    const first = await heldReservation(f, { instructorId: coach.id, startsAt: at('2027-03-03T10:00:00Z') });
    const overlapping = f.reserve({ instructorId: coach.id, startsAt: at('2027-03-03T10:30:00Z'), now }).then(() => 'inserted', (error: unknown) => error);
    await first.commitOnceWaited();
    expect(await overlapping).toMatchObject(refused('time_taken'));
    const both = await Promise.all([coach, other].map(row => f.reserve({ instructorId: row.id, startsAt: at('2027-03-03T11:00:00Z'), now })));
    expect(both.map(result => result.booking.instructorId).sort()).toEqual([coach.id, other.id].sort());
    expect((await f.bookings()).map(row => [row.instructorId, row.startsAt.toISOString()]).sort()).toEqual([
      [coach.id, '2027-03-03T10:00:00.000Z'], [coach.id, '2027-03-03T11:00:00.000Z'], [other.id, '2027-03-03T11:00:00.000Z']].sort());
  });

  it('inserts at the rate\'s price with the rules in force, audits it, and keeps those rules after the gym changes them', async () => {
    const f = await privatesFixture(database), coach = await f.instructor('Robin', [wednesday], 6500);
    const user = await f.factory('authUser', f.gymId);
    const { booking, replayed } = await f.reserve({ instructorId: coach.id, startsAt: at('2027-03-03T09:30:00Z'), now, bookedBy: user.id });
    expect(replayed).toBe(false);
    expect(booking).toMatchObject({ status: 'confirmed', payment: 'credit', amountCents: 6500, currency: 'USD', invoiceId: null,
      holdExpiresAt: null, endsAt: at('2027-03-03T10:30:00Z'), bookedByKind: 'staff', bookedBy: user.id, createdAt: now,
      rulePaymentMode: 'online', ruleCutoffHours: 24, ruleLateCancelKeeps: true, revision: 1 });
    const [audit] = await database.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, booking.id)));
    expect(audit).toMatchObject({ action: 'privates.booking.created', actorKind: 'user', actorUserId: user.id, targetType: 'private_booking',
      occurredAt: now, before: null, after: expect.objectContaining({ id: booking.id, status: 'confirmed' }) });
    await f.setRules({ privatePaymentMode: 'gym', privateCancelCutoffHours: 48, privateLateCancelKeeps: false });
    const [kept] = await database.forGym(f.gymId, tx => tx.select().from(privateBookings).where(eq(privateBookings.id, booking.id)));
    expect(kept).toMatchObject({ rulePaymentMode: 'online', ruleCutoffHours: 24, ruleLateCancelKeeps: true });
    const later = await f.reserve({ instructorId: coach.id, startsAt: at('2027-03-03T11:00:00Z'), now });
    expect(later.booking).toMatchObject({ rulePaymentMode: 'gym', ruleCutoffHours: 48, ruleLateCancelKeeps: false });
  });

  it('holds a Checkout booking until its hold expires and books an invoice one as confirmed', async () => {
    const f = await privatesFixture(database), coach = await f.instructor('Robin', [wednesday]);
    const invoice = await f.factory('invoices', f.gymId, { householdId: f.home.id }), billed = await f.factory('invoices', f.gymId, { householdId: f.home.id });
    const hold = at('2027-03-01T00:30:00Z');
    const held = await f.reserve({ instructorId: coach.id, startsAt: at('2027-03-03T09:00:00Z'), now, payment: 'checkout', invoiceId: invoice.id,
      holdExpiresAt: hold, bookedByKind: 'public' });
    expect(held.booking).toMatchObject({ status: 'held', payment: 'checkout', invoiceId: invoice.id, holdExpiresAt: hold, bookedByKind: 'public' });
    const [audit] = await database.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, held.booking.id)));
    expect(audit).toMatchObject({ actorKind: 'system', actorUserId: null });
    expect((await f.reserve({ instructorId: coach.id, startsAt: at('2027-03-03T10:00:00Z'), now, payment: 'invoice', invoiceId: billed.id })).booking)
      .toMatchObject({ status: 'confirmed', payment: 'invoice', invoiceId: billed.id, holdExpiresAt: null });
    await expect(f.reserve({ instructorId: coach.id, startsAt: at('2027-03-03T11:00:00Z'), now, payment: 'checkout', invoiceId: invoice.id }))
      .rejects.toThrow('A checkout booking needs a hold');
  });

  it('writes nothing while private lessons are off', async () => {
    const f = await privatesFixture(database, { privateLessonsEnabled: false }), coach = await f.instructor('Robin', [wednesday]);
    await expect(f.reserve({ instructorId: coach.id, startsAt: at('2027-03-03T09:00:00Z'), now })).rejects.toMatchObject(refused('private_lessons_off'));
    expect(await f.bookings()).toEqual([]);
    expect(await database.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'privates.booking.created')))).toEqual([]);
  });

  it('returns the first booking for a replayed request and refuses the request for another booking', async () => {
    const f = await privatesFixture(database), coach = await f.instructor('Robin', [wednesday]);
    const requestId = uuidv7(), input = { instructorId: coach.id, startsAt: at('2027-03-03T09:00:00Z'), now, requestId };
    const first = await f.reserve(input);
    const again = await f.reserve({ ...input, now: at('2027-03-01T01:00:00Z') });
    expect(again).toEqual({ booking: first.booking, replayed: true });
    await expect(f.reserve({ ...input, startsAt: at('2027-03-03T10:00:00Z') })).rejects.toMatchObject(refused('request_id_reused'));
    const invoice = await f.factory('invoices', f.gymId, { householdId: f.home.id });
    await expect(f.reserve({ ...input, payment: 'invoice', invoiceId: invoice.id })).rejects.toMatchObject(refused('request_id_reused'));
    const elsewhere = await f.factory('households', f.gymId);
    await expect(f.reserve({ ...input, householdId: elsewhere.id })).rejects.toMatchObject(refused('request_id_reused'));
    const [both] = await Promise.all([f.reserve({ ...input, requestId: uuidv7(), startsAt: at('2027-03-03T11:00:00Z') }),
      f.reserve({ ...input, startsAt: at('2027-03-03T09:00:00Z') })]);
    expect(both.replayed).toBe(false);
    expect(await f.bookings()).toHaveLength(2);
  });

  it('finds another gym\'s instructor, lesson type or member nowhere', async () => {
    const f = await privatesFixture(database), coach = await f.instructor('Robin', [wednesday]);
    const other = await privatesFixture(database), foreign = await other.instructor('Sam', [wednesday]);
    const startsAt = at('2027-03-03T09:00:00Z');
    for (const input of [{ instructorId: foreign.id }, { instructorId: coach.id, lessonTypeId: other.type.id },
      { instructorId: coach.id, memberId: other.member.id, householdId: other.home.id }, { instructorId: coach.id, householdId: other.home.id },
      { instructorId: uuidv7() }])
      await expect(f.reserve({ startsAt, now, ...input })).rejects.toMatchObject({ code: 'not_found' });
    expect(await f.bookings()).toEqual([]);
    expect(await other.bookings()).toEqual([]);
  });
});
