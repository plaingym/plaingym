// SPDX-License-Identifier: AGPL-3.0-only
import { t } from '../../../lib/i18n.js';
import { ApiError } from '../../../lib/api.js';

export const text = (key: string, values?: Record<string, string | number>) => t('privates/catalog:' + key, values);
export const revisionConflict = (error: unknown) => error instanceof ApiError && error.status === 409 && error.reason.includes('revision_conflict');
export function failure(error: unknown) {
  if (error instanceof ApiError) {
    if (error.reason.includes('tax_rate_inactive')) return text('taxInactive');
    if (error.reason.includes('instructor_inactive')) return text('instructorInactive');
    if (error.status === 400) return text('invalidType');
    if (error.status === 409) return text('refused');
  }
  return text('error');
}
