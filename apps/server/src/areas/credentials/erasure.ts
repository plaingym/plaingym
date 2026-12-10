// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { credentialRecords, type Transaction } from '@plaingym/db';

/**
 * A member's erasure or deletion removes every credential record on the member (their reminder sends go with them) in
 * the caller's transaction. Returns how many went and the proof files' keys, which the caller releases after commit with
 * the member's other files.
 */
export async function eraseMemberCredentials(tx: Transaction, memberId: string): Promise<{ count: number; files: string[] }> {
  const removed = await tx.delete(credentialRecords).where(eq(credentialRecords.memberId, memberId))
    .returning({ proofKey: credentialRecords.proofKey });
  return { count: removed.length, files: removed.map(row => row.proofKey).filter((key): key is string => key !== null) };
}
