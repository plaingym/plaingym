// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, gte, inArray, isNull } from 'drizzle-orm';
import { auditEvents, gymStripeStates, gyms, invoiceDisputeRecords, invoicePaymentIntents as intents, invoices, payments,
  type Transaction } from '@plaingym/db';
import type { AuditCatchupStep, CatchupAuditRow } from '../../core/audit-catchup.js';

const saved = 'integrations.stripe_saved', setup = 'setup.stripe_configured', cleared = 'integrations.stripe_test_cleared',
  removed = 'integrations.stripe_removed';
const disputed = 'billing.invoice.disputed';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Json = Record<string, unknown>;
const object = (value: unknown): Json => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const mode = (value: unknown): 'test' | 'live' | null => {
  const recorded = object(value).mode;
  return recorded === 'test' || recorded === 'live' ? recorded : null;
};
const newest = <T>(items: readonly T[], where: (item: T) => boolean): T | undefined => items.findLast(where);

type StateRow = typeof gymStripeStates.$inferSelect;
interface StripeAudit { id: string; action: string; before: unknown; after: unknown; occurredAt: Date }

/**
 * The gym's state by the rule the state tables were first filled with, from its Stripe audits in `created_at`, then ID
 * order. The saved modes are those of the newest saves. The snapshot is the newest test-data clear, the newest Payments
 * save that changed the mode, or the newest disconnect or setup save that changed or removed an earlier mode (a first
 * save moves none), and the test switch is the newest clear.
 */
function rebuilt(audits: readonly StripeAudit[]) {
  const saves = audits.filter(audit => audit.action !== cleared);
  const withMode = saves.filter(audit => mode(audit.after) !== null);
  const switched = (audit: StripeAudit) => {
    const before = mode(audit.before), after = mode(audit.after);
    if (audit.action === cleared) return true;
    if (audit.action === saved) return before !== null && after !== null && before !== after;
    return before !== null && (object(audit.after).mode === undefined || after === null || before !== after);
  };
  const snapshot = newest(audits, switched);
  const reason = !snapshot ? null : snapshot.action === cleared || object(snapshot.after).testDataCleared === true ? 'stripe_test_cleared'
    : object(snapshot.after).mode === null ? 'stripe_removed' : 'stripe_mode_changed';
  return { savedMode: mode(saves.at(-1)?.after),
    lastSavedMode: withMode.length ? mode(withMode.at(-1)!.after) : null, snapshot, reason, testSwitch: newest(audits, audit => audit.action === cleared) };
}

/**
 * A late bank debit recorded after the switch, but before this step, carries the previous switch's ID, which the hourly
 * check and the dashboard take for cleared test data. The unresolved ones get the new ID, unless the debit already has a
 * row with it. Their audits keep the old ID; the payment intents step doesn't add a row for those again.
 */
async function moveLateDebits(tx: Transaction, gymId: string, previous: string | null, next: StripeAudit) {
  // The check holds a debit's row and then waits for the gym row this step holds, so waiting here could deadlock. One
  // that is busy fails the page, which runs again later.
  const rows = await tx.select({ id: intents.id, invoiceId: intents.invoiceId, paymentIntentId: intents.paymentIntentId }).from(intents)
    .where(and(eq(intents.gymId, gymId), eq(intents.kind, 'late'), isNull(intents.resolvedAt), gte(intents.recordedAt, next.occurredAt),
      previous === null ? isNull(intents.stripeTestSwitchId) : eq(intents.stripeTestSwitchId, previous))).for('update', { noWait: true });
  if (!rows.length) return;
  const key = (row: { invoiceId: string; paymentIntentId: string }) => row.invoiceId + '\n' + row.paymentIntentId;
  const current = new Set((await tx.select({ invoiceId: intents.invoiceId, paymentIntentId: intents.paymentIntentId }).from(intents)
    .where(and(eq(intents.gymId, gymId), eq(intents.kind, 'late'), eq(intents.stripeTestSwitchId, next.id)))).map(key));
  const moved = rows.filter(row => !current.has(key(row))).map(row => row.id);
  if (moved.length) await tx.update(intents).set({ stripeTestSwitchId: next.id }).where(and(eq(intents.gymId, gymId), inArray(intents.id, moved)));
}

/**
 * Brings the gym's one `gym_stripe_states` row up to the Stripe saves and switches an earlier release recorded only as
 * audit rows. The saved modes follow the newest saves. The snapshot and the test switch move only to a later audit row
 * than the one they name, keeping that row's ID, so a write that read its snapshot before the move is refused and one
 * that read it after isn't. The late bank debits recorded since the test switch move with it.
 */
async function catchUpState(tx: Transaction, gymId: string) {
  const audits = await tx.select({ id: auditEvents.id, action: auditEvents.action, before: auditEvents.before, after: auditEvents.after,
    occurredAt: auditEvents.occurredAt }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.targetType, 'gym'),
    eq(auditEvents.targetId, gymId), inArray(auditEvents.action, [saved, setup, cleared, removed]))).orderBy(auditEvents.createdAt, auditEvents.id);
  if (!audits.length) return;
  const want = rebuilt(audits);
  const [row] = await tx.select().from(gymStripeStates).where(eq(gymStripeStates.gymId, gymId));
  const later = (current: string | null, next: StripeAudit | undefined) => {
    if (!next || next.id === current) return false;
    if (current === null) return true;
    const place = audits.findIndex(audit => audit.id === current);
    return place >= 0 && place < audits.findIndex(audit => audit.id === next.id);
  };
  const change: Partial<Omit<StateRow, 'id' | 'gymId' | 'createdAt'>> = {};
  if (!row || row.savedMode !== want.savedMode) change.savedMode = want.savedMode;
  if (!row || row.lastSavedMode !== want.lastSavedMode) change.lastSavedMode = want.lastSavedMode;
  if (later(row?.switchSnapshotId ?? null, want.snapshot)) {
    change.switchSnapshotId = want.snapshot!.id;
    change.switchSnapshotReason = want.reason;
  }
  if (later(row?.testSwitchId ?? null, want.testSwitch)) {
    change.testSwitchId = want.testSwitch!.id;
    change.testSwitchedAt = want.testSwitch!.occurredAt;
    await moveLateDebits(tx, gymId, row?.testSwitchId ?? null, want.testSwitch!);
  }
  if (!row) await tx.insert(gymStripeStates).values({ gymId, ...change }).onConflictDoNothing();
  else if (Object.keys(change).length) await tx.update(gymStripeStates).set(change).where(eq(gymStripeStates.gymId, gymId));
}

/**
 * Inserts the dispute records an earlier release left only as audit rows, naming the payment of the newest audit a
 * switch didn't write and the time a switch to live closed the dispute. A record that exists keeps what it holds: a
 * missing payment or closing time is filled, and a closed dispute stays closed.
 */
async function catchUpDisputes(tx: Transaction, gymId: string, rows: readonly CatchupAuditRow[]) {
  const invoiceIds = [...new Set(rows.filter(row => row.action === disputed && row.targetType === 'invoice').map(row => row.targetId))];
  if (!invoiceIds.length) return;
  const audits = await tx.select({ targetId: auditEvents.targetId, after: auditEvents.after, occurredAt: auditEvents.occurredAt })
    .from(auditEvents).where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, disputed), eq(auditEvents.targetType, 'invoice'),
      inArray(auditEvents.targetId, invoiceIds))).orderBy(auditEvents.createdAt, auditEvents.id);
  const known = new Set((await tx.select({ id: invoices.id }).from(invoices)
    .where(and(eq(invoices.gymId, gymId), inArray(invoices.id, invoiceIds)))).map(row => row.id));
  const groups = new Map<string, { invoiceId: string; disputeId: string; payment: string | null; closedAt: Date | null }>();
  for (const audit of audits) {
    const after = object(audit.after), disputeId = after.disputeId;
    if (typeof disputeId !== 'string' || !known.has(audit.targetId)) continue;
    const key = audit.targetId + '\n' + disputeId;
    const group = groups.get(key) ?? { invoiceId: audit.targetId, disputeId, payment: null, closedAt: null };
    if (after.reason === 'stripe_test_cleared') group.closedAt ??= audit.occurredAt;
    else group.payment = typeof after.paymentId === 'string' ? after.paymentId : null;
    groups.set(key, group);
  }
  const candidates = [...new Set([...groups.values()].flatMap(group => group.payment && uuid.test(group.payment) ? [group.payment] : []))];
  const real = new Set(candidates.length ? (await tx.select({ id: payments.id }).from(payments)
    .where(and(eq(payments.gymId, gymId), inArray(payments.id, candidates)))).map(row => row.id) : []);
  const recorded = new Map((await tx.select().from(invoiceDisputeRecords).where(and(eq(invoiceDisputeRecords.gymId, gymId),
    inArray(invoiceDisputeRecords.invoiceId, invoiceIds)))).map(row => [row.invoiceId + '\n' + row.disputeId, row]));
  const changes = [...groups].flatMap(([key, group]) => {
    const row = recorded.get(key), paymentId = group.payment && real.has(group.payment) ? group.payment : null;
    const change = { ...group, missing: !row, paymentId: row?.paymentId ? null : paymentId, closedAt: row?.testClosedAt ? null : group.closedAt };
    return change.missing || change.paymentId || change.closedAt ? [change] : [];
  });
  // A payment write locks its invoice or payment first and then waits for the gym row this step holds, so waiting here for
  // either (the records' foreign keys would) could deadlock. One that is busy fails the page, which runs again later.
  const inserted = changes.filter(change => change.missing).map(change => change.invoiceId);
  if (inserted.length) await tx.select({ id: invoices.id }).from(invoices)
    .where(and(eq(invoices.gymId, gymId), inArray(invoices.id, inserted))).for('key share', { noWait: true });
  const named = changes.flatMap(change => change.paymentId ?? []);
  if (named.length) await tx.select({ id: payments.id }).from(payments)
    .where(and(eq(payments.gymId, gymId), inArray(payments.id, named))).for('key share', { noWait: true });
  for (const { paymentId, ...group } of changes) {
    const key = and(eq(invoiceDisputeRecords.gymId, gymId), eq(invoiceDisputeRecords.invoiceId, group.invoiceId),
      eq(invoiceDisputeRecords.disputeId, group.disputeId));
    await tx.insert(invoiceDisputeRecords).values({ gymId, invoiceId: group.invoiceId, disputeId: group.disputeId, paymentId,
      testClosedAt: group.closedAt }).onConflictDoNothing();
    if (paymentId) await tx.update(invoiceDisputeRecords).set({ paymentId }).where(and(key, isNull(invoiceDisputeRecords.paymentId)));
    if (group.closedAt) await tx.update(invoiceDisputeRecords).set({ testClosedAt: group.closedAt }).where(and(key, isNull(invoiceDisputeRecords.testClosedAt)));
  }
}

/**
 * The gym's saved Stripe mode, its switches and its dispute records, caught up with what an earlier release audited
 * without them. Under the same gym row lock every Stripe save and switch holds.
 */
export const stripeStateCatchup: AuditCatchupStep = { key: 'stripe_state', actions: [saved, setup, cleared, removed, disputed],
  async apply(tx, gymId, rows) {
    await tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, gymId)).for('update');
    await catchUpState(tx, gymId);
    await catchUpDisputes(tx, gymId, rows);
  } };
