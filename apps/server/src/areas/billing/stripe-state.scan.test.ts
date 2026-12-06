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
const readsAudits = (source: string) => /\bauditEvents\b|\baudit_events\b/.test(source);

describe('the Stripe write fence, saved modes and test-mode disputes', () => {
  it('finds functions', () => {
    const source = '// a\nfunction a() {\n  return 1;\n}\n/** b */\nexport async function b() {\n  return auditEvents;\n}\n';
    expect(readsAudits(body(source, 'a'))).toBe(false);
    expect(readsAudits(body(source, 'b'))).toBe(true);
  });

  it('reads the switch snapshot, its reason and the latest test switch from the gym\'s Stripe state row', () => {
    const source = read('./stripe-writes.ts');
    for (const name of ['stripeState', 'latestTestSwitch', 'stripeSwitchSnapshot', 'stripeSwitch', 'lastSavedStripeMode'])
      expect(readsAudits(body(source, name)), name).toBe(false);
    expect(body(source, 'stripeState')).toContain('gymStripeStates');
    expect(readsAudits(source)).toBe(false);
  });

  it('reads the saved modes from the state row', () => {
    expect(readsAudits(body(read('../settings/go-live.restore.ts'), 'readSavedStripeMode'))).toBe(false);
    expect(body(read('../settings/go-live.restore.ts'), 'readSavedStripeMode')).toContain('gymStripeStates');
    expect(readsAudits(body(read('../settings/integrations.query.ts'), 'savedStripeMode'))).toBe(false);
    expect(readsAudits(read('../settings/integrations.query.ts'))).toBe(false);
  });

  it('reads test-mode disputes from the dispute records', () => {
    const condition = body(read('./alerts/disputes.query.ts'), 'testModeDispute');
    expect(readsAudits(condition)).toBe(false);
    expect(condition).toContain('invoiceDisputeRecords');
  });

  it('takes the reason for abandoning a creation across a switch from the state row', () => {
    const source = read('./customers.ts');
    expect(readsAudits(source)).toBe(false);
    expect(source).toContain('stripeSwitch(tx, gymId)');
  });
});
