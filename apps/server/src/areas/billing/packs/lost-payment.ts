// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from 'drizzle-orm';
import { classCreditEntries, classPacks, classPackSales, privateCreditEntries, privateLessonPacks, privateLessonPackSales, type Transaction } from '@plaingym/db';

/** The class pack or private lesson pack a payment bought, with how many of its credits are used and still usable. */
export interface PaidPack { kind: 'class' | 'private'; name: string; used: number; unused: number }

const total = (rows: readonly { credits: number }[]) => rows.reduce((sum, row) => sum + row.credits, 0);
/** `moves` are the lot's own entry and every entry on it. An expired credit is neither used nor usable. */
const counts = (moves: readonly { kind: string; credits: number; expiresAt: Date | null }[], spent: (kind: string) => boolean, now: Date) => {
  const expiresAt = moves.find(row => row.kind === 'grant')?.expiresAt;
  return { used: Math.max(0, -total(moves.filter(row => spent(row.kind)))), unused: expiresAt && expiresAt <= now ? 0 : Math.max(0, total(moves)) };
};

/**
 * The pack sold on this invoice (a sale's own, `soldInvoiceId`), for the lost-dispute notice: a lost dispute takes no
 * credits back, so staff review the pack themselves. Undefined when it sold none, or when the pack's credits were never granted.
 */
export async function paidPack(tx: Transaction, invoiceId: string, now: Date): Promise<PaidPack | undefined> {
  const [sold] = await tx.select({ id: classPackSales.id, name: classPacks.name }).from(classPackSales)
    .innerJoin(classPacks, and(eq(classPacks.gymId, classPackSales.gymId), eq(classPacks.id, classPackSales.packId)))
    .where(eq(classPackSales.invoiceId, invoiceId));
  if (sold) {
    const [lot] = await tx.select().from(classCreditEntries).where(and(eq(classCreditEntries.saleId, sold.id), eq(classCreditEntries.kind, 'grant')));
    if (!lot) return undefined;
    const moves = await tx.select().from(classCreditEntries).where(and(eq(classCreditEntries.memberId, lot.memberId), eq(classCreditEntries.lotId, lot.id)));
    // An undone visit's `reverse` names its attendance and gives its credit back; a refund's names the sale.
    const returned = new Set(moves.filter(row => row.kind === 'reverse' && row.attendanceId !== null).map(row => row.id));
    return { kind: 'class', name: sold.name, ...counts([lot, ...moves.map(row => returned.has(row.id) ? { ...row, kind: 'return' } : row)],
      kind => kind === 'use' || kind === 'return', now) };
  }
  const [lessons] = await tx.select({ id: privateLessonPackSales.id, name: privateLessonPacks.name }).from(privateLessonPackSales)
    .innerJoin(privateLessonPacks, and(eq(privateLessonPacks.gymId, privateLessonPackSales.gymId), eq(privateLessonPacks.id, privateLessonPackSales.packId)))
    .where(eq(privateLessonPackSales.invoiceId, invoiceId));
  if (!lessons) return undefined;
  const [lot] = await tx.select().from(privateCreditEntries).where(and(eq(privateCreditEntries.saleId, lessons.id), eq(privateCreditEntries.kind, 'grant')));
  if (!lot) return undefined;
  const moves = await tx.select().from(privateCreditEntries).where(and(eq(privateCreditEntries.memberId, lot.memberId), eq(privateCreditEntries.lotId, lot.id)));
  return { kind: 'private', name: lessons.name, ...counts([lot, ...moves], kind => kind === 'use' || kind === 'return', now) };
}
