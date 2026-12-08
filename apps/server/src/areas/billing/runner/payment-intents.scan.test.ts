// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keeps the sweep and the processing transition off the audit log', () => {
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  for (const path of ['./reconciliation.ts', '../transitions/bank.ts'])
    expect(source(path), path).not.toMatch(/\bauditEvents\b|\baudit_events\b/);
  const transitions = source('../transitions/index.ts');
  const start = transitions.indexOf('async paymentProcessing('), end = transitions.indexOf('async processingFailed(');
  expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
  expect(transitions.slice(start, end)).toContain('insert(invoicePaymentIntents)');
  expect(transitions.slice(start, end)).not.toMatch(/\bauditEvents\b|\baudit_events\b/);
  // The one exception numbers the new audit for the previous release, which orders debits by those numbers. Nothing else
  // in the transition uses the number.
  expect(transitions.match(/\bnextProcessingAudit\(/g)).toHaveLength(1);
  expect(transitions.slice(start, end)).toContain('audited = await nextProcessingAudit(');
  expect(transitions.slice(start, end).match(/\baudited\b/g)).toHaveLength(2);
  expect(transitions.slice(start, end)).toMatch(/await audit\(tx, context, clock, invoiceProcessing,[^;]*sequence: audited \}/);
});
