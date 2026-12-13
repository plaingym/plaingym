// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { auditEvents, classBookings, classSessions, householdUsers, invoices, members as memberRows, uuidv7 } from '@plaingym/db';
import { bookingRosterQuerySchema } from '@plaingym/shared/contracts';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createAttendanceService } from '../attendance/attendance.js';
import { createBookingService, promoteWaitlist, promoteWaitlistForMember } from './bookings.js';
import { createBookingDelivery } from './bookings.delivery.js';
import { createBookingJobs } from './bookings.jobs.js';
import { createScheduleService } from '../schedule/schedule.js';
import { createMembersService } from '../members/members.js';
import { createMembershipService } from '../billing/memberships.js';
import { createPackCredits } from '../billing/packs/credits.js';
import { createCreditLedgerService } from '../billing/packs/ledger.service.js';
import { createServerRegistry } from '../../core/registry.js';
import { setLogSink } from '../../core/log.js';
import { FakeEmail } from '../../infra/email/index.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createGymSettingsAccessor, createSettingsService } from '../settings/settings.js';

const db = useTestDatabase(), factory = createFactories(db), page = { limit: 50, offset: 0 };
async function fixture(capacity: number | null = 1) {
  const gymId = uuidv7(), clock = new TestClock('2026-10-29T16:00:00Z');
  await factory('gyms', gymId, { timezone: 'America/Vancouver', bookingWindowDays: 7, cancellationCutoffMinutes: 60, memberEmailsEnabled: true });
  const user = await factory('authUser', gymId), member = await factory('members', gymId), other = await factory('members', gymId);
  const session = await factory('classSessions', gymId, { startsAt: new Date('2026-10-30T18:00:00Z'), endsAt: new Date('2026-10-30T19:00:00Z'), capacity });
  const program = await factory('programs', gymId);
  await factory('classSessionPrograms', gymId, { sessionId: session.id, programId: program.id });
  const actor = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  const options = { scope: db.forGym, clock }, service = createBookingService(options);
  const book = async (memberId = member.id, allowWaitlist = true) => (await service.book(actor, { sessionId: session.id, memberId, allowWaitlist })).booking;
  return { gymId, clock, user, member, other, session, actor, options, service, book };
}

/**
 * A scope whose transaction runs `mutation`, committed on a connection of its own, right after its `at`-th select statement
 * finishes. `finish` runs the mutation afterwards when the service issued fewer statements, and waits for it. `rows` records
 * how many rows each select statement returned, in order.
 */
function interleaved(at: number, mutation: () => Promise<unknown> = async () => undefined) {
  let go!: () => void, statements = 0;
  const rows: number[] = [];
  // Chained here, outside the service's scope, so the mutation opens a transaction of its own.
  const done = new Promise<void>(resolve => { go = resolve; }).then(mutation);
  type Query = PromiseLike<unknown> & Record<string, unknown>;
  type Select = (...args: unknown[]) => { from: (...from: unknown[]) => Query };
  const pause = (query: Query) => {
    const then = query.then.bind(query);
    query.then = ((ok, fail) => then(async result => {
      rows.push((result as unknown[]).length);
      if (++statements === at) { go(); await done; }
      return result;
    }).then(ok, fail)) as Query['then'];
    return query;
  };
  const paused = (select: Select): Select => (...args) => {
    const builder = select(...args), from = builder.from.bind(builder);
    builder.from = (...table) => pause(from(...table));
    return builder;
  };
  const scope: typeof db.forGym = (gymId, fn) => db.forGym(gymId, tx => fn(new Proxy(tx, { get(target, key) {
    const value = Reflect.get(target, key) as unknown;
    if (typeof value !== 'function') return value;
    if (key === 'select') return paused(value.bind(target) as Select);
    // A statement that starts with common table expressions: tx.with(...).select(...).from(...).
    if (key === 'with') return (...args: unknown[]) => {
      const builder = (value as (...with_: unknown[]) => { select: Select }).apply(target, args);
      builder.select = paused(builder.select.bind(builder));
      return builder;
    };
    return value.bind(target) as unknown;
  } })));
  return { scope, rows, finish: async () => { go(); await done; } };
}

describe('booking transactions', () => {
  it('serializes two members racing for the last spot: exactly one booked and one waitlisted', async () => {
    const f = await fixture();
    const result = await Promise.all([f.book(), f.book(f.other.id)]);
    expect(result.map(row => row.status).sort()).toEqual(['booked', 'waitlisted']);
    expect(result.find(row => row.status === 'waitlisted')).toMatchObject({ waitlistPosition: 1, queueRank: 1 });
    expect(await db.forGym(f.gymId, tx => tx.$count(classBookings))).toBe(2);
    expect(await db.forGym(f.gymId, tx => tx.$count(auditEvents))).toBe(2);
  });
  it('replaying and racing the same booking returns one place and one audit', async () => {
    const f = await fixture();
    const rows = await Promise.all([f.book(), f.book(), f.book()]);
    expect(new Set(rows.map(row => row.id)).size).toBe(1);
    expect(await db.forGym(f.gymId, tx => tx.$count(auditEvents))).toBe(1);
  });
  it('rejects a full class when waitlisting is not allowed', async () => {
    const f = await fixture(); await f.book();
    await expect(f.book(f.other.id, false)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['full'] } });
    expect((await f.service.list(f.gymId, page)).data).toHaveLength(1);
  });
  it('keeps allocation gaps, ranks the live queue, and never lets a newcomer jump the waitlist', async () => {
    const f = await fixture(); const first = await f.book(), one = await f.book(f.other.id);
    const m2 = await factory('members', f.gymId), m3 = await factory('members', f.gymId), m4 = await factory('members', f.gymId);
    const two = await f.book(m2.id), three = await f.book(m3.id);
    await f.service.cancel(f.actor, two.id); await f.service.cancel(f.actor, first.id);
    const four = await f.book(m4.id);
    expect(four).toMatchObject({ status: 'waitlisted', waitlistPosition: 4, queueRank: 2 });
    await f.service.promote(f.gymId, f.session.id);
    const rows = (await f.service.list(f.gymId, page)).data;
    expect(rows.find(row => row.id === one.id)).toMatchObject({ status: 'booked', waitlistPosition: null });
    expect(rows.find(row => row.id === three.id)).toMatchObject({ waitlistPosition: 3, queueRank: 1 });
    expect(rows.find(row => row.id === four.id)).toMatchObject({ waitlistPosition: 4, queueRank: 2 });
  });
  it('promotion is idempotent under concurrent and repeated calls', async () => {
    const f = await fixture(), booked = await f.book(), waiting = await f.book(f.other.id);
    await f.service.cancel(f.actor, booked.id);
    const promoted = await Promise.all([f.service.promote(f.gymId, f.session.id), f.service.promote(f.gymId, f.session.id)]);
    expect(promoted.flat().map(row => row.id)).toEqual([waiting.id]);
    expect(await f.service.promote(f.gymId, f.session.id)).toEqual([]);
    expect(await db.forGym(f.gymId, tx => tx.$count(auditEvents, eq(auditEvents.action, 'booking.promoted')))).toBe(1);
  });
  it('uses the current cancellation cutoff; the boundary is allowed and a millisecond later is rejected', async () => {
    const f = await fixture(2), first = await f.book(), second = await f.book(f.other.id);
    f.clock.set('2026-10-30T17:00:00Z');
    await f.service.cancel(f.actor, first.id);
    f.clock.advance(1);
    await expect(f.service.cancel(f.actor, second.id)).rejects.toMatchObject({ code: 'conflict' });
    // A lost success response remains retryable after the cutoff, with no additional audit.
    expect((await f.service.cancel(f.actor, first.id)).status).toBe('cancelled');
    expect(await db.forGym(f.gymId, tx => tx.$count(auditEvents, eq(auditEvents.action, 'booking.cancelled')))).toBe(1);
  });
  it('rejects late waitlist cancellation too and reloads changed gym rules', async () => {
    const f = await fixture(), booked = await f.book(), waiting = await f.book(f.other.id);
    const settings = createSettingsService(f.options);
    await settings.update(f.actor, 'booking', { revision: (await settings.get(f.gymId)).revision, cancellationCutoffMinutes: 180 });
    f.clock.set('2026-10-30T16:00:00Z');
    for (const row of [booked, waiting]) await expect(f.service.cancel(f.actor, row.id)).rejects.toMatchObject({ code: 'conflict' });
  });
  it('enforces the gym-local booking window, cancelled/started classes and no-reservation classes', async () => {
    const f = await fixture();
    f.clock.set('2026-10-23T06:59:59.999Z');
    await expect(f.book()).rejects.toMatchObject({ code: 'conflict' });
    f.clock.advance(1); expect((await f.book()).status).toBe('booked');
    f.clock.set(f.session.startsAt); await expect(f.book(f.other.id)).rejects.toMatchObject({ code: 'conflict' });
    const noBooking = await fixture(null); await expect(noBooking.book()).rejects.toMatchObject({ code: 'conflict' });
    const cancelled = await fixture();
    await db.forGym(cancelled.gymId, tx => tx.update(classSessions).set({ status: 'cancelled' }).where(eq(classSessions.id, cancelled.session.id)));
    await expect(cancelled.book()).rejects.toMatchObject({ code: 'conflict' });
  });
  it('rolls back a booking when the audit cannot be written', async () => {
    const f = await fixture();
    await expect(f.service.book({ gymId: f.gymId, actor: { kind: 'user', userId: uuidv7() } }, { memberId: f.member.id, sessionId: f.session.id, allowWaitlist: true })).rejects.toThrow();
    expect((await f.service.list(f.gymId, page)).data).toEqual([]);
  });
  it('rejects cross-gym resources for book, cancel, list filters, roster and promotion', async () => {
    const f = await fixture(), other = await fixture(), foreign = await other.book();
    for (const work of [
      () => f.book(other.member.id),
      () => f.service.book(f.actor, { memberId: f.member.id, sessionId: other.session.id, allowWaitlist: true }),
      () => f.service.cancel(f.actor, foreign.id),
      () => f.service.list(f.gymId, { ...page, memberId: other.member.id }),
      () => f.service.list(f.gymId, { ...page, sessionId: other.session.id }),
      () => f.service.roster(f.gymId, other.session.id, page),
      () => f.service.promote(f.gymId, other.session.id),
    ]) await expect(work()).rejects.toMatchObject({ code: 'not_found' });
  });
  it('reports booked vs checked-in members and walk-ins once, with pagination', async () => {
    const f = await fixture(), booked = await f.book();
    await factory('attendances', f.gymId, { memberId: f.member.id, sessionId: f.session.id });
    await factory('attendances', f.gymId, { memberId: f.other.id, sessionId: f.session.id });
    const roster = await f.service.roster(f.gymId, f.session.id, page);
    expect(roster.data).toHaveLength(2);
    expect(roster.data.find(row => row.booking?.id === booked.id)?.displayName).toBe(`${f.member.firstName} ${f.member.lastName}`);
    expect(roster.data.find(row => row.booking === null)?.displayName).toBe(`${f.other.firstName} ${f.other.lastName}`);
    expect(roster.data.find(row => row.booking?.id === booked.id)?.attendance?.memberId).toBe(f.member.id);
    expect(roster.data.find(row => row.booking === null)?.attendance?.memberId).toBe(f.other.id);
    expect(await f.service.roster(f.gymId, f.session.id, { limit: 1, offset: 1 })).toMatchObject({ pagination: { total: 2 } });
  });
  it('lists only eligible members on request: booked, then the waitlist in queue order, then walk-ins, across pages', async () => {
    const f = await fixture(3), foreign = await fixture(3);
    const [erased, cancelled, firstWait, secondWait, walkIn, erasedWalkIn] = await Promise.all([1, 2, 3, 4, 5, 6].map(() => factory('members', f.gymId)));
    await f.book(); await f.book(erased!.id); await f.book(cancelled!.id);
    const first = await f.book(firstWait!.id), second = await f.book(secondWait!.id);
    expect([first.status, second.status]).toEqual(['waitlisted', 'waitlisted']);
    await factory('attendances', f.gymId, { memberId: walkIn!.id, sessionId: f.session.id });
    await factory('attendances', f.gymId, { memberId: erasedWalkIn!.id, sessionId: f.session.id });
    // Rows written before the member was erased or Cancelled stay in the session; the eligible roster leaves out those
    // without a check-in and keeps the checked-in ones, so their visit can still be undone.
    await db.forGym(f.gymId, tx => tx.update(memberRows).set({ anonymizedAt: f.clock.now() }).where(inArray(memberRows.id, [erased!.id, erasedWalkIn!.id])));
    await db.forGym(f.gymId, tx => tx.update(memberRows).set({ status: 'cancelled' }).where(eq(memberRows.id, cancelled!.id)));
    await foreign.book(); await factory('attendances', foreign.gymId, { memberId: foreign.other.id, sessionId: foreign.session.id });
    const eligible = { ...page, checkInEligible: true }, walkIns = [walkIn!.id, erasedWalkIn!.id].sort();
    const roster = await f.service.roster(f.gymId, f.session.id, eligible);
    const order = [f.member.id, firstWait!.id, secondWait!.id, ...walkIns];
    expect(roster.data.map(row => row.booking?.memberId ?? row.attendance?.memberId)).toEqual(order);
    expect(roster.data.map(row => row.booking?.queueRank ?? null)).toEqual([null, 1, 2, null, null]);
    expect(roster.pagination).toEqual({ ...page, total: 5 });
    expect(roster.counts).toEqual({ booked: 1, waitlisted: 2, checkedIn: 2 });
    // Every page keeps the same order, total and whole-session counts.
    for (const [offset, memberId] of order.entries()) {
      const single = await f.service.roster(f.gymId, f.session.id, { limit: 1, offset, checkInEligible: true });
      expect(single.data.map(row => row.booking?.memberId ?? row.attendance?.memberId)).toEqual([memberId]);
      expect(single.pagination.total).toBe(5); expect(single.counts).toEqual(roster.counts);
    }
    expect((await f.service.roster(f.gymId, f.session.id, { limit: 1, offset: 5, checkInEligible: true })).data).toEqual([]);
    // Omitted or false keeps every member, ordered by ID, with the unfiltered counts.
    for (const query of [page, { ...page, checkInEligible: false }]) {
      const all = await f.service.roster(f.gymId, f.session.id, query);
      expect(all.data.map(row => row.booking?.memberId ?? row.attendance?.memberId))
        .toEqual([f.member.id, erased!.id, cancelled!.id, firstWait!.id, secondWait!.id, walkIn!.id, erasedWalkIn!.id].sort());
      expect(all.counts).toEqual({ booked: 3, waitlisted: 2, checkedIn: roster.counts.checkedIn });
    }
    // Cancelling the first waitlist booking moves the other to first place; a check-in leaves the booking waitlisted.
    await f.service.cancel(f.actor, first.id);
    const attendance = await createAttendanceService(f.options).record(f.actor, { memberId: secondWait!.id, sessionId: f.session.id, programId: null });
    const after = await f.service.roster(f.gymId, f.session.id, eligible);
    expect(after.data.map(row => row.booking?.memberId ?? row.attendance?.memberId)).toEqual([f.member.id, secondWait!.id, ...walkIns]);
    expect(after.data[1]).toMatchObject({ booking: { id: second.id, status: 'waitlisted', queueRank: 1, waitlistPosition: second.waitlistPosition },
      attendance: { id: attendance.id, memberId: secondWait!.id } });
    expect(after.counts).toEqual({ booked: 1, waitlisted: 1, checkedIn: 3 });
    // The route's parsed query parses again in the service, and another gym's session is not found.
    expect((await f.service.roster(f.gymId, f.session.id, bookingRosterQuerySchema.parse({ checkInEligible: 'true' }))).pagination.total).toBe(4);
    await expect(f.service.roster(f.gymId, foreign.session.id, eligible)).rejects.toMatchObject({ code: 'not_found' });
  });
  it('keeps members checked in before they were Cancelled or erased on the eligible roster, with the unflagged check-in count', async () => {
    const f = await fixture(3), notCheckedIn = await factory('members', f.gymId);
    const cancelledBooking = await f.book(), erasedBooking = await f.book(f.other.id); await f.book(notCheckedIn.id);
    const cancelledVisit = await factory('attendances', f.gymId, { memberId: f.member.id, sessionId: f.session.id });
    const erasedVisit = await factory('attendances', f.gymId, { memberId: f.other.id, sessionId: f.session.id });
    await db.forGym(f.gymId, tx => tx.update(memberRows).set({ status: 'cancelled' }).where(inArray(memberRows.id, [f.member.id, notCheckedIn.id])));
    await db.forGym(f.gymId, tx => tx.update(memberRows).set({ anonymizedAt: f.clock.now() }).where(eq(memberRows.id, f.other.id)));
    const order = [f.member.id, f.other.id].sort();
    const roster = await f.service.roster(f.gymId, f.session.id, { ...page, checkInEligible: true });
    expect(roster.data.map(row => row.booking?.memberId ?? row.attendance?.memberId)).toEqual(order);
    expect(roster.data.find(row => row.attendance?.memberId === f.member.id))
      .toMatchObject({ booking: { id: cancelledBooking.id }, attendance: { id: cancelledVisit.id } });
    expect(roster.data.find(row => row.attendance?.memberId === f.other.id))
      .toMatchObject({ booking: { id: erasedBooking.id }, attendance: { id: erasedVisit.id } });
    expect(roster.pagination.total).toBe(2);
    expect(roster.counts).toEqual({ booked: 2, waitlisted: 0, checkedIn: 2 });
    const unflagged = await f.service.roster(f.gymId, f.session.id, page);
    expect(unflagged.pagination.total).toBe(3);
    expect(unflagged.counts.checkedIn).toBe(roster.counts.checkedIn);
    for (const [offset, memberId] of order.entries()) {
      const single = await f.service.roster(f.gymId, f.session.id, { limit: 1, offset, checkInEligible: true });
      expect(single.data.map(row => row.booking?.memberId ?? row.attendance?.memberId)).toEqual([memberId]);
      expect(single.data[0]?.attendance).not.toBeNull();
      expect(single.pagination.total).toBe(2); expect(single.counts).toEqual(roster.counts);
    }
    expect((await f.service.roster(f.gymId, f.session.id, { limit: 1, offset: 2, checkInEligible: true })).data).toEqual([]);
  });
  it('describes one moment in the roster while a check-in or a promotion commits between its statements', async () => {
    const mutations = {
      checkIn: (f: Awaited<ReturnType<typeof fixture>>) => createAttendanceService(f.options).record(f.actor, { memberId: f.member.id, sessionId: f.session.id, programId: null }),
      promote: async (f: Awaited<ReturnType<typeof fixture>>) => {
        await db.forGym(f.gymId, tx => tx.update(classSessions).set({ capacity: 2 }).where(eq(classSessions.id, f.session.id)));
        await promoteWaitlist(f.gymId, f.session.id, f.options);
      },
    };
    for (const [name, mutate] of Object.entries(mutations)) for (const query of [{ ...page, checkInEligible: true }, { limit: 1, offset: 1, checkInEligible: true }, page]) {
      for (const at of [1, 2, 3, 4, 5, 6]) {
        const f = await fixture(1);
        await f.book(); expect((await f.book(f.other.id)).status).toBe('waitlisted');
        const before = await f.service.roster(f.gymId, f.session.id, query);
        const run = interleaved(at, () => mutate(f));
        const during = await createBookingService({ ...f.options, scope: run.scope }).roster(f.gymId, f.session.id, query);
        await run.finish();
        const after = await f.service.roster(f.gymId, f.session.id, query);
        expect(after, `${name} changes the roster`).not.toEqual(before);
        expect([before, after], `${name} after statement ${at} of ${JSON.stringify(query)}`).toContainEqual(during);
      }
    }
  });
  it('reads full records for the requested roster page only, with whole-session totals, counts and places in line', async () => {
    const f = await fixture(2), empty = await fixture(2);
    const [erased, firstWait, secondWait, walkIn] = await Promise.all([1, 2, 3, 4].map(() => factory('members', f.gymId)));
    await f.book(); await f.book(erased!.id);
    expect([(await f.book(firstWait!.id)).status, (await f.book(secondWait!.id)).status]).toEqual(['waitlisted', 'waitlisted']);
    await factory('attendances', f.gymId, { memberId: walkIn!.id, sessionId: f.session.id });
    await db.forGym(f.gymId, tx => tx.update(memberRows).set({ anonymizedAt: f.clock.now() }).where(eq(memberRows.id, erased!.id)));
    const modes = [
      { query: { checkInEligible: true }, order: [f.member.id, firstWait!.id, secondWait!.id, walkIn!.id], counts: { booked: 1, waitlisted: 2, checkedIn: 1 } },
      { query: {}, order: [f.member.id, erased!.id, firstWait!.id, secondWait!.id, walkIn!.id].sort(), counts: { booked: 2, waitlisted: 2, checkedIn: 1 } },
      { query: { checkInEligible: false }, order: [f.member.id, erased!.id, firstWait!.id, secondWait!.id, walkIn!.id].sort(), counts: { booked: 2, waitlisted: 2, checkedIn: 1 } },
    ];
    const rank = new Map([[firstWait!.id, 1], [secondWait!.id, 2]]);
    const read = async (gymId: string, sessionId: string, query: Parameters<typeof f.service.roster>[2]) => {
      const run = interleaved(Infinity);
      const roster = await createBookingService({ ...f.options, scope: run.scope }).roster(gymId, sessionId, query);
      // The session check, gym timezone, then the roster statement.
      expect(run.rows).toHaveLength(3);
      return { roster, transferred: run.rows[2] };
    };
    for (const { query, order, counts } of modes) {
      const whole = await read(f.gymId, f.session.id, { ...page, ...query });
      expect(whole.roster.data.map(row => row.booking?.memberId ?? row.attendance?.memberId)).toEqual(order);
      expect(whole.transferred).toBe(order.length);
      for (const [offset, memberId] of order.entries()) {
        const single = await read(f.gymId, f.session.id, { limit: 1, offset, ...query });
        expect(single.roster.data.map(row => row.booking?.memberId ?? row.attendance?.memberId)).toEqual([memberId]);
        expect(single.roster.data[0]!.booking?.queueRank ?? null).toBe(rank.get(memberId) ?? null);
        expect(single.roster.pagination).toEqual({ limit: 1, offset, total: order.length });
        expect(single.roster.counts).toEqual(counts);
        // One participant's booking and attendance records, beside the session's totals.
        expect(single.transferred).toBe(1);
      }
      // Past the last page: no rows, the same total and counts, and only the totals row read.
      for (const offset of [order.length, order.length + 10]) {
        const beyond = await read(f.gymId, f.session.id, { limit: 1, offset, ...query });
        expect(beyond.roster).toEqual({ data: [], pagination: { limit: 1, offset, total: order.length }, counts });
        expect(beyond.transferred).toBe(1);
      }
      // A session nobody booked or attended.
      expect((await read(empty.gymId, empty.session.id, { ...page, ...query })).roster)
        .toEqual({ data: [], pagination: { ...page, total: 0 }, counts: { booked: 0, waitlisted: 0, checkedIn: 0 } });
    }
  });
  it('counts the whole session in the roster: booked, waitlisted and checked in, without cancelled or another gym', async () => {
    const f = await fixture(2), foreign = await fixture(2);
    const members = await Promise.all([1, 2, 3, 4].map(() => factory('members', f.gymId)));
    const first = await f.book(), second = await f.book(f.other.id);
    await f.book(members[0]!.id); await f.book(members[1]!.id); const gone = await f.book(members[2]!.id);
    await f.service.cancel(f.actor, gone.id);
    await foreign.book(); await foreign.book(foreign.other.id); await foreign.book(await factory('members', foreign.gymId).then(row => row.id));
    for (const member of [first.memberId, members[3]!.id]) await factory('attendances', f.gymId, { memberId: member, sessionId: f.session.id });
    await factory('attendances', foreign.gymId, { memberId: foreign.member.id, sessionId: foreign.session.id });
    const expected = { booked: 2, waitlisted: 2, checkedIn: 2 };
    expect((await f.service.roster(f.gymId, f.session.id, page)).counts).toEqual(expected);
    // A short or later page still reports the whole session.
    const small = await f.service.roster(f.gymId, f.session.id, { limit: 1, offset: 3 });
    expect(small.data).toHaveLength(1); expect(small.counts).toEqual(expected);
    await f.service.cancel(f.actor, second.id); await f.service.promote(f.gymId, f.session.id);
    expect((await f.service.roster(f.gymId, f.session.id, page)).counts).toEqual({ booked: 2, waitlisted: 1, checkedIn: 2 });
    expect((await foreign.service.roster(foreign.gymId, foreign.session.id, page)).counts).toEqual({ booked: 2, waitlisted: 1, checkedIn: 1 });
  });
  it('exports promotion for each session freed by erasure and does not book an erased member again', async () => {
    const f = await fixture(), booked = await f.book(), waiting = await f.book(f.other.id);
    const memberService = createMembersService(f.options);
    const erased = await memberService.eraseMember(f.actor, f.member.id, { revision: f.member.revision }, { jobs: new FakeJobs(f.clock), timezone: 'UTC' });
    expect(erased.freedSessionIds).toEqual([f.session.id]);
    const before = (await f.service.list(f.gymId, page)).data;
    expect(before.find(row => row.id === booked.id)?.status).toBe('cancelled');
    // This is the after-commit call the erasure route will make for each freed session.
    expect((await promoteWaitlist(f.gymId, f.session.id, f.options)).map(row => row.id)).toEqual([waiting.id]);
    expect(await promoteWaitlist(f.gymId, f.session.id, f.options)).toEqual([]);
    await expect(f.book()).rejects.toMatchObject({ code: 'conflict' });
  });
  it.each(['patch', 'replace'] as const)('%s capacity edits reject below booked, preserve revision on rejection, and promote on an increase', async kind => {
    const f = await fixture(2), schedule = createScheduleService(f.options);
    await f.book(); await f.book(f.other.id);
    const third = await factory('members', f.gymId), waiting = await f.book(third.id);
    const program = await factory('programs', f.gymId);
    const change = async (capacity: number | null, revision: number) => kind === 'patch'
      ? schedule.changeSession(f.actor, f.session.id, 'capacity', { capacity, revision })
      : schedule.updateSession(f.actor, f.session.id, { name: f.session.name, startsAt: f.session.startsAt.toISOString(), endsAt: f.session.endsAt.toISOString(),
        capacity, revision, coachId: null, notes: null, programIds: [program.id], tagIds: [] });
    await expect(change(1, 1)).rejects.toMatchObject({ code: 'conflict' });
    expect(await schedule.getSession(f.gymId, f.session.id)).toMatchObject({ capacity: 2, revision: 1 });
    expect((await change(3, 1)).capacity).toBe(3);
    expect((await f.service.list(f.gymId, page)).data.find(row => row.id === waiting.id)?.status).toBe('booked');
    await expect(change(4, 1)).rejects.toMatchObject({ name: 'RevisionConflictError' });
    const fourth = await factory('members', f.gymId); await f.book(fourth.id);
    await change(null, 2);
    expect((await f.service.list(f.gymId, { ...page, status: 'waitlisted' })).data).toEqual([]);
  });
  it('a capacity edit racing bookings never overbooks the updated capacity', async () => {
    const f = await fixture(2), schedule = createScheduleService(f.options);
    const results = await Promise.allSettled([f.book(), f.book(f.other.id), schedule.changeSession(f.actor, f.session.id, 'capacity', { capacity: 1, revision: 1 })]);
    expect(results.filter(row => row.status === 'fulfilled').length).toBeGreaterThanOrEqual(2);
    const session = await schedule.getSession(f.gymId, f.session.id);
    const count = await db.forGym(f.gymId, tx => tx.$count(classBookings, and(eq(classBookings.sessionId, session.id), eq(classBookings.status, 'booked'))));
    expect(count).toBeLessThanOrEqual(session.capacity!);
  });
  it('promotes at the exact cancellation cutoff, under the session lock, and freezes the waitlist a millisecond later', async () => {
    const f = await fixture(), first = await f.book(), waiting = await f.book(f.other.id);
    const third = await factory('members', f.gymId), last = await f.book(third.id);
    // Cutoff is 60 minutes before the 18:00 start; cancelling at exactly 17:00 is allowed, so promotion is too.
    f.clock.set('2026-10-30T17:00:00Z');
    await f.service.cancel(f.actor, first.id);
    const racing = await Promise.all([f.service.promote(f.gymId, f.session.id), f.service.promote(f.gymId, f.session.id)]);
    expect(racing.flat().map(row => row.id)).toEqual([waiting.id]);
    // The promoted member can still cancel at the same instant; the freed place is not refilled after the cutoff.
    await f.service.cancel(f.actor, waiting.id);
    f.clock.advance(1);
    expect(await f.service.promote(f.gymId, f.session.id)).toEqual([]);
    expect((await f.service.list(f.gymId, page)).data.find(row => row.id === last.id)).toMatchObject({ status: 'waitlisted' });
    expect(await db.forGym(f.gymId, tx => tx.$count(auditEvents, eq(auditEvents.action, 'booking.promoted')))).toBe(1);
  });
  it.each(['increase', 'remove'] as const)('a capacity %s after the cutoff saves the capacity and keeps the waitlist frozen', async change => {
    const f = await fixture(), schedule = createScheduleService(f.options);
    await f.book(); const waiting = await f.book(f.other.id);
    f.clock.set('2026-10-30T17:00:00.001Z');
    expect((await schedule.changeSession(f.actor, f.session.id, 'capacity', { capacity: change === 'increase' ? 3 : null, revision: 1 })).revision).toBe(2);
    expect((await f.service.list(f.gymId, page)).data.find(row => row.id === waiting.id)).toMatchObject({ status: 'waitlisted' });
  });
  it('reads the current cutoff under the lock, so raising it freezes promotion immediately', async () => {
    const f = await fixture(), first = await f.book(), waiting = await f.book(f.other.id);
    await f.service.cancel(f.actor, first.id);
    const settings = createSettingsService(f.options);
    await settings.update(f.actor, 'booking', { revision: (await settings.get(f.gymId)).revision, cancellationCutoffMinutes: 27 * 60 });
    expect(await f.service.promote(f.gymId, f.session.id)).toEqual([]);
    await settings.update(f.actor, 'booking', { revision: (await settings.get(f.gymId)).revision, cancellationCutoffMinutes: 0 });
    expect((await f.service.promote(f.gymId, f.session.id)).map(row => row.id)).toEqual([waiting.id]);
  });
  it('erasure after the cutoff frees the place without promoting the waitlist', async () => {
    const f = await fixture(); await f.book(); const waiting = await f.book(f.other.id);
    f.clock.set('2026-10-30T17:30:00Z');
    const erased = await createMembersService(f.options).eraseMember(f.actor, f.member.id, { revision: f.member.revision }, { jobs: new FakeJobs(f.clock), timezone: 'UTC' });
    expect(erased.freedSessionIds).toEqual([f.session.id]);
    expect(await promoteWaitlist(f.gymId, f.session.id, f.options)).toEqual([]);
    expect((await f.service.list(f.gymId, page)).data.find(row => row.id === waiting.id)).toMatchObject({ status: 'waitlisted' });
  });
  it('does not promote into a cancelled or started session', async () => {
    const f = await fixture(), first = await f.book(); await f.book(f.other.id); await f.service.cancel(f.actor, first.id);
    f.clock.set(f.session.startsAt); expect(await f.service.promote(f.gymId, f.session.id)).toEqual([]);
    f.clock.set('2026-10-29T16:00:00Z');
    await db.forGym(f.gymId, tx => tx.update(classSessions).set({ status: 'cancelled' }).where(eq(classSessions.id, f.session.id)));
    expect(await f.service.promote(f.gymId, f.session.id)).toEqual([]);
  });
  it.each(['cancel', 'capacity', 'erasure'] as const)('offers a place freed by %s after the cutoff to staff without moving the frozen queue', async cause => {
    const f = await fixture(), booked = await f.book(), waiting = await f.book(f.other.id);
    if (cause === 'cancel') {
      f.clock.set('2026-10-30T17:00:00Z');
      await f.service.cancel(f.actor, booked.id);
    }
    f.clock.set('2026-10-30T17:00:00.001Z');
    if (cause === 'capacity') await createScheduleService(f.options).changeSession(f.actor, f.session.id, 'capacity', { capacity: 2, revision: 1 });
    if (cause === 'erasure') await createMembersService(f.options).eraseMember(f.actor, f.member.id, { revision: f.member.revision }, { jobs: new FakeJobs(f.clock), timezone: 'UTC' });
    expect((await f.service.openPlaces(f.gymId, [f.session.id])).get(f.session.id)).toBe(1);
    const newcomer = await factory('members', f.gymId);
    expect(await f.book(newcomer.id, false)).toMatchObject({ status: 'booked' });
    expect((await f.service.openPlaces(f.gymId, [f.session.id])).get(f.session.id)).toBe(0);
    expect((await f.service.list(f.gymId, page)).data.find(row => row.id === waiting.id)).toMatchObject({ status: 'waitlisted' });
    const late = await factory('members', f.gymId);
    await expect(f.book(late.id)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['waitlistClosed'] } });
  });
  it('reserves only promotable places in counts and reconciles the queue before a direct booking', async () => {
    const f = await fixture(), booked = await f.book(), waiting = await f.book(f.other.id);
    await f.service.cancel(f.actor, booked.id);
    // Simulate an available capacity change before the recovery job gets its lock.
    await db.forGym(f.gymId, async tx => {
      await tx.select().from(classSessions).where(eq(classSessions.id, f.session.id)).for('update');
      await tx.update(classSessions).set({ capacity: 2 }).where(eq(classSessions.id, f.session.id));
    });
    expect((await f.service.openPlaces(f.gymId, [f.session.id])).get(f.session.id)).toBe(1);
    const newcomer = await factory('members', f.gymId);
    expect(await f.book(newcomer.id, false)).toMatchObject({ status: 'booked' });
    expect((await f.service.list(f.gymId, page)).data.find(row => row.id === waiting.id)).toMatchObject({ status: 'booked' });
    expect((await f.service.openPlaces(f.gymId, [f.session.id])).get(f.session.id)).toBe(0);
  });
  it('cancels active bookings with the session and refuses every repeated cancel without more audits', async () => {
    const f = await fixture(), booked = await f.book(), waiting = await f.book(f.other.id);
    const other = await fixture(); await other.book();
    const schedule = createScheduleService(f.options);
    expect(await schedule.changeSession(f.actor, f.session.id, 'cancel', { revision: 1 })).toMatchObject({ revision: 2, status: 'cancelled' });
    const rows = (await f.service.list(f.gymId, page)).data;
    for (const id of [booked.id, waiting.id]) expect(rows.find(row => row.id === id)).toMatchObject({ status: 'cancelled', waitlistPosition: null, cancelledAt: f.clock.now().toISOString() });
    expect((await f.service.list(f.gymId, { ...page, status: 'booked' })).data).toEqual([]);
    expect((await f.service.list(f.gymId, { ...page, status: 'waitlisted' })).data).toEqual([]);
    expect(await db.forGym(f.gymId, tx => tx.$count(auditEvents, eq(auditEvents.action, 'booking.cancelled')))).toBe(2);
    for (const notify of [false, true]) await expect(schedule.changeSession(f.actor, f.session.id, 'cancel', { revision: 2, notify }))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['already_cancelled'] } });
    expect(await schedule.getSession(f.gymId, f.session.id)).toMatchObject({ revision: 2 });
    expect(await db.forGym(f.gymId, tx => tx.$count(auditEvents, eq(auditEvents.action, 'schedule.session.cancel')))).toBe(1);
    expect((await other.service.list(other.gymId, page)).data[0]).toMatchObject({ status: 'booked' });
  });
});

describe('waitlist promotion and the portal status rule', () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  let invoiceNumber = 700;
  /** A payer login on the member's own household, booking through the portal. */
  async function portalBook(f: Fixture, memberId: string, sessionId = f.session.id) {
    const [member] = await db.forGym(f.gymId, tx => tx.select().from(memberRows).where(eq(memberRows.id, memberId)));
    // A member has at most one login: reuse it for their later bookings.
    const [login] = await db.forGym(f.gymId, tx => tx.select().from(householdUsers).where(eq(householdUsers.memberId, memberId)));
    const userId = login?.userId ?? (await factory('authUser', f.gymId)).id;
    if (!login) await factory('householdUsers', f.gymId, { householdId: member!.householdId, userId, memberId, scope: 'payer' });
    const portal = { gymId: f.gymId, householdId: member!.householdId, userId };
    return (await f.service.book({ gymId: f.gymId, actor: { kind: 'user', userId }, portal },
      { sessionId, memberId, allowWaitlist: true })).booking;
  }
  /** A prospect holding a pack sold on a paid invoice, with its usable credits. */
  async function packProspect(f: Fixture) {
    const prospect = await factory('members', f.gymId, { status: 'prospect' }), pack = await factory('classPacks', f.gymId);
    const invoice = await factory('invoices', f.gymId, { householdId: prospect.householdId, status: 'paid', number: ++invoiceNumber });
    const sale = await factory('classPackSales', f.gymId, { invoiceId: invoice.id, householdId: prospect.householdId, memberId: prospect.id, packId: pack.id });
    await factory('classCreditEntries', f.gymId, { memberId: prospect.id, kind: 'grant', credits: 10, saleId: sale.id, adjustmentId: null, reason: null });
    return { prospect, invoice };
  }
  const setStatus = (f: Fixture, memberId: string, status: string) =>
    db.forGym(f.gymId, tx => tx.update(memberRows).set({ status }).where(eq(memberRows.id, memberId)));
  const rowOf = async (f: Fixture, id: string) =>
    (await db.forGym(f.gymId, tx => tx.select().from(classBookings).where(eq(classBookings.id, id))))[0]!;

  it('skips a portal entry whose pack was refunded in full, keeps its place and promotes the next member', async () => {
    const f = await fixture(), booked = await f.book(), { prospect, invoice } = await packProspect(f);
    const waiting = await portalBook(f, prospect.id);
    const next = await portalBook(f, (await factory('members', f.gymId, { status: 'active' })).id);
    expect([waiting.status, next.status]).toEqual(['waitlisted', 'waitlisted']);
    const position = (await rowOf(f, waiting.id)).waitlistPosition;
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'refunded' }).where(eq(invoices.id, invoice.id)));
    await f.service.cancel(f.actor, booked.id);
    expect((await promoteWaitlist(f.gymId, f.session.id, f.options)).map(row => row.id)).toEqual([next.id]);
    expect(await rowOf(f, waiting.id)).toMatchObject({ status: 'waitlisted', waitlistPosition: position });
    expect(await rowOf(f, next.id)).toMatchObject({ status: 'booked' });
  });

  it('skips portal entries of members since frozen or cancelled, and counts them as holding no place', async () => {
    const f = await fixture(), booked = await f.book(), entries: string[] = [];
    for (const status of ['frozen', 'cancelled']) {
      const member = await factory('members', f.gymId, { status: 'active' });
      entries.push((await portalBook(f, member.id)).id);
      await setStatus(f, member.id, status);
    }
    await f.service.cancel(f.actor, booked.id);
    expect((await f.service.openPlaces(f.gymId, [f.session.id])).get(f.session.id)).toBe(1);
    expect(await promoteWaitlist(f.gymId, f.session.id, f.options)).toEqual([]);
    for (const id of entries) expect(await rowOf(f, id)).toMatchObject({ status: 'waitlisted' });
    expect((await f.service.openPlaces(f.gymId, [f.session.id])).get(f.session.id)).toBe(1);
  });

  it('promotes a frozen member whose entry staff made', async () => {
    const f = await fixture(), booked = await f.book(), member = await factory('members', f.gymId, { status: 'frozen' });
    const waiting = await f.book(member.id);
    expect(waiting).toMatchObject({ status: 'waitlisted', bookedByKind: 'staff' });
    await f.service.cancel(f.actor, booked.id);
    expect((await f.service.openPlaces(f.gymId, [f.session.id])).get(f.session.id)).toBe(0);
    expect((await promoteWaitlist(f.gymId, f.session.id, f.options)).map(row => row.id)).toEqual([waiting.id]);
  });

  describe('when a member can book again', () => {
    /** A frozen membership for a member whose portal entries promotion now skips. */
    async function frozenMember(f: Fixture, email?: string) {
      const member = await factory('members', f.gymId, { status: 'active', ...(email ? { email } : {}) }), plan = await factory('plans', f.gymId);
      const membership = await factory('memberships', f.gymId, { householdId: member.householdId, memberId: member.id, planId: plan.id,
        status: 'frozen', startsOn: '2026-10-01', nextDueOn: '2026-11-01', frozenAt: new Date('2026-10-20T16:00:00Z') });
      return { member, membership };
    }
    const memberships = (f: Fixture) => createMembershipService({ ...f.options, settings: createGymSettingsAccessor({ scope: db.forGym }) });
    const resume = (f: Fixture, membership: { id: string; revision: number }) =>
      memberships(f).activate({ gymId: f.gymId, actor: { kind: 'system' } }, { membershipId: membership.id, revision: membership.revision });
    function delivery(f: Fixture) {
      const email = new FakeEmail(), jobs = new FakeJobs(f.clock);
      const service = createBookingDelivery({ ...f.options, jobs, mailer: async () => email });
      createServerRegistry({ jobs: createBookingJobs(() => service) }).registerJobs(jobs, new Set());
      const drain = async () => { for (let n = 0; n < 20; n++) if (!await jobs.runNext()) return; throw new Error('Unexpected job loop'); };
      return { email, sweep: async () => { await service.sweep(f.gymId); await drain(); } };
    }
    const promotions = (f: Fixture, bookingId: string) => db.forGym(f.gymId, tx => tx.$count(auditEvents,
      and(eq(auditEvents.targetId, bookingId), eq(auditEvents.action, 'booking.promoted'))));

    it('promotes a frozen member\'s skipped entry when the membership resumes, and sends its notice once', async () => {
      const f = await fixture(), booked = await f.book(), { member, membership } = await frozenMember(f, 'resumed@example.invalid');
      const waiting = await portalBook(f, member.id);
      await setStatus(f, member.id, 'frozen');
      await f.service.cancel(f.actor, booked.id);
      expect(await promoteWaitlist(f.gymId, f.session.id, f.options)).toEqual([]);
      expect(await rowOf(f, waiting.id)).toMatchObject({ status: 'waitlisted' });
      await resume(f, membership);
      expect(await rowOf(f, waiting.id)).toMatchObject({ status: 'booked', waitlistPosition: null });
      expect(await promotions(f, waiting.id)).toBe(1);
      const notices = delivery(f);
      await notices.sweep(); await notices.sweep();
      expect(notices.email.messages.map(message => message.to)).toEqual(['resumed@example.invalid']);
    });

    it('promotes a prospect without credits when a pack sale grants credits', async () => {
      const f = await fixture(), booked = await f.book(), { prospect, invoice } = await packProspect(f);
      const waiting = await portalBook(f, prospect.id);
      await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'refunded' }).where(eq(invoices.id, invoice.id)));
      await f.service.cancel(f.actor, booked.id);
      expect(await promoteWaitlist(f.gymId, f.session.id, f.options)).toEqual([]);
      const pack = await factory('classPacks', f.gymId);
      const paid = await factory('invoices', f.gymId, { householdId: prospect.householdId, status: 'paid', paidAt: f.clock.now(), number: ++invoiceNumber });
      await factory('classPackSales', f.gymId, { invoiceId: paid.id, householdId: prospect.householdId, memberId: prospect.id, packId: pack.id });
      await createPackCredits({ ...f.options, settings: createGymSettingsAccessor({ scope: db.forGym }) }).grant(f.gymId, paid.id);
      expect(await rowOf(f, waiting.id)).toMatchObject({ status: 'booked' });
    });

    it('promotes a member\'s entries in every session with a free place, and leaves full ones and other members alone', async () => {
      const f = await fixture(), { member, membership } = await frozenMember(f);
      const sessions = [f.session.id];
      for (const startsAt of ['2026-10-31T18:00:00Z', '2026-11-01T18:00:00Z']) {
        const session = await factory('classSessions', f.gymId, { startsAt: new Date(startsAt), endsAt: new Date(new Date(startsAt).getTime() + 3_600_000), capacity: 1 });
        sessions.push(session.id);
      }
      const holders = [];
      for (const sessionId of sessions) holders.push((await f.service.book(f.actor, { sessionId, memberId: f.other.id, allowWaitlist: true })).booking);
      const entries = [];
      for (const sessionId of sessions) entries.push(await portalBook(f, member.id, sessionId));
      await setStatus(f, member.id, 'frozen');
      // Another skipped member in the first session, behind this one.
      const { member: second } = await frozenMember(f);
      const behind = await portalBook(f, second.id);
      await setStatus(f, second.id, 'frozen');
      // The first two sessions free their place; the third stays full.
      for (const holder of holders.slice(0, 2)) await f.service.cancel(f.actor, holder.id);
      await resume(f, membership);
      expect(await Promise.all(entries.map(async entry => (await rowOf(f, entry.id)).status))).toEqual(['booked', 'booked', 'waitlisted']);
      expect(await rowOf(f, behind.id)).toMatchObject({ status: 'waitlisted' });
    });

    it('promotes a skipped entry when staff set the member active, or add credits to an empty pack holder', async () => {
      const f = await fixture(2), held = [await f.book(), await f.book(f.other.id)];
      const frozen = await factory('members', f.gymId, { status: 'active' }), entry = await portalBook(f, frozen.id);
      await setStatus(f, frozen.id, 'frozen');
      const { prospect, invoice } = await packProspect(f), credited = await portalBook(f, prospect.id);
      await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'refunded' }).where(eq(invoices.id, invoice.id)));
      for (const booking of held) await f.service.cancel(f.actor, booking.id);
      expect(await promoteWaitlist(f.gymId, f.session.id, f.options)).toEqual([]);
      const [row] = await db.forGym(f.gymId, tx => tx.select().from(memberRows).where(eq(memberRows.id, frozen.id)));
      await createMembersService(f.options).updateMember(f.actor, frozen.id, { revision: row!.revision, status: 'active' });
      expect(await rowOf(f, entry.id)).toMatchObject({ status: 'booked' });
      expect(await rowOf(f, credited.id)).toMatchObject({ status: 'waitlisted' });
      await createCreditLedgerService(f.options).adjust(f.actor, { memberId: prospect.id, credits: 2, reason: 'Goodwill', adjustmentId: uuidv7() });
      expect(await rowOf(f, credited.id)).toMatchObject({ status: 'booked' });
    });

    it('looks up the member\'s entries once and promotes nothing for a member resumed without any', async () => {
      const f = await fixture(), booked = await f.book(), { member, membership } = await frozenMember(f);
      // Someone else's skipped entry in a session with a free place is not this resume's business.
      const { member: skipped } = await frozenMember(f), waiting = await portalBook(f, skipped.id);
      await setStatus(f, skipped.id, 'frozen');
      await f.service.cancel(f.actor, booked.id);
      await resume(f, membership);
      expect(await rowOf(f, waiting.id)).toMatchObject({ status: 'waitlisted' });
      let transactions = 0;
      const counted: typeof db.forGym = (gymId, fn) => { transactions++; return db.forGym(gymId, fn); };
      expect(await promoteWaitlistForMember(f.gymId, member.id, { scope: counted, clock: f.clock })).toEqual([]);
      expect(transactions).toBe(1);
    });

    it('logs a failed promotion and never fails the caller', async () => {
      const f = await fixture(), lines: string[] = [];
      const previous = setLogSink(line => lines.push(line));
      try {
        const failing: typeof db.forGym = async () => { throw new Error('database unavailable'); };
        expect(await promoteWaitlistForMember(f.gymId, f.member.id, { scope: failing, clock: f.clock })).toEqual([]);
      } finally { setLogSink(previous); }
      expect(lines.map(line => (JSON.parse(line) as { event: string }).event)).toEqual(['bookings.member_promotion_failed']);
    });
  });

  it('still books a prospect holding a usable credit from a pack and refuses a frozen member', async () => {
    const f = await fixture(2), { prospect } = await packProspect(f);
    expect(await portalBook(f, prospect.id)).toMatchObject({ status: 'booked', bookedByKind: 'member' });
    const frozen = await factory('members', f.gymId, { status: 'frozen' });
    await expect(portalBook(f, frozen.id)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['inactiveMember'] } });
  });

  it('marks a birthday on the session roster on the session\'s gym-local date, including 29 February, without exposing birth dates', async () => {
    const f = await fixture(5);
    // Session starts at 2026-10-30 20:00 in America/Vancouver (2026-10-31T03:00:00Z, already 31 Oct in UTC).
    const lateSession = await factory('classSessions', f.gymId, {
      startsAt: new Date('2026-10-31T03:00:00Z'), endsAt: new Date('2026-10-31T04:00:00Z'), capacity: 10,
    });
    const onDay = await factory('members', f.gymId, { dateOfBirth: '1995-10-30' });
    const dayBefore = await factory('members', f.gymId, { dateOfBirth: '1995-10-31' });
    const newborn = await factory('members', f.gymId, { dateOfBirth: '2026-10-30' });
    const noDob = await factory('members', f.gymId, { dateOfBirth: null });
    for (const member of [onDay, dayBefore, newborn, noDob]) {
      await f.service.book(f.actor, { sessionId: lateSession.id, memberId: member.id, allowWaitlist: true });
    }
    const lateRoster = await f.service.roster(f.gymId, lateSession.id, page);
    const byMember = new Map(lateRoster.data.map(row => [row.booking!.memberId, row]));
    expect(byMember.get(onDay.id)?.birthday).toBe(true);
    expect(byMember.get(dayBefore.id)?.birthday).toBe(false);
    expect(byMember.get(newborn.id)?.birthday).toBe(false);
    expect(byMember.get(noDob.id)?.birthday).toBe(false);
    for (const row of lateRoster.data) {
      expect(Object.keys(row).sort()).toEqual(['attendance', 'birthday', 'booking', 'displayName']);
    }

    // 29 February counts on 28 February in non-leap years, and on 29 February only in leap years.
    const leapMember = await factory('members', f.gymId, { dateOfBirth: '2004-02-29' });
    const feb28NonLeap = await factory('classSessions', f.gymId, {
      startsAt: new Date('2027-02-28T18:00:00Z'), endsAt: new Date('2027-02-28T19:00:00Z'), capacity: 5,
    });
    const feb28Leap = await factory('classSessions', f.gymId, {
      startsAt: new Date('2028-02-28T18:00:00Z'), endsAt: new Date('2028-02-28T19:00:00Z'), capacity: 5,
    });
    const feb29Leap = await factory('classSessions', f.gymId, {
      startsAt: new Date('2028-02-29T18:00:00Z'), endsAt: new Date('2028-02-29T19:00:00Z'), capacity: 5,
    });
    await factory('classBookings', f.gymId, { memberId: leapMember.id, sessionId: feb28NonLeap.id, bookedBy: f.user.id });
    await factory('classBookings', f.gymId, { memberId: leapMember.id, sessionId: feb28Leap.id, bookedBy: f.user.id });
    await factory('classBookings', f.gymId, { memberId: leapMember.id, sessionId: feb29Leap.id, bookedBy: f.user.id });
    expect((await f.service.roster(f.gymId, feb28NonLeap.id, page)).data[0]?.birthday).toBe(true);
    expect((await f.service.roster(f.gymId, feb28Leap.id, page)).data[0]?.birthday).toBe(false);
    expect((await f.service.roster(f.gymId, feb29Leap.id, page)).data[0]?.birthday).toBe(true);
  });
});
