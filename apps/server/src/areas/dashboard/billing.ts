// SPDX-License-Identifier: AGPL-3.0-only
import { billingDashboardWidgetSchema, billingDashboardResponseSchema, extensionDashboardWidgetSchema } from '@plaingym/shared/contracts';
import { AppError, canStaff } from '@plaingym/shared';
import { addDays, localDate, localMidnight } from '@plaingym/shared/time';
import { cardChargeIssue, formatMinorUnits } from '@plaingym/shared/money';
import { forGym, households, invoices } from '@plaingym/db';
import { and, asc, count, eq, exists, gt, inArray, lte, or } from 'drizzle-orm';
import { createContextTranslator, currentFormattingLocale } from '../../core/language.js';
import { logWarn } from '../../core/log.js';
import type { BillingDashboardWidget } from '@plaingym/shared/contracts';
import type { DashboardWidgetProvider } from '../../core/interfaces/extensions.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { assignmentInvoiceCondition } from '../billing/assignment-invoices.js';
import { skippedAmountCondition, readBillingTotals } from './billing.query.js';
import { createWidgetRegistry } from './widgets.js';
import type { DashboardContext } from './widgets.js';

export const createBillingWidgetRegistry = () => createWidgetRegistry(billingDashboardWidgetSchema);
const t = createContextTranslator();
/** How many gym days back, today included, the lost disputes widget looks. */
const lostDisputeDays = 30;

export interface BillingDashboardServices {
  scope?: typeof forGym;
  settings: GymSettingsAccessor;
  /**
   * Whether the gym has a Stripe key saved. While it answers false, every household pays at the gym, so the manual
   * payment list names every due invoice. Absent, or a throw, counts as a key saved.
   */
  paymentsConfigured?: (gymId: string) => Promise<boolean>;
}

/** Uses the dashboard's existing shortlist extension; collection and email behavior stay with billing. */
export function createSkippedCollectionsProvider(services: BillingDashboardServices):
DashboardWidgetProvider<ReturnType<typeof extensionDashboardWidgetSchema.parse>> {
  async function stripeSaved(gymId: string) {
    try { return await services.paymentsConfigured?.(gymId) ?? true; }
    catch (error) {
      logWarn('dashboard.billing.payments_read_failed', { gymId }, error);
      return true;
    }
  }
  return { id: 'billing.skipped-collections', permission: 'billing.read', order: 45, schema: extensionDashboardWidgetSchema,
    async read(context) {
      if (!canStaff(context.roles, 'billing.read')) throw new AppError('forbidden', 'Access denied');
      const gym = await services.settings.get(context.gymId), today = localDate(context.clock.now(), gym.timezone);
      const stripe = gym.billingEnabled && await stripeSaved(context.gymId);
      const { rows, total } = gym.billingEnabled ? await (services.scope ?? forGym)(context.gymId, async tx => {
        const manualHousehold = () => exists(tx.select({ id: households.id }).from(households)
          .where(and(eq(households.gymId, invoices.gymId), eq(households.id, invoices.householdId),
            eq(households.collection, 'manual'))));
        // Without a Stripe key every household pays at the gym, so every due invoice is listed, held or not. With one,
        // an invoice held for review is listed only when its household pays at the gym: staff collect it in person.
        const filter = and(eq(invoices.gymId, context.gymId), eq(invoices.currency, gym.currency),
          inArray(invoices.status, ['open', 'past_due']), gt(invoices.amountCents, 0),
          lte(invoices.dueOn, today), or(eq(invoices.kind, 'cycle'), assignmentInvoiceCondition(tx)),
          stripe ? or(and(eq(invoices.needsReview, false), or(skippedAmountCondition(gym.currency), manualHousehold())),
            and(eq(invoices.needsReview, true), manualHousehold())) : undefined);
        const [result] = await tx.select({ total: count() }).from(invoices).where(filter);
        const rows = await tx.select({ id: invoices.id, number: invoices.number, amountCents: invoices.amountCents,
          currency: invoices.currency, needsReview: invoices.needsReview })
          .from(invoices).where(filter).orderBy(asc(invoices.dueOn), asc(invoices.id)).limit(20);
        return { rows, total: result!.total };
      }) : { rows: [], total: 0 };
      if (!total) return null;
      return { id: 'billing.skipped-collections', titleKey: 'dashboard/billing:skippedCollections', status: 'ready', kind: 'count', count: total,
        items: rows.map(row => ({ href: `/admin/billing/invoices/${row.id}`,
          label: t('dashboard/billing:skippedCollection', { number: row.number ?? '', amount: formatMinorUnits(row.amountCents, row.currency, currentFormattingLocale()),
            reason: t('dashboard/billing:' + (row.needsReview ? 'held' : cardChargeIssue(row.amountCents, row.currency) ?? 'manual')) }) })) };
    },
  };
}
/** One aggregate snapshot after settings; projections never issue invoices. */
export function createBillingDashboardService(services: BillingDashboardServices) {
  return { async get(context: DashboardContext) {
    if (!canStaff(context.roles, 'billing.read')) throw new AppError('forbidden', 'Access denied');
    const now = context.clock.now(), gym = await services.settings.get(context.gymId);
    const from = localDate(now, gym.timezone), through = addDays(from, 6);
    const lostSince = localMidnight(addDays(from, 1 - lostDisputeDays), gym.timezone);
    const totals = await readBillingTotals(services.scope ?? forGym, context.gymId, gym.currency, from, through, lostSince);
    const money = (amountCents: number) => ({ amountCents, currency: gym.currency });
    // Dues or relevant invoices in another currency make the gym-currency totals wrong, so those widgets show as
    // unavailable (never an amount). Open disputes shows as unavailable too while one is open (its count holds no
    // amount), so an open dispute never looks like none; the cash owed back totals by currency and still shows.
    const widgets: BillingDashboardWidget[] = totals.mismatch ? [
      { id: 'mrr', titleKey: 'dashboard/billing:mrr', status: 'unavailable', money: money(0) },
      { id: 'past_due', titleKey: 'dashboard/billing:past_due', status: 'unavailable', money: money(0), invoiceCount: 0 },
      { id: 'upcoming_charges', titleKey: 'dashboard/billing:upcoming_charges', status: 'unavailable', money: money(0), invoiceCount: 0, from, through },
      ...(Number(totals.dispute_count) ? [{ id: 'disputes' as const, titleKey: 'dashboard/billing:disputes', status: 'unavailable' as const,
        money: money(0), count: Number(totals.dispute_count) }] : []),
    ] : [
      { id: 'mrr', titleKey: 'dashboard/billing:mrr', status: 'ready', money: money(Number(totals.mrr)) },
      { id: 'past_due', titleKey: 'dashboard/billing:past_due', status: 'ready', money: money(Number(totals.past_due)), invoiceCount: Number(totals.past_due_count) },
      { id: 'upcoming_charges', titleKey: 'dashboard/billing:upcoming_charges', status: 'ready', money: money(Number(totals.upcoming)), invoiceCount: Number(totals.upcoming_count), from, through },
      ...(Number(totals.dispute_count) ? [{ id: 'disputes' as const, titleKey: 'dashboard/billing:disputes', status: 'ready' as const,
        money: money(Number(totals.disputes)), count: Number(totals.dispute_count) }] : []),
    ];
    // What lost disputes took back totals by its own payments' currency: one in another leaves only this amount out.
    const lost = totals.lostDisputes, lostCount = lost.reduce((sum, row) => sum + row.count, 0);
    const lostReady = lost.every(row => row.currency === gym.currency);
    if (lostCount) widgets.push({ id: 'lost_disputes', titleKey: 'dashboard/billing:lost_disputes', status: lostReady ? 'ready' : 'unavailable',
      money: money(lostReady ? lost.reduce((sum, row) => sum + row.amountCents, 0) : 0), count: lostCount, days: lostDisputeDays });
    const registry = createBillingWidgetRegistry();
    registry.registerAll(widgets.map((widget): DashboardWidgetProvider<BillingDashboardWidget> => ({
      id: widget.id, permission: 'billing.read', schema: billingDashboardWidgetSchema,
      async read() { return widget; },
    })));
    const owed = totals.refundsOwed;
    const refundsOwed = owed.length ? { count: owed.reduce((sum, row) => sum + row.count, 0),
      totals: owed.map(row => ({ amountCents: row.amountCents, currency: row.currency })),
      invoices: totals.refundsOwedInvoices, invoiceCount: totals.refundsOwedInvoiceCount } : undefined;
    return billingDashboardResponseSchema.parse({ data: { generatedAt: now.toISOString(), currency: gym.currency,
      widgets: await registry.read(context), ...(refundsOwed ? { refundsOwed } : {}) } });
  } };
}
