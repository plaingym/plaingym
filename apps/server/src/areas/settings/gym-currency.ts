// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { gyms, type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';

/**
 * The gym's currency, read under a share lock on the gym row. A catalog create calls it inside the transaction that
 * inserts its record: a currency change locks the same row `for update` before `assertCurrencyChangeable` looks for
 * billing records, so it either commits first (and the create reads the new currency) or waits for the insert and is
 * refused.
 */
export async function lockGymCurrency(tx: Transaction, gymId: string): Promise<string> {
  const [gym] = await tx.select({ currency: gyms.currency }).from(gyms).where(eq(gyms.id, gymId)).for('share');
  if (!gym) throw new AppError('not_found', 'Gym not found');
  return gym.currency;
}
