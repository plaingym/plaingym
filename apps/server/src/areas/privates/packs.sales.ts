// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, inArray, isNotNull } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- One isolated JSON text extraction finds a continued sale's audit by its request ID, and one advisory lock serializes a request ID, inside forGym only.
import { sql } from 'drizzle-orm';
import { auditEvents, databaseCode, forGym, households, invoices, members, paymentAttempts, privateLessonPackSales, privateLessonPacks,
  privateLessonPackTaxRates, uuidv7, type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { cardChargeIssue } from '@plaingym/shared/money';
import { clock as defaultClock } from '../../core/clock.js';
import { createContextTranslator } from '../../core/language.js';
import { logError } from '../../core/log.js';
import { notFound, type MutationContext } from '../../core/interfaces/common.js';
import type { InvoiceTransitions } from '../../core/interfaces/invoice-transitions.js';
import { gymSettingsAccessor } from '../settings/settings.js';
import { catalogAudit, type CatalogSettingsOptions } from '../billing/catalog.js';
import { issueOneOff, presentInvoice } from '../billing/payments.js';
import { paymentConflict } from '../billing/payments.errors.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { memberWriteScope } from '../members/member-write.js';
import { lockLessonType, packText as t } from './packs.js';
import portalMessages from '../../../../../locales/en/privates/portal-packs.json' with { type: 'json' };

const portalText = createContextTranslator({ 'privates/portal-packs': portalMessages });
/** An invoice in one of these states is still to be paid, so its portal sale is the one a repeated purchase continues. */
const unpaid = ['open', 'past_due', 'processing'];

/**
 * The household's latest unpaid portal sale (one with a request ID; the desk's have none) of each pack to the member: the
 * sale's invoice, the household's own, still `open`, `past_due` or `processing`, and whether a payment attempt of that
 * invoice is still `pending`. Keyed by pack ID; packs without one are left out.
 */
export async function unpaidPortalSales(tx: Transaction, query: { householdId: string; memberId: string; packIds: readonly string[] }) {
  const found = new Map<string, { saleId: string; invoice: typeof invoices.$inferSelect; pendingAttempt: boolean }>();
  if (!query.packIds.length) return found;
  const rows = await tx.select({ saleId: privateLessonPackSales.id, packId: privateLessonPackSales.packId, invoice: invoices }).from(privateLessonPackSales)
    .innerJoin(invoices, eq(invoices.id, privateLessonPackSales.invoiceId))
    .where(and(eq(privateLessonPackSales.householdId, query.householdId), eq(invoices.householdId, query.householdId),
      eq(privateLessonPackSales.memberId, query.memberId), inArray(privateLessonPackSales.packId, [...query.packIds]),
      isNotNull(privateLessonPackSales.requestId), inArray(invoices.status, unpaid)))
    .orderBy(desc(privateLessonPackSales.createdAt), desc(privateLessonPackSales.id));
  const latest = new Map<string, { saleId: string; invoice: typeof invoices.$inferSelect }>();
  for (const row of rows) if (!latest.has(row.packId)) latest.set(row.packId, { saleId: row.saleId, invoice: row.invoice });
  if (!latest.size) return found;
  const pending = new Set((await tx.select({ invoiceId: paymentAttempts.invoiceId }).from(paymentAttempts)
    .where(and(inArray(paymentAttempts.invoiceId, [...latest.values()].map(sale => sale.invoice.id)), eq(paymentAttempts.status, 'pending'))))
    .map(row => row.invoiceId));
  for (const [packId, sale] of latest) found.set(packId, { ...sale, pendingAttempt: pending.has(sale.invoice.id) });
  return found;
}

/** The audit a purchase that continued an earlier portal sale writes on that sale, recording its own request ID. */
export const privatePackContinued = 'privates.pack.continued';

/** The sale a purchase with this request ID continued (its `privates.pack.continued` audit), if one did. */
async function continuedSaleId(tx: Transaction, gymId: string, requestId: string) {
  const [audit] = await tx.select({ saleId: auditEvents.targetId }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    eq(auditEvents.action, privatePackContinued), eq(auditEvents.targetType, 'private_lesson_pack_sale'),
    sql`${auditEvents.after}->>'requestId' = ${requestId}`)).orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id)).limit(1);
  return audit?.saleId;
}

/** Serializes every sale of this gym that names this request ID, before its first lookup, so one ID is recorded once. */
async function lockPackRequest(tx: Transaction, gymId: string, requestId: string) {
  // eslint-disable-next-line database/system-tables -- Transaction-scoped advisory lock only, with the gym and request ID bound as data.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'privates.pack.request:' + gymId + ':' + requestId}, 0))`);
}

export interface PrivatePackSalesOptions extends CatalogSettingsOptions {
  /** The runtime's publishing transitions, so a zero-total sale's paid effect is queued at once. */
  transitions?: Pick<InvoiceTransitions, 'settleZero'>;
}
export interface PrivatePackSaleRequest {
  /** A caller that may send the same sale twice (a retried request) names it; the second finds the first sale's invoice. */
  requestId?: string;
  /**
   * A household buying for one of its own members (the portal) names itself. The sale then answers 404, writing nothing,
   * when the member isn't in that household or is cancelled as the sale locks them, and refuses (409, writing nothing) a
   * taxed total a card can't pay, since that household pays by card. Staff sales leave it out.
   */
  householdId?: string;
  /**
   * With both `householdId` and `requestId`: while the household's latest portal sale of the pack to the member is unpaid,
   * answer that sale's invoice instead of selling again (409 `payment_processing` while a payment of it is in flight, 409
   * `invoice_held` while it is held for review), and record the request ID on that sale with a `privates.pack.continued`
   * audit, so its retry finds that invoice also once it is paid. Decided with the member row locked `FOR UPDATE`, so two
   * purchases at once leave one unpaid sale, and every send of one request ID, for any member, decides after the one before
   * it, so the ID is recorded once.
   */
  continueUnpaid?: boolean;
}

/**
 * The sale with this request ID, or the one a purchase with it continued, when it was made for the same member and pack
 * (409 `request_id_reused` otherwise): its invoice, whatever its status, so a retry answers as its first call did. A
 * household's request finds only its own sales: another household's answers 404, telling it nothing.
 */
async function replayed(tx: Transaction, gymId: string, requestId: string, memberId: string, packId: string, householdId: string | undefined) {
  let [sale] = await tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.requestId, requestId));
  if (!sale) {
    const continued = await continuedSaleId(tx, gymId, requestId);
    if (continued) [sale] = await tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.id, continued));
  }
  if (!sale) return undefined;
  if (householdId && sale.householdId !== householdId) notFound();
  if (sale.memberId !== memberId || sale.packId !== packId) paymentConflict('request_id_reused', t('privates/packs:requestReused'));
  return presentInvoice((await tx.select().from(invoices).where(eq(invoices.id, sale.invoiceId)))[0]!);
}

/**
 * Sells a private lesson pack as a one-off invoice to the member's household. The invoice, its lines, the sale (which keeps
 * the lesson type, lessons and expiry it was sold with) and their audits commit together; credits come only once it is paid.
 */
export function createPrivatePackSalesService(options: PrivatePackSalesOptions = {}) {
  const scope = memberWriteScope(options.scope ?? forGym), clock = options.clock ?? defaultClock;
  const settings = options.settings ?? gymSettingsAccessor;
  const transitions = options.transitions ?? createInvoiceTransitions({ scope, clock });
  /** A request ID's sends take its advisory lock first (`lockPackRequest`). */
  async function issue(context: MutationContext, packId: string, request: c.SellPrivatePackRequest,
    sale: { requestId: string | undefined; householdId: string | undefined; continueUnpaid: boolean }, currency: string) {
    const { requestId, householdId } = sale, continues = sale.continueUnpaid && householdId !== undefined && requestId !== undefined;
    return scope(context.gymId, async tx => {
      if (requestId) await lockPackRequest(tx, context.gymId, requestId);
      if (requestId) {
        const existing = await replayed(tx, context.gymId, requestId, request.memberId, packId, householdId);
        // A household's retry answers as its first call did: another household's invoice is not its own.
        if (existing && householdId && existing.householdId !== householdId) notFound();
        if (existing) return { invoice: existing, replay: true };
      }
      const recipient = (await tx.select({ householdId: members.householdId }).from(members).where(eq(members.id, request.memberId)))[0]
        ?? notFound();
      // Household before member, as erasure locks them; then recheck the member didn't move while this waited.
      const household = (await tx.select({ id: households.id }).from(households).where(eq(households.id, recipient.householdId)).for('share'))[0];
      if (!household) throw new AppError('conflict', 'The household changed while waiting to save');
      // A purchase that may continue an unpaid sale takes the member exclusively, so two at once decide one after the other.
      const memberQuery = tx.select().from(members).where(eq(members.id, request.memberId));
      const member = (await (continues ? memberQuery.for('update') : memberQuery.for('share')))[0];
      if (!member) throw new AppError('conflict', 'The member changed while waiting to save');
      if (member.anonymizedAt || member.householdId !== household.id) notFound();
      // A household buys only for its own members as they are now, and not for a cancelled one (its list leaves them out).
      if (householdId && (member.householdId !== householdId || member.status === 'cancelled')) notFound();
      const pack = (await tx.select().from(privateLessonPacks).where(eq(privateLessonPacks.id, packId)).for('share'))[0] ?? notFound();
      const type = await lockLessonType(tx, pack.lessonTypeId);
      if (!pack.active) paymentConflict('pack_inactive', t('privates/packs:inactive'));
      if (!type.active) paymentConflict('lesson_type_inactive', t('privates/packs:lessonTypeInactive'));
      if (pack.currency !== currency) paymentConflict('currency_mismatch', t('privates/packs:currencyMismatch'));
      if (continues) {
        // Rechecked under the member lock: a send of this request that waited on its lock finds what the one before it recorded
        // (its sale, or the sale it continued) and answers alike, also once that invoice was paid meanwhile.
        const recorded = await replayed(tx, context.gymId, requestId!, request.memberId, pack.id, householdId);
        if (recorded) return { invoice: recorded, replay: true };
        // A purchase left at Checkout leaves its invoice unpaid: buying again pays that one, so nothing is issued twice.
        const earlier = (await unpaidPortalSales(tx, { householdId: householdId!, memberId: request.memberId, packIds: [pack.id] })).get(pack.id);
        if (earlier) {
          if (earlier.invoice.status === 'processing' || earlier.pendingAttempt)
            paymentConflict('payment_processing', portalText('privates/portal-packs:processing'));
          if (earlier.invoice.needsReview) paymentConflict('invoice_held', portalText('privates/portal-packs:held'));
          // The continuing request ID is recorded on the sale, so its retry finds this invoice also once it is paid. Checked
          // above under the request's and the member's locks, it has no sale or audit yet, so this writes its one audit.
          await catalogAudit(tx, context, clock, privatePackContinued, 'private_lesson_pack_sale', earlier.saleId, undefined,
            { requestId, invoiceId: earlier.invoice.id });
          return { invoice: presentInvoice(earlier.invoice), replay: true };
        }
      }
      const links = async () => (await tx.select({ id: privateLessonPackTaxRates.taxRateId }).from(privateLessonPackTaxRates)
        .where(eq(privateLessonPackTaxRates.packId, pack.id))).map(row => row.id);
      const invoice = await issueOneOff(tx, context, clock, { householdId: member.householdId, currency: c.currencySchema.parse(pack.currency),
        dueOn: request.dueOn, description: pack.name, amountCents: pack.amountCents }, await links(), links);
      // Taxes can make a card-payable price an unpayable total; refusing here rolls the invoice back with the sale.
      const unpayable = householdId ? cardChargeIssue(invoice.amountCents, invoice.currency) : null;
      if (unpayable) paymentConflict(unpayable, t('privates/packs:notOnline'));
      const now = clock.now();
      const [sale] = await tx.insert(privateLessonPackSales).values({ id: uuidv7(now.getTime()), gymId: context.gymId, invoiceId: invoice.id,
        householdId: invoice.householdId, memberId: member.id, packId: pack.id, lessonTypeId: pack.lessonTypeId, lessons: pack.lessons,
        expiryDays: pack.expiryDays, requestId: requestId ?? null, createdAt: now }).returning();
      await catalogAudit(tx, context, clock, 'privates.pack.sold', 'private_lesson_pack_sale', sale!.id, undefined, sale);
      return { invoice, replay: false };
    });
  }
  return {
    async sell(context: MutationContext, packId: string, input: unknown, sale: PrivatePackSaleRequest = {}) {
      const request = c.sellPrivatePackRequestSchema.parse(input), id = c.idSchema.parse(packId);
      const parsed = { requestId: sale.requestId === undefined ? undefined : c.idSchema.parse(sale.requestId),
        householdId: sale.householdId === undefined ? undefined : c.idSchema.parse(sale.householdId), continueUnpaid: sale.continueUnpaid === true };
      const { currency } = await settings.get(context.gymId);
      const issued = await issue(context, id, request, parsed, currency).catch(async (error: unknown) => {
        // A fallback: sends of one request take its lock first, but one that still lost the request key finds the other's sale.
        if (!parsed.requestId || databaseCode(error) !== '23505') throw error;
        return issue(context, id, request, parsed, currency);
      });
      // The sale commits before its paid effect can run; the hourly transitions sweep settles an interrupted zero-total sale.
      if (issued.invoice.amountCents === 0 && issued.invoice.status === 'open') {
        try { return { ...issued.invoice, ...(await transitions.settleZero(context, { invoiceId: issued.invoice.id })).invoice }; }
        catch (error) { logError('privates.packs.settle_failed', { gymId: context.gymId, invoiceId: issued.invoice.id }, error); }
      }
      return issued.invoice;
    },
  };
}
export type PrivatePackSalesService = ReturnType<typeof createPrivatePackSalesService>;
