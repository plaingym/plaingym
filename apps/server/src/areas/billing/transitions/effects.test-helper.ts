// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The one place tests read and seed billing's transition effects (an invoice transition's follow-up work). An effect,
 * its publication and its completion are rows of `billing_transition_effects`; recovery resets, exhaustions, staff
 * retries and dismissals are still audit rows. Tests reach them only through these functions, so the storage can change
 * here alone without changing what any test asserts.
 */
import { and, asc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { auditEvents, billingTransitionEffects as effects, uuidv7, type forGym } from '@plaingym/db';
import { effectDismissed, effectRecoveryExhausted, effectRetried, effectStaffRetried } from './effects.js';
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
/** The events kept as audit rows; publication and completion are the effect row's own times. */
type AuditedEvent = Exclude<EffectEvent, 'published' | 'completed'>;
const eventActions: Record<AuditedEvent, string> = {
  retried: effectRetried, recovery_exhausted: effectRecoveryExhausted, staff_retried: effectStaffRetried, dismissed: effectDismissed,
};
const columns = { published: effects.publishedAt, completed: effects.completedAt } as const;
const audited = (event: EffectEvent): event is AuditedEvent => event !== 'published' && event !== 'completed';
/** The test factories' default time, for seeds that don't say when. */
const defaultAt = new Date('2026-01-15T12:00:00Z');

/** The earliest row by time, then ID, as the app's own queries order them. */
const earliest = (rows: AuditRow[]) => rows.length ? rows.reduce((a, b) =>
  b.occurredAt < a.occurredAt || b.occurredAt.getTime() === a.occurredAt.getTime() && b.id < a.id ? b : a) : null;
const first = (rows: AuditRow[]) => earliest(rows)?.occurredAt ?? null;
const last = (rows: AuditRow[]) => rows.length ? rows.reduce((a, b) => b.occurredAt > a.occurredAt ? b : a) : null;
function record(effect: EffectRow, rows: AuditRow[]): EffectRecord {
  const of = (event: AuditedEvent) => rows.filter(row => row.action === eventActions[event]);
  const { completedAt } = effect, dismissedAt = first(of('dismissed'));
  const staffRetries = of('staff_retried'), staffRetriedAt = last(staffRetries)?.occurredAt ?? null;
  const closed = new Set(staffRetries.map(row => (row.after as { exhaustedId?: string } | null)?.exhaustedId));
  // Staff Retry and Health act on the oldest open exhaustion.
  const exhausted = earliest(of('recovery_exhausted').filter(row => !closed.has(row.id)));
  return { id: effect.id, work: effect.work as TransitionEffect, createdAt: effect.createdAt,
    publishedAt: effect.publishedAt, completedAt, dismissedAt,
    resets: of('retried').filter(row => !staffRetriedAt || row.occurredAt > staffRetriedAt).length,
    exhaustedAt: completedAt || dismissedAt ? null : exhausted?.occurredAt ?? null, staffRetriedAt };
}

/**
 * A gym's effects in the order they were recorded (by ID), optionally only one effect, one invoice's, one kind or one
 * notice.
 */
export async function readEffects(scope: Scope, gymId: string, filter: EffectFilter = {}): Promise<EffectRecord[]> {
  const { rows, history } = await scope(gymId, async tx => ({
    rows: await tx.select().from(effects).where(and(eq(effects.gymId, gymId), filter.id ? eq(effects.id, filter.id) : undefined,
      filter.invoiceId ? eq(effects.invoiceId, filter.invoiceId) : undefined, filter.kind ? eq(effects.kind, filter.kind) : undefined))
      .orderBy(asc(effects.id)),
    history: await tx.select().from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
      inArray(auditEvents.action, Object.values(eventActions)), filter.id ? eq(auditEvents.targetId, filter.id) : undefined))
      .orderBy(asc(auditEvents.id)),
  }));
  // Group each effect's events once: tests read gyms with tens of thousands of effects.
  const events = new Map<string, AuditRow[]>();
  for (const row of history) {
    const list = events.get(row.targetId);
    if (list) list.push(row); else events.set(row.targetId, [row]);
  }
  return rows.map(row => record(row, events.get(row.id) ?? []))
    .filter(effect => !filter.notice || effect.work.notice === filter.notice);
}
/** The instructions of a gym's effects in the order they were recorded, filtered as `readEffects` does. */
export async function readEffectWork(scope: Scope, gymId: string, filter: EffectFilter = {}): Promise<TransitionEffect[]> {
  return (await readEffects(scope, gymId, filter)).map(effect => effect.work);
}
/**
 * The history of one event, oldest first, for one effect or every effect of the gym: when, by whom, and its details. An
 * effect is published and completed at most once, by the system: those events are its row's times, under the effect's ID.
 */
export async function readEffectEvents(scope: Scope, gymId: string, event: EffectEvent, effectId?: string) {
  if (!audited(event)) {
    const at = columns[event];
    const rows = await scope(gymId, tx => tx.select().from(effects).where(and(eq(effects.gymId, gymId), isNotNull(at),
      effectId ? eq(effects.id, effectId) : undefined)).orderBy(asc(at), asc(effects.id)));
    return rows.map(row => ({ id: row.id, effectId: row.id, at: (event === 'published' ? row.publishedAt : row.completedAt)!,
      actorKind: 'system', actorUserId: null as string | null, after: { invoiceId: row.invoiceId } as unknown }));
  }
  const rows = await scope(gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    eq(auditEvents.action, eventActions[event]), effectId ? eq(auditEvents.targetId, effectId) : undefined))
    .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id)));
  return rows.map(row => ({ id: row.id, effectId: row.targetId, at: row.occurredAt, actorKind: row.actorKind,
    actorUserId: row.actorUserId, after: row.after }));
}

export interface EffectEventSeed {
  /** The event's own ID, when a test needs its order against other IDs (audit-kept events only). */
  id?: string | undefined;
  at?: Date | undefined;
  after?: unknown;
}
/**
 * Records one event for an effect, as the system: returns the event's ID. Publishing or completing sets the gym's effect
 * row's time once (the effect's ID is returned); an effect another gym owns is left as it is.
 */
export async function seedEffectEvent(scope: Scope, gymId: string, effectId: string, event: EffectEvent,
  seed: EffectEventSeed = {}): Promise<string> {
  if (!audited(event)) {
    const at = seed.at ?? defaultAt;
    await scope(gymId, tx => tx.update(effects).set(event === 'published' ? { publishedAt: at } : { completedAt: at })
      .where(and(eq(effects.gymId, gymId), eq(effects.id, effectId), isNull(columns[event]))));
    return effectId;
  }
  const id = seed.id ?? uuidv7();
  await scope(gymId, tx => tx.insert(auditEvents).values({ id, gymId, actorKind: 'system', action: eventActions[event],
    targetType: 'invoice_effect', targetId: effectId, after: seed.after ?? {}, occurredAt: seed.at ?? defaultAt }));
  return id;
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
