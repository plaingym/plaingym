// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from 'drizzle-orm';
import { assertRevised, forGym, gyms, revisionGuard, writeAudit, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { privateLessonSettingsSchema, updatePrivateLessonSettingsRequestSchema, type PrivateBookingAudience, type PrivateLessonSettings,
  type PrivatePaymentMode, type PrivateStartStep, type UpdatePrivateLessonSettingsRequest } from '@plaingym/shared/contracts';
import { notFound, type MutationContext } from '../../core/interfaces/common.js';
import { clock as defaultClock } from '../../core/clock.js';

/** The gym's private lesson rules, as one booking reads them. */
export interface PrivateLessonRules {
  readonly enabled: boolean;
  readonly audience: PrivateBookingAudience;
  readonly paymentMode: PrivatePaymentMode;
  readonly waiversRequired: boolean;
  readonly lateCancelKeeps: boolean;
  /** Bookable starts end this many days after now. */
  readonly windowDays: number;
  /** Bookable starts begin this many hours after now. */
  readonly minNoticeHours: number;
  /** A booking may be cancelled until this many hours before its start. */
  readonly cutoffHours: number;
  readonly stepMinutes: PrivateStartStep;
  readonly timezone: string;
  readonly billingEnabled: boolean;
}

/** The gym columns that hold the private lesson rules, under the names the rules and settings use. */
const ruleColumns = {
  enabled: gyms.privateLessonsEnabled, audience: gyms.privateBookingAudience, paymentMode: gyms.privatePaymentMode,
  waiversRequired: gyms.privateWaiversRequired, lateCancelKeeps: gyms.privateLateCancelKeeps,
  windowDays: gyms.privateBookingWindowDays, minNoticeHours: gyms.privateMinNoticeHours,
  cutoffHours: gyms.privateCancelCutoffHours, stepMinutes: gyms.privateStartStepMinutes,
};

/**
 * One read of the gym row inside the caller's transaction, so a booking checks and keeps the rules of one moment.
 * Only settings code reads the gyms table; private lessons call this.
 */
export async function readPrivateLessonRules(tx: Transaction, gymId: string): Promise<PrivateLessonRules> {
  const [found] = await tx.select({ ...ruleColumns, timezone: gyms.timezone, billingEnabled: gyms.billingEnabled })
    .from(gyms).where(eq(gyms.id, gymId));
  const row = found ?? notFound();
  // The database check keeps these values to the contract's sets.
  return { ...row, audience: row.audience as PrivateBookingAudience, paymentMode: row.paymentMode as PrivatePaymentMode,
    stepMinutes: row.stepMinutes as PrivateStartStep };
}

const settingsColumns = { ...ruleColumns, revision: gyms.revision };

/** Reads and changes the private lesson rules for the settings page. A change applies to bookings made after it. */
export function createPrivateLessonSettingsService(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  return {
    async get(gymId: string): Promise<PrivateLessonSettings> {
      const [row] = await scope(gymId, tx => tx.select(settingsColumns).from(gyms).where(eq(gyms.id, gymId)));
      return privateLessonSettingsSchema.parse(row ?? notFound());
    },
    async update(context: MutationContext, input: UpdatePrivateLessonSettingsRequest): Promise<PrivateLessonSettings> {
      const { revision, ...changes } = updatePrivateLessonSettingsRequestSchema.parse(input);
      return scope(context.gymId, async tx => {
        const [before] = await tx.select(settingsColumns).from(gyms).where(eq(gyms.id, context.gymId)).for('update');
        if (!before) notFound();
        assertRevised(before.revision === revision ? [before] : []);
        const guard = revisionGuard(gyms.revision, revision);
        // Only these columns and the revision change; a field the request leaves out is not written.
        const after = privateLessonSettingsSchema.parse(assertRevised(await tx.update(gyms).set({
          privateLessonsEnabled: changes.enabled, privateBookingAudience: changes.audience, privatePaymentMode: changes.paymentMode,
          privateWaiversRequired: changes.waiversRequired, privateLateCancelKeeps: changes.lateCancelKeeps,
          privateBookingWindowDays: changes.windowDays, privateMinNoticeHours: changes.minNoticeHours,
          privateCancelCutoffHours: changes.cutoffHours, privateStartStepMinutes: changes.stepMinutes, revision: guard.next,
        }).where(and(eq(gyms.id, context.gymId), guard.matches)).returning(settingsColumns)));
        await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
          ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
          action: 'settings.private_lessons.updated', targetType: 'gym', targetId: context.gymId,
          before: privateLessonSettingsSchema.parse(before), after, occurredAt: clock.now() });
        return after;
      });
    },
  };
}
export type PrivateLessonSettingsService = ReturnType<typeof createPrivateLessonSettingsService>;
