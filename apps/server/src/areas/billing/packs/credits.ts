// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, isNull, or } from 'drizzle-orm';
import { classCreditEntries, classPackSales, forGym, invoices, uuidv7 } from '@plaingym/db';
import { addDays, localDate, localMidnight } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../../core/clock.js';
import { gymSettingsAccessor } from '../../settings/settings.js';
import type { CatalogSettingsOptions } from '../catalog.js';
import { collectingInvoices, refundedInFull, soldInvoiceId } from '../sale-invoices.js';
import { audit, effect, hasCreditReversal, lockInvoice, systemContext as system } from '../transitions/store.js';
import { markLeadWon } from '../../leads/stages.js';
import { promoteWaitlistForMember, type PromotionNoticeOptions } from '../../bookings/bookings.js';
import { insertCreditMovements, lockMemberCredits } from './ledger.js';

/** Audited once per sale whose credits weren't granted because its member was erased before it was paid. */
export const creditsNotGranted = 'billing.credits.not_granted';

/** Invoice first, member second: every credit mutation serializes with the member's other ledger writes. */
export function createPackCredits(options: CatalogSettingsOptions & PromotionNoticeOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock, settings = options.settings ?? gymSettingsAccessor;
  return {
    async grant(gymId: string, invoiceId: string) {
      const gym = await settings.get(gymId);
      const granted = await scope(gymId, async tx => {
        const invoice = await lockInvoice(tx, invoiceId);
        if (!['paid', 'partially_refunded'].includes(invoice.status)) return;
        const sale = (await tx.select().from(classPackSales).where(eq(classPackSales.invoiceId, invoice.id)))[0];
        if (!sale) return;
        const member = await lockMemberCredits(tx, sale.memberId);
        // A failed full refund can reopen a paid invoice. It must not resurrect a skipped grant either.
        if (await hasCreditReversal(tx, invoice.id) || (await refundedInFull(tx, [invoice])).has(invoice.id)) return;
        if (!invoice.paidAt) throw new Error('Paid pack invoice has no payment time');
        // A member erased before the pack was paid can't use credits: staff are told, once, so they can refund the payer.
        if (member.anonymizedAt) {
          if (sale.creditsNotGrantedAt !== null) return;
          await tx.update(classPackSales).set({ creditsNotGrantedAt: clock.now() }).where(eq(classPackSales.id, sale.id));
          await audit(tx, system(gymId), clock, creditsNotGranted, 'class_pack_sale', sale.id, { invoiceId: invoice.id, credits: sale.credits });
          await effect(tx, system(gymId), clock, { kind: 'staff_notice', notice: 'credits_not_granted', invoiceId: invoice.id });
          return;
        }
        // Expiry counts from the later of the payment's local date and the grant's, so a backdated manual payment
        // never grants credits that have already expired.
        const paidOn = localDate(invoice.paidAt, gym.timezone), grantedOn = localDate(clock.now(), gym.timezone);
        const startsOn = paidOn > grantedOn ? paidOn : grantedOn;
        const expiresAt = sale.expiryDays === null ? null
          : localMidnight(addDays(startsOn, sale.expiryDays), gym.timezone);
        const [entry] = await tx.insert(classCreditEntries).values({ id: uuidv7(), gymId, memberId: sale.memberId,
          kind: 'grant', credits: sale.credits, saleId: sale.id, expiresAt, createdAt: clock.now() }).onConflictDoNothing().returning();
        if (!entry) return;
        await audit(tx, system(gymId), clock, 'billing.credits.granted', 'class_credit_entry', entry.id, entry);
        // A paid pack is a purchase, like a membership that starts: the buyer's lead is won.
        await markLeadWon(tx, { gymId, memberId: sale.memberId, actor: { kind: 'system' }, now: clock.now() });
        return sale.memberId;
      });
      // New credits may let the member book again: a prospect, or a pack holder whose credits ran out.
      if (granted) await promoteWaitlistForMember(gymId, granted, { scope, clock, notices: options.promotionNotices });
    },
    /**
     * Called only by the durable refund effect; a later failed refund never cancels this reversal. `invoiceId` is the
     * sale's invoice or one that collects its lost payment again. With any of those, now or when the effect was queued
     * (`collectedAgain`), credits go only once the sale stands refunded in full across all of them (`refundedInFull`).
     */
    async reverse(gymId: string, invoiceId: string, collectedAgain = false) {
      await scope(gymId, async tx => {
        const [named] = await tx.select({ id: invoices.id, collectsInvoiceId: invoices.collectsInvoiceId }).from(invoices).where(eq(invoices.id, invoiceId));
        const invoice = await lockInvoice(tx, named ? soldInvoiceId(named) : invoiceId);
        const sale = (await tx.select().from(classPackSales).where(eq(classPackSales.invoiceId, invoice.id)))[0];
        if (!sale) return;
        if ((collectedAgain || (await collectingInvoices(tx, [invoice.id])).length) && !(await refundedInFull(tx, [invoice])).has(invoice.id)) return;
        await lockMemberCredits(tx, sale.memberId);
        const grant = (await tx.select().from(classCreditEntries).where(and(eq(classCreditEntries.memberId, sale.memberId),
          eq(classCreditEntries.saleId, sale.id), eq(classCreditEntries.kind, 'grant'), isNull(classCreditEntries.lotId))))[0];
        if (!grant) return;
        const entries = await tx.select({ credits: classCreditEntries.credits }).from(classCreditEntries).where(and(
          eq(classCreditEntries.memberId, sale.memberId), or(eq(classCreditEntries.id, grant.id), eq(classCreditEntries.lotId, grant.id))));
        const remaining = entries.reduce((total, row) => total + row.credits, 0);
        if (remaining <= 0) return;
        const [entry] = await insertCreditMovements(tx, [{ id: uuidv7(), gymId, memberId: sale.memberId,
          kind: 'reverse', credits: -remaining, saleId: sale.id, lotId: grant.id, createdAt: clock.now() }], true);
        if (entry) await audit(tx, system(gymId), clock, 'billing.credits.reversed', 'class_credit_entry', entry.id, entry);
      });
    },
  };
}
