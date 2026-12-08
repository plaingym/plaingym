// SPDX-License-Identifier: AGPL-3.0-only
import { and, countDistinct, desc, eq, exists, isNotNull, isNull, notExists, or } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Extract the Checkout intent ID from gym-scoped audits, and compare it with the intent table's.
import { sql } from 'drizzle-orm';
import { auditEvents, forGym, invoicePaymentIntents, invoices, payments } from '@plaingym/db';
import { AppError, canStaff } from '@plaingym/shared';
import { extensionDashboardWidgetSchema } from '@plaingym/shared/contracts';
import type { z } from 'zod';
import type { DashboardWidgetProvider } from '../../../core/interfaces/extensions.js';
import { checkoutReviewAction, lateProcessingResolved } from '../runner/reconciliation.js';
import { latestTestSwitchId } from '../stripe-writes.js';

const widgetId = 'billing.checkout-debits';

export function createCheckoutDebitReviewProvider(options: { scope?: typeof forGym } = {}): DashboardWidgetProvider<z.infer<typeof extensionDashboardWidgetSchema>> {
  const scope = options.scope ?? forGym;
  return { id: widgetId, permission: 'billing.read', order: 41, schema: extensionDashboardWidgetSchema,
    async read(context) {
      if (!canStaff(context.roles, 'billing.read')) throw new AppError('forbidden', 'Access denied');
      const [total] = await scope(context.gymId, async tx => {
        // Like the sweep, a late debit from Stripe test mode cleared by a switch to live is never read again.
        const switched = await latestTestSwitchId(tx, context.gymId);
        const auditedIntentId = sql<string>`${auditEvents.after}->>'paymentIntentId'`;
        const findings = tx.select({ invoiceId: auditEvents.targetId, intentId: auditedIntentId.as('checkout_review_intent_id') })
          .from(auditEvents).where(and(eq(auditEvents.gymId, context.gymId), eq(auditEvents.targetType, 'invoice'),
            eq(auditEvents.action, checkoutReviewAction), isNotNull(auditedIntentId))).as('checkout_review_findings');
        const matchingAudit = and(eq(auditEvents.gymId, invoices.gymId), eq(auditEvents.targetType, 'invoice'),
          eq(auditEvents.targetId, invoices.id), eq(auditedIntentId, findings.intentId));
        // The table's switch, as in the sweep: the audit catch-up can move a debit's row to a later one than its audit names.
        const late = tx.select({ id: invoicePaymentIntents.id }).from(invoicePaymentIntents)
          .where(and(eq(invoicePaymentIntents.gymId, invoices.gymId), eq(invoicePaymentIntents.invoiceId, invoices.id),
            eq(invoicePaymentIntents.kind, 'late'), sql`${invoicePaymentIntents.paymentIntentId} = ${findings.intentId}`,
            switched === null ? isNull(invoicePaymentIntents.stripeTestSwitchId) : eq(invoicePaymentIntents.stripeTestSwitchId, switched)));
        const resolved = tx.select({ id: auditEvents.id }).from(auditEvents)
          .where(and(matchingAudit, eq(auditEvents.action, lateProcessingResolved)));
        const paid = tx.select({ id: payments.id }).from(payments)
          .where(and(eq(payments.gymId, invoices.gymId), eq(payments.paymentIntentId, findings.intentId)));
        // An invoice without a processing row counts any finding; otherwise only its latest processing intent does. The
        // latest comes from the table, as in the sweep: the numbers in the audits can repeat.
        const processingRow = and(eq(invoicePaymentIntents.gymId, invoices.gymId), eq(invoicePaymentIntents.invoiceId, invoices.id),
          eq(invoicePaymentIntents.kind, 'processing'));
        const anyProcessing = tx.select({ id: invoicePaymentIntents.id }).from(invoicePaymentIntents).where(processingRow);
        const latestProcessingIntent = tx.select({ intentId: invoicePaymentIntents.paymentIntentId }).from(invoicePaymentIntents)
          .where(processingRow).orderBy(desc(invoicePaymentIntents.sequence)).limit(1);
        const processing = and(eq(invoices.status, 'processing'),
          or(notExists(anyProcessing), sql`${findings.intentId} = ${latestProcessingIntent}`));
        return tx.select({ count: countDistinct(invoices.id) }).from(invoices)
          .innerJoin(findings, eq(findings.invoiceId, invoices.id))
          .where(and(eq(invoices.gymId, context.gymId), notExists(paid),
            or(processing, and(exists(late), notExists(resolved)))));
      });
      if (!total!.count) return null;
      return { id: widgetId, titleKey: 'billing/alerts:checkoutDebitsTitle', status: 'ready', kind: 'count', count: total!.count };
    },
  };
}
