// SPDX-License-Identifier: AGPL-3.0-only
// Which reminder step a record is due on a gym-zone day. Pure: the jobs read the rows and call these.
import { addDays } from '@plaingym/shared/time';

export interface ReminderOptions {
  readonly restricted: boolean;
  readonly expires: boolean;
  readonly archivedAt: Date | null;
  readonly reminderDays: readonly number[];
  readonly remindOnDay: boolean;
}

/**
 * A type's reminder steps, largest first: each reminder day, and 0 for the day itself. None for a restricted type (it
 * is in no email), a type that doesn't expire, or an archived one, so nothing sends while a type's reminders are off.
 */
export function reminderSteps(type: ReminderOptions): number[] {
  if (type.restricted || !type.expires || type.archivedAt) return [];
  const steps = [...new Set(type.reminderDays.filter(day => day >= 1 && day <= 365))];
  if (type.remindOnDay) steps.push(0);
  return steps.sort((a, b) => b - a);
}

/**
 * The step a record expiring on `expiresOn` is due for on `today`: the smallest step it has reached, so a record added
 * or turned on late gets the one reminder that still fits rather than every earlier one. Null before the first step and
 * after the expiry date (a lapsed record gets no reminder late).
 */
export function dueStep(steps: readonly number[], expiresOn: string, today: string): number | null {
  if (expiresOn < today) return null;
  let due: number | null = null;
  for (const step of steps) if (expiresOn <= addDays(today, step) && (due === null || step < due)) due = step;
  return due;
}

/**
 * Whether a step taken on the gym-zone day `takenOn` was taken for an earlier expiry date than the record's
 * `expiresOn`. A step is taken only once the expiry is within its days, so a date beyond them means staff moved the
 * expiry later since, and the new date's steps are still to come.
 */
export function takenForEarlierExpiry(step: number, takenOn: string, expiresOn: string): boolean {
  return expiresOn > addDays(takenOn, step);
}

/** The latest expiry date any of the steps can reach from `today`: the scan reads records up to it. */
export function reminderHorizon(steps: readonly number[], today: string): string | null {
  return steps.length ? addDays(today, Math.max(...steps)) : null;
}
