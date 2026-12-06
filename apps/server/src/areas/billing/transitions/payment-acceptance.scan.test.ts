// SPDX-License-Identifier: AGPL-3.0-only
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Whether a payment settled its invoice is the `accepted` field on the payment. The `billing.payment.recorded`
 * audit row keeps the same value as history, and server code may write it but never read it back, except the audit
 * catch-up's step, which sets the field for a payment an older release recorded.
 */
const marker = /\bpaymentRecorded\b|['"`]billing\.payment\.recorded['"`]/g;
const writing = /\baudit\(\s*[^,()]+,\s*[^,()]+,\s*[^,()]+,\s*$/;
const importing = /\bimport\s*(?:type\s*)?\{[^}]*$/;
const defining = /\bconst\s+$|\bconst\s+paymentRecorded\s*=\s*$/;

function readsPaymentRecorded(source: string) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  return [...code.matchAll(marker)].some(match => {
    const before = code.slice(0, match.index);
    return !(writing.test(before) || importing.test(before) || defining.test(before));
  });
}

describe('payment acceptance is not read from the audit trail', () => {
  it.each([
    "tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.payment.recorded'))",
    'await recorded(tx, paymentRecorded, paymentId)',
    "sql`select 1 from audit_events where action = 'billing.payment.recorded'`",
    'const rows = await tx.select().from(auditEvents).where(eq(auditEvents.action, paymentRecorded))',
  ])('detects a read: %s', source => { expect(readsPaymentRecorded(source)).toBe(true); });
  it.each([
    "export const paymentRecorded = 'billing.payment.recorded';",
    "import { accepted, audit, paymentRecorded, recorded } from './store.js';",
    "await audit(tx, context, clock, paymentRecorded, 'payment', request.paymentId, { accepted: isAccepted });",
    "// The 'billing.payment.recorded' audit row is history only.",
  ])('allows writing the audit row: %s', source => { expect(readsPaymentRecorded(source)).toBe(false); });
  it('finds no server code reading the payment audit row but the catch-up step', () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const readers = globSync('**/*.{ts,tsx}', { cwd: root }).filter(file => !/\.(?:test|spec)\./.test(file))
      .filter(file => readsPaymentRecorded(readFileSync(new URL(file.replaceAll('\\', '/'), new URL('../../../', import.meta.url)), 'utf8')))
      .map(file => file.replaceAll('\\', '/'));
    expect(readers).toEqual(['areas/billing/transitions/refunds.catchup.ts']);
  });
});
