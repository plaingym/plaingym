// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keeps webhook recovery state in its own table and only writes audit rows', () => {
  const source = readFileSync(new URL('./inbox-recovery.ts', import.meta.url), 'utf8');
  // The audit table is neither imported nor named in SQL: resets and exhaustions are read from stripe_event_recovery.
  expect(source).not.toMatch(/\bauditEvents\b/);
  expect(source).not.toMatch(/\baudit_events\b/);
  expect(source).toMatch(/\bstripeEventRecovery\b/);
  expect(source).toMatch(/\bwriteAudit\(/);
});
