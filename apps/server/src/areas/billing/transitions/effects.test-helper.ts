// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The one place tests read and seed billing's transition effects (an invoice transition's follow-up work). An effect
 * and its whole state (publication, completion, recovery resets, exhaustion, staff retry, dismissal) are a row of
 * `billing_transition_effects`; staff Retry and Dismiss also leave an audit row as history of the staff action. Tests
 * reach them only through these functions, so the storage can change here alone without changing what any test asserts.
 */
import { and, asc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { auditEvents, billingTransitionEffects as effects, uuidv7, type forGym } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- Names the effect's own job, read in the gym's scope, in recovery's history.
import { jobs } from '@plaingym/db';
import { effectDismissed, effectJob, effectRecoveryDelayMs, effectStaffRetried } from './effects.js';
import type { TransitionEffect } from './store.js';

type Scope = typeof forGym;
type AuditRow = typeof auditEvents.$inferSelect;
type EffectRow = typeof effects.$inferSelect;

/** An effect's current state, as plain values. */
export interface EffectRecord {
  /** The effect ID, which is also its job's payload and idempotency key. */
  id: string;
  work: TransitionEffect;
  createdAt: Date;
  publishedAt: Date | null;
  completedAt: Date | null;
  dismissedAt: Date | null;
  /** Automatic recovery resets since the last staff retry. */
  resets: number;
  /** The open exhaustion: recovery gave up and no staff retry, completion or dismissal has closed it since. */
  exhaustedAt: Date | null;
  /** The last staff retry. */
  staffRetriedAt: Date | null;
}
export interface EffectFilter {
  id?: string | undefined;
  invoiceId?: string | undefined;
  kind?: TransitionEffect['kind'] | undefined;
  notice?: TransitionEffect['notice'] | undefined;
}
/** What happened to an effect after it was created, kept as history: staff actions name their actor. */
export type EffectEvent = 'published' | 'completed' | 'retried' | 'recovery_exhausted' | 'staff_retried' | 'dismissed';
/** One event of an effect's history. */
export interface EffectEventRecord {
  id: string;
  effectId: string;
  /** When it happened; null for an automatic reset, whose time the effect doesn't keep. */
  at: Date | null;
  actorKind: string;
  actorUserId: string | null;
  after: unknown;
}
/** The staff actions, which leave audit rows as history; every other event is the effect row's own state. */
type AuditedEvent = 'staff_retried' | 'dismissed';
const eventActions: Record<AuditedEvent, string> = { staff_retried: effectStaffRetried, dismissed: effectDismissed };
const audited = (event: EffectEvent): event is AuditedEvent => event === 'staff_retried' || event === 'dismissed';
/** The test factories' default time, for seeds that don't say when. */
const defaultAt = new Date('2026-01-15T12:00:00Z');

const record = (effect: EffectRow): EffectRecord => ({ id: effect.id, work: effect.work as TransitionEffect,
  createdAt: effect.createdAt, publishedAt: effect.publishedAt, completedAt: effect.completedAt, dismissedAt: effect.dismissedAt,
  resets: effect.recoveryResets, exhaustedAt: effect.completedAt || effect.dismissedAt ? null : effect.exhaustedAt,
  staffRetriedAt: effect.staffRetriedAt });

/**
 * A gym's effects in the order they were recorded (by ID), optionally only one effect, one invoice's, one kind or one
 * notice.
 */
export async function readEffects(scope: Scope, gymId: string, filter: EffectFilter = {}): Promise<EffectRecord[]> {
  const rows = await scope(gymId, tx => tx.select().from(effects).where(and(eq(effects.gymId, gymId),
    filter.id ? eq(effects.id, filter.id) : undefined, filter.invoiceId ? eq(effects.invoiceId, filter.invoiceId) : undefined,
    filter.kind ? eq(effects.kind, filter.kind) : undefined)).orderBy(asc(effects.id)));
  return rows.map(record).filter(effect => !filter.notice || effect.work.notice === filter.notice);
}
/** The instructions of a gym's effects in the order they were recorded, filtered as `readEffects` does. */
export async function readEffectWork(scope: Scope, gymId: string, filter: EffectFilter = {}): Promise<TransitionEffect[]> {
  return (await readEffects(scope, gymId, filter)).map(effect => effect.work);
}

const staffAudits = (scope: Scope, gymId: string, event: AuditedEvent, effectId?: string) => scope(gymId, tx =>
  tx.select().from(auditEvents).where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, eventActions[event]),
    effectId ? eq(auditEvents.targetId, effectId) : undefined)).orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id)));
const fromAudit = (row: AuditRow): EffectEventRecord => ({ id: row.id, effectId: row.targetId, at: row.occurredAt,
  actorKind: row.actorKind, actorUserId: row.actorUserId, after: row.after });
/** What a staff retry's history row says about the recovery budget it closed. */
type ClosedBudget = { exhaustedAt?: string; resets?: number };

/**
 * Recovery's history, rebuilt from the effect rows: each staff retry's audit names the exhaustion it closed and the
 * resets it had used, and the row holds the current budget's resets and open exhaustion. Reset `n` of a budget waited
 * `effectRecoveryDelayMs * 2 ** n`; both events name the effect's job.
 */
async function recoveryEvents(scope: Scope, gymId: string, event: 'retried' | 'recovery_exhausted', effectId?: string) {
  const { rows, retries, queued } = await scope(gymId, async tx => {
    const rows = await tx.select().from(effects).where(and(eq(effects.gymId, gymId), effectId ? eq(effects.id, effectId) : undefined))
      .orderBy(asc(effects.id));
    const ids = rows.map(row => row.id);
    return { rows, retries: ids.length ? await tx.select().from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
      eq(auditEvents.action, effectStaffRetried), inArray(auditEvents.targetId, ids)))
      .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id)) : [],
    // The queue stores a hash of the effect ID as the job's key; its payload envelope's value names the effect.
    queued: ids.length ? await tx.select({ id: jobs.id, payload: jobs.payload }).from(jobs).where(eq(jobs.name, effectJob))
      .orderBy(asc(jobs.createdAt), asc(jobs.id)) : [] };
  });
  const jobIds = new Map(queued.map(row => [(row.payload as { value?: { effectId?: string } }).value?.effectId, row.id]));
  const events: EffectEventRecord[] = [];
  for (const row of rows) {
    const work = row.work as TransitionEffect, jobId = jobIds.get(row.id) ?? null;
    const budgets = retries.filter(retry => retry.targetId === row.id).map(retry => retry.after as ClosedBudget | null)
      .map(after => ({ resets: after?.resets ?? 0, exhaustedAt: after?.exhaustedAt ? new Date(after.exhaustedAt) : null }));
    budgets.push({ resets: row.recoveryResets, exhaustedAt: row.exhaustedAt });
    budgets.forEach((budget, index) => {
      const system = { effectId: row.id, actorKind: 'system', actorUserId: null };
      if (event === 'retried') for (let n = 0; n < budget.resets; n++) events.push({ ...system, id: `${row.id}/${index}/${n}`, at: null,
        after: { invoiceId: work.invoiceId, jobId, delayMs: effectRecoveryDelayMs * 2 ** n } });
      else if (budget.exhaustedAt) events.push({ ...system, id: `${row.id}/${index}`, at: budget.exhaustedAt,
        after: { invoiceId: work.invoiceId, kind: work.kind, jobId, resets: budget.resets } });
    });
  }
  // Exhaustions oldest first across effects; resets keep each effect's order, as they have no time.
  return event === 'retried' ? events : events.sort((a, b) => a.at!.getTime() - b.at!.getTime());
}
/**
 * The history of one event, oldest first, for one effect or every effect of the gym: when, by whom, and its details. An
 * effect is published and completed at most once, by the system: those events are its row's times, under the effect's ID.
 * Automatic resets and exhaustions come from the row's recovery state and the staff retries that closed earlier budgets.
 */
export async function readEffectEvents(scope: Scope, gymId: string, event: EffectEvent, effectId?: string): Promise<EffectEventRecord[]> {
  if (audited(event)) return (await staffAudits(scope, gymId, event, effectId)).map(fromAudit);
  if (event === 'retried' || event === 'recovery_exhausted') return recoveryEvents(scope, gymId, event, effectId);
  const at = event === 'published' ? effects.publishedAt : effects.completedAt;
  const rows = await scope(gymId, tx => tx.select().from(effects).where(and(eq(effects.gymId, gymId), isNotNull(at),
    effectId ? eq(effects.id, effectId) : undefined)).orderBy(asc(at), asc(effects.id)));
  return rows.map(row => ({ id: row.id, effectId: row.id, at: (event === 'published' ? row.publishedAt : row.completedAt)!,
    actorKind: 'system', actorUserId: null, after: { invoiceId: row.invoiceId } }));
}

export interface EffectEventSeed {
  /** The event's own ID, when a test needs its order against other IDs (staff actions' audit rows only). */
  id?: string | undefined;
  at?: Date | undefined;
  after?: unknown;
}
/**
 * Records one event for an effect, as the system, changing the gym's effect row as the app does: returns the event's
 * ID, or the effect's ID for an event that is only the row's state. Publishing, completing, an exhaustion and a
 * dismissal each set their time once; a reset counts one; a staff retry closes the exhaustion and restarts the count.
 * Staff retries and dismissals also leave their audit row. An effect another gym owns is left as it is.
 */
export async function seedEffectEvent(scope: Scope, gymId: string, effectId: string, event: EffectEvent,
  seed: EffectEventSeed = {}): Promise<string> {
  const at = seed.at ?? defaultAt, own = eq(effects.gymId, gymId), target = eq(effects.id, effectId);
  return scope(gymId, async tx => {
    const [row] = await tx.select().from(effects).where(and(own, target)).for('update');
    if (event === 'published') await tx.update(effects).set({ publishedAt: at }).where(and(own, target, isNull(effects.publishedAt)));
    else if (event === 'completed') await tx.update(effects).set({ completedAt: at }).where(and(own, target, isNull(effects.completedAt)));
    else if (event === 'retried' && row)
      await tx.update(effects).set({ recoveryResets: row.recoveryResets + 1 }).where(and(own, target));
    else if (event === 'recovery_exhausted')
      await tx.update(effects).set({ exhaustedAt: at }).where(and(own, target, isNull(effects.exhaustedAt)));
    if (!audited(event)) return effectId;
    if (event === 'staff_retried' && row)
      await tx.update(effects).set({ staffRetriedAt: at, exhaustedAt: null, recoveryResets: 0 }).where(and(own, target));
    if (event === 'dismissed') await tx.update(effects).set({ dismissedAt: at }).where(and(own, target, isNull(effects.dismissedAt)));
    // A staff retry's history names the budget it closed, as the app's does.
    const closed = event === 'staff_retried' && row ? { invoiceId: row.invoiceId, kind: row.kind,
      ...(row.exhaustedAt ? { exhaustedAt: row.exhaustedAt.toISOString() } : {}), resets: row.recoveryResets } : {};
    const id = seed.id ?? uuidv7();
    await tx.insert(auditEvents).values({ id, gymId, actorKind: 'system', action: eventActions[event], targetType: 'invoice_effect',
      targetId: effectId, after: { ...closed, ...seed.after as object | undefined }, occurredAt: at });
    return id;
  });
}
export interface EffectSeed {
  id?: string | undefined;
  /** When the transition created it; the factories' default time when absent. */
  at?: Date | undefined;
  publishedAt?: Date | undefined;
  completedAt?: Date | undefined;
  dismissedAt?: Date | undefined;
  /** An open exhaustion with its details. */
  exhausted?: EffectEventSeed | undefined;
}
const row = (gymId: string, work: TransitionEffect, at: Date, id = uuidv7()) =>
  ({ id, gymId, invoiceId: work.invoiceId, kind: work.kind, work, createdAt: at });
/** Seeds one effect of a gym in the given state: returns its ID. */
export async function seedEffect(scope: Scope, gymId: string, work: TransitionEffect, seed: EffectSeed = {}): Promise<string> {
  const id = seed.id ?? uuidv7();
  await scope(gymId, tx => tx.insert(effects).values({ ...row(gymId, work, seed.at ?? defaultAt, id),
    publishedAt: seed.publishedAt ?? null, completedAt: seed.completedAt ?? null }));
  if (seed.exhausted) await seedEffectEvent(scope, gymId, id, 'recovery_exhausted', seed.exhausted);
  if (seed.dismissedAt) await seedEffectEvent(scope, gymId, id, 'dismissed', { at: seed.dismissedAt });
  return id;
}
/** Seeds many created, unpublished effects of a gym in one write, for tests of a long effect history. */
export async function seedEffects(scope: Scope, gymId: string, works: TransitionEffect[], at: Date = defaultAt): Promise<void> {
  if (!works.length) return;
  await scope(gymId, tx => tx.insert(effects).values(works.map(work => row(gymId, work, at))));
}
