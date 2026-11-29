// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { FakeGymSettingsAccessor } from './gym-settings.js';
import { FakeJobStatsQuery } from './job-stats.js';
import { TestClock } from '../clock.js';
import { FakeWebhookHealthQuery } from './webhook-health.js';
import { gym, otherGym } from './test-fixtures.js';
const settings = { gymId: gym, timezone: 'America/Vancouver', currency: 'CAD', billingEnabled: false,
  memberSmsEnabled: false, smsDailyCap: 1000, country: 'CA',
  memberEmailsEnabled: false, websiteEnabled: false, bookingWindowDays: 14, cancellationCutoffMinutes: 60, openMatCountsAsClass: false,
  privateLessonsEnabled: false, revision: 1 };
describe('Operational read interfaces', () => {
  it('returns explicit settings fields and rejects unknown gyms', async () => {
    const fake = new FakeGymSettingsAccessor([{ ...settings, stripeConfig: 'secret' } as typeof settings]);
    expect(await fake.get(gym)).toEqual(settings);
    expect(await fake.get(gym)).not.toHaveProperty('stripeConfig');
    await expect(fake.get(otherGym)).rejects.toMatchObject({ code: 'not_found' });
    fake.set({ ...settings, revision: 2, billingEnabled: true });
    expect(await fake.get(gym)).toMatchObject({ revision: 2, billingEnabled: true });
    const withoutPrivates: Partial<typeof settings> = { ...settings };
    delete withoutPrivates.privateLessonsEnabled;
    fake.set(withoutPrivates as Omit<typeof settings, 'privateLessonsEnabled'>);
    expect(await fake.get(gym)).toMatchObject({ privateLessonsEnabled: false });
    fake.set({ ...settings, privateLessonsEnabled: true });
    expect(await fake.get(gym)).toMatchObject({ privateLessonsEnabled: true });
  });
  it('validates timezone, currency and booking limits', () => {
    expect(() => new FakeGymSettingsAccessor([{ ...settings, currency: 'cad' }])).toThrow();
    expect(() => new FakeGymSettingsAccessor([{ ...settings, timezone: 'invalid-zone' }])).toThrow();
    expect(() => new FakeGymSettingsAccessor([{ ...settings, bookingWindowDays: -1 }])).toThrow();
    expect(() => new FakeGymSettingsAccessor([{ ...settings, revision: 0 }])).toThrow();
    expect(() => new FakeGymSettingsAccessor([{ ...settings, smsDailyCap: 0 }])).toThrow();
  });
  it('aggregates job statuses, with pending scheduled time and no install-level or other-gym rows', async () => {
    const fake = new FakeJobStatsQuery([
      { gymId: gym, status: 'pending', runAt: '2026-10-21T12:00:00Z' },
      { gymId: gym, status: 'pending', runAt: '2026-10-21T13:00:00+02:00' },
      { gymId: gym, status: 'failed', runAt: '2026-10-21T12:00:00Z' },
      { gymId: gym, status: 'running', runAt: '2026-10-21T12:00:00Z' },
      { gymId: null, status: 'failed', runAt: '2026-10-21T12:00:00Z' },
      { gymId: otherGym, status: 'failed', runAt: '2026-10-21T12:00:00Z' },
    ]);
    expect(await fake.get(gym)).toEqual({ pending: 2, running: 1, succeeded: 0, failed: 1, oldestPendingAt: '2026-10-21T13:00:00+02:00',
      oldestFailureAt: '2026-10-21T12:00:00Z', failedVersion: `job-2:${Date.parse('2026-10-21T12:00:00Z')}:0` });
    expect(await new FakeJobStatsQuery().get(gym)).toEqual({ pending: 0, running: 0, succeeded: 0, failed: 0, oldestPendingAt: null,
      oldestFailureAt: null, failedVersion: 'none' });
  });
  it('versions the unacknowledged failed fixtures by their sorted IDs, failure times and failure counts', async () => {
    const at = '2026-10-21T12:00:00Z', ms = Date.parse(at);
    const failed = (id: string, acknowledged = false, runAt = at, failureCount?: number) =>
      ({ id, gymId: gym, status: 'failed' as const, runAt, acknowledged, ...(failureCount === undefined ? {} : { failureCount }) });
    expect((await new FakeJobStatsQuery([failed('b'), failed('a', false, at, 2), failed('c', true)]).get(gym)).failedVersion)
      .toBe(`a:${ms}:2,b:${ms}:0`);
    expect((await new FakeJobStatsQuery([failed('c', true)]).get(gym)).failedVersion).toBe('none');
    // Two reads of an unchanged set agree; the same job failing again later, or again at the same time, changes it.
    const first = (await new FakeJobStatsQuery([failed('a')]).get(gym)).failedVersion;
    expect((await new FakeJobStatsQuery([failed('a')]).get(gym)).failedVersion).toBe(first);
    expect((await new FakeJobStatsQuery([failed('a', false, at, 0)]).get(gym)).failedVersion).toBe(first);
    expect((await new FakeJobStatsQuery([failed('a', false, '2026-10-21T12:00:01Z')]).get(gym)).failedVersion).not.toBe(first);
    expect((await new FakeJobStatsQuery([failed('a', false, at, 1)]).get(gym)).failedVersion).not.toBe(first);
    const long = await new FakeJobStatsQuery([failed('x'.repeat(40)), failed('y'.repeat(40))]).get(gym);
    expect(long.failedVersion).toMatch(/^fnv-[0-9a-f]{8}$/);
    expect((await new FakeJobStatsQuery([failed('y'.repeat(40)), failed('x'.repeat(40))]).get(gym)).failedVersion).toBe(long.failedVersion);
    const later = await new FakeJobStatsQuery([failed('x'.repeat(40)), failed('y'.repeat(40), false, '2026-10-21T12:00:01Z')]).get(gym);
    expect(later.failedVersion).toMatch(/^fnv-[0-9a-f]{8}$/);
    expect(later.failedVersion).not.toBe(long.failedVersion);
    const again = await new FakeJobStatsQuery([failed('x'.repeat(40)), failed('y'.repeat(40), false, at, 1)]).get(gym);
    expect(again.failedVersion).toMatch(/^fnv-[0-9a-f]{8}$/);
    expect(again.failedVersion).not.toBe(long.failedVersion);
  });
  it('chooses the oldest failed instant across offsets, independently of earlier pending and foreign jobs', async () => {
    const fake = new FakeJobStatsQuery([
      { gymId: gym, status: 'failed', runAt: '2026-10-21T11:30:00Z' },
      { gymId: gym, status: 'failed', runAt: '2026-10-21T13:00:00+02:00' },
      { gymId: gym, status: 'failed', runAt: '2026-10-21T10:00:00-02:00' },
      { gymId: gym, status: 'pending', runAt: '2026-10-20T00:00:00Z' },
      { gymId: otherGym, status: 'failed', runAt: '2026-10-19T00:00:00Z' },
      { gymId: null, status: 'failed', runAt: '2026-10-18T00:00:00Z' },
    ]);
    expect(await fake.get(gym)).toMatchObject({ failed: 3, oldestFailureAt: '2026-10-21T13:00:00+02:00' });
  });
  it('aggregates only the current gym webhook timestamps and mutually exclusive counts', async () => {
    const fake = new FakeWebhookHealthQuery([
      { gymId: gym, receivedAt: '2026-10-20T12:00:00Z', processedAt: '2026-10-20T13:00:00Z', failed: false },
      { gymId: gym, receivedAt: '2026-10-21T12:00:00Z', processedAt: null, failed: true },
      { gymId: gym, receivedAt: '2026-10-21T11:00:00Z', processedAt: null, failed: false },
      { gymId: otherGym, receivedAt: '2026-10-22T12:00:00Z', processedAt: null, failed: true },
      { gymId: null, receivedAt: '2026-10-22T12:00:00Z', processedAt: null, failed: true },
      // Received more than 7 days before the clock below: still unresolved, but not recent.
      { gymId: gym, receivedAt: '2026-10-10T12:00:00Z', processedAt: null, failed: true },
    ], new TestClock('2026-10-22T12:00:00Z'));
    expect(await fake.get(gym)).toEqual({
      lastReceivedAt: '2026-10-21T12:00:00Z', lastProcessedAt: '2026-10-20T13:00:00Z',
      pendingCount: 1, failedCount: 2, recentFailedCount: 1, firstChargeAttemptAt: null,
    });
    expect(await new FakeWebhookHealthQuery().get(gym)).toEqual({
      lastReceivedAt: null, lastProcessedAt: null, pendingCount: 0, failedCount: 0, recentFailedCount: 0, firstChargeAttemptAt: null,
    });
  });
  it('counts a webhook failure as recent by when it last failed, not when it was received', async () => {
    const fake = new FakeWebhookHealthQuery([
      // Received 30 days before the clock, failed again 1 day before it.
      { gymId: gym, receivedAt: '2026-09-22T12:00:00Z', processedAt: null, failed: true, failedAt: '2026-10-21T12:00:00Z' },
      // Received 30 days before the clock, last failed 9 days before it: older.
      { gymId: gym, receivedAt: '2026-09-22T12:00:00Z', processedAt: null, failed: true, failedAt: '2026-10-13T12:00:00Z' },
    ], new TestClock('2026-10-22T12:00:00Z'));
    expect(await fake.get(gym)).toMatchObject({ failedCount: 2, recentFailedCount: 1 });
  });
  it('ignores failed events that were already processed and exposes firstChargeAttemptAt when supplied', async () => {
    const fake = new FakeWebhookHealthQuery([
      { gymId: gym, receivedAt: '2026-10-21T12:00:00Z', processedAt: '2026-10-21T12:05:00Z', failed: true, failedAt: '2026-10-22T10:00:00Z' },
      { gymId: gym, receivedAt: '2026-10-20T12:00:00Z', processedAt: null, failed: false },
    ], new TestClock('2026-10-22T12:00:00Z'), { firstChargeAttemptAt: '2026-10-19T08:00:00Z' });
    expect(await fake.get(gym)).toEqual({
      lastReceivedAt: '2026-10-21T12:00:00Z',
      lastProcessedAt: '2026-10-21T12:05:00Z',
      pendingCount: 1,
      failedCount: 0,
      recentFailedCount: 0,
      firstChargeAttemptAt: '2026-10-19T08:00:00Z',
    });
  });
});
