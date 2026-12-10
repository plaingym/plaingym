// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { migrateDatabase } from './migrate.js';
import { assertCatalog } from './security/catalog.js';
import { useUpgradeTestDatabase } from './testing/database-upgrade.js';

const database = useUpgradeTestDatabase('0069_payment_accepted_resync', { applySecurity: true });
const gymA = uuidv7(), gymB = uuidv7(), homeA = uuidv7(), otherHomeA = uuidv7(), homeB = uuidv7();
const invoiceA = uuidv7(), otherInvoiceA = uuidv7();
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 12, minute));
const revoked = 'billing.payment_method.unsaved_revoked', skipped = 'billing.payment_method.incomplete_bank_skipped';
const completed = 'billing.payment_method.deferred_collection_completed';
/** The audit rows the earlier release wrote, by name, so the test can name the row each record takes its ID from. */
const audits = new Map<string, string>();
let auditCount = 0;

beforeAll(async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    for (const gym of [gymA, gymB]) await maintenance.sql`insert into gyms (id, name, slug, currency) values (${gym}, 'Gym', ${gym}, 'USD')`;
    for (const [id, gym] of [[homeA, gymA], [otherHomeA, gymA], [homeB, gymB]] as const)
      await maintenance.sql`insert into households (id, gym_id, name) values (${id}, ${gym}, 'Family')`;
    for (const [id, household] of [[invoiceA, homeA], [otherInvoiceA, otherHomeA]] as const)
      await maintenance.sql`insert into invoices (id, gym_id, household_id, kind, due_on, amount_cents, currency)
        values (${id}, ${gymA}, ${household}, 'one_off', '2026-11-01', 1000, 'USD')`;
    const audit = async (name: string, gymId: string, action: string, targetId: string, minute: number, after: unknown,
      targetType = 'household') => {
      const id = uuidv7();
      audits.set(name, id);
      auditCount++;
      await maintenance.sql`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, after, occurred_at)
        values (${id}, ${gymId}, 'system', ${action}, ${targetType}, ${targetId}, ${JSON.stringify(after)}::jsonb,
          ${at(minute).toISOString()}::timestamptz)`;
    };
    // A revocation recorded twice (an earlier release's lost race): the first keeps its time and invoice.
    await audit('revokeLater', gymA, revoked, homeA, 20, { invoiceId: invoiceA, paymentMethodId: 'pm_revoked' });
    await audit('revoke', gymA, revoked, homeA, 10, { invoiceId: invoiceA, paymentMethodId: 'pm_revoked' });
    // A revocation naming another household's invoice keeps no invoice.
    await audit('revokeForeign', gymA, revoked, homeA, 11, { invoiceId: otherInvoiceA, paymentMethodId: 'pm_foreign_invoice' });
    // A skip with its mandate and setup, a later second skip, then a completed collection with no outcome.
    await audit('skip', gymA, skipped, homeA, 5, { paymentMethodId: 'pm_skipped', mandateId: 'mandate_1', setupId: 'seti_1' });
    await audit('skipLater', gymA, skipped, homeA, 6, { paymentMethodId: 'pm_skipped', mandateId: 'mandate_2', setupId: 'seti_2' });
    await audit('collect', gymA, completed, homeA, 30, { paymentMethodId: 'pm_skipped', setupId: 'seti_1' });
    // A skip with no setup and an unreadable mandate, abandoned; then revoked.
    await audit('skipBare', gymA, skipped, homeA, 7, { paymentMethodId: 'pm_bare', mandateId: 42 });
    await audit('collectBare', gymA, completed, homeA, 8, { paymentMethodId: 'pm_bare', setupId: 'seti_bare', outcome: 'abandoned' });
    await audit('revokeBare', gymA, revoked, homeA, 9, { invoiceId: invoiceA, paymentMethodId: 'pm_bare' });
    // A collection ended without a skip: the record has only its outcome.
    await audit('collectUnlinked', gymA, completed, homeA, 12, { paymentMethodId: 'pm_unlinked', setupId: 'seti_u', outcome: 'unlinked' });
    // The same method in two households of the gym keeps one record each.
    await audit('skipOther', gymA, skipped, otherHomeA, 13, { paymentMethodId: 'pm_skipped' });
    // Gym B's own skip, and gym B's audit naming gym A's household, which no read in gym B ever matched.
    await audit('skipB', gymB, skipped, homeB, 14, { paymentMethodId: 'pm_b', setupId: 'seti_b' });
    await audit('crossGym', gymB, skipped, homeA, 1, { paymentMethodId: 'pm_cross' });
    // Rows the earlier reads never matched: no method, a method that isn't text, another target type, no household.
    await audit('noMethod', gymA, revoked, homeA, 2, { invoiceId: invoiceA });
    await audit('numericMethod', gymA, skipped, homeA, 3, { paymentMethodId: 7 });
    await audit('wrongTarget', gymA, revoked, homeA, 4, { paymentMethodId: 'pm_target' }, 'payment_method');
    await audit('noHousehold', gymA, skipped, uuidv7(), 4, { paymentMethodId: 'pm_orphan' });
    // Other card audits are history only.
    await audit('otherAction', gymA, 'billing.payment_method.updated', homeA, 4, { paymentMethodId: 'pm_other' });
  } finally { await maintenance.close(); }
  await migrateDatabase(database.maintenanceUrl);
});

it('backfills each household\'s revoked, skipped and completed unsaved methods from its audit rows', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    type Row = { id: string; gym_id: string; household_id: string; processor_id: string; revoked_at: Date | null;
      revoked_invoice_id: string | null; skipped_at: Date | null; skip_mandate_id: string | null; skip_setup_id: string | null;
      collection_completed_at: Date | null; collection_outcome: string | null };
    const rows = await maintenance.sql<Row[]>`select id, gym_id, household_id, processor_id, revoked_at, revoked_invoice_id,
      skipped_at, skip_mandate_id, skip_setup_id, collection_completed_at, collection_outcome from unsaved_payment_methods`;
    // This raw connection reads a timestamptz as text.
    const time = (value: Date | null) => value === null ? null : new Date(value);
    const read = Array.from(rows, row => ({ ...row, revoked_at: time(row.revoked_at), skipped_at: time(row.skipped_at),
      collection_completed_at: time(row.collection_completed_at) })).sort((left, right) => left.id.localeCompare(right.id));
    const none = { revoked_at: null, revoked_invoice_id: null, skipped_at: null, skip_mandate_id: null, skip_setup_id: null,
      collection_completed_at: null, collection_outcome: null };
    const record = (from: string, gym_id: string, household_id: string, processor_id: string, state: Partial<Row>): Row =>
      ({ id: audits.get(from)!, gym_id, household_id, processor_id, ...none, ...state });
    const expected = [
      record('revoke', gymA, homeA, 'pm_revoked', { revoked_at: at(10), revoked_invoice_id: invoiceA }),
      record('revokeForeign', gymA, homeA, 'pm_foreign_invoice', { revoked_at: at(11) }),
      record('skip', gymA, homeA, 'pm_skipped', { skipped_at: at(5), skip_mandate_id: 'mandate_1', skip_setup_id: 'seti_1',
        collection_completed_at: at(30), collection_outcome: 'completed' }),
      record('skipBare', gymA, homeA, 'pm_bare', { revoked_at: at(9), revoked_invoice_id: invoiceA, skipped_at: at(7),
        collection_completed_at: at(8), collection_outcome: 'abandoned' }),
      record('collectUnlinked', gymA, homeA, 'pm_unlinked', { collection_completed_at: at(12), collection_outcome: 'unlinked' }),
      record('skipOther', gymA, otherHomeA, 'pm_skipped', { skipped_at: at(13) }),
      record('skipB', gymB, homeB, 'pm_b', { skipped_at: at(14), skip_setup_id: 'seti_b' }),
    ].sort((left, right) => left.id.localeCompare(right.id));
    expect(read).toEqual(expected);
    // The audit rows stay as history.
    expect((await maintenance.sql<{ count: string }[]>`select count(*) from audit_events`)[0]!.count).toBe(String(auditCount));
    expect(await assertCatalog(maintenance.sql)).toEqual({ tableCount: 114, tenantTableCount: 102 });
  } finally { await maintenance.close(); }
});

it('lets each gym\'s app connection read only its own backfilled records', async () => {
  const app = openConnection(database.appUrl, 1);
  try {
    const inGym = <T>(gymId: string, run: (sql: typeof app.sql) => Promise<T>) => app.sql.begin(async (tx) => {
      await tx`select set_config('app.gym_id', ${gymId}, true)`;
      return run(tx as unknown as typeof app.sql);
    });
    expect(Array.from(await inGym(gymB, sql => sql`select processor_id from unsaved_payment_methods`)))
      .toEqual([{ processor_id: 'pm_b' }]);
    expect(Array.from(await inGym(gymA, sql => sql`select processor_id from unsaved_payment_methods where household_id = ${homeB}`)))
      .toEqual([]);
  } finally { await app.close(); }
});
