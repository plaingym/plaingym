// SPDX-License-Identifier: AGPL-3.0-only
import { t } from '../../../lib/i18n.js';
import { ApiError } from '../../../lib/api.js';

export const text = (key: string, values?: Record<string, string | number>) => t('privates/packs:' + key, values);
export function failure(error: unknown) {
  if (error instanceof ApiError) {
    if (error.reason.includes('currency_mismatch')) return text('currencyMismatchScreen');
    if (error.reason.includes('tax_inactive') || error.reason.includes('tax_rate_inactive')) return text('taxInactiveScreen');
    if (error.reason.includes('lesson_type_inactive')) return text('lessonTypeInactiveScreen');
    if (error.reason.includes('pack_inactive')) return text('packInactiveScreen');
    if (error.reason.includes('insufficient_credits')) return text('removalInsufficient');
    if (error.reason.includes('credits_expired')) return text('removalExpired');
    if (error.reason.includes('request_id_reused')) return text('removalDone');
    if (error.status === 409) return text('refused');
  }
  return text('error');
}
