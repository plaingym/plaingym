// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, exists, gt, inArray, isNotNull, isNull, lt, lte, notExists, notInArray, or, sum } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Self-join aliases of private_credit_entries and invoices for correlated lookups; no raw SQL.
import { alias } from 'drizzle-orm/pg-core';
import { auditEvents, forGym, invoices, members, privateBookings, privateCreditEntries, privateLessonPackSales,
  type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { clock as defaultClock } from '../../core/clock.js';
import { logError } from '../../core/log.js';
import type { JobRegistration } from '../../core/registry.js';
import type { CatalogOptions, CatalogSettingsOptions } from '../billing/catalog.js';
import { privateCreditReturnWithheld, refundedPrivateSales } from './credits.js';
import { createPrivatePackCredits, privateCreditsReversed, type PrivatePackCredits } from './packs.credits.js';

const pageSize = 100;
const lot = alias(privateCreditEntries, 'lot'), movement = alias(privateCreditEntries, 'movement');
const returned = alias(privateCreditEntries, 'returned'), again = alias(invoices, 'collecting_invoice');
const fresh = alias(privateCreditEntries, 'fresh');

/**
 * Whether the lot `of` has credits left: its own entry plus every entry on it (through the primary key and
 * `private_credit_entries_lot_idx`), summed above zero.
 */
const hasCreditsLeft = (tx: Transaction, of: typeof privateCreditEntries | typeof lot | typeof fresh) => gt(tx.select({ credits: sum(movement.credits) })
  .from(movement).where(and(eq(movement.gymId, of.gymId), or(eq(movement.id, of.id), eq(movement.lotId, of.id)))), 0);

/**
 * The sales whose reversal stands: more `reverse` than `reinstate` entries (`private_credit_entries_refund_sale_idx`).
 * Reversals and reinstatements alternate, each reinstatement putting back exactly what the reversal before it took, and
 * a reversal is written only with credits to take, so a sale's reversal stands exactly when those entries sum below zero.
 */
const standingSales = (tx: Transaction) => tx.select({ saleId: privateCreditEntries.saleId }).from(privateCreditEntries)
  .where(and(inArray(privateCreditEntries.kind, ['reverse', 'reinstate']), isNotNull(privateCreditEntries.saleId)))
  .groupBy(privateCreditEntries.saleId).having(lt(sum(privateCreditEntries.credits), 0));

/** In a query on `invoices`: the invoice's lost payment was collected again on one with one of these statuses. */
const collectedAgain = (tx: Transaction, statuses: string[]) => exists(tx.select({ id: again.id }).from(again)
  .where(and(eq(again.gymId, invoices.gymId), eq(again.collectsInvoiceId, invoices.id), inArray(again.status, statuses))));

/**
 * A page of sales, after `cursor`, refunded in full, whose reversal doesn't stand, and that have work left: credits left on
 * their lot or on a fresh lot standing in for one of its credits, or no reversal audit yet. A sale with the audit and
 * nothing left is settled and drops out in the query: while it stays refunded no credit comes back to its lot
 * (`returnPrivateCredit` refuses one). A reversal put back after its refund failed, then refunded in full again, leaves
 * credits on the lot, so the sale is due again.
 *
 * Refunded in full: by its invoice's status, or, when a lost payment was collected again, across all of its invoices
 * (`refundedInFull`), which only a sale with a refund on one of those can be.
 */
export async function reversalCandidates(tx: Transaction, cursor?: string) {
  const audited = tx.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.gymId, privateLessonPackSales.gymId),
    eq(auditEvents.action, privateCreditsReversed), eq(auditEvents.targetId, privateLessonPackSales.id)));
  const left = tx.select({ id: lot.id }).from(lot).where(and(eq(lot.gymId, privateLessonPackSales.gymId),
    eq(lot.saleId, privateLessonPackSales.id), eq(lot.kind, 'grant'), hasCreditsLeft(tx, lot)));
  // The fresh lots `freshLots` (`packs.credits.ts`) finds: granted after the cancellation of a lesson paid from the lot.
  const freshLeft = tx.select({ id: fresh.id }).from(lot)
    .innerJoin(movement, and(eq(movement.gymId, lot.gymId), eq(movement.lotId, lot.id), eq(movement.kind, 'use')))
    .innerJoin(fresh, and(eq(fresh.gymId, movement.gymId), eq(fresh.bookingId, movement.bookingId), eq(fresh.kind, 'grant')))
    .innerJoin(privateBookings, and(eq(privateBookings.gymId, fresh.gymId), eq(privateBookings.id, fresh.bookingId),
      lt(privateBookings.cancelledAt, fresh.createdAt)))
    .where(and(eq(lot.gymId, privateLessonPackSales.gymId), eq(lot.saleId, privateLessonPackSales.id), eq(lot.kind, 'grant'),
      hasCreditsLeft(tx, fresh)));
  const sales = await tx.select({ id: privateLessonPackSales.id }).from(privateLessonPackSales)
    .innerJoin(invoices, eq(invoices.id, privateLessonPackSales.invoiceId))
    .where(and(or(eq(invoices.status, 'refunded'), collectedAgain(tx, ['partially_refunded', 'refunded'])),
      notInArray(privateLessonPackSales.id, standingSales(tx)), or(notExists(audited), exists(left), exists(freshLeft)),
      cursor ? gt(privateLessonPackSales.id, cursor) : undefined))
    .orderBy(asc(privateLessonPackSales.id)).limit(pageSize);
  const refunded = await refundedPrivateSales(tx, sales.map(sale => sale.id));
  return { last: sales.at(-1)?.id, due: sales.map(sale => sale.id).filter(id => refunded.has(id)) };
}

/**
 * A page of sales, after `cursor`, whose invoice is paid (`paid` or `partially_refunded`) but whose credits were never
 * granted, with no standing reversal and a member who isn't erased: a full refund that ran before the grant and then
 * failed leaves only the failed refund's staff notice effect to grant them, and that effect may never run (exhausted
 * and dismissed, say). Each is granted once (`grant` is idempotent).
 */
export async function grantCandidates(tx: Transaction, cursor?: string) {
  const granted = tx.select({ id: lot.id }).from(lot).where(and(eq(lot.gymId, privateLessonPackSales.gymId),
    eq(lot.saleId, privateLessonPackSales.id), eq(lot.kind, 'grant')));
  const sales = await tx.select({ id: privateLessonPackSales.id, invoiceId: privateLessonPackSales.invoiceId }).from(privateLessonPackSales)
    .innerJoin(invoices, eq(invoices.id, privateLessonPackSales.invoiceId))
    .innerJoin(members, eq(members.id, privateLessonPackSales.memberId))
    .where(and(inArray(invoices.status, ['paid', 'partially_refunded']), isNull(members.anonymizedAt), notExists(granted),
      notInArray(privateLessonPackSales.id, standingSales(tx)), cursor ? gt(privateLessonPackSales.id, cursor) : undefined))
    .orderBy(asc(privateLessonPackSales.id)).limit(pageSize);
  // One whose lost payment was collected again can stand refunded in full while its own invoice still reads as paid.
  const refunded = await refundedPrivateSales(tx, sales.map(sale => sale.id));
  return { last: sales.at(-1)?.id, due: sales.filter(sale => !refunded.has(sale.id)).map(sale => sale.invoiceId) };
}

/**
 * A page of sales, after `cursor`, whose invoice is paid again (`paid` or `partially_refunded`: its full refund failed, or
 * one of an invoice that collects its lost payment again) and whose member isn't erased, with work left: a reversal that
 * stands, or a lesson cancelled while the invoice was refunded whose withheld credit (`privates.credits.return_withheld`)
 * hasn't come back: to the sale's lot, unexpired at `now`, or, once that expired and the gym cancelled the lesson, as a
 * fresh credit. Each is put back (`reinstate`), so a failed refund's staff notice effect that never ran can't leave
 * either taken.
 */
export async function reinstateCandidates(tx: Transaction, now: Date, cursor?: string) {
  const withheld = tx.select({ id: movement.id }).from(lot)
    .innerJoin(movement, and(eq(movement.gymId, lot.gymId), eq(movement.lotId, lot.id), eq(movement.kind, 'use')))
    .where(and(eq(lot.gymId, privateLessonPackSales.gymId), eq(lot.saleId, privateLessonPackSales.id), eq(lot.kind, 'grant'),
      or(isNull(lot.expiresAt), gt(lot.expiresAt, now), exists(tx.select({ id: privateBookings.id }).from(privateBookings)
        .where(and(eq(privateBookings.gymId, movement.gymId), eq(privateBookings.id, movement.bookingId),
          eq(privateBookings.cancelledByKind, 'gym'))))),
      notExists(tx.select({ id: fresh.id }).from(fresh).where(and(eq(fresh.gymId, movement.gymId),
        eq(fresh.bookingId, movement.bookingId), eq(fresh.kind, 'grant')))),
      exists(tx.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.gymId, movement.gymId),
        eq(auditEvents.action, privateCreditReturnWithheld), eq(auditEvents.targetId, movement.bookingId)))),
      notExists(tx.select({ id: returned.id }).from(returned).where(and(eq(returned.gymId, movement.gymId),
        eq(returned.lotId, lot.id), eq(returned.kind, 'return'), eq(returned.bookingId, movement.bookingId))))));
  const sales = await tx.select({ id: privateLessonPackSales.id }).from(privateLessonPackSales)
    .innerJoin(invoices, eq(invoices.id, privateLessonPackSales.invoiceId))
    .innerJoin(members, eq(members.id, privateLessonPackSales.memberId))
    .where(and(or(inArray(invoices.status, ['paid', 'partially_refunded']), collectedAgain(tx, ['paid', 'partially_refunded'])),
      isNull(members.anonymizedAt), or(inArray(privateLessonPackSales.id, standingSales(tx)), exists(withheld)),
      cursor ? gt(privateLessonPackSales.id, cursor) : undefined))
    .orderBy(asc(privateLessonPackSales.id)).limit(pageSize);
  const refunded = await refundedPrivateSales(tx, sales.map(sale => sale.id));
  return { last: sales.at(-1)?.id, due: sales.map(sale => sale.id).filter(id => !refunded.has(id)) };
}

/**
 * A page of lots, after `cursor`, past their expiry at `cutoff` with no `expire` entry and with credits left, and their
 * members: a sale's lot, and a lot a gym cancellation granted (tied to a booking, no sale). A used-up lot drops out in
 * the query; a credit given back to it later brings it back. The sale passes above find lots by their sale, so of the
 * lots tied to a booking they reach only the fresh ones a failed refund released (`freshLeft`).
 */
export async function expiryCandidates(tx: Transaction, cutoff: Date, cursor?: string) {
  const lots = await tx.select({ id: privateCreditEntries.id, memberId: privateCreditEntries.memberId })
    .from(privateCreditEntries).where(and(isNull(privateCreditEntries.lotId), lte(privateCreditEntries.expiresAt, cutoff),
      cursor ? gt(privateCreditEntries.id, cursor) : undefined,
      notInArray(privateCreditEntries.id, tx.select({ lotId: privateCreditEntries.lotId }).from(privateCreditEntries)
        .where(eq(privateCreditEntries.kind, 'expire'))), hasCreditsLeft(tx, privateCreditEntries)))
    .orderBy(asc(privateCreditEntries.id)).limit(pageSize);
  return { last: lots.at(-1)?.id, members: [...new Set(lots.map(row => row.memberId))] };
}

/** One pass of the sweep: pages of work, each item in its own call, an item that throws logged and skipped. */
type Page = { last: string | undefined; due: readonly string[] };
async function sweep(gymId: string, pass: string, scope: typeof forGym, page: (tx: Transaction, cursor?: string) => Promise<Page>,
  each: (id: string) => Promise<number | void>, failures: unknown[]) {
  let cursor: string | undefined, done = 0;
  for (;;) {
    const next = await scope(gymId, tx => page(tx, cursor));
    if (!next.last) return done;
    for (const id of next.due) {
      try { done += (await each(id)) ?? 0; } catch (error) {
        logError('privates.packs.sweep_failed', { gymId, pass, id }, error);
        failures.push(error);
      }
    }
    cursor = next.last;
  }
}

/**
 * Reverses every fully refunded sale's credits left, puts back every standing reversal whose refund failed (and the
 * credits withheld while that invoice was refunded), and grants every paid sale whose credits were never granted, one
 * short transaction (invoice lock, then member lock) per sale. A sale that throws is logged and skipped, so it never
 * stops the others or a later pass; the run then fails with the first error, so the job records it. Answers how many
 * sales it reversed.
 */
export function createPrivatePackReversal(options: CatalogSettingsOptions = {}, credits: PrivatePackCredits = createPrivatePackCredits(options)) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  return {
    async run(gymId: string) {
      const failures: unknown[] = [], now = clock.now();
      const reversed = await sweep(gymId, 'reverse', scope, reversalCandidates, saleId => credits.reverse(gymId, saleId), failures);
      await sweep(gymId, 'reinstate', scope, (tx, cursor) => reinstateCandidates(tx, now, cursor),
        saleId => credits.reinstate(gymId, saleId), failures);
      await sweep(gymId, 'grant', scope, grantCandidates, invoiceId => credits.grant(gymId, invoiceId), failures);
      if (failures.length) throw failures[0];
      return reversed;
    },
  };
}

/** Expires every lot past its expiry, one short transaction and member lock per member, in bounded pages. */
export function createPrivateCreditExpiry(options: CatalogOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock, credits = createPrivatePackCredits(options);
  return {
    async run(gymId: string) {
      const cutoff = clock.now();
      let cursor: string | undefined, expired = 0;
      for (;;) {
        const page = await scope(gymId, tx => expiryCandidates(tx, cutoff, cursor));
        if (!page.last) return expired;
        for (const memberId of page.members) expired += await credits.expire(gymId, memberId);
        cursor = page.last;
      }
    },
  };
}

/**
 * Both run while the gym has private lessons off too, in the gym's batch lane: a refund still takes its credits back, a
 * failed one still puts them back, and a lot still expires. The scheduler evaluates the cron in each gym's timezone and
 * supplies that gym's clock.
 */
export function createPrivatePackJobs(options: CatalogSettingsOptions = {}): readonly JobRegistration[] {
  const withClock = (clock: Clock): CatalogSettingsOptions => ({ ...options, clock: options.clock ?? clock });
  return [
    { id: 'privates.packs.reverse', cron: '*/15 * * * *', lane: 'batch', async handler(_payload, context) {
      await createPrivatePackReversal(withClock(context.clock)).run(context.gymId);
    } },
    { id: 'privates.credits.expire', cron: '9 0 * * *', lane: 'batch', async handler(_payload, context) {
      await createPrivateCreditExpiry(withClock(context.clock)).run(context.gymId);
    } },
  ];
}
export const jobs: readonly JobRegistration[] = createPrivatePackJobs();
