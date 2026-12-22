// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
import { invoiceDisputeRecords, invoices, payments, type forGym, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { localDate } from '@plaingym/shared/time';
import type { MutationContext } from '../../core/interfaces/common.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { holdGymSettings } from '../settings/settings.js';
import { paymentConflict } from './payments.errors.js';
import { issueOneOff, loadInvoice } from './payments.js';
import { invoiceText } from './runner/store.js';
import { returnedLessons } from './sale-invoices.js';
import { audit } from './transitions/store.js';

export const collectedAgain = 'billing.invoice.collect_again';

type InvoiceRow = typeof invoices.$inferSelect;

/**
 * The invoice a lost dispute first reversed (`original`), the one-offs staff made to collect that money again, oldest
 * first, and what is left to collect: everything reversed on all of them, since such a one-off can be disputed too, less
 * what those that aren't void ask for. A paid one that staff refunded stays counted: they gave that money back themselves.
 * A reversed test payment moved no money, so a live gym never collects it, and a one-off made for it in test mode takes
 * nothing off what is left of the others.
 */
async function collection(tx: Transaction, original: InvoiceRow) {
  const made = await tx.select().from(invoices).where(eq(invoices.collectsInvoiceId, original.id)).orderBy(asc(invoices.number));
  const taken = await tx.select({ amountCents: invoiceDisputeRecords.reversedAmountCents, reference: payments.reference }).from(invoiceDisputeRecords)
    .innerJoin(payments, eq(payments.id, invoiceDisputeRecords.paymentId))
    .where(and(inArray(invoiceDisputeRecords.invoiceId, [original.id, ...made.map(row => row.id)]), eq(payments.accepted, true)));
  const total = (test: boolean) => taken.filter(row => (row.reference === c.stripeTestPaymentReference) === test)
    .reduce((sum, row) => sum + (row.amountCents ?? 0), 0);
  const asked = made.filter(row => row.status !== 'void').reduce((sum, row) => sum + row.amountCents, 0);
  const reversed = total(false);
  return { made, reversed, leftCents: Math.max(0, reversed - Math.max(0, asked - total(true))) };
}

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
 * two requests ask for the money once. Nothing is charged or sent here, and the charge run skips the new invoice
 * (`eligibility`), so the member pays only what staff then charge, send a link for or record.
 */
export function createCollectAgain({ scope, clock, settings }: { scope: typeof forGym; clock: Clock; settings: GymSettingsAccessor }) {
  return async (context: MutationContext, invoiceId: string, input: c.CollectAgainRequest) => {
    const request = c.collectAgainRequestSchema.parse(input), { timezone } = await settings.get(context.gymId);
    return scope(context.gymId, async tx => {
      await holdGymSettings(tx, context.gymId);
      const named = await loadInvoice(tx, invoiceId);
      const original = await loadInvoice(tx, named.collectsInvoiceId ?? named.id, true);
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
