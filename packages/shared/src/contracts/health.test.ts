// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { healthTileIds, healthTileSchema, healthResponseSchema, healthContracts, chargeFailureReportSchema, chargeFailuresResponseSchema,
  dismissChargeFailuresRequestSchema, dismissChargeFailuresResponseSchema, maxDismissedChargeRuns, autoUpdateContracts,
  autoUpdateSettingsResponseSchema, updateAutoUpdateSettingsRequestSchema, sharedDiskVolume, backupFailureCauseSchema, manualBackupSchema } from './index.js';
import { canStaff, staffRoles } from '../permissions.js';

const now = '2026-10-21T20:00:00Z';
const details = {
  last_backup: { latestRestorableAt: now, ageSeconds: 20, overdue: false, noneUnderCurrentKey: false, retainedBytes: 100,
    retentionBudgetBytes: 1000, pruningStopped: false, keyReminder: true },
  failed_jobs: { failed: 0, pending: 2, running: 1, oldestFailureAt: null, failedVersion: 'none' },
  invoice_effects: { exhausted: 0 },
  customer_redactions: { abandoned: 1, waiting: 1, customers: [{ customerId: 'cus_a', household: null, waiting: true },
    { customerId: 'cus_b', household: { id: '019a0af0-9c00-7000-8000-0000000000ab', name: 'Test family', memberId: null } }] },
  smtp: { configured: true, lastTestAt: now },
  disk: { uploads: { totalBytes: 1000, availableBytes: 800 }, backupStaging: null, sameFilesystem: false },
  version: { version: '0.1.0', sourceUrl: 'https://example.com/source' },
  stripe_webhooks: { lastReceivedAt: now, lastProcessedAt: now, pending: 0, failed: 0 },
  last_charge_run: { lastStartedAt: now, lastCompletedAt: now, result: 'succeeded', invoicesProcessed: 1, failures: 0 },
  automatic_updates: { enabled: true, lastAttemptAt: now, result: 'rolled_back', fromVersion: '0.1.0', toVersion: '0.1.1' },
  update_available: { currentVersion: '0.1.0', latestVersion: '0.2.0', available: true, releaseUrl: 'https://example.com/release' },
  google_login: { configured: true },
  sms: { configured: true, memberSmsEnabled: true, sentToday: 2, refusedToday: 0, smsDailyCap: 1000, lastTestAt: null, lastTestResult: null },
};
const tiles = healthTileIds.map((id) => ({ id, status: 'healthy', checkedAt: now, message: 'Status checked', details: details[id] }));

describe('backup failure causes', () => {
  const causes = ['credentials_rejected', 'access_denied', 'bucket_missing', 'endpoint_unreachable', 'other'];
  const id = '019a0af0-9c00-7000-8000-0000000000aa';
  it('parses every cause, a refused access included, on the tile and the manual backup', () => {
    expect([...backupFailureCauseSchema.options].sort()).toEqual([...causes].sort());
    for (const cause of causes) {
      expect(healthTileSchema.safeParse({ id: 'last_backup', status: 'error', checkedAt: now, message: 'Checked',
        details: { ...details.last_backup, destinationFailure: cause } }).success).toBe(true);
      expect(manualBackupSchema.parse({ requestId: id, status: 'failed', requestedAt: now, completedAt: now, snapshotId: null, failure: cause }).failure).toBe(cause);
    }
    expect(manualBackupSchema.parse({ requestId: id, status: 'failed', requestedAt: now, completedAt: now, snapshotId: null }).failure).toBeNull();
  });
});

describe('health contracts', () => {
  it.each(healthTileIds)('%s supports checked, failed, and not-configured provider states', (id) => {
    for (const status of ['healthy', 'warning', 'error', 'not_configured', 'unavailable']) {
      expect(healthTileSchema.safeParse({ id, status, checkedAt: now, message: 'Status checked', details: details[id] }).success).toBe(true);
    }
    expect(healthTileSchema.safeParse({ id, status: 'not_configured', checkedAt: null, message: 'Not configured', details: null }).success).toBe(true);
    expect(healthTileSchema.safeParse({ id, status: 'healthy', checkedAt: now, message: 'Checked', details: null }).success).toBe(false);
    expect(healthTileSchema.safeParse({ id, status: 'healthy', checkedAt: null, message: 'Checked', details: details[id] }).success).toBe(false);
  });
  it('requires every tile exactly once and accepts initial placeholders for unconfigured providers', () => {
    expect(healthResponseSchema.parse({ data: { generatedAt: now, tiles } }).data.tiles).toHaveLength(healthTileIds.length);
    const placeholders = healthTileIds.map((id) => ({ id, status: 'not_configured', checkedAt: null, message: 'Not configured', details: null }));
    expect(healthResponseSchema.parse({ data: { generatedAt: now, tiles: placeholders } }).data.tiles).toHaveLength(healthTileIds.length);
    expect(healthResponseSchema.safeParse({ data: { generatedAt: now, tiles: tiles.slice(1) } }).success).toBe(false);
    expect(healthResponseSchema.safeParse({ data: { generatedAt: now, tiles: [...tiles.slice(1), tiles[1]] } }).success).toBe(false);
  });
  it('rejects details for the wrong provider, impossible disk statistics, or secret configuration', () => {
    expect(healthTileSchema.safeParse({ ...tiles[0], details: details.smtp }).success).toBe(false);
    expect(healthTileSchema.safeParse({ ...tiles[3], details: { uploads: { totalBytes: 100, availableBytes: 101 }, backupStaging: null, sameFilesystem: false } }).success).toBe(false);
    expect(healthTileSchema.safeParse({ ...tiles[1], details: { ...details.failed_jobs, failed: -1 } }).success).toBe(false);
    expect(healthTileSchema.safeParse({ ...tiles[2], details: { ...details.smtp, password: 'hidden' } }).success).toBe(false);
    expect(healthTileSchema.safeParse({ ...tiles[5], details: { ...details.stripe_webhooks, payload: {} } }).success).toBe(false);
  });
  it('limits the system health page to managers', () => {
    for (const role of staffRoles) expect(canStaff([role], healthContracts.get.permission.capability)).toBe(['owner', 'admin'].includes(role));
  });
  it('keeps disk volumes separate, allows unconfigured staging, and validates both volumes', () => {
    const tile = (details: unknown) => healthTileSchema.safeParse({ ...tiles[3], details }).success;
    const disk = (uploads: unknown, backupStaging: unknown, sameFilesystem: unknown = false) => tile({ uploads, backupStaging, sameFilesystem });
    const volume = { totalBytes: 1000, availableBytes: 800 };
    expect(disk(volume, null)).toBe(true);
    expect(disk(volume, { totalBytes: 2000, availableBytes: 500 })).toBe(true);
    expect(disk(volume, { totalBytes: 2000, availableBytes: 500 }, true)).toBe(true);
    for (const invalid of [{ totalBytes: 0, availableBytes: 0 }, { totalBytes: 1000, availableBytes: -1 },
      { totalBytes: 1000, availableBytes: 1001 }, { ...volume, path: '/private' }]) {
      expect(disk(invalid, null)).toBe(false);
      expect(disk(volume, invalid)).toBe(false);
    }
    expect(disk(volume, undefined)).toBe(false);
    expect(disk(null, volume)).toBe(false);
    // A response cannot omit the flag: the page needs it to know whether the two figures are one filesystem.
    expect(tile({ uploads: volume, backupStaging: null })).toBe(false);
    expect(tile({ uploads: volume, backupStaging: null, sameFilesystem: 'yes' })).toBe(false);
    expect(tile({ uploads: volume, backupStaging: null, sameFilesystem: true })).toBe(false);
  });
  it('picks the volume that stands for a shared filesystem: the lower free figure, uploads on ties', () => {
    const uploads = { totalBytes: 1000, availableBytes: 500 }, staging = (availableBytes: number) => ({ totalBytes: 999, availableBytes });
    expect(sharedDiskVolume({ uploads, backupStaging: staging(500), sameFilesystem: true })).toBe(uploads);
    expect(sharedDiskVolume({ uploads, backupStaging: staging(900), sameFilesystem: true })).toBe(uploads);
    const lower = staging(100);
    expect(sharedDiskVolume({ uploads, backupStaging: lower, sameFilesystem: true })).toBe(lower);
    expect(sharedDiskVolume({ uploads, backupStaging: lower, sameFilesystem: false })).toBe(uploads);
    expect(sharedDiskVolume({ uploads, backupStaging: null, sameFilesystem: false })).toBe(uploads);
  });
  it('limits the charge failure reports and their dismissal to managers, like the page that shows them', () => {
    for (const contract of [healthContracts.listChargeFailures, healthContracts.dismissChargeFailures]) {
      expect(contract.permission).toEqual(healthContracts.get.permission);
      for (const role of staffRoles) expect(canStaff([role], contract.permission.capability)).toBe(['owner', 'admin'].includes(role));
    }
  });
  it('accepts a dismissal of one run or of the named runs, and refuses one that names none', () => {
    const runId = '0198a000-0000-7000-8000-000000000001', other = '0198a000-0000-7000-8000-000000000002';
    expect(dismissChargeFailuresRequestSchema.parse({ runId })).toEqual({ runId });
    expect(dismissChargeFailuresRequestSchema.parse({ runIds: [runId, other] })).toEqual({ runIds: [runId, other] });
    const tooMany = Array.from({ length: maxDismissedChargeRuns + 1 }, (_, n) => `0198a000-0000-7000-8000-${String(n).padStart(12, '0')}`);
    // An empty body used to dismiss every report, including ones written after the list loaded.
    for (const body of [{}, { runIds: [] }, { runId, runIds: [other] }, { runId: 'run-1' }, { runId: null }, { runIds: ['run-1'] },
      { runIds: tooMany }, { runIds: null }, { runId, all: true }, []])
      expect(dismissChargeFailuresRequestSchema.safeParse(body).success).toBe(false);
    expect(dismissChargeFailuresRequestSchema.safeParse({ runIds: tooMany.slice(0, maxDismissedChargeRuns) }).success).toBe(true);
  });
  it('describes a report by run, day and the invoices that still need staff', () => {
    const failure = { invoiceId: '0198a000-0000-7000-8000-000000000002', number: 41, cause: 'needs_reconciliation' };
    const report = { runId: '0198a000-0000-7000-8000-000000000001', day: '2026-10-26', reportedAt: now, failures: [failure] };
    expect(chargeFailuresResponseSchema.safeParse({ data: [report] }).success).toBe(true);
    expect(chargeFailuresResponseSchema.safeParse({ data: [] }).success).toBe(true);
    expect(chargeFailureReportSchema.safeParse({ ...report, failures: [{ ...failure, number: null, cause: 'unexpected' }] }).success).toBe(true);
    // An emptied report is not listed, and a cause or extra field outside the contract is refused.
    for (const bad of [{ ...report, failures: [] }, { ...report, failures: [{ ...failure, cause: 'declined' }] },
      { ...report, failures: [{ ...failure, number: 0 }] }, { ...report, extra: true }, { ...report, day: 'yesterday' }])
      expect(chargeFailureReportSchema.safeParse(bad).success).toBe(false);
    expect(dismissChargeFailuresResponseSchema.safeParse({ data: { dismissed: [failure.invoiceId] } }).success).toBe(true);
  });
  it('reports a skipped automatic update, and keeps the other results', () => {
    for (const result of ['never_run', 'up_to_date', 'updated', 'rolled_back', 'failed', 'skipped'])
      expect(healthTileSchema.safeParse({ ...tiles[7], status: 'warning', details: { ...details.automatic_updates, result } }).success).toBe(true);
    expect(healthTileSchema.safeParse({ ...tiles[7], details: { ...details.automatic_updates, result: 'paused' } }).success).toBe(false);
    expect(healthTileSchema.safeParse({ ...tiles[7], details: { ...details.automatic_updates, reason: 'backups' } }).success).toBe(false);
  });
  it('limits the automatic update switch to owners and needs a revision to change it', () => {
    for (const contract of [autoUpdateContracts.get, autoUpdateContracts.update])
      for (const role of staffRoles) expect(canStaff([role], contract.permission.capability)).toBe(role === 'owner');
    expect(updateAutoUpdateSettingsRequestSchema.parse({ enabled: false, revision: 3 })).toEqual({ enabled: false, revision: 3 });
    expect(updateAutoUpdateSettingsRequestSchema.parse({ enabled: true, revision: 3, windowStart: 0 })).toEqual({ enabled: true, revision: 3, windowStart: 0 });
    expect(updateAutoUpdateSettingsRequestSchema.parse({ enabled: true, revision: 3, windowStart: 21 })).toMatchObject({ windowStart: 21 });
    for (const body of [{ enabled: false }, { enabled: 'no', revision: 3 }, { enabled: true, revision: 0 }, { enabled: true, revision: 3, available: true },
      { enabled: true, revision: 3, windowStart: 22 }, { enabled: true, revision: 3, windowStart: -1 }, { enabled: true, revision: 3, windowStart: 2.5 }, { enabled: true, revision: 3, windowStart: '2' }])
      expect(updateAutoUpdateSettingsRequestSchema.safeParse(body).success).toBe(false);
    expect(autoUpdateSettingsResponseSchema.safeParse({ data: { enabled: true, available: false, revision: 1, windowStart: 2 } }).success).toBe(true);
    expect(autoUpdateSettingsResponseSchema.safeParse({ data: { enabled: true, available: false, revision: 1 } }).success).toBe(false);
  });
});
