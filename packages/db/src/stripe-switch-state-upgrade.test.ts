// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { sql as query } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { gymStripeStates, invoiceDisputeRecords } from './schema/index.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';
import { createFactories } from './testing/factories.js';

const database = useUpgradeTestDatabase('0067_billing_transition_effects_resync', { applySecurity: true });
const factory = createFactories(database);
/** The reference a switch to live writes on the card payments it marks as test. */
const testReference = 'Stripe test mode';
const cleared = 'integrations.stripe_test_cleared', saved = 'integrations.stripe_saved', setup = 'setup.stripe_configured';
const disputed = 'billing.invoice.disputed';

type Sql = ReturnType<typeof openConnection>['sql'];
/** The app's reads before this upgrade, from audit rows, as raw SQL with the same conditions and ordering. */
async function auditReads(sql: Sql, gymId: string) {
  const latest = sql`order by created_at desc, id desc limit 1`;
  const [testSwitch] = await sql`select id, occurred_at from audit_events where gym_id = ${gymId} and action = ${cleared}
    and target_type = 'gym' and target_id = ${gymId} ${latest}`;
  const [snapshot] = await sql`select id, action, after from audit_events where gym_id = ${gymId} and target_type = 'gym'
    and target_id = ${gymId} and (action = ${cleared} or (action = ${saved} and before->>'mode' <> after->>'mode')
      or (action = ${setup} and before->>'mode' is not null and (after->>'mode' is null or before->>'mode' <> after->>'mode')))
    ${latest}`;
  const [lastSaved] = await sql`select after->>'mode' as mode from audit_events where gym_id = ${gymId} and target_type = 'gym'
    and target_id = ${gymId} and action in (${saved}, ${setup}) and after->>'mode' in ('test', 'live') ${latest}`;
  const [latestSave] = await sql`select after->>'mode' as mode from audit_events where gym_id = ${gymId}
    and action in (${saved}, ${setup}) ${latest}`;
  const after = (snapshot?.after ?? {}) as { testDataCleared?: unknown; mode?: unknown };
  return {
    testSwitch: testSwitch ? { id: testSwitch.id as string, occurredAt: new Date(testSwitch.occurred_at as string) } : null,
    snapshot: (snapshot?.id as string | undefined) ?? null,
    // The customer creation's reason for an abandoned creation, read from the snapshot's audit.
    reason: !snapshot ? null : snapshot.action === cleared || after.testDataCleared === true ? 'stripe_test_cleared'
      : after.mode === null ? 'stripe_removed' : 'stripe_mode_changed',
    lastSaved: (lastSaved?.mode as string | undefined) ?? null,
    saved: latestSave?.mode === 'test' || latestSave?.mode === 'live' ? latestSave.mode as string : null,
  };
}
/** The invoices whose dispute was a test-mode one before this upgrade, from audit rows. */
async function auditTestDisputes(sql: Sql, gymId: string) {
  const audits = sql`from audit_events a where a.gym_id = i.gym_id and a.action = ${disputed} and a.target_type = 'invoice'
    and a.target_id = i.id and a.after->>'disputeId' = i.dispute_id`;
  const rows = await sql`select i.id from invoices i where i.gym_id = ${gymId} and i.dispute_id is not null and (
    exists (select 1 ${audits} and a.after->>'reason' = 'stripe_test_cleared')
    or exists (select 1 from (select (select a.after->>'paymentId' ${audits} order by a.created_at desc, a.id desc limit 1)
      as payment_id) latest where exists (select 1 from payments p where p.invoice_id = i.id and p.id::text = latest.payment_id
        and p.reference = ${testReference})
      or (latest.payment_id is null and exists (select 1 from payments p where p.invoice_id = i.id and p.reference = ${testReference})
        and not exists (select 1 from payments p where p.invoice_id = i.id and p.reference is distinct from ${testReference}))))`;
  return rows.map(row => row.id as string).sort();
}
/** The same question from the tables, with the conditions the app reads them with now. */
async function tableTestDisputes(sql: Sql, gymId: string) {
  const record = sql`from invoice_dispute_records r where r.gym_id = i.gym_id and r.invoice_id = i.id and r.dispute_id = i.dispute_id`;
  const rows = await sql`select i.id from invoices i where i.gym_id = ${gymId} and i.dispute_id is not null and (
    exists (select 1 ${record} and (r.test_closed_at is not null or exists (select 1 from payments p
      where p.invoice_id = i.id and p.id = r.payment_id and p.reference = ${testReference})))
    or (not exists (select 1 ${record} and r.payment_id is not null)
      and exists (select 1 from payments p where p.invoice_id = i.id and p.reference = ${testReference})
      and not exists (select 1 from payments p where p.invoice_id = i.id and p.reference is distinct from ${testReference})))`;
  return rows.map(row => row.id as string).sort();
}

it('fills each gym\'s Stripe state and dispute records from the audit rows of the same gym, so the reads answer as before', async () => {
  const gyms = { none: uuidv7(), changed: uuidv7(), skipped: uuidv7(), switched: uuidv7(), oldSetup: uuidv7(), other: uuidv7() };
  for (const gymId of Object.values(gyms)) await factory('gyms', gymId);
  const ids: Record<string, string> = Object.create(null) as Record<string, string>;
  const at = (time: string) => new Date(time);
  const audit = async (name: string, gymId: string, action: string, values: { before?: unknown; after?: unknown; targetType?: string;
    targetId?: string }, time: string, id = uuidv7()) => {
    ids[name] = id;
    await factory('auditEvents', gymId, { id, action, targetType: values.targetType ?? 'gym', targetId: values.targetId ?? gymId,
      before: values.before ?? null, after: values.after ?? null, occurredAt: at(time), createdAt: at(time) });
  };
  // No Stripe save at all: no row. An unrelated gym audit doesn't count.
  await audit('unrelated', gyms.none, 'settings.updated', { after: { mode: 'live' } }, '2026-10-01T12:00:00Z');
  // A first setup save in test mode, then a Payments save changing it to live.
  await audit('firstSetup', gyms.changed, setup, { before: { mode: null }, after: { configured: true, mode: 'test' } }, '2026-10-01T12:00:00Z');
  await audit('modeChange', gyms.changed, saved, { before: { mode: 'test' }, after: { mode: 'live', testDataCleared: false } }, '2026-10-02T12:00:00Z');
  // Configured in live mode, then setup's skip removed it.
  await audit('liveSetup', gyms.skipped, setup, { before: { mode: null }, after: { configured: true, mode: 'live' } }, '2026-10-01T12:00:00Z');
  await audit('skip', gyms.skipped, setup, { before: { mode: 'live' }, after: { configured: false, mode: null } }, '2026-10-02T12:00:00Z');
  // A Payments save in test mode, a switch to live (its clear and its save in one transaction, the save after the clear),
  // then a same-mode save that moves nothing.
  await audit('testSave', gyms.switched, saved, { before: { mode: null }, after: { mode: 'test' } }, '2026-10-01T12:00:00Z');
  const clearId = uuidv7(), switchSaveId = uuidv7();
  await audit('clear', gyms.switched, cleared, { after: { payments: 1 } }, '2026-10-02T12:00:00Z', clearId);
  await audit('switchSave', gyms.switched, saved, { before: { mode: 'test' }, after: { mode: 'live', testDataCleared: true } },
    '2026-10-02T12:00:00Z', switchSaveId);
  await audit('sameMode', gyms.switched, saved, { before: { mode: 'live' }, after: { mode: 'live', testDataCleared: false } }, '2026-10-03T12:00:00Z');
  // Another gym's audits naming this gym never count.
  await audit('crossGym', gyms.other, cleared, { targetId: gyms.switched }, '2026-10-05T12:00:00Z');
  // A setup audit from before the step recorded the mode it replaced: no snapshot, but its mode is saved.
  await audit('oldSetup', gyms.oldSetup, setup, { after: { configured: true, mode: 'test' } }, '2026-10-01T12:00:00Z');

  // Disputes on the switched gym's invoices.
  const household = await factory('households', gyms.switched);
  let number = 0;
  // As raw SQL, since the schema here has none of the columns later migrations add to invoices.
  const invoice = async (disputeId: string) => {
    const id = uuidv7();
    await database.forGym(gyms.switched, tx => tx.execute(query`insert into invoices (id, gym_id, household_id, kind, status, number, due_on, amount_cents, currency, dispute_id, dispute_status)
      values (${id}, ${gyms.switched}, ${household.id}, 'one_off', 'paid', ${++number}, '2026-01-15', 10000, 'USD', ${disputeId}, 'open')`));
    return { id };
  };
  const payment = async (invoiceId: string, test: boolean) => (await factory('payments', gyms.switched, { invoiceId, method: 'card',
    reference: test ? testReference : null })).id;
  const dispute = (name: string, invoiceId: string, after: Record<string, unknown>, time: string) =>
    audit(name, gyms.switched, disputed, { targetType: 'invoice', targetId: invoiceId, after }, time);
  const invoices = { withPayment: await invoice('dp_with'), older: await invoice('dp_older'), olderLive: await invoice('dp_older_live'),
    closed: await invoice('dp_closed'), latestLive: await invoice('dp_latest_live') };
  // Recorded with its payment, which the switch marked; the same invoice's earlier dispute keeps its own record.
  const withTest = await payment(invoices.withPayment.id, true);
  await payment(invoices.withPayment.id, false);
  await dispute('earlier', invoices.withPayment.id, { disputeId: 'dp_earlier', disputeStatus: 'lost' }, '2026-09-01T12:00:00Z');
  await dispute('withPayment', invoices.withPayment.id, { disputeId: 'dp_with', disputeStatus: 'open', paymentId: withTest }, '2026-10-01T12:00:00Z');
  // Older audits without a payment: test-mode only when every payment on the invoice is marked.
  await payment(invoices.older.id, true);
  await dispute('older', invoices.older.id, { disputeId: 'dp_older', disputeStatus: 'open' }, '2026-10-01T12:00:00Z');
  await payment(invoices.olderLive.id, true);
  await payment(invoices.olderLive.id, false);
  await dispute('olderLive', invoices.olderLive.id, { disputeId: 'dp_older_live', disputeStatus: 'open' }, '2026-10-01T12:00:00Z');
  // Closed by the switch: its live payment no longer matters.
  const closedLive = await payment(invoices.closed.id, false);
  await dispute('closedOpen', invoices.closed.id, { disputeId: 'dp_closed', disputeStatus: 'open', paymentId: closedLive }, '2026-10-01T12:00:00Z');
  await dispute('closedBySwitch', invoices.closed.id, { disputeId: 'dp_closed', disputeStatus: 'closed', reason: 'stripe_test_cleared' },
    '2026-10-02T12:00:00Z');
  // The latest audit names the live payment; an older one named the marked one.
  const latestMarked = await payment(invoices.latestLive.id, true), latestLive = await payment(invoices.latestLive.id, false);
  await dispute('latestOld', invoices.latestLive.id, { disputeId: 'dp_latest_live', paymentId: latestMarked }, '2026-10-01T12:00:00Z');
  await dispute('latestNew', invoices.latestLive.id, { disputeId: 'dp_latest_live', paymentId: latestLive }, '2026-10-02T12:00:00Z');
  // An audit naming an invoice that doesn't exist is skipped.
  await dispute('gone', uuidv7(), { disputeId: 'dp_gone', paymentId: withTest }, '2026-10-01T12:00:00Z');

  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    const before = Object.fromEntries(await Promise.all(Object.entries(gyms).map(async ([name, gymId]) =>
      [name, await auditReads(maintenance.sql, gymId)] as const)));
    const testDisputes = await auditTestDisputes(maintenance.sql, gyms.switched);
    expect(testDisputes).toEqual([invoices.withPayment.id, invoices.older.id, invoices.closed.id].sort());
    const audits = await maintenance.sql`select id, action, target_id, after::text from audit_events order by id`;

    await migrateDatabase(database.maintenanceUrl);

    // Audit rows stay as history.
    expect(await maintenance.sql`select id, action, target_id, after::text from audit_events order by id`).toEqual(audits);
    const state = async (gymId: string) => (await database.forGym(gymId, tx => tx.select().from(gymStripeStates)))
      .map(({ id: _id, gymId: _gym, createdAt: _created, ...row }) => row);
    const none = { savedMode: null, lastSavedMode: null, switchSnapshotId: null, switchSnapshotReason: null, testSwitchId: null,
      testSwitchedAt: null };
    const expected = {
      none: [], other: [],
      changed: [{ ...none, savedMode: 'live', lastSavedMode: 'live', switchSnapshotId: ids.modeChange, switchSnapshotReason: 'stripe_mode_changed' }],
      skipped: [{ ...none, lastSavedMode: 'live', switchSnapshotId: ids.skip, switchSnapshotReason: 'stripe_removed' }],
      switched: [{ savedMode: 'live', lastSavedMode: 'live', switchSnapshotId: switchSaveId, switchSnapshotReason: 'stripe_test_cleared',
        testSwitchId: clearId, testSwitchedAt: at('2026-10-02T12:00:00Z') }],
      oldSetup: [{ ...none, savedMode: 'test', lastSavedMode: 'test' }],
    };
    for (const [name, gymId] of Object.entries(gyms)) {
      const rows = await state(gymId);
      expect(rows, name).toEqual(expected[name as keyof typeof expected]);
      // Each read answers as it did from the audit rows.
      const [row] = rows, old = before[name]!;
      expect({ testSwitch: row?.testSwitchId ? { id: row.testSwitchId, occurredAt: row.testSwitchedAt } : null,
        snapshot: row?.switchSnapshotId ?? null, reason: row?.switchSnapshotReason ?? null, lastSaved: row?.lastSavedMode ?? null,
        saved: row?.savedMode ?? null }, name).toEqual(old);
    }

    const records = (await database.forGym(gyms.switched, tx => tx.select().from(invoiceDisputeRecords)))
      .map(({ invoiceId, disputeId, paymentId, testClosedAt }) => ({ invoiceId, disputeId, paymentId, testClosedAt }))
      .sort((a, b) => a.disputeId.localeCompare(b.disputeId));
    expect(records).toEqual([
      { invoiceId: invoices.closed.id, disputeId: 'dp_closed', paymentId: closedLive, testClosedAt: at('2026-10-02T12:00:00Z') },
      { invoiceId: invoices.withPayment.id, disputeId: 'dp_earlier', paymentId: null, testClosedAt: null },
      { invoiceId: invoices.latestLive.id, disputeId: 'dp_latest_live', paymentId: latestLive, testClosedAt: null },
      { invoiceId: invoices.older.id, disputeId: 'dp_older', paymentId: null, testClosedAt: null },
      { invoiceId: invoices.olderLive.id, disputeId: 'dp_older_live', paymentId: null, testClosedAt: null },
      { invoiceId: invoices.withPayment.id, disputeId: 'dp_with', paymentId: withTest, testClosedAt: null },
    ]);
    expect(await tableTestDisputes(maintenance.sql, gyms.switched)).toEqual(testDisputes);
    for (const gymId of [gyms.none, gyms.changed, gyms.other])
      expect(await database.forGym(gymId, tx => tx.select().from(invoiceDisputeRecords))).toEqual([]);

    // Running this migration's SQL a second time changes nothing, whatever migrations came after it.
    const read = async () => [await Promise.all(Object.values(gyms).map(state)),
      await database.forGym(gyms.switched, tx => tx.select().from(invoiceDisputeRecords))];
    const rows = await read();
    const journal = JSON.parse(readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url), 'utf8')) as
      { entries: { tag: string }[] };
    const tag = journal.entries.find(entry => entry.tag.endsWith('_stripe_switch_state'))!.tag;
    for (const statement of readFileSync(new URL(`./migrations/${tag}.sql`, import.meta.url), 'utf8').split('--> statement-breakpoint'))
      await maintenance.sql.unsafe(statement);
    expect(await read()).toEqual(rows);
  } finally { await maintenance.close(); }
});
