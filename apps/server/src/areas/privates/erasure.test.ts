// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import type { RequestEnvironment } from '../../core/context.js';
import { errorHandler } from '../../core/errors.js';
import { setLogSink } from '../../core/log.js';
import { createServerRegistry } from '../../core/registry.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createMembersService } from '../members/members.js';
import { createMembersRoutes } from '../members/members.routes.js';
import { authorize } from '../staff/auth.permissions.js';
import { privateBookingCancelled, privateCancelNoticeJob, privateRefundJob, type PrivateCancellation } from './cancel.js';
import { cancelFixture, fixtureNow, hours, lessonStart, type CancelFixture } from './cancel.test-helper.js';
import { reservePrivateTime } from './reserve.js';

const database = useTestDatabase();
const billingEmailSecret = 'fixture-private-lesson-erasure-key';
const at = (offset: number) => ({ startsAt: new Date(lessonStart.getTime() + hours(offset)), endsAt: new Date(lessonStart.getTime() + hours(offset + 1)) });

/** The members routes as staff (the gym's owner) mount them, erasing through this file's database. */
function eraser(f: CancelFixture, privateCancellation: Pick<PrivateCancellation, 'cancel'> = f.cancellation) {
  const server = new OpenAPIHono<RequestEnvironment>();
  server.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() },
      principal: { kind: 'staff', gymId: f.gymId, userId: f.staffUser.id, roles: ['owner'] }, requestId: 'private-erasure', clock: f.clock });
    await next();
  });
  server.onError(errorHandler);
  const service = createMembersService({ scope: database.forGym, clock: f.clock, billingEmailSecret });
  createServerRegistry({ routes: createMembersRoutes(service, undefined, { clock: f.clock, scope: database.forGym, jobs: new FakeJobs(f.clock),
    privateCancellation }) }).mount(server, authorize, new Set());
  return (memberId: string) => server.request(`/api/members/${memberId}/anonymize`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: 1 }) });
}

/** Robin's lessons with Ana: four upcoming ones that hold her time, one that has ended and one already cancelled; and Kim's. */
async function lessons(f: CancelFixture) {
  const credit = await f.creditBooking(at(0));
  const open = await f.invoiceBooking('open', at(2));
  const paid = await f.invoiceBooking('paid', at(4));
  const held = await f.invoiceBooking('open', { ...at(6), status: 'held', payment: 'checkout', holdExpiresAt: new Date(fixtureNow.getTime() + hours(1)) });
  const past = await f.booking({ payment: 'credit', startsAt: new Date(fixtureNow.getTime() - hours(3)), endsAt: new Date(fixtureNow.getTime() - hours(2)) });
  const cancelled = await f.booking({ payment: 'credit', ...at(8), status: 'cancelled', cancelledAt: fixtureNow, cancelledByKind: 'staff' });
  const sibling = await f.booking({ payment: 'credit', memberId: f.sibling.id, ...at(10) });
  return { credit, open, paid, held, past, cancelled, sibling };
}

/** Ana teaches the lesson type on Wednesdays from noon to 8 pm, so a new booking can be tried at a lesson's time. */
async function teachable(f: CancelFixture) {
  await f.factory('privateInstructorRates', f.gymId, { instructorId: f.instructor.id, lessonTypeId: f.type.id });
  await f.factory('privateAvailabilityWindows', f.gymId, { instructorId: f.instructor.id, weekday: 3, startMinute: 12 * 60, endMinute: 20 * 60 });
  return () => database.forGym(f.gymId, tx => reservePrivateTime(tx, { gymId: f.gymId, requestId: uuidv7(), instructorId: f.instructor.id,
    lessonTypeId: f.type.id, memberId: f.sibling.id, householdId: f.home.id, startsAt: lessonStart, now: f.clock.now(), payment: 'credit',
    bookedByKind: 'staff', bookedBy: f.staffUser.id, skipNotice: true }));
}

describe('erasing a member with private lessons', () => {
  it('cancels each upcoming lesson as the gym: the credit comes back, the open invoices are voided and the paid one refunded once', async () => {
    const f = await cancelFixture(database, { timezone: 'UTC' }), rows = await lessons(f), book = await teachable(f);
    await expect(book()).rejects.toMatchObject({ code: 'conflict', details: { reason: ['time_taken'] } });
    expect((await eraser(f)(f.member.id)).status).toBe(200);

    for (const row of [rows.credit, rows.open, rows.paid, rows.held])
      expect(await f.read.booking(row.id)).toMatchObject({ status: 'cancelled', cancelledByKind: 'gym', cancelReturned: true, revision: row.revision + 1 });
    expect((await f.read.credits(rows.credit.id)).filter(entry => entry.kind === 'return')).toHaveLength(1);
    expect((await f.read.invoice(rows.open.invoiceId!)).status).toBe('void');
    expect((await f.read.invoice(rows.held.invoiceId!)).status).toBe('void');
    // One refund command; its job run twice (a retry) refunds the payment once, in full.
    expect(await f.read.commands(rows.paid.id)).toHaveLength(1);
    await f.run(privateRefundJob, 2);
    expect((await f.read.refunds(rows.paid.invoiceId!)).map(refund => refund.amountCents)).toEqual([8000]);
    expect((await f.read.invoice(rows.paid.invoiceId!)).status).toBe('refunded');
    // The erasing staff member made each cancellation.
    const audits = await f.read.audits(privateBookingCancelled);
    expect(audits.map(audit => audit.targetId).sort()).toEqual([rows.credit.id, rows.open.id, rows.paid.id, rows.held.id].sort());
    for (const audit of audits) expect(audit).toMatchObject({ actorUserId: f.staffUser.id, after: { status: 'cancelled', by: 'gym' } });

    // The ended lesson, the one already cancelled and another member's are as they were.
    for (const row of [rows.past, rows.cancelled, rows.sibling]) expect(await f.read.booking(row.id)).toEqual(row);
    // The instructor's time is free again.
    expect((await book()).booking).toMatchObject({ status: 'confirmed', memberId: f.sibling.id, startsAt: lessonStart });

    // No notice reaches the erased student (their address is gone, and each notice says not to write to them).
    const notices = f.jobs.jobs.filter(job => job.name === privateCancelNoticeJob);
    expect(notices).toHaveLength(4);
    for (const job of notices) expect(job.payload).toMatchObject({ memberNotice: false });
    await f.run(privateCancelNoticeJob, 2);
    expect(f.email.messages.filter(message => message.to === 'robin@example.invalid')).toEqual([]);
  });

  it('still erases, and cancels the other lessons, when one cancellation fails', async () => {
    const f = await cancelFixture(database, { timezone: 'UTC' }), rows = await lessons(f);
    const failing: Pick<PrivateCancellation, 'cancel'> = { cancel: async (context, input) => {
      if (input.bookingId === rows.open.id) throw new Error('lock timeout');
      return f.cancellation.cancel(context, input);
    } };
    const logs: { event?: string; bookingId?: string }[] = [], previous = setLogSink(entry => { logs.push(JSON.parse(entry)); });
    let status: number;
    try { status = (await eraser(f, failing)(f.member.id)).status; } finally { setLogSink(previous); }
    expect(status).toBe(200);
    const [erased] = await database.forGym(f.gymId, tx => tx.select({ anonymizedAt: members.anonymizedAt }).from(members).where(eq(members.id, f.member.id)));
    expect(erased!.anonymizedAt).toEqual(fixtureNow);
    expect((await f.read.booking(rows.open.id)).status).toBe('confirmed');
    for (const row of [rows.credit, rows.paid, rows.held]) expect((await f.read.booking(row.id)).status).toBe('cancelled');
    // Logged with identifiers only.
    expect(logs.filter(entry => entry.event === 'members.erasure.private_cancel_failed').map(entry => entry.bookingId)).toEqual([rows.open.id]);
    expect(JSON.stringify(logs)).not.toMatch(/lock timeout/);
  });
});

describe('the erasure cancellation', () => {
  it('takes a held booking, which another cancellation refuses, and only as the gym by staff', async () => {
    const f = await cancelFixture(database);
    const held = await f.invoiceBooking('open', { status: 'held', payment: 'checkout', holdExpiresAt: new Date(fixtureNow.getTime() + hours(1)) });
    const staff = { kind: 'staff' as const, userId: f.staffUser.id };
    await expect(f.cancellation.cancel({ gymId: f.gymId }, { bookingId: held.id, by: 'gym', actor: staff }))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['held'] } });
    await expect(f.cancellation.cancel({ gymId: f.gymId }, { bookingId: held.id, by: 'staff', actor: staff, erasure: true })).rejects.toThrow(/as the gym/);
    await expect(f.cancellation.cancel({ gymId: f.gymId }, { bookingId: held.id, by: 'booker', actor: { kind: 'link' }, erasure: true })).rejects.toThrow();
    expect((await f.read.booking(held.id)).status).toBe('held');
    expect(await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: held.id, by: 'gym', actor: staff, erasure: true }))
      .toMatchObject({ outcome: 'voided', booking: { status: 'cancelled', cancelledByKind: 'gym' } });
    expect((await f.read.invoice(held.invoiceId!)).status).toBe('void');
  });

  it('sends the student nothing but still tells the instructor', async () => {
    const f = await cancelFixture(database), row = await f.creditBooking();
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'gym', actor: { kind: 'staff', userId: f.staffUser.id }, erasure: true });
    await f.run(privateCancelNoticeJob, 2);
    expect(f.email.messages.map(message => message.to)).toEqual(['ana@example.invalid']);
  });
});
