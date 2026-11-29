// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, isNotNull, isNull, sum } from 'drizzle-orm';
import { members, privateBookings, privateCreditEntries, uuidv7, type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { notFound } from '../../core/interfaces/common.js';

// Only private_credit_entries is read here: a class credit never pays a private lesson, and a private credit never
// pays a class.
export type PrivateCreditEntry = typeof privateCreditEntries.$inferSelect;
export type PrivateCreditLot = PrivateCreditEntry & { remaining: number };
export type PrivateCreditSpend = { outcome: 'spent'; entry: PrivateCreditEntry } | { outcome: 'insufficient_credits' };

/**
 * Locks the member's private lesson credits inside the caller's transaction, before reading or changing them, in the
 * private lesson lock order (after the invoice and household, before the instructor and booking).
 */
export async function lockMemberPrivateCredits(tx: Transaction, memberId: string) {
  return (await tx.select().from(members).where(eq(members.id, memberId)).for('no key update'))[0] ?? notFound();
}

/**
 * The member's lots of one lesson type with credits left that can still be used at `now`, in the order they are spent:
 * earliest expiry first, then oldest, then by ID, and lots that never expire last. A lot is unusable from its exact
 * expiry instant, whether or not the expiry job has run.
 */
export async function usablePrivateLots(tx: Transaction, memberId: string, lessonTypeId: string, now: Date): Promise<PrivateCreditLot[]> {
  const lots = await tx.select().from(privateCreditEntries).where(and(eq(privateCreditEntries.memberId, memberId),
    eq(privateCreditEntries.lessonTypeId, lessonTypeId), isNull(privateCreditEntries.lotId)));
  if (!lots.length) return [];
  const movements = await tx.select({ lotId: privateCreditEntries.lotId, credits: sum(privateCreditEntries.credits) })
    .from(privateCreditEntries).where(and(eq(privateCreditEntries.memberId, memberId), isNotNull(privateCreditEntries.lotId)))
    .groupBy(privateCreditEntries.lotId);
  const moved = new Map(movements.map(row => [row.lotId!, Number(row.credits)]));
  return lots.map(lot => ({ ...lot, remaining: lot.credits + (moved.get(lot.id) ?? 0) }))
    .filter(lot => lot.remaining > 0 && (lot.expiresAt === null || lot.expiresAt > now))
    .sort((a, b) => (a.expiresAt?.getTime() ?? Infinity) - (b.expiresAt?.getTime() ?? Infinity)
      || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
}

/**
 * Spends one credit of the booking's lesson type on the booking, from the first usable lot. Requires
 * lockMemberPrivateCredits. Only a confirmed booking paid by credit spends one. A booking spends at most once: a
 * second call returns its existing entry. With no usable credit it writes nothing.
 */
export async function spendPrivateCredit(tx: Transaction, input: { gymId: string; memberId: string; lessonTypeId: string; bookingId: string; now: Date }): Promise<PrivateCreditSpend> {
  const [booking] = await tx.select({ memberId: privateBookings.memberId, lessonTypeId: privateBookings.lessonTypeId,
    payment: privateBookings.payment, status: privateBookings.status })
    .from(privateBookings).where(eq(privateBookings.id, input.bookingId));
  if (!booking || booking.memberId !== input.memberId) notFound();
  if (booking.lessonTypeId !== input.lessonTypeId) throw new AppError('conflict', 'The credit must be of the booking\'s lesson type');
  if (booking.payment !== 'credit') throw new AppError('conflict', 'Only a booking paid by credit spends a credit');
  const [spent] = await tx.select().from(privateCreditEntries).where(and(eq(privateCreditEntries.bookingId, input.bookingId),
    eq(privateCreditEntries.kind, 'use')));
  if (spent) return { outcome: 'spent', entry: spent };
  if (booking.status !== 'confirmed') throw new AppError('conflict', 'Only a confirmed booking spends a credit');
  const [lot] = await usablePrivateLots(tx, input.memberId, input.lessonTypeId, input.now);
  if (!lot) return { outcome: 'insufficient_credits' };
  const [entry] = await tx.insert(privateCreditEntries).values({ id: uuidv7(input.now.getTime()), gymId: input.gymId,
    memberId: input.memberId, lessonTypeId: input.lessonTypeId, kind: 'use', credits: -1, lotId: lot.id, bookingId: input.bookingId,
    createdAt: input.now }).returning();
  return { outcome: 'spent', entry: entry! };
}

/**
 * Returns the credit a booking spent to the lot it came from: true when it came back, false when that lot's sale was
 * reversed (a refund took the money back, so the credit stays spent), `'expired'` when that lot has expired at `now`
 * (a credit given back to it could never be used, so nothing is written), and null when the booking spent none. Call
 * it holding lockMemberPrivateCredits for the booking's member. A booking's credit comes back at most once: a second
 * call writes nothing and gives the first answer.
 */
export async function returnPrivateCredit(tx: Transaction, input: { gymId: string; bookingId: string; now: Date }): Promise<boolean | 'expired' | null> {
  const moves = await tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.bookingId, input.bookingId));
  const use = moves.find(row => row.kind === 'use');
  if (!use) return null;
  if (moves.some(row => row.kind === 'return')) return true;
  const [lot] = await tx.select({ saleId: privateCreditEntries.saleId, expiresAt: privateCreditEntries.expiresAt }).from(privateCreditEntries)
    .where(and(eq(privateCreditEntries.id, use.lotId!), eq(privateCreditEntries.memberId, use.memberId), isNull(privateCreditEntries.lotId)));
  if (lot?.saleId) {
    const [reversed] = await tx.select({ id: privateCreditEntries.id }).from(privateCreditEntries).where(and(
      eq(privateCreditEntries.memberId, use.memberId), eq(privateCreditEntries.saleId, lot.saleId), eq(privateCreditEntries.kind, 'reverse')));
    if (reversed) return false;
  }
  // Unusable from its exact expiry instant, as usablePrivateLots counts it, whether or not the expiry job has run.
  if (lot?.expiresAt && lot.expiresAt <= input.now) return 'expired';
  await tx.insert(privateCreditEntries).values({ id: uuidv7(input.now.getTime()), gymId: input.gymId, memberId: use.memberId,
    lessonTypeId: use.lessonTypeId, kind: 'return', credits: 1, lotId: use.lotId, bookingId: input.bookingId, createdAt: input.now })
    .onConflictDoNothing();
  return true;
}
