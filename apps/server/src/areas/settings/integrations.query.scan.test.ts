// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** The source of one top-level function: from its declaration to the next top-level statement or doc comment. */
function body(source: string, name: string) {
  const starts = ['\nexport function ' + name + '(', '\nexport async function ' + name + '(']
    .map(head => source.indexOf(head)).filter(index => index >= 0);
  if (!starts.length) throw new Error(name + ' not found');
  const start = starts[0]! + 1;
  const rest = source.slice(start + 1), end = rest.search(/^(?:export |const |\/\*\*)/m);
  return source.slice(start, end < 0 ? undefined : start + 1 + end);
}
const readsAudits = (source: string) => /\bauditEvents\b|\baudit_events\b/.test(source);

describe('what a test-to-live switch clears', () => {
  it('detects an audit read', () => {
    expect(readsAudits('tx.select().from(auditEvents)')).toBe(true);
    expect(readsAudits('sql`select 1 from audit_events`')).toBe(true);
    expect(readsAudits('tx.select().from(householdStripeCustomers)')).toBe(false);
    const source = '// a\nexport function a() {\n  return 1;\n}\n/** b */\nexport async function b() {\n  return auditEvents;\n}\n';
    expect(readsAudits(body(source, 'a'))).toBe(false);
    expect(readsAudits(body(source, 'b'))).toBe(true);
  });

  it('reads app-linked customers and imported cards from their tables, not from audit rows', () => {
    const source = read('./integrations.query.ts');
    for (const name of ['customerLinks', 'linkedCustomer', 'cardImports', 'testCards', 'stripeReference']) {
      expect(readsAudits(body(source, name)), name).toBe(false);
    }
    expect(body(source, 'customerLinks')).toContain('householdStripeCustomers');
    expect(body(source, 'cardImports')).toContain('paymentMethodImports');
    // No audit action of a link, adoption or card import is read back anywhere in the switch's queries.
    for (const action of ['billing.customer.linked', 'link_campaign.customer_matched', 'billing.customer.adopted', 'payment_method.created'])
      expect(source).not.toContain(action);
  });

  it('decides an adoption from its marker, not from the audit rows', () => {
    const text = body(read('../billing/customer-adoption.ts'), 'recordCustomerAdoption');
    // Everything before the audit is written: the lock and the marker check.
    expect(text).toContain('await write(tx)');
    const check = text.slice(0, text.indexOf('await write(tx)'));
    expect(check).toContain('householdStripeCustomers.adoptedAt');
    expect(readsAudits(check)).toBe(false);
  });
});
