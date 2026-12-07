// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- One JSON text extraction to match session IDs in the gym's own audit rows, compared with bound values inside forGym.
import { sql } from 'drizzle-orm';
import { auditEvents, signedLinks, signedLinkSessions } from '@plaingym/db';
import type { AuditCatchupStep } from '../../core/audit-catchup.js';

const checkoutStarted = 'billing.checkout.started', cardSetupStarted = 'billing.card_setup.started';
function startedSession(after: unknown): string | null {
  const id = (after as { sessionId?: unknown } | null)?.sessionId;
  return typeof id === 'string' && id ? id : null;
}

/**
 * The Checkout sessions and card setups each payment link started. A session without a row gets the one migration
 * `0064_link_sessions_backfill` would give it, from its earliest start. When that start's link is gone, so is the
 * session: unlike the migration, a later start by another link doesn't bring back a row removed with its link.
 */
export const signedLinkSessionsCatchup: AuditCatchupStep = {
  key: 'signed_link_sessions',
  actions: [checkoutStarted, cardSetupStarted],
  async apply(tx, gymId, rows) {
    const named = new Set(rows.filter(row => row.targetType === 'signed_link').map(row => startedSession(row.after)).filter(id => id !== null));
    if (!named.size) return;
    for (const { id } of await tx.select({ id: signedLinkSessions.sessionId }).from(signedLinkSessions)
      .where(and(eq(signedLinkSessions.gymId, gymId), inArray(signedLinkSessions.sessionId, [...named])))) named.delete(id);
    if (!named.size) return;
    const starts = await tx.select({ id: auditEvents.id, action: auditEvents.action, linkId: auditEvents.targetId, after: auditEvents.after,
      startedAt: auditEvents.occurredAt }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
      inArray(auditEvents.action, [checkoutStarted, cardSetupStarted]), eq(auditEvents.targetType, 'signed_link'),
      inArray(sql`${auditEvents.after}->>'sessionId'`, [...named]))).orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id));
    const firsts = new Map<string, typeof starts[number]>();
    for (const start of starts) {
      const sessionId = startedSession(start.after);
      if (sessionId && !firsts.has(sessionId)) firsts.set(sessionId, start);
    }
    // Key share waits for a removal of the link and keeps the link in place, but not for a revocation's update: an erasure
    // revokes a household's links in no set order, so waiting for those could deadlock. Nor does it wait for a start, which
    // commits its session with its audit.
    const links = new Set((await tx.select({ id: signedLinks.id }).from(signedLinks).where(and(eq(signedLinks.gymId, gymId),
      inArray(signedLinks.id, [...new Set([...firsts.values()].map(start => start.linkId))]))).orderBy(asc(signedLinks.id)).for('key share'))
      .map(link => link.id));
    const missing = [...firsts].filter(([, start]) => links.has(start.linkId)).map(([sessionId, { id, action, linkId, startedAt }]) => ({
      id, gymId, createdAt: startedAt, sessionId, linkId, kind: action === checkoutStarted ? 'checkout' : 'card_setup', startedAt }));
    if (missing.length) await tx.insert(signedLinkSessions).values(missing).onConflictDoNothing();
  },
};
