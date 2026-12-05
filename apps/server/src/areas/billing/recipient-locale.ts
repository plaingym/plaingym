// SPDX-License-Identifier: AGPL-3.0-only
// The locale a billing notice renders in: a household's notices follow the person they reach, staff notices the gym.
// Each is read inside the caller's `forGym` transaction and passed to `withLocale` around the rendering.
import type { Transaction } from '@plaingym/db';
import { personLocale, type Locale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import { householdLanguage } from '../members/household-recipient.js';

/** A staff notice is one message to every staff recipient, so it is in the gym's language and formats. */
export async function gymNoticeLocaleIn(tx: Transaction, gymId: string): Promise<Locale> {
  return personLocale(null, await readGymLocale(tx, gymId));
}

/**
 * A household notice's locale, with the gym's country for formats. Its language is that of the person it reaches, else
 * the gym's: for a text, the first of `memberIds` (the members whose own phone it is) with one; else, and for an email,
 * the one chosen among the members at the household's billing address (`householdLanguage`).
 */
export async function householdLocaleIn(tx: Transaction, gymId: string, householdId: string,
  memberIds: readonly string[] = []): Promise<Locale> {
  return personLocale(await householdLanguage(tx, gymId, householdId, memberIds), await readGymLocale(tx, gymId));
}
