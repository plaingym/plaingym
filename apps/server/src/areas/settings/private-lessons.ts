// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { gyms, type Transaction } from '@plaingym/db';
import type { PrivateBookingAudience, PrivatePaymentMode, PrivateStartStep } from '@plaingym/shared/contracts';
import { notFound } from '../../core/interfaces/common.js';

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

/**
 * One read of the gym row inside the caller's transaction, so a booking checks and keeps the rules of one moment.
 * Only settings code reads the gyms table; private lessons call this.
 */
export async function readPrivateLessonRules(tx: Transaction, gymId: string): Promise<PrivateLessonRules> {
  const [found] = await tx.select({
    enabled: gyms.privateLessonsEnabled, audience: gyms.privateBookingAudience, paymentMode: gyms.privatePaymentMode,
    waiversRequired: gyms.privateWaiversRequired, lateCancelKeeps: gyms.privateLateCancelKeeps,
    windowDays: gyms.privateBookingWindowDays, minNoticeHours: gyms.privateMinNoticeHours,
    cutoffHours: gyms.privateCancelCutoffHours, stepMinutes: gyms.privateStartStepMinutes,
    timezone: gyms.timezone, billingEnabled: gyms.billingEnabled,
  }).from(gyms).where(eq(gyms.id, gymId));
  const row = found ?? notFound();
  // The database check keeps these values to the contract's sets.
  return { ...row, audience: row.audience as PrivateBookingAudience, paymentMode: row.paymentMode as PrivatePaymentMode,
    stepMinutes: row.stepMinutes as PrivateStartStep };
}
