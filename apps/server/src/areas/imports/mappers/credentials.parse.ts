// SPDX-License-Identifier: AGPL-3.0-only
import { isCalendarDate } from '@plaingym/shared/time';
import type { ImportIssue, ImportPlanRequest, ImportTargetField } from '@plaingym/shared/contracts';
import { t } from '../pipeline.messages.js';
import { csvValue, type CsvRow } from '../pipeline.csv.js';
import { normalize, type Identity } from './memberships.parse.js';

export { normalize, type Identity };
/** One credential row as written in the file, before any gym data is read. */
export interface CredentialSource {
  rowNumber: number; identity: Identity; type: string; number: string | null;
  issuedOn: string | null; expiresOn: string | null; issues: ImportIssue[];
}
export const message = (key: string, values?: Record<string, string | number>) => t('imports/credentials:' + key, values);
export const MAX_NUMBER_LENGTH = 100;

/**
 * Reads one row: a member by email, or by both names and date of birth; a credential type's name or ID; and the
 * record's number and dates. Checks that need the gym's types and members happen in the mapper.
 */
export function parseCredential(row: CsvRow, plan: ImportPlanRequest): CredentialSource {
  const columns = new Map(plan.mapping.map(item => [item.targetField, item.sourceColumn]));
  const read = (field: ImportTargetField) => csvValue(row, columns.get(field) ?? '').trim();
  const issues: ImportIssue[] = [];
  const fail = (field: ImportTargetField, code: ImportIssue['code'], key: string) => issues.push({
    rowNumber: row.rowNumber, column: columns.get(field) ?? null, code, message: message(key),
  });
  const identity = { email: normalize(read('email')), firstName: normalize(read('firstName')),
    lastName: normalize(read('lastName')), dateOfBirth: read('dateOfBirth') };
  if (identity.dateOfBirth && !isCalendarDate(identity.dateOfBirth)) fail('dateOfBirth', 'invalid_value', 'invalidDate');
  // A name alone is too weak to put a credential on someone: without an email, both names and the birth date.
  else if (!identity.email && !(identity.firstName && identity.lastName && identity.dateOfBirth))
    fail('email', 'missing_required', 'missingMember');
  const type = read('credentialType');
  if (!type) fail('credentialType', 'missing_required', 'missingType');
  const number = read('credentialNumber') || null;
  if (number && number.length > MAX_NUMBER_LENGTH) fail('credentialNumber', 'invalid_value', 'invalidNumber');
  const date = (field: 'issuedOn' | 'expiresOn') => {
    const value = read(field) || null;
    if (value && !isCalendarDate(value)) { fail(field, 'invalid_value', 'invalidDate'); return null; }
    return value;
  };
  const issuedOn = date('issuedOn'), expiresOn = date('expiresOn');
  if (issuedOn && expiresOn && issuedOn > expiresOn) fail('issuedOn', 'invalid_value', 'issuedAfterExpiry');
  return { rowNumber: row.rowNumber, identity, type, number, issuedOn, expiresOn, issues };
}
