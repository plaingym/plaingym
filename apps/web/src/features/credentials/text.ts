// SPDX-License-Identifier: AGPL-3.0-only
import { addDays } from '@plaingym/shared/time';
import { ApiError } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';

type Values = Record<string, string | number>;
export const settingsText = (key: string, values?: Values) => t('credentials/settings:' + key, values);
export const recordsText = (key: string, values?: Values) => t('credentials/records:' + key, values);

export const revisionConflict = (error: unknown) => error instanceof ApiError && error.status === 409 && error.reason.includes('revision_conflict');

/** What went wrong saving a credential type, in words. */
export function typeFailure(error: unknown) {
  if (error instanceof ApiError) {
    if (error.reason.includes('name_taken')) return settingsText('nameTaken');
    if (error.reason.includes('in_use')) return settingsText('inUse');
    if (error.status === 403) return settingsText('forbidden');
    if (error.status === 400) return settingsText('invalid');
    if (error.status === 404 || error.status === 409) return settingsText('refused');
  }
  return settingsText('failed');
}

const recordReasons: Record<string, string> = {
  expiry_required: 'expiryRequired', no_expiry: 'noExpiryAllowed', dates: 'datesOrder', archived: 'typeArchived',
  anonymized: 'holderErased', holder: 'notFor', closed: 'closed',
  own_credential: 'ownCredential', renews_pending: 'renewsPending',
};
/** What went wrong saving a credential record, in words. */
export function recordFailure(error: unknown) {
  if (error instanceof ApiError) {
    const reason = error.reason.find(value => value in recordReasons);
    if (reason) return recordsText(recordReasons[reason]!);
    if (error.status === 404) return recordsText('notFound');
    if (error.status === 400) return recordsText('invalid');
  }
  return recordsText('failed');
}

/** The expiry a type's usual validity suggests: the day before the same date `months` later, on the month's last day when it's shorter. */
export function suggestedExpiry(issuedOn: string, months: number) {
  const [year, month, day] = issuedOn.split('-').map(Number) as [number, number, number];
  const index = month - 1 + months, targetYear = year + Math.floor(index / 12), targetMonth = index % 12 + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  const pad = (value: number, size = 2) => String(value).padStart(size, '0');
  return addDays(`${pad(targetYear, 4)}-${pad(targetMonth)}-${pad(Math.min(day, lastDay))}`, -1);
}
