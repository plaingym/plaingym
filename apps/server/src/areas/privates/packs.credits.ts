// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, inArray, isNotNull, isNull, sum } from 'drizzle-orm';
import { forGym, invoices, privateCreditEntries, privateLessonPackSales, privateLessonTypes, uuidv7, type Transaction } from '@plaingym/db';
import * as c from '@plaingym/shared/contracts';
import { addDays, localDate, localMidnight } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../core/clock.js';
import { gymSettingsAccessor } from '../settings/settings.js';
import type { CatalogOptions } from '../billing/catalog.js';
import { audit, lockInvoice, recorded, systemContext as system } from '../billing/transitions/store.js';
import { lockMemberPrivateCredits, type PrivateCreditEntry } from './credits.js';

/** Audited once per sale whose member was erased before it was paid: staff refund the payer. */
export const privateCreditsNotGranted = 'privates.credits.not_granted';
/** Audited on the sale for every reversal after a full refund, also one that found no credits left to take back. */
export const privateCreditsReversed = 'privates.credits.reversed';
type Lot = PrivateCreditEntry & { remaining: number; expired: boolean };

/** Every lot of the member (any lesson type), with what is left of it and whether its one expiry entry was written. */
export async function privateLots(tx: Transaction, memberId: string): Promise<Lot[]> {
  const lots = await tx.select().from(privateCreditEntries).where(and(eq(privateCreditEntries.memberId, memberId), isNull(privateCreditEntries.lotId)));
  if (!lots.length) return [];
  const movements = await tx.select({ lotId: privateCreditEntries.lotId, kind: privateCreditEntries.kind, credits: sum(privateCreditEntries.credits) })
    .from(privateCreditEntries).where(and(eq(privateCreditEntries.memberId, memberId), isNotNull(privateCreditEntries.lotId)))
    .groupBy(privateCreditEntries.lotId, privateCreditEntries.kind);
  const totals = new Map<string, number>(), expired = new Set<string>();
  for (const row of movements) {
    totals.set(row.lotId!, (totals.get(row.lotId!) ?? 0) + Number(row.credits));
    if (row.kind === 'expire') expired.add(row.lotId!);
  }
  return lots.map(lot => ({ ...lot, remaining: lot.credits + (totals.get(lot.id) ?? 0), expired: expired.has(lot.id) }))
    .sort((a, b) => (a.expiresAt?.getTime() ?? Infinity) - (b.expiresAt?.getTime() ?? Infinity)
      || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
}
/** A full refund took the sale's credits back, or found none left to take: either way a later grant writes nothing. */
async function reversed(tx: Transaction, saleId: string) {
  const [entry] = await tx.select({ id: privateCreditEntries.id }).from(privateCreditEntries)
    .where(and(eq(privateCreditEntries.saleId, saleId), eq(privateCreditEntries.kind, 'reverse')));
  return Boolean(entry ?? await recorded(tx, privateCreditsReversed, saleId));
}

/**
 * Private lesson pack credits: the grant once a sale's invoice is paid, the reversal after its full refund, the expiry of
 * a member's lots, and the staff read. Each takes the invoice lock before the member lock (the private lesson lock order),
 * and only `private_credit_entries` is written: class credits are never read or changed here.
 */
export function createPrivatePackCredits(options: CatalogOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock, settings = options.settings ?? gymSettingsAccessor;
  return {
    /**
     * Grants a paid sale's credits to its member, once: the grant's unique index makes a replay write nothing. Run it after
     * an invoice is paid however it was paid; an invoice that isn't a pack sale's is left alone.
     */
    async grant(gymId: string, invoiceId: string) {
      const [sold] = await scope(gymId, tx => tx.select({ id: privateLessonPackSales.id }).from(privateLessonPackSales)
        .where(eq(privateLessonPackSales.invoiceId, invoiceId)));
      if (!sold) return;
      const gym = await settings.get(gymId);
      await scope(gymId, async tx => {
        const invoice = await lockInvoice(tx, invoiceId);
        if (!['paid', 'partially_refunded'].includes(invoice.status)) return;
        const sale = (await tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.invoiceId, invoice.id)))[0];
        if (!sale) return;
        const member = await lockMemberPrivateCredits(tx, sale.memberId);
        // A failed full refund can return the invoice to paid; credits a reversal already settled stay settled.
        if (await reversed(tx, sale.id)) return;
        if (!invoice.paidAt) throw new Error('Paid private lesson pack invoice has no payment time');
        if (member.anonymizedAt) {
          if (await recorded(tx, privateCreditsNotGranted, sale.id)) return;
          await audit(tx, system(gymId), clock, privateCreditsNotGranted, 'private_lesson_pack_sale', sale.id,
            { invoiceId: invoice.id, lessonTypeId: sale.lessonTypeId, lessons: sale.lessons });
          return;
        }
        // Expiry counts from the later of the payment's local date and the grant's, so a backdated payment never grants
        // credits that have already expired.
        const now = clock.now(), paidOn = localDate(invoice.paidAt, gym.timezone), grantedOn = localDate(now, gym.timezone);
        const expiresAt = sale.expiryDays === null ? null
          : localMidnight(addDays(paidOn > grantedOn ? paidOn : grantedOn, sale.expiryDays), gym.timezone);
        const [entry] = await tx.insert(privateCreditEntries).values({ id: uuidv7(now.getTime()), gymId, memberId: sale.memberId,
          lessonTypeId: sale.lessonTypeId, kind: 'grant', credits: sale.lessons, saleId: sale.id, expiresAt, createdAt: now })
          .onConflictDoNothing().returning();
        if (entry) await audit(tx, system(gymId), clock, 'privates.credits.granted', 'private_credit_entry', entry.id, entry);
      });
    },
    /**
     * After a sale's invoice is refunded in full, takes back what is left of its lot: one `reverse` entry, at most once. Used
     * and expired credits stay used. With nothing left it writes no entry, only the audit (once). Answers 1 when it reversed.
     */
    async reverse(gymId: string, saleId: string) {
      return scope(gymId, async tx => {
        const [found] = await tx.select({ invoiceId: privateLessonPackSales.invoiceId }).from(privateLessonPackSales)
          .where(eq(privateLessonPackSales.id, saleId));
        if (!found) return 0;
        const invoice = await lockInvoice(tx, found.invoiceId);
        if (invoice.status !== 'refunded') return 0;
        const sale = (await tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.id, saleId)))[0]!;
        await lockMemberPrivateCredits(tx, sale.memberId);
        const [done] = await tx.select({ id: privateCreditEntries.id }).from(privateCreditEntries)
          .where(and(eq(privateCreditEntries.saleId, sale.id), eq(privateCreditEntries.kind, 'reverse')));
        if (done) return 0;
        const lot = (await privateLots(tx, sale.memberId)).find(row => row.saleId === sale.id);
        const now = clock.now();
        if (lot && lot.remaining > 0) {
          const [entry] = await tx.insert(privateCreditEntries).values({ id: uuidv7(now.getTime()), gymId, memberId: sale.memberId,
            lessonTypeId: lot.lessonTypeId, kind: 'reverse', credits: -lot.remaining, lotId: lot.id, saleId: sale.id, createdAt: now })
            .onConflictDoNothing().returning();
          if (!entry) return 0;
          await audit(tx, system(gymId), clock, privateCreditsReversed, 'private_lesson_pack_sale', sale.id,
            { invoiceId: invoice.id, lotId: lot.id, entryId: entry.id, credits: entry.credits });
          return 1;
        }
        if (await recorded(tx, privateCreditsReversed, sale.id)) return 0;
        await audit(tx, system(gymId), clock, privateCreditsReversed, 'private_lesson_pack_sale', sale.id,
          { invoiceId: invoice.id, lotId: lot?.id ?? null, entryId: null, credits: 0 });
        return 0;
      });
    },
    /** Writes one `expire` entry for each of the member's lots past its expiry with credits left. Answers how many it wrote. */
    async expire(gymId: string, memberId: string) {
      return scope(gymId, async tx => {
        await lockMemberPrivateCredits(tx, memberId);
        const now = clock.now();
        const lots = (await privateLots(tx, memberId)).filter(lot => lot.remaining > 0 && !lot.expired && lot.expiresAt !== null && lot.expiresAt <= now);
        let written = 0;
        for (const lot of lots) {
          const [entry] = await tx.insert(privateCreditEntries).values({ id: uuidv7(now.getTime()), gymId, memberId, lessonTypeId: lot.lessonTypeId,
            kind: 'expire', credits: -lot.remaining, lotId: lot.id, createdAt: now }).onConflictDoNothing().returning();
          if (!entry) continue;
          await audit(tx, system(gymId), clock, 'privates.credits.expired', 'private_credit_entry', entry.id, entry);
          written++;
        }
        return written;
      });
    },
    /**
     * The member's usable private lesson credits per lesson type, the lots they come from in the order they are spent, and a
     * page of entries, newest first. A lot is unusable from its exact expiry instant, whether or not the expiry job has run.
     */
    async read(gymId: string, memberId: string, input: unknown) {
      const query = c.privateCreditsQuerySchema.parse(input);
      return scope(gymId, async tx => {
        await lockMemberPrivateCredits(tx, c.idSchema.parse(memberId));
        const now = clock.now(), lots = await privateLots(tx, memberId);
        const usable = lots.filter(lot => lot.remaining > 0 && (lot.expiresAt === null || lot.expiresAt > now));
        const where = eq(privateCreditEntries.memberId, memberId);
        const total = await tx.$count(privateCreditEntries, where);
        const entries = await tx.select().from(privateCreditEntries).where(where)
          .orderBy(desc(privateCreditEntries.createdAt), desc(privateCreditEntries.id)).limit(query.limit).offset(query.offset);
        const lotSale = new Map(lots.map(lot => [lot.id, lot.saleId]));
        const saleIds = [...new Set([...lots.map(lot => lot.saleId), ...entries.map(entry => entry.saleId)].filter((id): id is string => id !== null))];
        const sold = saleIds.length ? await tx.select({ saleId: privateLessonPackSales.id, invoiceId: invoices.id, number: invoices.number })
          .from(privateLessonPackSales).innerJoin(invoices, eq(invoices.id, privateLessonPackSales.invoiceId))
          .where(inArray(privateLessonPackSales.id, saleIds)) : [];
        const invoiceOf = new Map(sold.map(row => [row.saleId, row]));
        const invoice = (saleId: string | null) => {
          const row = saleId === null ? undefined : invoiceOf.get(saleId);
          return { invoiceId: row?.invoiceId ?? null, invoiceNumber: row?.number ?? null };
        };
        const typeIds = [...new Set(lots.map(lot => lot.lessonTypeId))];
        const types = typeIds.length ? await tx.select({ id: privateLessonTypes.id, name: privateLessonTypes.name }).from(privateLessonTypes)
          .where(inArray(privateLessonTypes.id, typeIds)).orderBy(asc(privateLessonTypes.name), asc(privateLessonTypes.id)) : [];
        return c.privateCreditsResponseSchema.parse({
          data: { memberId,
            balances: types.map(type => ({ lessonTypeId: type.id, lessonTypeName: type.name,
              balance: usable.filter(lot => lot.lessonTypeId === type.id).reduce((count, lot) => count + lot.remaining, 0) })),
            lots: usable.map(lot => ({ id: lot.id, lessonTypeId: lot.lessonTypeId, remaining: lot.remaining, expiresAt: lot.expiresAt?.toISOString() ?? null,
              createdAt: lot.createdAt.toISOString(), saleId: lot.saleId, ...invoice(lot.saleId) })),
            entries: entries.map(({ gymId: _gymId, ...entry }) => ({ ...entry, expiresAt: entry.expiresAt?.toISOString() ?? null,
              createdAt: entry.createdAt.toISOString(), ...invoice(entry.saleId ?? (entry.lotId ? lotSale.get(entry.lotId) ?? null : null)) })) },
          pagination: { limit: query.limit, offset: query.offset, total },
        });
      });
    },
  };
}
export type PrivatePackCredits = ReturnType<typeof createPrivatePackCredits>;

/** For the invoice transitions' `afterInvoicePaid`: grants a paid private lesson pack sale's credits, once. */
export const grantPrivatePackCredits = (gymId: string, invoiceId: string) => createPrivatePackCredits().grant(gymId, invoiceId);
