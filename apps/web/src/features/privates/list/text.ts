// SPDX-License-Identifier: AGPL-3.0-only
import { privateCancelEffect, privateCancelOutcomeFor, type PrivateCancelEffect, type StaffPrivateBooking } from '@plaingym/shared/contracts';
import { t } from '../../../lib/i18n.js';

export const text = (key: string, values?: Record<string, string | number>) => t('privates/list:' + key, values);
/**
 * What a cancelled booking's cancellation did, from what it recorded and its invoice now; null for any other booking. A
 * credit not returned whose pack had expired by the cancellation reads as expired.
 */
export function recordedEffect(booking: StaffPrivateBooking): PrivateCancelEffect | null {
  if (booking.status !== 'cancelled' || booking.cancelReturned === null) return null;
  if (!booking.cancelReturned && booking.payment === 'credit' && booking.creditExpired) return 'expired';
  return privateCancelEffect(privateCancelOutcomeFor(booking.cancelReturned, booking.payment, booking.invoiceStatus), booking.payment, booking.invoiceStatus);
}
