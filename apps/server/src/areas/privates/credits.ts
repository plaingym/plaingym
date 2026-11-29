// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, isNotNull, isNull, sum } from 'drizzle-orm';
import { auditEvents, invoices, members, privateBookings, privateCreditEntries, privateLessonPackSales, uuidv7, writeAudit,
  type Transaction } from '@plaingym/db';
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

/** Audited on a cancelled booking whose credit wasn't returned because its lot's sale stood reversed. */
export const privateCreditReturnWithheld = 'privates.credits.return_withheld';

/**
 * A private lesson pack sale's full-refund reversals: it stands reversed while it has more `reverse` than `reinstate`
 * entries, and `outstanding` is what the standing reversal took (a reinstatement puts back exactly what its reversal took).
 * Read it holding lockMemberPrivateCredits for the sale's member, which every writer of these entries holds (after the
 * sale's invoice lock).
 */
export async function saleReversal(tx: Transaction, saleId: string) {
  const rows = await tx.select().from(privateCreditEntries)
    .where(and(eq(privateCreditEntries.saleId, saleId), inArray(privateCreditEntries.kind, ['reverse', 'reinstate'])));
  const reverses = rows.filter(row => row.kind === 'reverse');
  return { standing: reverses.length > rows.length - reverses.length, outstanding: -rows.reduce((total, row) => total + row.credits, 0),
    reverse: reverses[0], reverses: reverses.length };
}

/** Whether the sale's invoice is refunded in full. */
async function saleRefunded(tx: Transaction, saleId: string) {
  const [row] = await tx.select({ status: invoices.status }).from(privateLessonPackSales)
    .innerJoin(invoices, eq(invoices.id, privateLessonPackSales.invoiceId)).where(eq(privateLessonPackSales.id, saleId));
  return row?.status === 'refunded';
}

async function returnWithheld(tx: Transaction, bookingId: string) {
  return (await tx.select({ id: auditEvents.id }).from(auditEvents)
    .where(and(eq(auditEvents.action, privateCreditReturnWithheld), eq(auditEvents.targetId, bookingId)))).length > 0;
}

/**
 * Returns the credit a booking spent to the lot it came from: true when it came back, false when that lot's sale was
 * reversed and not put back, or its invoice is refunded in full (a refund took the money back, so the credit stays
 * spent), `'expired'` when that lot has
 * expired at `now` (a credit given back to it could never be used, so nothing is written), and null when the booking
 * spent none. Call it holding lockMemberPrivateCredits for the booking's member. A booking's credit comes back at most once: a second
 * call writes nothing and gives the first answer.
 */
export async function returnPrivateCredit(tx: Transaction, input: { gymId: string; bookingId: string; now: Date }): Promise<boolean | 'expired' | null> {
  const moves = await tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.bookingId, input.bookingId));
  const use = moves.find(row => row.kind === 'use');
  if (!use) return null;
  if (moves.some(row => row.kind === 'return')) return true;
  const [lot] = await tx.select({ saleId: privateCreditEntries.saleId, expiresAt: privateCreditEntries.expiresAt }).from(privateCreditEntries)
    .where(and(eq(privateCreditEntries.id, use.lotId!), eq(privateCreditEntries.memberId, use.memberId), isNull(privateCreditEntries.lotId)));
  // A reversal put back after its refund failed no longer takes the money back, so the credit returns. While it stands,
  // or while the sale's invoice is refunded in full (a reversal that found nothing left writes no entry), the credit is
  // withheld, once per booking: a later reinstatement, or the failed refund's notice, gives it back.
  if (lot?.saleId && ((await saleReversal(tx, lot.saleId)).standing || await saleRefunded(tx, lot.saleId))) {
    if (!await returnWithheld(tx, input.bookingId)) await writeAudit(tx, { gymId: input.gymId, actorKind: 'system',
      action: privateCreditReturnWithheld, targetType: 'private_booking', targetId: input.bookingId,
      after: { lotId: use.lotId, saleId: lot.saleId }, occurredAt: input.now, createdAt: input.now });
    return false;
  }
  // Unusable from its exact expiry instant, as usablePrivateLots counts it, whether or not the expiry job has run.
  if (lot?.expiresAt && lot.expiresAt <= input.now) return 'expired';
  await tx.insert(privateCreditEntries).values({ id: uuidv7(input.now.getTime()), gymId: input.gymId, memberId: use.memberId,
    lessonTypeId: use.lessonTypeId, kind: 'return', credits: 1, lotId: use.lotId, bookingId: input.bookingId, createdAt: input.now })
    .onConflictDoNothing();
  return true;
}
