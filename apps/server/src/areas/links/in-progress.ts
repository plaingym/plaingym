// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, exists, gt, isNull, or } from 'drizzle-orm';
import { signedLinks, signedLinkSessions, type Transaction } from '@plaingym/db';

/** How long a portal start may take to open its Checkout. A link older than this without one belongs to a start that died. */
const startMs = 2 * 60 * 1000;
/** Filters `signed_links` to those a payer may be paying or saving a card with: still usable, and with a Checkout or just made. */
export function checkoutInProgress(tx: Transaction, now: Date) {
  return and(isNull(signedLinks.usedAt), isNull(signedLinks.revokedAt), gt(signedLinks.expiresAt, now),
    or(gt(signedLinks.createdAt, new Date(now.getTime() - startMs)), exists(tx.select({ id: signedLinkSessions.id }).from(signedLinkSessions)
      .where(and(eq(signedLinkSessions.gymId, signedLinks.gymId), eq(signedLinkSessions.linkId, signedLinks.id))))));
}
