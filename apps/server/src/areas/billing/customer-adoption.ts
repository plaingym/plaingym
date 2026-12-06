// SPDX-License-Identifier: AGPL-3.0-only
import { and, desc, eq, isNull } from 'drizzle-orm';
import { auditEvents, forGym, households, householdStripeCustomers, stripeCustomerCreations, uuidv7, type Transaction } from '@plaingym/db';

export const customerAdoptedAction = 'billing.customer.adopted';

const pair = [householdStripeCustomers.gymId, householdStripeCustomers.householdId, householdStripeCustomers.customerId];

/**
 * Records, beside its audit and in the same transaction, that the app linked a household to a Stripe customer it
 * created or matched by email. A test-to-live switch clears exactly these customers (`settings/integrations.query.ts`).
 * The row stays when the household's customer is later cleared or changed, so the same customer ID written back (by an
 * import, say) still counts as the app's own. A pair adopted first keeps its adoption and gains the link.
 */
export async function recordCustomerLink(tx: Transaction, gymId: string, householdId: string, customerId: string,
  source: 'created' | 'matched', at: Date) {
  await tx.insert(householdStripeCustomers)
    .values({ id: uuidv7(), gymId, householdId, customerId, linkedAt: at, linkSource: source })
    .onConflictDoUpdate({ target: pair, set: { linkedAt: at, linkSource: source }, setWhere: isNull(householdStripeCustomers.linkSource) });
}

/**
 * Removes a household's customer links, adoption markers and customer creation state just before the household itself
 * is deleted. They name only Stripe and audit IDs, which its audit rows keep as history, and mean nothing once the
 * household is gone: a creation still in flight finds no household to link.
 */
export async function forgetHouseholdCustomers(tx: Transaction, householdId: string) {
  await tx.delete(householdStripeCustomers).where(eq(householdStripeCustomers.householdId, householdId));
  await tx.delete(stripeCustomerCreations).where(eq(stripeCustomerCreations.householdId, householdId));
}

/**
 * Audits a gym tag this app wrote, once per household and customer. The adoption marker on the household's customer
 * row is written in the same transaction as the audit, dated by it, so the retry rereads the marker and a first round
 * that committed but lost its reply never writes a second audit.
 */
export async function recordCustomerAdoption(
  scope: typeof forGym,
  gymId: string,
  householdId: string,
  customerId: string,
  write: (tx: Transaction) => Promise<unknown>,
): Promise<boolean> {
  const round = () => scope(gymId, async tx => {
    const [held] = await tx.select({ id: households.id }).from(households).where(eq(households.id, householdId)).for('update');
    const [known] = await tx.select({ adoptedAt: householdStripeCustomers.adoptedAt }).from(householdStripeCustomers).where(and(
      eq(householdStripeCustomers.householdId, householdId), eq(householdStripeCustomers.customerId, customerId)));
    if (known?.adoptedAt) return false;
    await write(tx);
    // A household deleted since the tag was written keeps the audit; a marker can't name a household that is gone.
    if (!held) return true;
    // The audit `write` just wrote, under the household lock: the marker takes its time from the caller's clock. Only
    // this customer's: another customer's adoption, written by a process whose clock runs ahead, can have a newer ID.
    const audits = await tx.select({ at: auditEvents.occurredAt, after: auditEvents.after }).from(auditEvents).where(and(
      eq(auditEvents.action, customerAdoptedAction), eq(auditEvents.targetType, 'household'), eq(auditEvents.targetId, householdId)))
      .orderBy(desc(auditEvents.id));
    const audit = audits.find(row => (row.after as { customerId?: unknown } | null)?.customerId === customerId);
    if (!audit) throw new Error('A customer adoption must write its audit');
    await tx.insert(householdStripeCustomers).values({ id: uuidv7(), gymId, householdId, customerId, adoptedAt: audit.at })
      .onConflictDoUpdate({ target: pair, set: { adoptedAt: audit.at } });
    return true;
  });
  try { return await round(); }
  catch { return round(); }
}
