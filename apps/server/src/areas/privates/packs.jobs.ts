// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, notInArray, sum } from 'drizzle-orm';
import { auditEvents, forGym, invoices, members, privateCreditEntries, privateLessonPackSales, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { clock as defaultClock } from '../../core/clock.js';
import type { JobRegistration } from '../../core/registry.js';
import type { CatalogOptions } from '../billing/catalog.js';
import { createPrivatePackCredits, privateCreditsReversed } from './packs.credits.js';

const pageSize = 100;

/** What is left of each lot, by lot ID. */
async function remainders(tx: Transaction, lots: readonly { id: string; credits: number }[]) {
  if (!lots.length) return new Map<string, number>();
  const moved = await tx.select({ lotId: privateCreditEntries.lotId, credits: sum(privateCreditEntries.credits) }).from(privateCreditEntries)
    .where(inArray(privateCreditEntries.lotId, lots.map(lot => lot.id))).groupBy(privateCreditEntries.lotId);
  const totals = new Map(moved.map(row => [row.lotId!, Number(row.credits)]));
  return new Map(lots.map(lot => [lot.id, lot.credits + (totals.get(lot.id) ?? 0)]));
}

/**
 * The sales whose reversal stands: more `reverse` than `reinstate` entries (`private_credit_entries_refund_sale_idx`).
 * Reversals and reinstatements alternate, each reinstatement putting back exactly what the reversal before it took, and
 * a reversal is written only with credits to take, so a sale's reversal stands exactly when those entries sum below zero.
 */
const standingSales = (tx: Transaction) => tx.select({ saleId: privateCreditEntries.saleId }).from(privateCreditEntries)
  .where(and(inArray(privateCreditEntries.kind, ['reverse', 'reinstate']), isNotNull(privateCreditEntries.saleId)))
  .groupBy(privateCreditEntries.saleId).having(lt(sum(privateCreditEntries.credits), 0));

/**
 * A page of sales, after `cursor`, whose invoice is refunded in full and whose reversal doesn't stand (a settled sale
 * drops out in the query), and of those the ones with work left: credits left on their lot, or no reversal audit yet. A
 * credit given back to a lot after a reversal that found none left, or a reversal put back after its refund failed,
 * makes its sale due again.
 */
export async function reversalCandidates(tx: Transaction, cursor?: string) {
  const sales = await tx.select({ id: privateLessonPackSales.id }).from(privateLessonPackSales)
    .innerJoin(invoices, eq(invoices.id, privateLessonPackSales.invoiceId))
    .where(and(eq(invoices.status, 'refunded'), notInArray(privateLessonPackSales.id, standingSales(tx)),
      cursor ? gt(privateLessonPackSales.id, cursor) : undefined))
    .orderBy(asc(privateLessonPackSales.id)).limit(pageSize);
  if (!sales.length) return { last: undefined, due: [] };
  const ids = sales.map(sale => sale.id);
  const grants = await tx.select({ id: privateCreditEntries.id, saleId: privateCreditEntries.saleId, credits: privateCreditEntries.credits })
    .from(privateCreditEntries).where(and(inArray(privateCreditEntries.saleId, ids), eq(privateCreditEntries.kind, 'grant')));
  const left = await remainders(tx, grants);
  const audited = new Set((await tx.select({ id: auditEvents.targetId }).from(auditEvents)
    .where(and(eq(auditEvents.action, privateCreditsReversed), inArray(auditEvents.targetId, ids)))).map(row => row.id));
  const due = ids.filter(id => {
    const grant = grants.find(row => row.saleId === id);
    return (grant !== undefined && left.get(grant.id)! > 0) || !audited.has(id);
  });
  return { last: sales.at(-1)!.id, due };
}

/**
 * A page of sales, after `cursor`, whose reversal stands though their invoice is paid again (`paid` or
 * `partially_refunded`: its full refund failed) and whose member isn't erased: each is put back.
 */
export async function reinstateCandidates(tx: Transaction, cursor?: string) {
  const sales = await tx.select({ id: privateLessonPackSales.id }).from(privateLessonPackSales)
    .innerJoin(invoices, eq(invoices.id, privateLessonPackSales.invoiceId))
    .innerJoin(members, eq(members.id, privateLessonPackSales.memberId))
    .where(and(inArray(invoices.status, ['paid', 'partially_refunded']), isNull(members.anonymizedAt),
      inArray(privateLessonPackSales.id, standingSales(tx)), cursor ? gt(privateLessonPackSales.id, cursor) : undefined))
    .orderBy(asc(privateLessonPackSales.id)).limit(pageSize);
  return { last: sales.at(-1)?.id, due: sales.map(sale => sale.id) };
}

/**
 * A page of lots, after `cursor`, past their expiry at `cutoff` with no `expire` entry, and the members of those with credits
 * left. A used-up lot never gets an expiry entry, so it stays in the scan; a credit given back to it later is still found.
 */
export async function expiryCandidates(tx: Transaction, cutoff: Date, cursor?: string) {
  const lots = await tx.select({ id: privateCreditEntries.id, memberId: privateCreditEntries.memberId, credits: privateCreditEntries.credits })
    .from(privateCreditEntries).where(and(isNull(privateCreditEntries.lotId), lte(privateCreditEntries.expiresAt, cutoff),
      cursor ? gt(privateCreditEntries.id, cursor) : undefined,
      notInArray(privateCreditEntries.id, tx.select({ lotId: privateCreditEntries.lotId }).from(privateCreditEntries)
        .where(eq(privateCreditEntries.kind, 'expire')))))
    .orderBy(asc(privateCreditEntries.id)).limit(pageSize);
  if (!lots.length) return { last: undefined, members: [] };
  const left = await remainders(tx, lots);
  return { last: lots.at(-1)!.id, members: [...new Set(lots.filter(lot => left.get(lot.id)! > 0).map(lot => lot.memberId))] };
}

/**
 * Reverses every fully refunded sale's credits left, then puts back every standing reversal whose refund failed, one
 * short transaction (invoice lock, then member lock) per sale. Answers how many sales it reversed.
 */
export function createPrivatePackReversal(options: CatalogOptions = {}) {
  const scope = options.scope ?? forGym, credits = createPrivatePackCredits(options);
  return {
    async run(gymId: string) {
      let cursor: string | undefined, reversed = 0;
      for (;;) {
        const page = await scope(gymId, tx => reversalCandidates(tx, cursor));
        if (!page.last) break;
        for (const saleId of page.due) reversed += await credits.reverse(gymId, saleId);
        cursor = page.last;
      }
      cursor = undefined;
      for (;;) {
        const page = await scope(gymId, tx => reinstateCandidates(tx, cursor));
        if (!page.last) return reversed;
        for (const saleId of page.due) await credits.reinstate(gymId, saleId);
        cursor = page.last;
      }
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
export function createPrivatePackJobs(options: CatalogOptions = {}): readonly JobRegistration[] {
  const withClock = (clock: Clock): CatalogOptions => ({ ...options, clock: options.clock ?? clock });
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
