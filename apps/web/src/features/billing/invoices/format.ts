// SPDX-License-Identifier: AGPL-3.0-only
import type { Translator } from '@plaingym/shared';
import type { InvoiceStatus } from '@plaingym/shared/contracts';
import { t } from '../../../lib/i18n.js';
export const text: Translator = (key, values) => t('billing/payments:' + key, values);
/** One badge tone per invoice status, on the list and the invoice alike. */
export function statusTone(status: InvoiceStatus) {
  return status === 'paid' ? 'success' : status === 'past_due' ? 'destructive'
    : status === 'partially_refunded' ? 'warning' : status === 'open' ? 'default' : 'muted';
}
/**
 * Whether the list and the invoice show a review hold: only while the invoice is open or past due, or has a payment
 * processing that can still fail. Voiding or paying a held invoice leaves its `needsReview` flag set, with nothing
 * left to hold or release.
 */
export function showsReviewHold(invoice: { status: InvoiceStatus; needsReview: boolean }) {
  return invoice.needsReview && (invoice.status === 'open' || invoice.status === 'processing' || invoice.status === 'past_due');
}
export { amountInputPattern, money, minorUnitsToInput, parseMinorUnits } from '../catalog/format.js';
