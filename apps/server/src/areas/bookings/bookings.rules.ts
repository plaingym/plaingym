// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, isNull, ne } from 'drizzle-orm';
import { classBookings, classSessions, members, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, createTranslator } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { addDays, localDate, localMidnight } from '@plaingym/shared/time';
import type { GymSettings } from '../../core/interfaces/gym-settings.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { readBookingRules } from '../settings/settings.js';
import { isPackHolder, lacksClassEligibility, usableLots } from '../billing/packs/index.js';

export type BookingRow = typeof classBookings.$inferSelect;
export type SessionRow = typeof classSessions.$inferSelect;
const t = createTranslator(locales.en ?? {});
export function bookingConflict(key: string): never { throw new AppError('conflict', t('bookings/bookings:' + key), { reason: [key] }); }

/** Days are gym-local calendar days; the opening instant is local midnight. Cutoffs are elapsed minutes. */
export function bookingOpensAt(startsAt: Date, settings: Pick<GymSettings, 'bookingWindowDays' | 'timezone'>): Date {
  return localMidnight(addDays(localDate(startsAt, settings.timezone), -settings.bookingWindowDays), settings.timezone);
}
export function assertBookable(session: SessionRow, settings: GymSettings, now: Date) {
  if (session.status !== 'scheduled' || session.startsAt <= now) bookingConflict('sessionClosed');
  if (session.capacity === null) bookingConflict('noReservation');
  if (now < bookingOpensAt(session.startsAt, settings)) bookingConflict('windowClosed');
}
/** The last instant a place can be cancelled, and so the last instant the waitlist is promoted. */
export function cancellationCutoffAt(session: Pick<SessionRow, 'startsAt'>, settings: Pick<GymSettings, 'cancellationCutoffMinutes'>): Date {
  return new Date(session.startsAt.getTime() - settings.cancellationCutoffMinutes * 60_000);
}
/** Cancellation at the exact cutoff is allowed. Promotion uses the same comparison, so every promoted place can be cancelled. */
export function cutoffPassed(session: Pick<SessionRow, 'startsAt'>, settings: Pick<GymSettings, 'cancellationCutoffMinutes'>, now: Date) {
  return now.getTime() > cancellationCutoffAt(session, settings).getTime();
}
/** Reserve places for everyone promotion can currently confirm before offering the remainder. */
export function openPlaces(capacity: number, active: readonly Pick<BookingRow, 'status'>[], promotable: number) {
  return Math.max(0, capacity - active.filter(row => row.status === 'booked').length - promotable);
}
/** Only these statuses, or a prospect holding a usable class credit, may take a new place or waitlist entry through the
 * portal, or check in at the kiosk, whose status check (`inactiveStanding`) calls `portalMayBook`. */
const portalBookableStatuses = new Set(['active', 'trial', 'visitor']);
/** The portal's status rule, shared by booking and promotion: a bookable status, or a prospect holding an unspent,
 * unexpired class credit. A pack refunded in full counts for nothing, even before its credits are reversed. */
export async function portalMayBook(tx: Transaction, member: { id: string; status: string }, now: Date): Promise<boolean> {
  if (portalBookableStatuses.has(member.status)) return true;
  return member.status === 'prospect' && (await usableLots(tx, member.id, now)).length > 0 && await isPackHolder(tx, member.id);
}
type PromotionCandidate = Pick<BookingRow, 'memberId' | 'bookedByKind' | 'status'>;
/** An erased member is never promoted. An entry the member made in the portal is promoted only while a new portal
 * booking would be accepted, for their status and for credits; a staff-made entry is promoted whatever the status. */
async function canPromote(tx: Transaction, waiting: PromotionCandidate, now: Date) {
  const [member] = await tx.select({ id: members.id, status: members.status }).from(members)
    .where(and(eq(members.id, waiting.memberId), isNull(members.anonymizedAt)));
  if (!member) return false;
  if (waiting.bookedByKind !== 'member') return true;
  return await portalMayBook(tx, member, now) && !await lacksClassEligibility(tx, waiting.memberId, now);
}
/** Read-only counterpart of reconciliation, including the same cutoff and credit checks. */
export async function bookablePlaces(tx: Transaction, session: Pick<SessionRow, 'status' | 'startsAt' | 'capacity'>, active: PromotionCandidate[], settings: Pick<GymSettings, 'cancellationCutoffMinutes'>, now: Date) {
  if (session.status !== 'scheduled' || session.startsAt <= now) return 0;
  const available = openPlaces(session.capacity!, active, 0);
  if (!available || cutoffPassed(session, settings, now)) return available;
  let promotable = 0;
  for (const waiting of active.filter(row => row.status === 'waitlisted')) {
    if (await canPromote(tx, waiting, now)) promotable++;
    if (promotable >= available) return 0;
  }
  return openPlaces(session.capacity!, active, promotable);
}
export function assertCancellable(session: SessionRow, settings: GymSettings, now: Date) {
  if (cutoffPassed(session, settings, now)) bookingConflict('cutoffPassed');
}
export function activeBookings(tx: Transaction, sessionId: string) {
  return tx.select().from(classBookings).where(and(eq(classBookings.sessionId, sessionId), ne(classBookings.status, 'cancelled')))
    .orderBy(asc(classBookings.waitlistPosition), asc(classBookings.id));
}
export async function bookingAudit(tx: Transaction, context: MutationContext, now: Date, action: string, row: BookingRow,
  details?: Record<string, unknown>) {
  await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
    ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}), action: 'booking.' + action,
    targetType: 'class_booking', targetId: row.id,
    after: { sessionId: row.sessionId, memberId: row.memberId, status: row.status, ...details }, occurredAt: now });
}

/** Caller holds this session's FOR UPDATE lock. Capacity edits, jobs and erasure share this rule.
 * A reduction below confirmed bookings is rejected. Removing capacity confirms the remaining queue.
 * After the cancellation cutoff the waitlist is frozen; the gym's current cutoff is read under the lock.
 * No email or job enqueue happens in this transaction; the promotion audits are durable delivery work. */
export async function reconcileSessionBookings(tx: Transaction, session: SessionRow, context: MutationContext, now: Date,
  rules?: Pick<GymSettings, 'cancellationCutoffMinutes'>) {
  const active = await activeBookings(tx, session.id);
  const booked = active.filter(row => row.status === 'booked').length;
  if (session.capacity !== null && session.capacity < booked) bookingConflict('capacityBelowBooked');
  if (session.status !== 'scheduled' || session.startsAt <= now) return [];
  if (cutoffPassed(session, rules ?? await readBookingRules(tx, session.gymId), now)) return [];
  const promoted: BookingRow[] = [];
  let available = session.capacity === null ? active.length : session.capacity - booked;
  for (const waiting of active.filter(row => row.status === 'waitlisted')) {
    if (available <= 0) break;
    // Erasure also locks sessions. Never confirm an already-erased member's place.
    // A member who joined the waitlist in the portal must still be able to book there when a place opens, for their
    // status and for credits. Otherwise they keep their place in the queue and the next member is promoted.
    if (!await canPromote(tx, waiting, now)) continue;
    const [row] = await tx.update(classBookings).set({ status: 'booked', waitlistPosition: null })
      .where(eq(classBookings.id, waiting.id)).returning();
    await bookingAudit(tx, context, now, 'promoted', row!);
    promoted.push(row!); available--;
  }
  return promoted;
}
