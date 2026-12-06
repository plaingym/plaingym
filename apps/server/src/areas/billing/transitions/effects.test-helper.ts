// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The one place tests read and seed billing's transition effects (an invoice transition's follow-up work). Effects are
 * stored as audit rows today; tests reach them only through these functions, so the storage can change here alone
 * without changing what any test asserts.
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import { auditEvents, uuidv7, type forGym } from '@plaingym/db';
import { effectDismissed, effectRecoveryExhausted, effectRetried, effectStaffRetried } from './effects.js';
import { effectCompleted, effectCreated, effectPublished, type TransitionEffect } from './store.js';

type Scope = typeof forGym;
type AuditRow = typeof auditEvents.$inferSelect;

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
const eventActions: Record<EffectEvent, string> = {
  published: effectPublished, completed: effectCompleted, retried: effectRetried,
  recovery_exhausted: effectRecoveryExhausted, staff_retried: effectStaffRetried, dismissed: effectDismissed,
};
const allActions = [effectCreated, ...Object.values(eventActions)];
/** The test factories' default time, for seeds that don't say when. */
const defaultAt = new Date('2026-01-15T12:00:00Z');

/** The earliest row by time, then ID, as the app's own queries order them. */
const earliest = (rows: AuditRow[]) => rows.length ? rows.reduce((a, b) =>
  b.occurredAt < a.occurredAt || b.occurredAt.getTime() === a.occurredAt.getTime() && b.id < a.id ? b : a) : null;
const first = (rows: AuditRow[]) => earliest(rows)?.occurredAt ?? null;
const last = (rows: AuditRow[]) => rows.length ? rows.reduce((a, b) => b.occurredAt > a.occurredAt ? b : a) : null;
function record(created: AuditRow, rows: AuditRow[]): EffectRecord {
  const of = (event: EffectEvent) => rows.filter(row => row.action === eventActions[event]);
  const completedAt = first(of('completed')), dismissedAt = first(of('dismissed'));
  const staffRetries = of('staff_retried'), staffRetriedAt = last(staffRetries)?.occurredAt ?? null;
  const closed = new Set(staffRetries.map(row => (row.after as { exhaustedId?: string } | null)?.exhaustedId));
  // Staff Retry and Health act on the oldest open exhaustion.
  const exhausted = earliest(of('recovery_exhausted').filter(row => !closed.has(row.id)));
  return { id: created.targetId, work: created.after as TransitionEffect, createdAt: created.occurredAt,
    publishedAt: first(of('published')), completedAt, dismissedAt,
    resets: of('retried').filter(row => !staffRetriedAt || row.occurredAt > staffRetriedAt).length,
    exhaustedAt: completedAt || dismissedAt ? null : exhausted?.occurredAt ?? null, staffRetriedAt };
}
function matches(effect: EffectRecord, filter: EffectFilter) {
  return (!filter.id || effect.id === filter.id) && (!filter.invoiceId || effect.work.invoiceId === filter.invoiceId)
    && (!filter.kind || effect.work.kind === filter.kind) && (!filter.notice || effect.work.notice === filter.notice);
}

/**
 * A gym's effects in the order they were recorded (by ID), optionally only one effect, one invoice's, one kind or one
 * notice.
 */
export async function readEffects(scope: Scope, gymId: string, filter: EffectFilter = {}): Promise<EffectRecord[]> {
  const rows = await scope(gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    inArray(auditEvents.action, allActions), filter.id ? eq(auditEvents.targetId, filter.id) : undefined))
    .orderBy(asc(auditEvents.id)));
  // Group each effect's events once: tests read gyms with tens of thousands of effects.
  const events = new Map<string, AuditRow[]>();
  for (const row of rows) {
    if (row.action === effectCreated) continue;
    const list = events.get(row.targetId);
    if (list) list.push(row); else events.set(row.targetId, [row]);
  }
  return rows.filter(row => row.action === effectCreated)
    .map(created => record(created, events.get(created.targetId) ?? []))
    .filter(effect => matches(effect, filter));
}
/** The instructions of a gym's effects in the order they were recorded, filtered as `readEffects` does. */
export async function readEffectWork(scope: Scope, gymId: string, filter: EffectFilter = {}): Promise<TransitionEffect[]> {
  return (await readEffects(scope, gymId, filter)).map(effect => effect.work);
}
/** The history of one event, oldest first, for one effect or every effect of the gym: when, by whom, and its details. */
export async function readEffectEvents(scope: Scope, gymId: string, event: EffectEvent, effectId?: string) {
  const rows = await scope(gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    eq(auditEvents.action, eventActions[event]), effectId ? eq(auditEvents.targetId, effectId) : undefined))
    .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id)));
  return rows.map(row => ({ id: row.id, effectId: row.targetId, at: row.occurredAt, actorKind: row.actorKind,
    actorUserId: row.actorUserId, after: row.after }));
}

export interface EffectEventSeed {
  /** The event's own ID, when a test needs its order against other IDs. */
  id?: string | undefined;
  at?: Date | undefined;
  after?: unknown;
}
/** Records one event for an effect, as the system: returns the event's ID. */
export async function seedEffectEvent(scope: Scope, gymId: string, effectId: string, event: EffectEvent,
  seed: EffectEventSeed = {}): Promise<string> {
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
/** Seeds one effect of a gym in the given state: returns its ID. */
export async function seedEffect(scope: Scope, gymId: string, work: TransitionEffect, seed: EffectSeed = {}): Promise<string> {
  const id = seed.id ?? uuidv7();
  await scope(gymId, tx => tx.insert(auditEvents).values({ gymId, actorKind: 'system', action: effectCreated,
    targetType: 'invoice_effect', targetId: id, after: work, occurredAt: seed.at ?? defaultAt }));
  if (seed.publishedAt) await seedEffectEvent(scope, gymId, id, 'published', { at: seed.publishedAt });
  if (seed.exhausted) await seedEffectEvent(scope, gymId, id, 'recovery_exhausted', seed.exhausted);
  if (seed.completedAt) await seedEffectEvent(scope, gymId, id, 'completed', { at: seed.completedAt });
  if (seed.dismissedAt) await seedEffectEvent(scope, gymId, id, 'dismissed', { at: seed.dismissedAt });
  return id;
}
/** Seeds many created, unpublished effects of a gym in one write, for tests of a long effect history. */
export async function seedEffects(scope: Scope, gymId: string, works: TransitionEffect[], at: Date = defaultAt): Promise<void> {
  if (!works.length) return;
  await scope(gymId, tx => tx.insert(auditEvents).values(works.map(work => ({ id: uuidv7(), gymId, actorKind: 'system',
    action: effectCreated, targetType: 'invoice_effect', targetId: uuidv7(), after: work, occurredAt: at }))));
}
