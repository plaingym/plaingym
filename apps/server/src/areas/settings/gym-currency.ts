// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { gyms, type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import messages from '../../../../../locales/en/settings/currency.json' with { type: 'json' };
import { createContextTranslator } from '../../core/language.js';

const t = createContextTranslator({ 'settings/currency': messages });

/**
 * The gym's currency, read under a share lock on the gym row. A catalog create calls it inside the transaction that
 * inserts its record, and a catalog update that sets a currency calls it inside its transaction before locking the
 * record: a currency change locks the same row `for update` before `assertCurrencyChangeable` looks for billing
 * records, so it either commits first (and the create or update reads the new currency) or waits for the write and
 * is refused. Inside `forGym` the gym always sees its own row, so the not-found refusal only guards a misuse.
 */
export async function lockGymCurrency(tx: Transaction, gymId: string): Promise<string> {
  const [gym] = await tx.select({ currency: gyms.currency }).from(gyms).where(eq(gyms.id, gymId)).for('share');
  if (!gym) throw new AppError('not_found', t('settings/currency:gymNotFound'));
  return gym.currency;
}
