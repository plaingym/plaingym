// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- Explain the restore check's dispute query in the disposable test database.
import { eq, sql } from 'drizzle-orm';
import { invoiceDisputeRecords, invoices, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { restorableDisputes } from '../runner/reconciliation.js';
import { stripeAuditFactory } from '../stripe-state.test-helper.js';
import { alertedDispute, testModeDispute, unalertedDisputes, unalertedOtherDisputes } from './disputes.query.js';

const db = useTestDatabase(), factory = createFactories(db), stripeAudit = stripeAuditFactory(db.forGym);
const gymId = uuidv7();
const ids: Record<'cleared' | 'testPayment' | 'livePayment' | 'allMarked' | 'oneUnmarked', string> =
  { cleared: '', testPayment: '', livePayment: '', allMarked: '', oneUnmarked: '' };
let householdId: string;

async function disputed(name: keyof typeof ids, marked: boolean[]) {
  const disputeId = `dp_${name}`;
  const { id } = await factory('invoices', gymId, { householdId, currency: 'USD', disputeId, disputeStatus: 'open' });
  ids[name] = id;
  const paymentIds: string[] = [];
  for (const test of marked) paymentIds.push((await factory('payments', gymId, { invoiceId: id, currency: 'USD', method: 'card',
    reference: test ? stripeTestPaymentReference : null })).id);
  const audit = (after: Record<string, unknown>, createdAt: string) => stripeAudit(gymId, { action: 'billing.invoice.disputed',
    targetType: 'invoice', targetId: id, after: { disputeId, ...after }, occurredAt: new Date(createdAt), createdAt: new Date(createdAt) });
  return { paymentIds, audit };
}

beforeAll(async () => {
  await factory('gyms', gymId);
  ({ id: householdId } = await factory('households', gymId));
  // A switch to live closed it.
  const cleared = await disputed('cleared', [false]);
  await cleared.audit({ paymentId: cleared.paymentIds[0], status: 'open' }, '2028-03-01T00:00:00Z');
  await cleared.audit({ reason: 'stripe_test_cleared', status: 'closed' }, '2028-03-02T00:00:00Z');
  // The latest audit names a payment marked as test.
  const testPayment = await disputed('testPayment', [true, false]);
  await testPayment.audit({ paymentId: testPayment.paymentIds[0] }, '2028-03-01T00:00:00Z');
  // The latest audit names a live payment; an older one and another payment on the invoice are marked.
  const livePayment = await disputed('livePayment', [true, false]);
  await livePayment.audit({ paymentId: livePayment.paymentIds[0] }, '2028-03-01T00:00:00Z');
  await livePayment.audit({ paymentId: livePayment.paymentIds[1] }, '2028-03-02T00:00:00Z');
  // No payment ID recorded, and every payment marked.
  const allMarked = await disputed('allMarked', [true, true]);
  await allMarked.audit({}, '2028-03-01T00:00:00Z');
  // No payment ID recorded, and one payment unmarked.
  const oneUnmarked = await disputed('oneUnmarked', [true, false]);
  await oneUnmarked.audit({}, '2028-03-01T00:00:00Z');
});

const live = () => [ids.livePayment, ids.oneUnmarked].sort();

it('marks the cleared dispute and those on test payments as test-mode, as before', async () => {
  const test = await db.forGym(gymId, tx => tx.select({ id: invoices.id }).from(invoices).where(testModeDispute(tx, gymId)));
  expect(test.map(row => row.id).sort()).toEqual([ids.cleared, ids.testPayment, ids.allMarked].sort());
  const restorable = await db.forGym(gymId, tx => restorableDisputes(tx, gymId));
  expect(restorable.map(row => row.id).sort()).toEqual(live());
  const unalerted = await db.forGym(gymId, tx => unalertedDisputes(tx, gymId));
  expect(unalerted.map(row => row.id).sort()).toEqual(live());
});

it('lists the other disputes of an invoice for an alert until the owner was told, leaving out test-mode ones', async () => {
  const gym = uuidv7();
  await factory('gyms', gym);
  const home = await factory('households', gym);
  const invoice = await factory('invoices', gym, { householdId: home.id, currency: 'USD', disputeId: 'dp_named', disputeStatus: 'open' });
  const pay = (reference: string | null) => factory('payments', gym, { invoiceId: invoice.id, currency: 'USD', method: 'card', reference });
  const livePayment = await pay(null), testPayment = await pay(stripeTestPaymentReference);
  const record = (disputeId: string, change: object) => factory('invoiceDisputeRecords', gym, { invoiceId: invoice.id, disputeId, ...change });
  await record('dp_named', { paymentId: livePayment.id, status: 'open' });
  await record('dp_other', { paymentId: livePayment.id, status: 'lost' });
  await record('dp_test', { paymentId: testPayment.id, status: 'open' });
  await record('dp_cleared', { paymentId: livePayment.id, status: 'closed', testClosedAt: new Date('2028-03-02T00:00:00Z') });
  const others = (of = gym) => db.forGym(of, tx => unalertedOtherDisputes(tx, of));
  expect((await others()).map(row => [row.id, row.disputeId])).toEqual([[invoice.id, 'dp_other']]);
  expect(await others(gymId)).toEqual([]);
  const status = async (disputeId: string) => (await db.forGym(gym, tx => alertedDispute(tx, gym, invoice.id, disputeId)))?.status;
  expect([await status('dp_named'), await status('dp_other'), await status('dp_test'), await status('dp_cleared')]).toEqual(['open', 'lost', undefined, undefined]);
  // The dispute's own record says whether the owner was told, not the alert's audit.
  await factory('auditEvents', gym, { action: 'billing.alert.dispute.sent', targetType: 'invoice', targetId: invoice.id, after: { disputeId: 'dp_other' } });
  expect(await others()).toHaveLength(1);
  await db.forGym(gym, tx => tx.update(invoiceDisputeRecords).set({ ownerAlertedAt: new Date('2028-03-03T00:00:00Z') }).where(eq(invoiceDisputeRecords.disputeId, 'dp_other')));
  expect(await others()).toEqual([]);
});

type PlanNode = { 'Node Type': string; 'Relation Name'?: string; Plans?: PlanNode[] };
const relations = (node: PlanNode): string[] =>
  [...node['Relation Name'] ? [node['Relation Name']] : [], ...(node.Plans ?? []).flatMap(relations)];

it.each([['the restore check\'s query', restorableDisputes], ['the scan of disputes no invoice names', unalertedOtherDisputes]] as const)(
  'reads the dispute records, not audit rows, in %s', async (_name, query) => {
  const plan = await db.forGym(gymId, async tx => {
    // eslint-disable-next-line database/system-tables -- Explain the query the restore check or the alert scan runs.
    const [row] = await tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(sql`explain (format json) ${query(tx, gymId).getSQL()}`);
    return row!['QUERY PLAN'][0]!.Plan;
  });
  expect(relations(plan)).toContain('invoice_dispute_records');
  expect(relations(plan)).not.toContain('audit_events');
});
