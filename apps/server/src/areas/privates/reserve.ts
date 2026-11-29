// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, gt, inArray, lt } from 'drizzle-orm';
import {
  auditActor, members, privateBookings, privateInstructorRates, privateInstructors, privateLessonTypes, uuidv7, writeAudit,
  type Transaction,
} from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import type { PrivateBookedByKind, PrivatePayment } from '@plaingym/shared/contracts';
import { localDate } from '@plaingym/shared/time';
import { notFound } from '../../core/interfaces/common.js';
import { readPrivateLessonRules } from '../settings/private-lessons.js';
import { blockingBookingStatuses, listOpenTimes } from './open-times.js';

export type PrivateBookingRow = typeof privateBookings.$inferSelect;
export const privateBookingCreated = 'privates.booking.created';
/** The reason codes `reservePrivateTime` refuses with, each a 409 with `details.reason: [code]`. */
export const reserveRefusals = ['request_id_reused', 'private_lessons_off', 'instructor_inactive', 'lesson_type_inactive',
  'not_taught', 'time_taken', 'time_unavailable'] as const;
export type ReserveRefusal = (typeof reserveRefusals)[number];

export interface ReservePrivateTimeInput {
  readonly gymId: string;
  /** The caller's idempotency key: the same request returns the first booking. */
  readonly requestId: string;
  readonly instructorId: string;
  readonly lessonTypeId: string;
  /** The student. */
  readonly memberId: string;
  /** The payer: the student's own household. */
  readonly householdId: string;
  readonly startsAt: Date;
  readonly now: Date;
  readonly payment: PrivatePayment;
  readonly bookedByKind: PrivateBookedByKind;
  /** The signed-in user who booked, or null for a visitor; the audit names them. */
  readonly bookedBy: string | null;
  /** Required for `checkout`, which holds the time until then; absent otherwise. */
  readonly holdExpiresAt?: Date | undefined;
  /** The caller's invoice for `invoice` and `checkout`, in the payer's household; absent for `credit`. */
  readonly invoiceId?: string | undefined;
  /** Staff may book inside the notice and beyond the booking window. */
  readonly skipNotice?: boolean | undefined;
}
export interface ReservedPrivateTime { readonly booking: PrivateBookingRow; readonly replayed: boolean }

function refuse(reason: ReserveRefusal, message: string): never {
  throw new AppError('conflict', message, { reason: [reason] });
}

async function replay(tx: Transaction, input: ReservePrivateTimeInput): Promise<ReservedPrivateTime | null> {
  const [existing] = await tx.select().from(privateBookings).where(eq(privateBookings.requestId, input.requestId));
  if (!existing) return null;
  // The payer and the payment count too: the caller's payment rows belong to the request it first made.
  if (existing.memberId !== input.memberId || existing.lessonTypeId !== input.lessonTypeId || existing.instructorId !== input.instructorId
    || existing.startsAt.getTime() !== input.startsAt.getTime() || existing.householdId !== input.householdId
    || existing.payment !== input.payment) refuse('request_id_reused', 'This request was already used for another booking');
  return { booking: existing, replayed: true };
}

/**
 * Reserves one instructor's time for a private lesson inside the caller's transaction. Lock order for every private
 * lesson write: invoice, household, member, instructor, booking. This takes the instructor's row lock, so two bookings
 * of one instructor serialize and never overlap; the caller holds any earlier locks and owns the payment rows (the
 * invoice, a credit spend). The booking keeps the price and the gym's payment, cutoff and late-cancel rules read here.
 * No network call may happen inside the caller's transaction.
 */
export async function reservePrivateTime(tx: Transaction, input: ReservePrivateTimeInput): Promise<ReservedPrivateTime> {
  const checkout = input.payment === 'checkout', credit = input.payment === 'credit';
  if (checkout !== (input.holdExpiresAt !== undefined) || credit !== (input.invoiceId === undefined))
    throw new Error('A checkout booking needs a hold; an invoice or checkout booking needs its invoice');
  const first = await replay(tx, input);
  if (first) return first;
  const rules = await readPrivateLessonRules(tx, input.gymId);
  if (!rules.enabled) refuse('private_lessons_off', 'Private lessons are turned off');
  const [instructor] = await tx.select().from(privateInstructors).where(eq(privateInstructors.id, input.instructorId)).for('update');
  if (!instructor) notFound();
  // A concurrent call with this request may have committed while this one waited for the lock.
  const raced = await replay(tx, input);
  if (raced) return raced;
  if (!instructor.active) refuse('instructor_inactive', 'This instructor no longer teaches private lessons');
  const [type] = await tx.select().from(privateLessonTypes).where(eq(privateLessonTypes.id, input.lessonTypeId)).for('share');
  if (!type) notFound();
  if (!type.active) refuse('lesson_type_inactive', 'This lesson type is no longer offered');
  const [rate] = await tx.select().from(privateInstructorRates).where(and(eq(privateInstructorRates.instructorId, instructor.id),
    eq(privateInstructorRates.lessonTypeId, type.id)));
  if (!rate) refuse('not_taught', 'This instructor does not teach this lesson type');
  const [member] = await tx.select({ id: members.id, householdId: members.householdId }).from(members).where(eq(members.id, input.memberId));
  if (!member || member.householdId !== input.householdId) notFound();
  const endsAt = new Date(input.startsAt.getTime() + type.durationMinutes * 60_000);
  const date = localDate(input.startsAt, rules.timezone);
  const open = await listOpenTimes(tx, { gymId: input.gymId, lessonTypeId: type.id, from: date, to: date, now: input.now, rules,
    instructorId: instructor.id, skipNotice: input.skipNotice });
  if (!open.some(time => time.startsAt.getTime() === input.startsAt.getTime())) {
    const [taken] = await tx.select({ id: privateBookings.id }).from(privateBookings).where(and(eq(privateBookings.instructorId, instructor.id),
      inArray(privateBookings.status, [...blockingBookingStatuses]), lt(privateBookings.startsAt, endsAt), gt(privateBookings.endsAt, input.startsAt))).limit(1);
    if (taken) refuse('time_taken', 'This instructor is already booked then');
    refuse('time_unavailable', 'This time is not available');
  }
  const [booking] = await tx.insert(privateBookings).values({
    id: uuidv7(input.now.getTime()), gymId: input.gymId, createdAt: input.now, memberId: member.id, householdId: input.householdId,
    instructorId: instructor.id, lessonTypeId: type.id, startsAt: input.startsAt, endsAt,
    status: checkout ? 'held' : 'confirmed', payment: input.payment, amountCents: rate.amountCents, currency: type.currency,
    invoiceId: input.invoiceId ?? null, holdExpiresAt: input.holdExpiresAt ?? null, requestId: input.requestId,
    bookedByKind: input.bookedByKind, bookedBy: input.bookedBy,
    rulePaymentMode: rules.paymentMode, ruleCutoffHours: rules.cutoffHours, ruleLateCancelKeeps: rules.lateCancelKeeps,
  }).onConflictDoNothing({ target: [privateBookings.gymId, privateBookings.requestId] }).returning();
  if (!booking) {
    // The same request committed for another instructor while this one held its lock.
    const later = await replay(tx, input);
    if (later) return later;
    throw new Error('A private booking request conflicted without a booking');
  }
  await writeAudit(tx, { gymId: input.gymId, ...auditActor(input.bookedBy ? { kind: 'user', userId: input.bookedBy } : { kind: 'system' }),
    action: privateBookingCreated, targetType: 'private_booking', targetId: booking.id, before: null,
    after: booking, occurredAt: input.now });
  return { booking, replayed: false };
}
