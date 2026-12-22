// SPDX-License-Identifier: AGPL-3.0-only
import type { invoices, forGym, Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { localDate } from '@plaingym/shared/time';
import type { MutationContext } from '../../core/interfaces/common.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { holdGymSettings } from '../settings/settings.js';
import { collection } from './collection.js';
import { paymentConflict } from './payments.errors.js';
import { issueOneOff, loadInvoice } from './payments.js';
import { invoiceText } from './runner/store.js';
import { lockSaleInvoices, returnedLessons, soldInvoiceId } from './sale-invoices.js';
import { audit } from './transitions/store.js';

export const collectedAgain = 'billing.invoice.collect_again';

type InvoiceRow = typeof invoices.$inferSelect;

/**
 * What the invoice page shows of it (`invoiceDetailSchema.collectAgain`); undefined for an invoice it doesn't concern.
 * Nothing is left to collect for a cancelled private lesson whose payment comes back.
 */
export async function collectAgainDetail(tx: Transaction, invoice: InvoiceRow) {
  const original = invoice.collectsInvoiceId ? await loadInvoice(tx, invoice.collectsInvoiceId) : invoice;
  const { made, reversed, leftCents } = await collection(tx, original);
  if (!made.length && !reversed) return undefined;
  const returned = leftCents > 0 && (await returnedLessons(tx, original.id)).length > 0;
  return { leftCents: returned ? 0 : leftCents, ...(original.id === invoice.id ? {} : { original: { id: original.id, number: original.number! } }),
    invoices: made.map(row => ({ id: row.id, number: row.number!, status: c.invoiceStatusSchema.parse(row.status), amountCents: row.amountCents })) };
}

/**
 * Makes the one-off invoice that collects reversed money again, on an owner's or admin's request. The original's lock makes
 * two requests ask for the money once. The locks of the invoices that already collect it make a refund of one either count
 * here or see the new invoice, so staff hear when that asks for too much (`settleReversals`). Nothing is charged or sent
 * here, and the charge run skips the new invoice (`eligibility`), so the member pays only what staff then charge, send a
 * link for or record.
 */
export function createCollectAgain({ scope, clock, settings }: { scope: typeof forGym; clock: Clock; settings: GymSettingsAccessor }) {
  return async (context: MutationContext, invoiceId: string, input: c.CollectAgainRequest) => {
    const request = c.collectAgainRequestSchema.parse(input), { timezone } = await settings.get(context.gymId);
    return scope(context.gymId, async tx => {
      await holdGymSettings(tx, context.gymId);
      const named = await loadInvoice(tx, invoiceId);
      const [original] = await lockSaleInvoices(tx, soldInvoiceId(named));
      const { leftCents } = await collection(tx, original);
      if (!leftCents) paymentConflict('nothing_to_collect', 'No reversed payment of this invoice is left to collect again');
      // A cancellation takes the original's lock too, so the lesson can't be cancelled between this and the new invoice.
      if ((await returnedLessons(tx, original.id)).length)
        paymentConflict('lesson_cancelled', 'This private lesson was cancelled and its payment comes back, so nothing is collected again');
      if (request.amountCents !== leftCents || request.currency !== original.currency)
        paymentConflict('collect_again_changed', 'The amount left to collect again has changed; check the invoice again');
      const description = (await invoiceText(tx, context.gymId)).t('billing/runner:collectAgain', { number: original.number! });
      const invoice = await issueOneOff(tx, context, clock, { householdId: original.householdId, dueOn: localDate(clock.now(), timezone),
        description, amountCents: leftCents, currency: request.currency, collectsInvoiceId: original.id }, []);
      await audit(tx, context, clock, collectedAgain, 'invoice', original.id, { invoiceId: invoice.id, ...request });
      return invoice;
    });
  };
}
