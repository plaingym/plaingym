// SPDX-License-Identifier: AGPL-3.0-only
// A credential's standing, computed from its stored status and expiry date on a day in the gym's zone; never stored.
import { addDays, localDate } from '@plaingym/shared/time';
import type { CredentialRecordStatus, CredentialState } from '@plaingym/shared/contracts';

/** How many days before expiry a record counts as expiring when its type sets no reminder. */
export const expiringWindowDays = 30;

/** The type's expiring window: its longest reminder day when it sets any, else 30 days. */
export function expiringWindow(type: { readonly reminderDays: readonly number[] }): number {
  return type.reminderDays.length ? Math.max(...type.reminderDays) : expiringWindowDays;
}

/** How a type judges its records: its expiring window, and whether its records' expiry dates count at all. */
export interface Judging {
  readonly windowDays: number;
  /** False once the type doesn't expire: a date its records kept from before is ignored, so they stay current. */
  readonly expires: boolean;
}
export function judging(type: { readonly reminderDays: readonly number[]; readonly expires: boolean }, windowDays = expiringWindow(type)): Judging {
  return { windowDays, expires: type.expires };
}

/** The gym's calendar day at an instant: a record expiring on it is still current until the gym's midnight. */
export function credentialDay(now: Date, timezone: string): string {
  return localDate(now, timezone);
}

export interface StatedRecord {
  readonly status: CredentialRecordStatus | string;
  readonly expiresOn: string | null;
}
export type RecordState = Exclude<CredentialState, 'missing'>;

/**
 * One record's standing on `today` (a gym-zone date): `current` through its expiry date, `expiring` when that date is
 * within the type's window of today (today included), `expired` after it, `pending` while it waits for review. A
 * rejected or revoked record has none (null). A record without an expiry date, or of a type that doesn't expire, stays
 * current.
 */
export function recordState(record: StatedRecord, today: string, judge: Judging): RecordState | null {
  if (record.status === 'pending') return 'pending';
  if (record.status !== 'current') return null;
  const expiresOn = judgedExpiry(record, judge);
  if (expiresOn === null) return 'current';
  if (expiresOn < today) return 'expired';
  return expiresOn <= addDays(today, judge.windowDays) ? 'expiring' : 'current';
}

/** The expiry date that counts for a record: none once its type doesn't expire. */
export function judgedExpiry(record: StatedRecord, judge: Pick<Judging, 'expires'>): string | null {
  return judge.expires ? record.expiresOn : null;
}

/** Whether a holder in this state holds the credential today. */
export function isHeld(state: CredentialState): boolean {
  return state === 'current' || state === 'expiring';
}

const rank: Record<RecordState, number> = { current: 3, expiring: 3, pending: 2, expired: 1 };

/**
 * The record that decides a holder's standing for one type, and that standing: a held record first (the latest expiry,
 * one without an expiry date counting as latest, then the newest), else a pending one (the newest), else an expired one
 * (the latest expiry). With none of these the holder is `missing`. A type that doesn't expire ranks by newest only.
 */
export function bestRecord<T extends StatedRecord & { readonly createdAt: Date; readonly id: string }>(
  records: readonly T[], today: string, judge: Judging,
): { record: T | null; state: CredentialState } {
  let best: { record: T; state: RecordState } | null = null;
  for (const record of records) {
    const state = recordState(record, today, judge);
    if (!state) continue;
    if (!best || better({ record, state }, best, judge)) best = { record, state };
  }
  return best ?? { record: null, state: 'missing' };
}

function better<T extends StatedRecord & { readonly createdAt: Date; readonly id: string }>(
  a: { record: T; state: RecordState }, b: { record: T; state: RecordState }, judge: Judging,
): boolean {
  if (rank[a.state] !== rank[b.state]) return rank[a.state] > rank[b.state];
  if (a.state !== 'pending') {
    const left = judgedExpiry(a.record, judge) ?? '￿', right = judgedExpiry(b.record, judge) ?? '￿';
    if (left !== right) return left > right;
  }
  const time = a.record.createdAt.getTime() - b.record.createdAt.getTime();
  return time !== 0 ? time > 0 : a.record.id > b.record.id;
}
