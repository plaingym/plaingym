// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { systemTables } from '../../../db/system-tables.mjs';
import type { jobs } from '../../../db/src/schema/index.js';
import {
  importsContracts, importPlanRequestSchema, importJobSchema, importPreviewResponseSchema, importPreviewStateSchema,
  uploadCsvRequestSchema, exportDatasets, exportDatasetSchema, exportJobSchema, type ImportJob,
} from './index.js';
import { canStaff, staffRoles } from '../permissions.js';

const id = '019a08bf-1234-7000-8000-000000000001';
const now = '2026-10-21T20:00:00Z';
const plan = { uploadId: id, mapper: 'people', mapping: [{ sourceColumn: 'First name', targetField: 'firstName' }], duplicatePolicy: 'error' };
const job = { id, uploadId: id, mapper: 'people', dryRun: true, status: 'succeeded', totalRows: 5000,
  processedRows: 5000, committedRows: 0, errorCount: 0, createdAt: now, completedAt: now };

describe('import and export contracts', () => {
  it('includes lead details and contact history in exports', () => {
    expect(exportDatasets).toEqual(expect.arrayContaining(['leads', 'lead_contacts']));
    expect(exportDatasetSchema.parse('leads')).toBe('leads');
    expect(exportDatasetSchema.parse('lead_contacts')).toBe('lead_contacts');
  });
  it('includes the complete pack catalog, sale snapshots and member credit ledger in every export', () => {
    for (const name of ['class_packs', 'class_pack_tax_rates', 'class_pack_sales', 'class_credit_entries']) {
      expect(exportDatasets).toContain(name);
      expect(exportDatasetSchema.parse(name)).toBe(name);
    }
  });
  it('includes every private lesson table in every export', () => {
    for (const name of ['private_lesson_types', 'private_lesson_type_tax_rates', 'private_instructors', 'private_instructor_rates',
      'private_availability_windows', 'private_time_off', 'private_bookings', 'private_booking_refunds', 'private_lesson_packs',
      'private_lesson_pack_tax_rates', 'private_lesson_pack_sales', 'private_credit_entries']) {
      expect(exportDatasets).toContain(name);
      expect(exportDatasetSchema.parse(name)).toBe(name);
    }
  });
  it('includes the gym display tables in every export', () => {
    for (const name of ['display_settings', 'display_documents', 'round_timers']) {
      expect(exportDatasets).toContain(name);
      expect(exportDatasetSchema.parse(name)).toBe(name);
    }
  });
  it('accepts multipart CSV files within the upload size limit', () => {
    expect(uploadCsvRequestSchema.safeParse({ file: new File(['name\nA\n'], 'members.csv', { type: 'text/csv' }) }).success).toBe(true);
    expect(uploadCsvRequestSchema.safeParse({ file: new File([], 'empty.csv') }).success).toBe(false);
    expect(uploadCsvRequestSchema.safeParse({ file: 'file contents' }).success).toBe(false);
    expect(uploadCsvRequestSchema.safeParse({ file: new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'too-large.csv') }).success).toBe(false);
  });
  it('rejects ambiguous mappings and destinations that could overwrite a secret hash', () => {
    expect(importPlanRequestSchema.parse(plan)).toEqual(plan);
    expect(importPlanRequestSchema.safeParse({ ...plan, mapping: [plan.mapping[0], plan.mapping[0]] }).success).toBe(false);
    expect(importPlanRequestSchema.safeParse({ ...plan, mapping: [{ sourceColumn: 'Secret', targetField: 'pinHash' }] }).success).toBe(false);
    expect(importPlanRequestSchema.safeParse({ ...plan, gymId: id }).success).toBe(false);
  });
  it('makes preview pagination, duplicate actions, and summary counts explicit', () => {
    const preview = { data: [{ rowNumber: 2, values: { firstName: 'A' }, action: 'update', duplicateIds: [id] }],
      pagination: { limit: 50, offset: 0, total: 1 }, summary: { totalRows: 1, create: 0, update: 1, skip: 0, errors: 0 } };
    expect(importPreviewResponseSchema.parse(preview)).toEqual(preview);
    expect(importPreviewResponseSchema.safeParse({ ...preview, pagination: { limit: 50, offset: 0 } }).success).toBe(false);
    expect(importPreviewStateSchema.parse({ status: 'ready', preview })).toEqual({ status: 'ready', preview });
    for (const status of ['queued', 'computing']) {
      expect(importPreviewStateSchema.parse({ status, id, uploadId: id })).toEqual({ status, id, uploadId: id });
      expect(importPreviewStateSchema.safeParse({ status, id }).success).toBe(false);
    }
    expect(importPreviewStateSchema.parse({ status: 'failed', message: 'Try again' })).toEqual({ status: 'failed', message: 'Try again' });
    expect(importPreviewStateSchema.safeParse({ status: 'ready' }).success).toBe(false);
    expect(importPreviewStateSchema.safeParse({ status: 'failed', message: 'x'.repeat(2001) }).success).toBe(false);
  });
  it('rejects committed dry runs and counters beyond the input size', () => {
    expect(importJobSchema.parse(job)).toEqual(job);
    expect(importJobSchema.safeParse({ ...job, committedRows: 1 }).success).toBe(false);
    expect(importJobSchema.safeParse({ ...job, processedRows: 5001 }).success).toBe(false);
    expect(importJobSchema.safeParse({ ...job, dryRun: false, committedRows: 5001 }).success).toBe(false);
    expectTypeOf<ImportJob['status']>().toExtend<typeof jobs.$inferSelect.status>();
    expectTypeOf<ImportJob['id']>().toEqualTypeOf<typeof jobs.$inferSelect.id>();
  });
  it('covers every domain table and excludes system tables and retained run state', () => {
    // Compare the export manifest with the authoritative schema declarations.
    const schemaDirectory = new URL('../../../db/src/schema/', import.meta.url);
    const tableNames = readdirSync(schemaDirectory).filter((file) => file.endsWith('.ts')).flatMap((file) =>
      [...readFileSync(new URL(file, schemaDirectory), 'utf8').matchAll(/pgTable\('([^']+)'/g)].map((match) => match[1]!),
    );
    const systemNames = new Set(systemTables.map((table) => table.name));
    // Progress, retained issues, signed archive links, email and SMS send state, billing's follow-up rows (which drive this
    // install's jobs), public request IDs, billing's payment processor, webhook, signed-link session and restore state
    // (which tracks this install's own processor calls and restores), Stripe state, erasure cleanup state, once-only markers and the audit
    // catch-up's marks are operational state, not portable gym datasets.
    const runState = new Set(['import_runs', 'import_chunks', 'export_runs', 'email_deliveries', 'sms_deliveries', 'sms_daily_usage', 'sms_opted_out_numbers', 'announcement_recipients', 'announcement_sms_recipients',
      'billing_transition_effects', 'public_requests', 'invoice_payment_intents', 'unsaved_payment_methods', 'stripe_event_recovery', 'signed_link_sessions', 'gym_restores',
      'gym_stripe_states', 'stripe_disconnects', 'expired_checkout_sessions', 'household_stripe_customers', 'stripe_customer_creations', 'invoice_dispute_records', 'dispute_reversal_entries', 'payment_method_imports',
      'erasure_customer_redactions', 'erasure_redaction_jobs', 'erasure_billing_email_clears', 'gym_markers', 'audit_catchup_marks']);
    expect([...exportDatasets].sort()).toEqual(tableNames.filter((name) => !systemNames.has(name) && !runState.has(name)).sort());
    for (const name of [...systemNames, ...runState]) expect(exportDatasetSchema.safeParse(name).success).toBe(false);
  });
  it('reads unique saved dataset subsets and gives a download only to a completed export', () => {
    const pending = { id, status: 'pending', datasets: [...exportDatasets], createdAt: now,
      completedAt: null, downloadUrl: null, expiresAt: null };
    expect(exportJobSchema.parse(pending)).toEqual(pending);
    expect(exportJobSchema.safeParse({ ...pending, downloadUrl: 'https://example.com/export' }).success).toBe(false);
    expect(exportJobSchema.safeParse({ ...pending, status: 'succeeded' }).success).toBe(false);
    const complete = { ...pending, status: 'succeeded', completedAt: now,
      downloadUrl: 'https://example.com/export', expiresAt: '2026-10-22T20:00:00Z' };
    expect(exportJobSchema.parse(complete)).toEqual(complete);
    const olderDatasets = exportDatasets.filter(name => !['announcements', 'announcement_opt_outs', 'leads', 'lead_contacts'].includes(name));
    for (const saved of [pending, complete]) expect(exportJobSchema.parse({ ...saved, datasets: olderDatasets }).datasets).toEqual(olderDatasets);
    expect(exportJobSchema.safeParse({ ...complete, datasets: [] }).success).toBe(false);
    expect(exportJobSchema.safeParse({ ...complete, datasets: ['unknown_dataset'] }).success).toBe(false);
    expect(exportJobSchema.safeParse({ ...complete, datasets: [...exportDatasets.slice(1), exportDatasets[1]] }).success).toBe(false);
  });
  it.each(Object.entries(importsContracts))('%s permits managers and denies coaches/front desk', (_operation, contract) => {
    for (const role of staffRoles) expect(canStaff([role], contract.permission.capability)).toBe(['owner', 'admin'].includes(role));
  });
});

describe('imports response validation', () => {
  it('retains file and size validation under the binary annotation', () => {
    expect(uploadCsvRequestSchema.safeParse({ file: new File(['a,b'], 'roster.csv') }).success).toBe(true);
    expect(uploadCsvRequestSchema.safeParse({ file: 'roster.csv' }).success).toBe(false);
    expect(uploadCsvRequestSchema.safeParse({ file: new File([], 'empty.csv') }).success).toBe(false);
    expect(uploadCsvRequestSchema.safeParse({ file: new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'large.csv') }).success).toBe(false);
    expect(uploadCsvRequestSchema.shape.file.meta()).toEqual({ type: 'string', format: 'binary' });
  });
});
