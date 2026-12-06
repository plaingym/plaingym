// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
import { auditEvents, billingTransitionEffects as effects, invoices, type Transaction } from '@plaingym/db';
import type { AuditCatchupStep } from '../../../core/audit-catchup.js';
import type { TransitionEffect } from './store.js';

const actions = {
  created: 'billing.transition.effect.created',
  published: 'billing.transition.effect.published',
  completed: 'billing.transition.effect.completed',
  reset: 'billing.transition.effect.retried',
  exhausted: 'billing.transition.effect.recovery_exhausted',
  staffRetried: 'billing.transition.effect.staff_retried',
  dismissed: 'billing.transition.effect.dismissed',
};
/** The kinds the table accepts: an instruction of any other kind could never run. */
const kinds: Record<TransitionEffect['kind'], true> = { receipt: true, activate_memberships: true, reverse_credits: true,
  dunning: true, retry: true, refund_duplicate: true, staff_notice: true };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type EffectAudit = Pick<typeof auditEvents.$inferSelect, 'id' | 'action' | 'targetId' | 'after' | 'occurredAt'>;
type EffectState = Pick<typeof effects.$inferSelect,
  'publishedAt' | 'completedAt' | 'dismissedAt' | 'exhaustedAt' | 'staffRetriedAt' | 'recoveryResets'>;
interface Change {
  id: string;
  invoiceId: string;
  state: EffectState;
  /** The instruction, for an effect that has no row yet. */
  missing?: { work: TransitionEffect; createdAt: Date };
}
const untouched: EffectState = { publishedAt: null, completedAt: null, dismissedAt: null, exhaustedAt: null, staffRetriedAt: null,
  recoveryResets: 0 };

/**
 * The exhaustion a staff retry by an earlier release closed. This release's retries name none: they change the row in
 * the same transaction, so there is nothing to catch up.
 */
const closedExhaustion = (audit: EffectAudit) => (audit.after as { exhaustedId?: string } | null)?.exhaustedId;

/** An effect's state with what its audit rows (oldest first) add. Applying the same rows again changes nothing. */
function caughtUp(row: EffectState, history: readonly EffectAudit[]): EffectState {
  const of = (action: string) => history.filter(audit => audit.action === action);
  const first = (action: string) => of(action)[0]?.occurredAt ?? null;
  const publishedAt = row.publishedAt ?? first(actions.published), completedAt = row.completedAt ?? first(actions.completed);
  // A completed effect is never dismissed.
  const dismissedAt = row.dismissedAt ?? (completedAt ? null : first(actions.dismissed));
  const retries = of(actions.staffRetried).filter(closedExhaustion), lastRetry = retries.at(-1)?.occurredAt;
  const newRetry = lastRetry && (!row.staffRetriedAt || lastRetry > row.staffRetriedAt) ? lastRetry : null;
  const staffRetriedAt = newRetry ?? row.staffRetriedAt;
  const sinceRetry = (audit: EffectAudit) => !staffRetriedAt || audit.occurredAt > staffRetriedAt;
  const closed = new Set(retries.map(closedExhaustion));
  const open = newRetry && row.exhaustedAt && row.exhaustedAt <= newRetry ? null : row.exhaustedAt;
  const exhaustedAt = open ?? (completedAt || dismissedAt ? null
    : of(actions.exhausted).filter(audit => sinceRetry(audit) && !closed.has(audit.id)).at(-1)?.occurredAt ?? null);
  // The larger count, not the sum: the row can already hold some of the audited resets.
  const recoveryResets = Math.max(newRetry ? 0 : row.recoveryResets, of(actions.reset).filter(sinceRetry).length);
  return { publishedAt, completedAt, dismissedAt, exhaustedAt, staffRetriedAt, recoveryResets };
}
const same = (a: EffectState, b: EffectState) => (Object.keys(untouched) as (keyof EffectState)[])
  .every(key => a[key]?.valueOf() === b[key]?.valueOf());

/** What the effects' whole audit history, not only one page of it, changes in their rows. */
async function findChanges(tx: Transaction, gymId: string, ids: string[]): Promise<Change[]> {
  const rows = new Map((await tx.select().from(effects).where(and(eq(effects.gymId, gymId), inArray(effects.id, ids))))
    .map(row => [row.id, row]));
  const histories = new Map<string, EffectAudit[]>(ids.map(id => [id, []]));
  for (const audit of await tx.select({ id: auditEvents.id, action: auditEvents.action, targetId: auditEvents.targetId,
    after: auditEvents.after, occurredAt: auditEvents.occurredAt }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    inArray(auditEvents.action, Object.values(actions)), inArray(auditEvents.targetId, ids)))
    .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id))) histories.get(audit.targetId)?.push(audit);
  const changes: Change[] = [];
  for (const [id, history] of histories) {
    const row = rows.get(id), state = caughtUp(row ?? untouched, history);
    if (row) {
      if (!same(row, state)) changes.push({ id, invoiceId: row.invoiceId, state });
      continue;
    }
    const created = history.find(audit => audit.action === actions.created && audit.after !== null
      && typeof audit.after === 'object' && !Array.isArray(audit.after));
    const work = created?.after as Partial<TransitionEffect> | undefined;
    if (created && work?.kind && Object.hasOwn(kinds, work.kind) && typeof work.invoiceId === 'string' && uuid.test(work.invoiceId))
      changes.push({ id, invoiceId: work.invoiceId, state, missing: { work: work as TransitionEffect, createdAt: created.occurredAt } });
  }
  return changes;
}

/**
 * Billing's follow-up work and its recovery, as an earlier release recorded them in audit rows alone. A missing effect
 * is inserted together with its state, so a published one is never seen unpublished. Like every other writer, the step
 * changes an effect under its invoice's lock; it locks only the invoices of effects that need a change.
 */
export const transitionEffectsCatchup: AuditCatchupStep = { key: 'transition_effects', actions: Object.values(actions),
  async apply(tx, gymId, rows) {
    const found = await findChanges(tx, gymId, [...new Set(rows.map(row => row.targetId))]);
    if (!found.length) return;
    // In ID order, so two transactions locking several invoices this way can't deadlock. An effect whose invoice is gone
    // could never run and is left out.
    const locked = new Set((await tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.gymId, gymId),
      inArray(invoices.id, [...new Set(found.map(change => change.invoiceId))]))).orderBy(asc(invoices.id)).for('update')).map(row => row.id));
    // Read again under the locks: an effect may have been published, completed or retried meanwhile.
    const changes = (await findChanges(tx, gymId, found.map(change => change.id))).filter(change => locked.has(change.invoiceId));
    const inserts = changes.flatMap(({ id, invoiceId, state, missing }) => missing
      ? [{ id, gymId, invoiceId, kind: missing.work.kind, work: missing.work, createdAt: missing.createdAt, ...state }] : []);
    if (inserts.length) await tx.insert(effects).values(inserts).onConflictDoNothing();
    for (const { id, state, missing } of changes)
      if (!missing) await tx.update(effects).set(state).where(and(eq(effects.gymId, gymId), eq(effects.id, id)));
  } };
