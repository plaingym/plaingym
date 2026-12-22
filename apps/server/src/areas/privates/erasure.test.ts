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
import { createLoginIdentityReader } from '../../infra/auth/login-identities.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createMembersService } from '../members/members.js';
import { createMembersRoutes } from '../members/members.routes.js';
import { authorize } from '../staff/auth.permissions.js';
import { privateBookingCancelled, privateCancelNoticeJob, privateRefundJob, type PrivateCancellation } from './cancel.js';
import { cancelFixture, fixtureNow, hours, lessonStart, type CancelFixture } from './cancel.test-helper.js';
import { createErasureCancelJobs, privateErasureCancelJob, privateErasureCancelKey } from './erasure.js';
import { reservePrivateTime } from './reserve.js';

const database = useTestDatabase(), loginIdentities = createLoginIdentityReader(() => database.system.db);
const billingEmailSecret = 'fixture-private-lesson-erasure-key';
const at = (offset: number) => ({ startsAt: new Date(lessonStart.getTime() + hours(offset)), endsAt: new Date(lessonStart.getTime() + hours(offset + 1)) });

/** The members routes as staff (the gym's owner) mount them, erasing through this file's database. */
function eraser(f: CancelFixture, privateCancellation: Pick<PrivateCancellation, 'cancel'> = f.cancellation, jobs = new FakeJobs(f.clock)) {
  const server = new OpenAPIHono<RequestEnvironment>();
  server.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() },
      principal: { kind: 'staff', gymId: f.gymId, userId: f.staffUser.id, roles: ['owner'] }, requestId: 'private-erasure', clock: f.clock });
    await next();
  });
  server.onError(errorHandler);
  const service = createMembersService({ scope: database.forGym, clock: f.clock, billingEmailSecret, loginIdentities });
  createServerRegistry({ routes: createMembersRoutes(service, undefined, { clock: f.clock, scope: database.forGym, jobs,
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
    expect(erased!.anonymizedAt).toBeInstanceOf(Date);
    expect((await f.read.booking(rows.open.id)).status).toBe('confirmed');
    for (const row of [rows.credit, rows.paid, rows.held]) expect((await f.read.booking(row.id)).status).toBe('cancelled');
    // Logged with identifiers only.
    expect(logs.filter(entry => entry.event === 'members.erasure.private_cancel_failed').map(entry => entry.bookingId)).toEqual([rows.open.id]);
    expect(JSON.stringify(logs)).not.toMatch(/lock timeout/);
  });

  it('queues one cancellation job per upcoming lesson with the erasure, which cancels one the head start failed and leaves the rest', async () => {
    const f = await cancelFixture(database, { timezone: 'UTC' }), rows = await lessons(f), jobs = new FakeJobs(f.clock);
    const failing: Pick<PrivateCancellation, 'cancel'> = { cancel: async (context, input) => {
      if (input.bookingId === rows.open.id) throw new Error('lock timeout');
      return f.cancellation.cancel(context, input);
    } };
    const previous = setLogSink(() => {});
    try { expect((await eraser(f, failing, jobs)(f.member.id)).status).toBe(200); } finally { setLogSink(previous); }
    expect((await f.read.booking(rows.open.id)).status).toBe('confirmed');
    const queued = jobs.jobs.filter(job => job.name === privateErasureCancelJob);
    expect(queued.map(job => (job.payload as { bookingId: string }).bookingId).sort()).toEqual([rows.credit.id, rows.open.id, rows.paid.id, rows.held.id].sort());
    for (const job of queued) expect(job).toMatchObject({ payload: { userId: f.staffUser.id },
      options: { idempotencyKey: privateErasureCancelKey((job.payload as { bookingId: string }).bookingId), maxAttempts: 25 } });

    const [handler] = createErasureCancelJobs({ cancellation: () => f.cancellation, scope: database.forGym });
    const before = Object.fromEntries(await Promise.all([rows.credit, rows.paid, rows.held].map(async row => [row.id, await f.read.booking(row.id)])));
    // Each job runs twice, as on a retry.
    for (let attempt = 1; attempt <= 2; attempt++) for (const job of queued)
      await handler!.handler(job.payload, { jobId: job.id, gymId: f.gymId, timezone: 'UTC', attempt, clock: f.clock });
    expect(await f.read.booking(rows.open.id)).toMatchObject({ status: 'cancelled', cancelledByKind: 'gym', cancelReturned: true });
    expect((await f.read.invoice(rows.open.invoiceId!)).status).toBe('void');
    // The bookings the head start cancelled are as it left them, and each booking has one cancellation.
    for (const row of [rows.credit, rows.paid, rows.held]) expect(await f.read.booking(row.id)).toEqual(before[row.id]);
    const audits = await f.read.audits(privateBookingCancelled);
    expect(audits.map(audit => audit.targetId).sort()).toEqual([rows.credit.id, rows.open.id, rows.paid.id, rows.held.id].sort());
    expect(audits.find(audit => audit.targetId === rows.open.id)).toMatchObject({ actorUserId: f.staffUser.id, after: { by: 'gym' } });
    expect(f.jobs.jobs.filter(job => job.name === privateCancelNoticeJob && (job.payload as { bookingId: string }).bookingId === rows.open.id))
      .toMatchObject([{ payload: { memberNotice: false } }]);
  });

  it('queues the cancellation jobs for an erasure by the system, and they cancel the lessons as the system', async () => {
    const f = await cancelFixture(database, { timezone: 'UTC' }), rows = await lessons(f), jobs = new FakeJobs(f.clock);
    const service = createMembersService({ scope: database.forGym, clock: f.clock, billingEmailSecret, loginIdentities });
    await service.eraseMember({ gymId: f.gymId, actor: { kind: 'system' } }, f.member.id, { revision: 1 }, { jobs, timezone: 'UTC' });
    const queued = jobs.jobs.filter(job => job.name === privateErasureCancelJob);
    expect(queued.map(job => (job.payload as { bookingId: string }).bookingId).sort()).toEqual([rows.credit.id, rows.open.id, rows.paid.id, rows.held.id].sort());
    // No staff user erased the member, so the payload names none.
    for (const job of queued) expect(Object.keys(job.payload as object)).toEqual(['bookingId']);

    const [handler] = createErasureCancelJobs({ cancellation: () => f.cancellation, scope: database.forGym });
    for (const job of queued) await handler!.handler(job.payload, { jobId: job.id, gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock });
    for (const row of [rows.credit, rows.open, rows.paid, rows.held])
      expect(await f.read.booking(row.id)).toMatchObject({ status: 'cancelled', cancelledByKind: 'gym', cancelReturned: true });
    expect((await f.read.invoice(rows.open.invoiceId!)).status).toBe('void');
    expect(await f.read.commands(rows.paid.id)).toHaveLength(1);
    const audits = await f.read.audits(privateBookingCancelled);
    expect(audits).toHaveLength(4);
    for (const audit of audits) expect(audit).toMatchObject({ actorKind: 'system', actorUserId: null, after: { status: 'cancelled', by: 'gym' } });
    for (const row of [rows.past, rows.cancelled, rows.sibling]) expect(await f.read.booking(row.id)).toEqual(row);
  });

  it('leaves a queued cancellation of a booking already cancelled or a member not erased alone, and finishes one the lesson\'s end refuses', async () => {
    const f = await cancelFixture(database), [handler] = createErasureCancelJobs({ cancellation: () => f.cancellation, scope: database.forGym });
    const cancelled = await f.booking({ payment: 'credit', status: 'cancelled', cancelledAt: fixtureNow, cancelledByKind: 'staff' });
    const kept = await f.creditBooking({ memberId: f.sibling.id });
    const run = (bookingId: string) => handler!.handler({ bookingId, userId: f.staffUser.id },
      { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock });
    await run(cancelled.id);
    expect(await f.read.booking(cancelled.id)).toEqual(cancelled);
    // Kim isn't erased: the job never cancels her lesson.
    await run(kept.id);
    expect((await f.read.booking(kept.id)).status).toBe('confirmed');
    await database.forGym(f.gymId, tx => tx.update(members).set({ anonymizedAt: fixtureNow }).where(eq(members.id, f.sibling.id)));
    f.clock.set(new Date(lessonStart.getTime() + hours(2)));
    await expect(run(kept.id)).resolves.toBeUndefined();
    expect((await f.read.booking(kept.id)).status).toBe('confirmed');
    expect(await f.read.audits(privateBookingCancelled)).toEqual([]);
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
    // The system cancels only an erasure, and only as the gym.
    await expect(f.cancellation.cancel({ gymId: f.gymId }, { bookingId: held.id, by: 'gym', actor: { kind: 'system' } })).rejects.toThrow(/only for an erasure/);
    await expect(f.cancellation.cancel({ gymId: f.gymId }, { bookingId: held.id, by: 'staff', actor: { kind: 'system' }, erasure: true })).rejects.toThrow(/as the gym/);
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
