// SPDX-License-Identifier: AGPL-3.0-only
import type { Transaction } from '@plaingym/db';
import { personLocale, type Locale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import { householdLanguage, householdMemberLanguage } from '../members/household-recipient.js';

/**
 * The language and formats of what is sent to a household. With `memberId`, that member's (their own language, else
 * their lead's). Otherwise the one chosen among the members at the household's email address (`householdLanguage`).
 * Either way the gym's language when none applies.
 */
export async function recipientLocale(tx: Transaction, gymId: string, householdId: string, memberId?: string | null): Promise<Locale> {
  const own = memberId ? await householdMemberLanguage(tx, gymId, householdId, memberId) : await householdLanguage(tx, gymId, householdId);
  return personLocale(own, await readGymLocale(tx, gymId));
}
