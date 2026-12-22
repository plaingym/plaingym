// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, sum } from 'drizzle-orm';
import { auditEvents, forGym, invoices, payments, privateBookings, privateCreditEntries, privateLessonPackSales, privateLessonTypes, refunds,
  uuidv7, type Transaction } from '@plaingym/db';
import * as c from '@plaingym/shared/contracts';
import { addDays, localDate, localMidnight } from '@plaingym/shared/time';
import type { Clock } from '@plaingym/shared';
import { clock as defaultClock } from '../../core/clock.js';
import { notFound, type MutationContext } from '../../core/interfaces/common.js';
import { gymSettingsAccessor } from '../settings/settings.js';
import type { CatalogSettingsOptions } from '../billing/catalog.js';
import { paymentConflict } from '../billing/payments.errors.js';
import { refundedInFull, saleInvoices as invoicesOfSale } from '../billing/sale-invoices.js';
import { audit, effect, lockInvoice, recorded, systemContext as system, type InvoiceRow } from '../billing/transitions/store.js';
import { markLeadWon } from '../leads/stages.js';
import { readPrivateLessonRules } from '../settings/private-lessons.js';
import { lockMemberPrivateCredits, privateCreditReturnWithheld, returnPrivateCredit, saleReversal, type PrivateCreditEntry } from './credits.js';
import { packText as t } from './packs.js';

/** Audited once per sale whose member was erased before it was paid: staff refund the payer. */
export const privateCreditsNotGranted = 'privates.credits.not_granted';
/** Audited on the sale for every reversal after a full refund, also one that found no credits left to take back. */
export const privateCreditsReversed = 'privates.credits.reversed';
/** Audited on the sale each time a failed full refund's standing reversal is put back on its lot. */
export const privateCreditsReinstated = 'privates.credits.reinstated';
/**
 * Audited on the sale when a failed full refund that reversed nothing gives back the credits of lessons cancelled while
 * its invoice was refunded.
 */
export const privateCreditsWithheldReturned = 'privates.credits.withheld_returned';
/** Audited on the `remove` entry each time staff remove unused credits; its reason stays only on the entry, which erasure blanks. */
export const privateCreditsRemoved = 'privates.credits.removed';
/** The invoice transitions' audit of a refund that failed after it was reported successful. */
const refundReversed = 'billing.refund.reversed';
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

/** The invoice of each of these sales, for a staff view of their lots and entries. */
async function saleInvoices(tx: Transaction, saleIds: readonly (string | null)[]) {
  const ids = [...new Set(saleIds.filter((id): id is string => id !== null))];
  const sold = ids.length ? await tx.select({ saleId: privateLessonPackSales.id, invoiceId: invoices.id, number: invoices.number })
    .from(privateLessonPackSales).innerJoin(invoices, eq(invoices.id, privateLessonPackSales.invoiceId))
    .where(inArray(privateLessonPackSales.id, ids)) : [];
  const invoiceOf = new Map(sold.map(row => [row.saleId, row]));
  return (saleId: string | null) => {
    const row = saleId === null ? undefined : invoiceOf.get(saleId);
    return { invoiceId: row?.invoiceId ?? null, invoiceNumber: row?.number ?? null };
  };
}
const entryView = ({ gymId: _gymId, ...entry }: PrivateCreditEntry, invoice: { invoiceId: string | null; invoiceNumber: number | null }) =>
  ({ ...entry, expiresAt: entry.expiresAt?.toISOString() ?? null, createdAt: entry.createdAt.toISOString(), ...invoice });

/**
 * What a failed full refund's reversal took back from a sale's lot, whether it has been put back, whether that lot had
 * expired when it was (the credits are back on it but can't be used), and how many fresh credits were given with it for
 * lessons the gym cancelled.
 */
export interface PrivateRefundCredits { credits: number; reinstated: boolean; expired?: boolean; fresh?: number }
type ReinstatedAudit = { refundId?: string | null; entryId: string; credits: number; expired?: boolean };
type PackSale = typeof privateLessonPackSales.$inferSelect;

/** The lot a sale's grant opened. */
const saleLot = async (tx: Transaction, saleId: string) => (await tx.select({ id: privateCreditEntries.id,
  expiresAt: privateCreditEntries.expiresAt }).from(privateCreditEntries)
  .where(and(eq(privateCreditEntries.saleId, saleId), eq(privateCreditEntries.kind, 'grant'))))[0];

/**
 * The fresh lots that stand in for credits of this sale's lot: each granted to a lesson the gym cancelled while the sale
 * stood refunded, once that refund failed and the lot had expired. Such a lot is written after its lesson's cancellation,
 * unlike the one a gym cancellation grants itself, which is written with it and stays the member's whatever happens to
 * the pack.
 */
function freshLots(tx: Transaction, saleLotId: string) {
  const spent = tx.select({ bookingId: privateCreditEntries.bookingId }).from(privateCreditEntries)
    .where(and(eq(privateCreditEntries.lotId, saleLotId), eq(privateCreditEntries.kind, 'use')));
  return tx.select({ id: privateCreditEntries.id, createdAt: privateCreditEntries.createdAt }).from(privateCreditEntries)
    .innerJoin(privateBookings, eq(privateBookings.id, privateCreditEntries.bookingId))
    .where(and(eq(privateCreditEntries.kind, 'grant'), inArray(privateCreditEntries.bookingId, spent),
      lt(privateBookings.cancelledAt, privateCreditEntries.createdAt)));
}

/** How many fresh lots were granted together with the reinstatement entry `entryId` of this sale. */
async function freshGranted(tx: Transaction, saleId: string, entryId: string) {
  const lot = await saleLot(tx, saleId);
  const [entry] = await tx.select({ createdAt: privateCreditEntries.createdAt }).from(privateCreditEntries)
    .where(eq(privateCreditEntries.id, entryId));
  if (!lot || !entry) return 0;
  return (await freshLots(tx, lot.id)).filter(row => row.createdAt.getTime() === entry.createdAt.getTime()).length;
}

const reinstatedAudits = async (tx: Transaction, saleId: string) => (await tx.select({ after: auditEvents.after }).from(auditEvents)
  .where(and(eq(auditEvents.action, privateCreditsReinstated), eq(auditEvents.targetId, saleId)))).map(row => row.after as ReinstatedAudit);

/**
 * After a full refund that reversed a private lesson pack sale's credits fails and its invoice is no longer refunded in
 * full, puts the standing reversal back on the sale's lot: one `reinstate` entry of exactly what it took, and the
 * `privates.credits.reinstated` audit. A sale reversed again later can be put back again. Credits used before the
 * reversal stay used; a lesson cancelled while it stood gets the credit it was refused (`privates.credits.return_withheld`)
 * and reads as returned. With the lot expired, only a lesson the gym cancelled gets one: a fresh credit, as a gym
 * cancellation of an expired credit gives, which a later full refund takes back while unused. A member erased since gets
 * nothing back. `invoice` is the sale's own,
 * also when the refund that failed was of one that collected its lost payment again, and the caller holds its lock (the
 * member lock comes second). The audit's `refundId` is the refund whose failure undid the full refund
 * (see `reversedRefund`), whichever caller puts the credits back: the `refund_failed` staff notice effect or the
 * reversal sweep.
 *
 * Answers, for the notice of `refundId`: what the standing reversal took and that it stays; what was put back, when
 * the reinstatement is that refund's (by this call or an earlier one), with the fresh credits it gave; or nothing.
 */
export async function reinstatePrivateCredits(tx: Transaction, gymId: string, clock: Clock, invoice: InvoiceRow, refundId?: string)
  : Promise<PrivateRefundCredits | undefined> {
  const [sale] = await tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.invoiceId, invoice.id));
  if (!sale) return undefined;
  const done = await putBack(tx, gymId, clock, invoice, sale);
  if (done && !done.reinstated) return { credits: done.credits, reinstated: false };
  if (!refundId) return undefined;
  const after = done ? (done.refundId === refundId ? done : undefined)
    : (await reinstatedAudits(tx, sale.id)).find(row => row.refundId === refundId);
  if (!after) return undefined;
  const fresh = await freshGranted(tx, sale.id, after.entryId!);
  return { credits: after.credits, reinstated: true, expired: after.expired ?? false, ...(fresh ? { fresh } : {}) };
}

/**
 * Puts back the sale's standing reversal when its invoice is paid again and its member isn't erased. Takes the member
 * lock; the caller holds the invoice lock. Answers nothing when no reversal stands; with the invoice paid again it then
 * gives back the credits withheld while the invoice was refunded (`returnUnreversed`).
 */
async function putBack(tx: Transaction, gymId: string, clock: Clock, invoice: InvoiceRow, sale: PackSale)
  : Promise<{ credits: number; reinstated: boolean; expired?: boolean; refundId?: string | null; entryId?: string } | undefined> {
  const member = await lockMemberPrivateCredits(tx, sale.memberId);
  const reversal = await saleReversal(tx, sale.id);
  // A refunded invoice can still have its money held by one that collected its lost payment again.
  const paidAgain = ['paid', 'partially_refunded', 'refunded'].includes(invoice.status) && !member.anonymizedAt
    && !(await refundedInFull(tx, [invoice])).has(invoice.id);
  if (!reversal.standing) {
    if (paidAgain) await returnUnreversed(tx, gymId, clock, invoice, sale);
    return undefined;
  }
  const credits = reversal.outstanding;
  if (!paidAgain) return { credits, reinstated: false };
  const now = clock.now();
  const lots = await tx.select({ expiresAt: privateCreditEntries.expiresAt }).from(privateCreditEntries)
    .where(inArray(privateCreditEntries.id, reversal.taken.map(taken => taken.lotId)));
  // Unusable from its exact expiry instant, as usablePrivateLots counts it: the nightly expiry takes what is put back.
  const expired = lots.every(lot => lot.expiresAt !== null && lot.expiresAt <= now);
  const refundId = await reversedRefund(tx, invoice.id, sale.id);
  const [entry] = await tx.insert(privateCreditEntries).values(reversal.taken.map(taken => ({ id: uuidv7(now.getTime()), gymId,
    memberId: sale.memberId, lessonTypeId: taken.lessonTypeId, kind: 'reinstate' as const, credits: taken.credits, lotId: taken.lotId,
    saleId: sale.id, createdAt: now }))).returning();
  // A reversal is written only for a sale whose grant opened a lot.
  const lot = (await saleLot(tx, sale.id))!;
  const bookingIds = await returnWithheldCredits(tx, gymId, lot, now);
  await audit(tx, system(gymId), clock, privateCreditsReinstated, 'private_lesson_pack_sale', sale.id,
    { invoiceId: invoice.id, refundId, lotId: lot.id, entryId: entry!.id, credits, returned: bookingIds.length, bookingIds, expired });
  return { credits, reinstated: true, expired, refundId, entryId: entry!.id };
}

/**
 * With no reversal standing and the invoice paid again, gives back the credit of each lesson cancelled while the
 * invoice was refunded in full (a reversal that found nothing left took nothing to put back; with the lot expired, a
 * fresh one for a lesson the gym cancelled), and audits `privates.credits.withheld_returned` when it gave any back.
 */
async function returnUnreversed(tx: Transaction, gymId: string, clock: Clock, invoice: InvoiceRow, sale: PackSale) {
  const lot = await saleLot(tx, sale.id);
  if (!lot) return;
  const bookingIds = await returnWithheldCredits(tx, gymId, lot, clock.now());
  if (bookingIds.length) await audit(tx, system(gymId), clock, privateCreditsWithheldReturned, 'private_lesson_pack_sale', sale.id,
    { invoiceId: invoice.id, lotId: lot.id, returned: bookingIds.length, bookingIds });
}

/**
 * The refund a standing reversal is put back for: the first refund of the sale's invoices whose success was reversed
 * (`billing.refund.reversed`) at or after the reversal was written and that no earlier reinstatement of the sale names.
 * A refund that never succeeded has no such audit, so it is never the one. Null when none matches.
 */
async function reversedRefund(tx: Transaction, invoiceId: string, saleId: string) {
  const [standing] = await tx.select({ createdAt: privateCreditEntries.createdAt }).from(privateCreditEntries)
    .where(and(eq(privateCreditEntries.saleId, saleId), eq(privateCreditEntries.kind, 'reverse')))
    .orderBy(desc(privateCreditEntries.createdAt), desc(privateCreditEntries.id)).limit(1);
  if (!standing) return null;
  const named = new Set((await reinstatedAudits(tx, saleId)).map(row => row.refundId));
  const sale = (await invoicesOfSale(tx, invoiceId)).map(row => row.id);
  const failed = await tx.select({ refundId: auditEvents.targetId }).from(auditEvents)
    .innerJoin(refunds, eq(refunds.id, auditEvents.targetId)).innerJoin(payments, eq(payments.id, refunds.paymentId))
    .where(and(eq(auditEvents.action, refundReversed), eq(auditEvents.targetType, 'refund'), inArray(payments.invoiceId, sale),
      gte(auditEvents.createdAt, standing.createdAt)))
    .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id));
  return failed.find(row => !named.has(row.refundId))?.refundId ?? null;
}

/**
 * Writes the `return` each lesson cancelled while the lot's sale stood reversed was refused, and marks each such booking
 * as returned (`cancelReturned`, with a new revision), without telling the member again. Once the lot has expired, a
 * credit given back to it could never be used: each lesson the gym cancelled gets the fresh credit its cancellation
 * would have granted (`returnPrivateCredit`), once, and a lesson cancelled for the member gets none. Answers the
 * bookings it gave a credit.
 */
async function returnWithheldCredits(tx: Transaction, gymId: string, lot: { id: string; expiresAt: Date | null }, now: Date) {
  const moves = await tx.select().from(privateCreditEntries)
    .where(and(eq(privateCreditEntries.lotId, lot.id), inArray(privateCreditEntries.kind, ['use', 'return'])));
  const returnedBookings = new Set(moves.filter(row => row.kind === 'return').map(row => row.bookingId));
  const open = moves.filter(row => row.kind === 'use' && !returnedBookings.has(row.bookingId));
  if (!open.length) return [];
  const withheld = new Set((await tx.select({ bookingId: auditEvents.targetId }).from(auditEvents).where(and(
    eq(auditEvents.action, privateCreditReturnWithheld), inArray(auditEvents.targetId, open.map(row => row.bookingId!)))))
    .map(row => row.bookingId));
  let due = open.filter(row => withheld.has(row.bookingId!));
  const expired = lot.expiresAt !== null && lot.expiresAt <= now;
  if (expired && due.length) {
    const ids = due.map(row => row.bookingId!);
    const byGym = new Set((await tx.select({ id: privateBookings.id }).from(privateBookings)
      .where(and(inArray(privateBookings.id, ids), eq(privateBookings.cancelledByKind, 'gym')))).map(row => row.id));
    const granted = new Set((await tx.select({ bookingId: privateCreditEntries.bookingId }).from(privateCreditEntries)
      .where(and(eq(privateCreditEntries.kind, 'grant'), inArray(privateCreditEntries.bookingId, ids)))).map(row => row.bookingId));
    due = due.filter(row => byGym.has(row.bookingId!) && !granted.has(row.bookingId));
  }
  const rules = expired && due.length ? await readPrivateLessonRules(tx, gymId) : undefined;
  const written: string[] = [];
  for (const use of due) {
    if (rules) {
      if (await returnPrivateCredit(tx, { gymId, bookingId: use.bookingId!, now, by: 'gym', timezone: rules.timezone }) !== true) continue;
    } else {
      const [entry] = await tx.insert(privateCreditEntries).values({ id: uuidv7(now.getTime()), gymId, memberId: use.memberId,
        lessonTypeId: use.lessonTypeId, kind: 'return', credits: 1, lotId: lot.id, bookingId: use.bookingId, createdAt: now })
        .onConflictDoNothing().returning();
      if (!entry) continue;
    }
    written.push(use.bookingId!);
    // The booking lock comes last in the private lesson lock order (invoice, household, member, instructor, booking).
    const [booking] = await tx.select({ revision: privateBookings.revision, cancelReturned: privateBookings.cancelReturned })
      .from(privateBookings).where(eq(privateBookings.id, use.bookingId!)).for('update');
    if (booking && booking.cancelReturned === false)
      await tx.update(privateBookings).set({ cancelReturned: true, revision: booking.revision + 1 })
        .where(eq(privateBookings.id, use.bookingId!));
  }
  return written;
}

/**
 * Private lesson pack credits: the grant once a sale's invoice is paid, the reversal after its full refund, the expiry of
 * a member's lots, and the staff read. Each takes the invoice lock before the member lock (the private lesson lock order),
 * and only `private_credit_entries` is written: class credits are never read or changed here.
 */
export function createPrivatePackCredits(options: CatalogSettingsOptions = {}) {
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
        // A failed full refund can return the invoice to paid: its staff notice effect or the reversal sweep puts a
        // standing reversal back (`reinstatePrivateCredits`), so a grant never writes reversed credits a second time. A reversal that found no
        // lot wrote no entry, so it doesn't block the grant once the invoice is paid again.
        if ((await saleReversal(tx, sale.id)).standing || (await refundedInFull(tx, [invoice])).has(invoice.id)) return;
        if (!invoice.paidAt) throw new Error('Paid private lesson pack invoice has no payment time');
        // A member erased before the pack was paid can't use credits: staff are told, once, so they can refund the payer.
        if (member.anonymizedAt) {
          if (await recorded(tx, privateCreditsNotGranted, sale.id)) return;
          await audit(tx, system(gymId), clock, privateCreditsNotGranted, 'private_lesson_pack_sale', sale.id,
            { invoiceId: invoice.id, lessonTypeId: sale.lessonTypeId, lessons: sale.lessons });
          await effect(tx, system(gymId), clock, { kind: 'staff_notice', notice: 'private_credits_not_granted', invoiceId: invoice.id });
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
        if (!entry) return;
        await audit(tx, system(gymId), clock, 'privates.credits.granted', 'private_credit_entry', entry.id, entry);
        // A paid pack is a purchase, as a class pack is: the buyer's lead is won.
        await markLeadWon(tx, { gymId, memberId: sale.memberId, actor: { kind: 'system' }, now });
      });
    },
    /**
     * Puts back a sale's standing reversal once its invoice is paid again (`reinstatePrivateCredits`), for the reversal
     * sweep: a failed full refund's staff notice effect that never ran it (exhausted and dismissed, say) can't leave the
     * credits taken. Answers 1 when it put them back.
     */
    async reinstate(gymId: string, saleId: string) {
      return scope(gymId, async tx => {
        const [found] = await tx.select({ invoiceId: privateLessonPackSales.invoiceId }).from(privateLessonPackSales)
          .where(eq(privateLessonPackSales.id, saleId));
        if (!found) return 0;
        const invoice = await lockInvoice(tx, found.invoiceId);
        const sale = (await tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.id, saleId)))[0]!;
        return (await putBack(tx, gymId, clock, invoice, sale))?.reinstated ? 1 : 0;
      });
    },
    /**
     * After a sale is refunded in full (`refundedInFull`, so also through the invoices that collected its lost payment
     * again, and never by a lost dispute), takes back what is left of its lot and of the fresh lots that stand in for its
     * credits (`freshLots`): one `reverse` entry each, unless a reversal already stands (one put back after its refund
     * failed doesn't, so a later full refund reverses again). Used and expired credits stay used. With nothing left it
     * writes no entry, only the audit (once). Answers 1 when it reversed.
     */
    async reverse(gymId: string, saleId: string) {
      return scope(gymId, async tx => {
        const [found] = await tx.select({ invoiceId: privateLessonPackSales.invoiceId }).from(privateLessonPackSales)
          .where(eq(privateLessonPackSales.id, saleId));
        if (!found) return 0;
        const invoice = await lockInvoice(tx, found.invoiceId);
        if (!(await refundedInFull(tx, [invoice])).has(invoice.id)) return 0;
        const sale = (await tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.id, saleId)))[0]!;
        await lockMemberPrivateCredits(tx, sale.memberId);
        if ((await saleReversal(tx, sale.id)).standing) return 0;
        const sold = await saleLot(tx, sale.id);
        const fresh = new Set(sold ? (await freshLots(tx, sold.id)).map(row => row.id) : []);
        const left = (await privateLots(tx, sale.memberId))
          .filter(row => (row.saleId === sale.id || fresh.has(row.id)) && row.remaining > 0);
        const now = clock.now();
        // While a fresh credit can still be used, it is taken back without the pack's expired ones, which the nightly expiry
        // writes off: so a reversal never mixes usable and expired credits, and its notice can say which it put back.
        const usable = left.filter(row => row.expiresAt === null || row.expiresAt > now);
        let reversed = 0;
        for (const lot of usable.some(row => fresh.has(row.id)) ? usable : left) {
          const [entry] = await tx.insert(privateCreditEntries).values({ id: uuidv7(now.getTime()), gymId, memberId: sale.memberId,
            lessonTypeId: lot.lessonTypeId, kind: 'reverse', credits: -lot.remaining, lotId: lot.id, saleId: sale.id, createdAt: now })
            .onConflictDoNothing().returning();
          if (!entry) continue;
          await audit(tx, system(gymId), clock, privateCreditsReversed, 'private_lesson_pack_sale', sale.id,
            { invoiceId: invoice.id, lotId: lot.id, entryId: entry.id, credits: entry.credits });
          reversed = 1;
        }
        if (left.length || await recorded(tx, privateCreditsReversed, sale.id)) return reversed;
        await audit(tx, system(gymId), clock, privateCreditsReversed, 'private_lesson_pack_sale', sale.id,
          { invoiceId: invoice.id, lotId: sold?.id ?? null, entryId: null, credits: 0 });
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
     * Staff take unused credits off one of the member's lots (a sale's, or a gym cancellation's) for good: one `remove`
     * entry with the staff user and the reason, and its audit. No money is refunded and the member isn't told. The request
     * ID is the entry's ID, so a retry answers the entry it wrote, also once the lot is used up or expired; with other
     * values it is refused. The member's credit lock keeps a removal apart from a booking, a refund's reversal and another
     * removal, so a lot never goes below zero. A refund's reversal then takes only what is left, and puts back only that.
     */
    async remove(context: MutationContext, memberId: string, input: unknown) {
      const request = c.removePrivateCreditsRequestSchema.parse(input), { gymId, actor } = context;
      const id = request.requestId.toLowerCase(), lotId = request.lotId.toLowerCase();
      const reused = (): never => paymentConflict('request_id_reused', t('privates/packs:removalReused'));
      return scope(gymId, async tx => {
        const member = await lockMemberPrivateCredits(tx, c.idSchema.parse(memberId));
        if (member.anonymizedAt) notFound();
        const lot = (await privateLots(tx, member.id)).find(row => row.id === lotId);
        let [entry] = await tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.id, id));
        if (entry) {
          if (entry.kind !== 'remove' || entry.memberId !== member.id || entry.lotId !== lotId || entry.credits !== -request.credits
            || entry.reason !== request.reason) reused();
        } else {
          if (!lot) notFound();
          const now = clock.now();
          if (lot.expiresAt && lot.expiresAt <= now) paymentConflict('credits_expired', t('privates/packs:removalExpired'));
          if (lot.remaining < request.credits) paymentConflict('insufficient_credits', t('privates/packs:removalInsufficient'));
          [entry] = await tx.insert(privateCreditEntries).values({ id, gymId, memberId: member.id, lessonTypeId: lot.lessonTypeId, kind: 'remove',
            credits: -request.credits, lotId, reason: request.reason, createdBy: actor.kind === 'user' ? actor.userId : null, createdAt: now })
            .onConflictDoNothing().returning();
          // Another member's request, or a row this gym can't see, took the ID first.
          if (!entry) return reused();
          await audit(tx, context, clock, privateCreditsRemoved, 'private_credit_entry', entry.id,
            { memberId: member.id, lessonTypeId: lot.lessonTypeId, lotId, saleId: lot.saleId, credits: entry.credits });
        }
        const saleId = lot?.saleId ?? null;
        return c.privateCreditEntrySchema.parse(entryView(entry, (await saleInvoices(tx, [saleId]))(saleId)));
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
        const invoice = await saleInvoices(tx, [...lots.map(lot => lot.saleId), ...entries.map(entry => entry.saleId)]);
        const typeIds = [...new Set(lots.map(lot => lot.lessonTypeId))];
        const types = typeIds.length ? await tx.select({ id: privateLessonTypes.id, name: privateLessonTypes.name }).from(privateLessonTypes)
          .where(inArray(privateLessonTypes.id, typeIds)).orderBy(asc(privateLessonTypes.name), asc(privateLessonTypes.id)) : [];
        return c.privateCreditsResponseSchema.parse({
          data: { memberId,
            balances: types.map(type => ({ lessonTypeId: type.id, lessonTypeName: type.name,
              balance: usable.filter(lot => lot.lessonTypeId === type.id).reduce((count, lot) => count + lot.remaining, 0) })),
            lots: usable.map(lot => ({ id: lot.id, lessonTypeId: lot.lessonTypeId, remaining: lot.remaining, expiresAt: lot.expiresAt?.toISOString() ?? null,
              createdAt: lot.createdAt.toISOString(), saleId: lot.saleId, ...invoice(lot.saleId) })),
            entries: entries.map(entry => entryView(entry, invoice(entry.saleId ?? (entry.lotId ? lotSale.get(entry.lotId) ?? null : null)))) },
          pagination: { limit: query.limit, offset: query.offset, total },
        });
      });
    },
  };
}
export type PrivatePackCredits = ReturnType<typeof createPrivatePackCredits>;

/** For the invoice transitions' `afterInvoicePaid`: grants a paid private lesson pack sale's credits, once. */
export const grantPrivatePackCredits = (gymId: string, invoiceId: string) => createPrivatePackCredits().grant(gymId, invoiceId);
