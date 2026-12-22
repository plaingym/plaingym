// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, isNotNull, isNull, sum } from 'drizzle-orm';
import { auditActor, auditEvents, invoices, members, privateBookings, privateCreditEntries, privateLessonPackSales, uuidv7, writeAudit,
  type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import type { PrivateCancelledByKind } from '@plaingym/shared/contracts';
import { addDays, localDate, localMidnight } from '@plaingym/shared/time';
import { notFound } from '../../core/interfaces/common.js';
import { refundedInFull } from '../billing/sale-invoices.js';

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
 * entries, `outstanding` is what the standing reversal took, and `taken` says from which lots (a reinstatement puts back
 * exactly what its reversal took from each). Read it holding lockMemberPrivateCredits for the sale's member, which every
 * writer of these entries holds (after the sale's invoice lock).
 */
export async function saleReversal(tx: Transaction, saleId: string) {
  const rows = await tx.select().from(privateCreditEntries)
    .where(and(eq(privateCreditEntries.saleId, saleId), inArray(privateCreditEntries.kind, ['reverse', 'reinstate'])));
  const reverses = rows.filter(row => row.kind === 'reverse');
  const lots = new Map<string, { lotId: string; lessonTypeId: string; credits: number }>();
  for (const row of rows) {
    const lot = lots.get(row.lotId!) ?? { lotId: row.lotId!, lessonTypeId: row.lessonTypeId, credits: 0 };
    lots.set(lot.lotId, { ...lot, credits: lot.credits - row.credits });
  }
  return { standing: reverses.length > rows.length - reverses.length, outstanding: -rows.reduce((total, row) => total + row.credits, 0),
    taken: [...lots.values()].filter(lot => lot.credits > 0), reverses: reverses.length };
}

/** Which of these private lesson pack sales stand refunded in full (`refundedInFull`). */
export async function refundedPrivateSales(tx: Transaction, saleIds: readonly string[]): Promise<Set<string>> {
  const sold = saleIds.length ? await tx.select({ saleId: privateLessonPackSales.id, invoice: { id: invoices.id, status: invoices.status,
    amountCents: invoices.amountCents, reversedCents: invoices.reversedCents } }).from(privateLessonPackSales)
    .innerJoin(invoices, and(eq(invoices.gymId, privateLessonPackSales.gymId), eq(invoices.id, privateLessonPackSales.invoiceId)))
    .where(inArray(privateLessonPackSales.id, [...saleIds])) : [];
  const refunded = await refundedInFull(tx, sold.map(row => row.invoice));
  return new Set(sold.filter(row => refunded.has(row.invoice.id)).map(row => row.saleId));
}

async function returnWithheld(tx: Transaction, bookingId: string) {
  return (await tx.select({ id: auditEvents.id }).from(auditEvents)
    .where(and(eq(auditEvents.action, privateCreditReturnWithheld), eq(auditEvents.targetId, bookingId)))).length > 0;
}

/** Audited on the fresh one-credit lot a gym cancellation grants when the cancelled booking's credit lot had expired. */
export const privateCreditCancelGranted = 'privates.credits.cancel_granted';

/**
 * Who cancelled, for returnPrivateCredit: the booker or staff for them (the booker by default), or the gym, with the
 * gym's timezone for the expiry of a fresh credit and the actor its audit names (the system by default).
 */
export type PrivateCreditReturnBy = { by?: Exclude<PrivateCancelledByKind, 'gym'> }
  | { by: 'gym'; timezone: string; actor?: ReturnType<typeof auditActor> };

const lotSource = (tx: Transaction, lotId: string) => tx.select({ saleId: privateCreditEntries.saleId, bookingId: privateCreditEntries.bookingId })
  .from(privateCreditEntries).where(and(eq(privateCreditEntries.id, lotId), isNull(privateCreditEntries.lotId)));

/**
 * The expiry length in days of the pack a lot came from: its sale's, or, for a lot a gym cancellation granted, the pack
 * of the lot the cancelled booking's credit came from. Null when the pack never expires.
 */
async function packExpiryDays(tx: Transaction, lotId: string): Promise<number | null> {
  let [lot] = await lotSource(tx, lotId);
  // Each granted lot names an earlier booking, so the chain ends at a sale.
  while (lot && !lot.saleId && lot.bookingId) {
    const [use] = await tx.select({ lotId: privateCreditEntries.lotId }).from(privateCreditEntries)
      .where(and(eq(privateCreditEntries.bookingId, lot.bookingId), eq(privateCreditEntries.kind, 'use')));
    [lot] = use?.lotId ? await lotSource(tx, use.lotId) : [];
  }
  if (!lot?.saleId) return null;
  const [sale] = await tx.select({ expiryDays: privateLessonPackSales.expiryDays }).from(privateLessonPackSales)
    .where(eq(privateLessonPackSales.id, lot.saleId));
  return sale?.expiryDays ?? null;
}

/**
 * Returns the credit a booking spent to the lot it came from: true when it came back, false when that lot's sale was
 * reversed and not put back, or its invoice is refunded in full (a refund took the money back, so the credit stays
 * spent), `'expired'` when that lot has expired at `now` and the booker cancelled (a credit given back to it could never
 * be used, so nothing is written), and null when the booking spent none. When the gym cancelled and the lot has expired,
 * it grants one fresh credit instead (an erased member's answer stays `'expired'`), of the same lesson type and tied to the booking (no sale), expiring after the
 * pack's own expiry length counted from `now`'s local date, audited, and answers true. Call it holding
 * lockMemberPrivateCredits for the booking's member. A booking's credit comes back at most once: a second call writes
 * nothing and gives the first answer. A failed refund also calls it, for a gym cancellation whose credit was withheld
 * until then (`packs.credits.ts`).
 */
export async function returnPrivateCredit(tx: Transaction, input: { gymId: string; bookingId: string; now: Date } & PrivateCreditReturnBy): Promise<boolean | 'expired' | null> {
  const moves = await tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.bookingId, input.bookingId));
  const use = moves.find(row => row.kind === 'use');
  if (!use) return null;
  if (moves.some(row => row.kind === 'return' || row.kind === 'grant')) return true;
  const [lot] = await tx.select({ saleId: privateCreditEntries.saleId, expiresAt: privateCreditEntries.expiresAt,
    lessonTypeId: privateCreditEntries.lessonTypeId }).from(privateCreditEntries)
    .where(and(eq(privateCreditEntries.id, use.lotId!), eq(privateCreditEntries.memberId, use.memberId), isNull(privateCreditEntries.lotId)));
  // A reversal put back after its refund failed no longer takes the money back, so the credit returns. While it stands,
  // or while the sale's invoice is refunded in full (a reversal that found nothing left writes no entry), the credit is
  // withheld, once per booking: a later reinstatement, or the failed refund's notice, gives it back.
  if (lot?.saleId && ((await saleReversal(tx, lot.saleId)).standing || (await refundedPrivateSales(tx, [lot.saleId])).size > 0)) {
    if (!await returnWithheld(tx, input.bookingId)) await writeAudit(tx, { gymId: input.gymId, actorKind: 'system',
      action: privateCreditReturnWithheld, targetType: 'private_booking', targetId: input.bookingId,
      after: { lotId: use.lotId, saleId: lot.saleId }, occurredAt: input.now, createdAt: input.now });
    return false;
  }
  // Unusable from its exact expiry instant, as usablePrivateLots counts it, whether or not the expiry job has run.
  if (lot?.expiresAt && lot.expiresAt <= input.now) {
    if (input.by !== 'gym') return 'expired';
    // An erased member gets no new credits, as a pack's grant and reinstatement skip them.
    const [member] = await tx.select({ anonymizedAt: members.anonymizedAt }).from(members).where(eq(members.id, use.memberId));
    if (member?.anonymizedAt) return 'expired';
    // The gym caused the cancellation, so the member gets a credit they can use. It belongs to no sale: a later refund
    // of the expired lot's pack doesn't take it back (one granted only when a failed refund released it is the
    // exception, `packs.credits.ts`).
    const days = await packExpiryDays(tx, use.lotId!);
    const expiresAt = days === null ? null : localMidnight(addDays(localDate(input.now, input.timezone), days), input.timezone);
    const [entry] = await tx.insert(privateCreditEntries).values({ id: uuidv7(input.now.getTime()), gymId: input.gymId,
      memberId: use.memberId, lessonTypeId: lot.lessonTypeId, kind: 'grant', credits: 1, bookingId: input.bookingId, expiresAt,
      createdAt: input.now }).onConflictDoNothing().returning();
    if (entry) await writeAudit(tx, { gymId: input.gymId, ...(input.actor ?? auditActor({ kind: 'system' })), action: privateCreditCancelGranted,
      targetType: 'private_credit_entry', targetId: entry.id, after: { ...entry, expiredLotId: use.lotId },
      occurredAt: input.now, createdAt: input.now });
    return true;
  }
  await tx.insert(privateCreditEntries).values({ id: uuidv7(input.now.getTime()), gymId: input.gymId, memberId: use.memberId,
    lessonTypeId: use.lessonTypeId, kind: 'return', credits: 1, lotId: use.lotId, bookingId: input.bookingId, createdAt: input.now })
    .onConflictDoNothing();
  return true;
}
