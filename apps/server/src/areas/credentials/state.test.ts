// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { bestRecord, credentialDay, expiringWindow, expiringWindowDays, isHeld, judging, recordState } from './state.js';

let sequence = 0;
const record = (status: string, expiresOn: string | null, createdAt = '2026-01-01T00:00:00Z') =>
  ({ id: `00000000-0000-7000-8000-${String(++sequence).padStart(12, '0')}`, status, expiresOn, createdAt: new Date(createdAt) });
const days30 = { windowDays: 30, expires: true }, neverExpires = { windowDays: 30, expires: false };

describe('credential state', () => {
  it('is current through the expiry date, expiring within the window, and expired the day after', () => {
    expect(recordState(record('current', '2026-06-30'), '2026-05-30', days30)).toBe('current');
    expect(recordState(record('current', '2026-06-30'), '2026-05-31', days30)).toBe('expiring');
    expect(recordState(record('current', '2026-06-30'), '2026-06-30', days30)).toBe('expiring');
    expect(recordState(record('current', '2026-06-30'), '2026-07-01', days30)).toBe('expired');
    expect(recordState(record('current', null), '2099-01-01', days30)).toBe('current');
  });
  it('reads pending from the status and gives rejected and revoked records no standing', () => {
    expect(recordState(record('pending', '2020-01-01'), '2026-06-01', days30)).toBe('pending');
    expect(recordState(record('rejected', '2030-01-01'), '2026-06-01', days30)).toBeNull();
    expect(recordState(record('revoked', '2030-01-01'), '2026-06-01', days30)).toBeNull();
  });
  it('uses the longest reminder day as the window, else 30 days', () => {
    expect(expiringWindow({ reminderDays: [] })).toBe(expiringWindowDays);
    expect(expiringWindow({ reminderDays: [7, 60, 14] })).toBe(60);
    expect(judging({ reminderDays: [7, 60], expires: true })).toEqual({ windowDays: 60, expires: true });
    expect(recordState(record('current', '2026-07-30'), '2026-06-01', judging({ reminderDays: [60], expires: true }))).toBe('expiring');
    expect(recordState(record('current', '2026-07-30'), '2026-06-01', judging({ reminderDays: [], expires: true }))).toBe('current');
  });
  it('ignores a date a record kept once its type stopped expiring', () => {
    expect(recordState(record('current', '2020-01-31'), '2026-06-01', neverExpires)).toBe('current');
    expect(recordState(record('current', '2026-06-10'), '2026-06-01', neverExpires)).toBe('current');
    expect(recordState(record('revoked', '2030-01-01'), '2026-06-01', neverExpires)).toBeNull();
    // Kept dates no longer rank the records either: the newest one decides.
    const lapsed = record('current', '2020-01-31', '2026-03-01T00:00:00Z'), longer = record('current', '2030-01-31', '2026-01-01T00:00:00Z');
    expect(bestRecord([longer, lapsed], '2026-06-01', neverExpires)).toEqual({ record: lapsed, state: 'current' });
    expect(bestRecord([longer, lapsed], '2026-06-01', days30)).toEqual({ record: longer, state: 'current' });
  });
  it('judges the day in the gym zone: a record expiring today is current until the gym\'s midnight', () => {
    const expiring = record('current', '2026-03-09');
    // 23:59 in New York on the expiry date is already the next day in UTC.
    const lastMinute = credentialDay(new Date('2026-03-10T03:59:00Z'), 'America/New_York');
    expect(lastMinute).toBe('2026-03-09');
    expect(isHeld(recordState(expiring, lastMinute, days30)!)).toBe(true);
    const midnight = credentialDay(new Date('2026-03-10T04:00:00Z'), 'America/New_York');
    expect(midnight).toBe('2026-03-10');
    expect(recordState(expiring, midnight, days30)).toBe('expired');
    // East of UTC the gym's day starts first.
    expect(credentialDay(new Date('2026-03-09T14:00:00Z'), 'Pacific/Auckland')).toBe('2026-03-10');
  });
  it('picks the held record with the latest expiry, then a pending one, then the latest expired one', () => {
    const today = '2026-06-01';
    const old = record('current', '2026-01-31', '2025-02-01T00:00:00Z'), renewed = record('current', '2027-01-31', '2026-01-20T00:00:00Z');
    const later = record('current', '2026-12-31', '2026-05-01T00:00:00Z'), pending = record('pending', null, '2026-05-30T00:00:00Z');
    expect(bestRecord([old, later, renewed, pending], today, days30)).toEqual({ record: renewed, state: 'current' });
    expect(bestRecord([old, pending], today, days30)).toEqual({ record: pending, state: 'pending' });
    const older = record('current', '2025-01-31', '2024-02-01T00:00:00Z');
    expect(bestRecord([older, old, record('revoked', '2030-01-01')], today, days30)).toEqual({ record: old, state: 'expired' });
    expect(bestRecord([record('revoked', '2030-01-01'), record('rejected', null)], today, days30)).toEqual({ record: null, state: 'missing' });
    expect(bestRecord([], today, days30)).toEqual({ record: null, state: 'missing' });
  });
  it('counts a record with no expiry as the latest, and the newest record among equals', () => {
    const dated = record('current', '2030-01-01', '2026-01-01T00:00:00Z'), open = record('current', null, '2025-01-01T00:00:00Z');
    expect(bestRecord([dated, open], '2026-06-01', days30).record).toBe(open);
    const first = record('current', '2030-01-01', '2026-01-01T00:00:00Z'), second = record('current', '2030-01-01', '2026-02-01T00:00:00Z');
    expect(bestRecord([second, first], '2026-06-01', days30).record).toBe(second);
    expect(isHeld('expiring')).toBe(true);
    for (const state of ['expired', 'pending', 'missing'] as const) expect(isHeld(state)).toBe(false);
  });
});
