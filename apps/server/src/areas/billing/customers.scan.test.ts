// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** The source of one top-level function: from its declaration to the next top-level statement or doc comment. */
function body(source: string, name: string) {
  const starts = ['function ', 'async function ', 'export function ', 'export async function ']
    .map(head => source.indexOf('\n' + head + name + '(')).filter(index => index >= 0);
  if (!starts.length) throw new Error(name + ' not found');
  const start = starts[0]! + 1;
  const rest = source.slice(start + 1), end = rest.search(/^(?:export |const |type |function |async function |\/\*\*)/m);
  return source.slice(start, end < 0 ? undefined : start + 1 + end);
}
/** One statement, from its first characters to the semicolon that ends its line. */
function statement(source: string, head: string) {
  const start = source.indexOf(head);
  if (start < 0) throw new Error(head + ' not found');
  return source.slice(start, source.indexOf(';\n', start) + 1);
}
const readsAudits = (source: string) => /\bauditEvents\b|\baudit_events\b/.test(source);

describe('customer creation state', () => {
  it('finds functions and statements', () => {
    const source = '// a\nfunction a() {\n  return 1;\n}\n/** b */\nexport async function b() {\n  const c = auditEvents\n    .x;\n  return c;\n}\n';
    expect(readsAudits(body(source, 'a'))).toBe(false);
    expect(readsAudits(body(source, 'b'))).toBe(true);
    expect(statement(source, 'const c =')).toBe('const c = auditEvents\n    .x;');
  });

  it('reads the reservation and generation from the creation row, not from audit rows', () => {
    const source = read('./customers.ts');
    for (const name of ['customerCreation', 'currentReservation']) expect(readsAudits(body(source, name)), name).toBe(false);
    expect(body(source, 'customerCreation')).toContain('stripeCustomerCreations');
    expect(source).not.toContain('householdAudits');
  });

  it('reads the creation lease and match holds from the creation row, not from audit rows', () => {
    const source = read('../links/campaigns.customers.ts');
    for (const name of ['campaignCreationLease', 'creationLease', 'ambiguityHolds', 'creationHolds', 'campaignCustomerHolds', 'recordMatchHold'])
      expect(readsAudits(body(source, name)), name).toBe(false);
    // Matching writes its audits through writeAudit and reads none back.
    expect(readsAudits(source)).toBe(false);
  });

  it('finds the households a switch unlinks for a creation in flight from the creation rows', () => {
    const reserved = statement(read('../settings/integrations.ts'), 'const reserved =');
    expect(reserved).toContain('stripeCustomerCreations.lastReservedAt');
    expect(readsAudits(reserved)).toBe(false);
    expect(read('../settings/integrations.ts')).not.toContain('billing.customer.creation_reserved');
  });
});
