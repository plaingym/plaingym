// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- One test reads backend PIDs to see the step wait for a lock.
import { asc, eq, sql } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, households, invoices, paymentMethods, unsavedPaymentMethods, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables, no-restricted-imports -- One test holds more invoices at once than the test pool has connections, in this disposable database.
import { openConnection, scopedDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createAuditCatchup } from '../../../core/audit-catchup.js';
import { TestClock } from '../../../core/clock.js';
import type { BankPaymentMethod, PaymentEvent, Payments } from '../../../infra/payments/index.js';
import { createInvoiceTransitions } from '../transitions/index.js';
import { revokeBankMethod } from '../transitions/bank.js';
import type { WebhookHandler } from './inbox.js';
import { registerBillingWebhookHandlers } from './handlers/index.js';
import { createCardHandlers } from './handlers/methods.js';
import { unsavedMethodsCatchup } from './methods.catchup.js';

const db = useTestDatabase(), factory = createFactories(db);
const catchup = createAuditCatchup({ steps: () => [unsavedMethodsCatchup], scope: db.forGym });
const revoked = 'billing.payment_method.unsaved_revoked', skipped = 'billing.payment_method.incomplete_bank_skipped',
  completed = 'billing.payment_method.deferred_collection_completed';
/** Reads the gym's whole history again, as a first run does. */
async function catchUp(gymId: string) {
  await db.forGym(gymId, tx => tx.delete(auditCatchupMarks));
  await catchup.run(gymId);
}

async function fixture() {
  const gymId = uuidv7(), clock = new TestClock('2026-12-01T12:00:00Z'), customerId = 'cus_' + gymId;
  await factory('gyms', gymId, { currency: 'USD', billingEnabled: true });
  const household = await factory('households', gymId, { stripeCustomerId: customerId });
  const invoice = await factory('invoices', gymId, { householdId: household.id, currency: 'USD', status: 'open', number: 1 });
  const bank = (id: string): BankPaymentMethod => ({ id, type: 'us_bank_account', customerId, last4: '6789', bankName: 'Bank', createdAt: new Date('2026-11-01T00:00:00Z') });
  const provider = { async readPaymentObject({ id }: { id: string }) {
    return { status: 'found', value: { kind: 'payment_method', object: bank(id) } };
  } } as unknown as Payments;
  const handlers = new Map<string, WebhookHandler>();
  registerBillingWebhookHandlers({ register(type, handler) { handlers.set(type, handler); } },
    { scope: db.forGym, clock, transitions: createInvoiceTransitions({ scope: db.forGym, clock }) });
  /** Delivers `payment_method.updated` for the method. */
  const updated = async (id: string) => {
    const event: PaymentEvent = { id: 'evt_' + uuidv7(), gymId, type: 'payment_method.updated', objectId: id, objectKind: 'payment_method' };
    await handlers.get(event.type)!(event, { gymId, clock, timezone: 'UTC', attempt: 1, jobId: uuidv7(), payments: provider });
  };
  /** A household audit as the earlier release wrote it, with no unsaved method row beside it. */
  const audit = async (action: string, after: unknown, at = clock.now(), targetId = household.id) => {
    const id = uuidv7();
    await db.forGym(gymId, tx => tx.insert(auditEvents).values({ id, gymId, actorKind: 'system', action, targetType: 'household', targetId, after, occurredAt: at }));
    return id;
  };
  return { gymId, clock, customerId, household, invoice, provider, updated, audit, bank, cards: createCardHandlers({ scope: db.forGym, clock }),
    unsaved: () => db.forGym(gymId, tx => tx.select().from(unsavedPaymentMethods).orderBy(asc(unsavedPaymentMethods.processorId))),
    saved: () => db.forGym(gymId, tx => tx.select().from(paymentMethods)) };
}

it('never saves a bank method an earlier release revoked, from an update or a collection', async () => {
  const f = await fixture();
  // The skip would let the update save the method.
  await f.audit(skipped, { paymentMethodId: 'pm_bank', mandateId: 'mandate_1' });
  const at = new Date(f.clock.now().getTime() + 1_000);
  await f.audit(revoked, { paymentMethodId: 'pm_bank', invoiceId: f.invoice.id }, at);
  await f.audit(revoked, { paymentMethodId: 'pm_only', invoiceId: f.invoice.id }, at);
  await catchUp(f.gymId);
  for (const id of ['pm_bank', 'pm_only']) {
    await f.updated(id);
    await f.cards.collect(f.gymId, f.provider, f.customerId, id, 'mandate_late');
  }
  expect(await f.saved()).toEqual([]);
  const rows = await f.unsaved();
  expect(rows).toMatchObject([
    { processorId: 'pm_bank', householdId: f.household.id, revokedAt: at, revokedInvoiceId: f.invoice.id, skippedAt: f.clock.now(), skipMandateId: 'mandate_1' },
    { processorId: 'pm_only', revokedAt: at, revokedInvoiceId: f.invoice.id, skippedAt: null, collectionCompletedAt: null }]);
  await catchUp(f.gymId);
  expect(await f.unsaved()).toEqual(rows);
});

it('finishes a collection an earlier release skipped, with its first mandate and setup, and keeps its completion', async () => {
  const f = await fixture(), later = new Date(f.clock.now().getTime() + 1_000);
  // The first by time, whatever order the audits were written in.
  await f.audit(skipped, { paymentMethodId: 'pm_skipped', mandateId: 'mandate_2', setupId: 'seti_2' }, later);
  await f.audit(skipped, { paymentMethodId: 'pm_skipped', mandateId: 'mandate_1', setupId: 'seti_1' });
  await f.audit(skipped, { paymentMethodId: 'pm_done', setupId: 'seti_done' });
  await f.audit(completed, { paymentMethodId: 'pm_done', setupId: 'seti_done', outcome: 'abandoned' }, later);
  await catchUp(f.gymId);
  expect(await f.cards.update(f.gymId, f.bank('pm_skipped'))).toEqual({ setupId: 'seti_1' });
  expect(await f.saved()).toMatchObject([{ processorId: 'pm_skipped', mandateId: 'mandate_1' }]);
  expect(await f.cards.update(f.gymId, f.bank('pm_done'))).toBeUndefined();
  expect(await f.unsaved()).toMatchObject([{ processorId: 'pm_done', collectionCompletedAt: later, collectionOutcome: 'abandoned' },
    { processorId: 'pm_skipped', collectionCompletedAt: null, collectionOutcome: null }]);
});

it('keeps a default staff chose between an earlier release\'s skip and one this release recorded before the step', async () => {
  const f = await fixture(), firstSkip = f.clock.now();
  await f.audit(skipped, { paymentMethodId: 'pm_bank', mandateId: 'mandate_1', setupId: 'seti_1' });
  f.clock.advance(60_000);
  const chosen = await factory('paymentMethods', f.gymId, { householdId: f.household.id, processorId: 'pm_chosen', isDefault: true,
    processorCreatedAt: new Date('2026-10-01T00:00:00Z') });
  await factory('auditEvents', f.gymId, { action: 'billing.card.default_changed', targetType: 'payment_method', targetId: chosen.id,
    after: { householdId: f.household.id }, occurredAt: f.clock.now() });
  f.clock.advance(60_000);
  const incomplete = { async readPaymentObject() {
    return { status: 'unknown', incompleteBankMethod: { customerId: f.customerId } };
  } } as unknown as Payments;
  await f.cards.collect(f.gymId, incomplete, f.customerId, 'pm_bank', 'mandate_2', 'seti_2');
  expect(await f.unsaved()).toMatchObject([{ skippedAt: f.clock.now(), skipMandateId: 'mandate_2', skipSetupId: 'seti_2' }]);

  await catchUp(f.gymId);
  const rows = await f.unsaved();
  expect(rows).toMatchObject([{ processorId: 'pm_bank', skippedAt: firstSkip, skipMandateId: 'mandate_1', skipSetupId: 'seti_1' }]);
  await catchUp(f.gymId);
  expect(await f.unsaved()).toEqual(rows);
  expect(await f.cards.update(f.gymId, f.bank('pm_bank'))).toEqual({ setupId: 'seti_1' });
  expect((await f.saved()).map(row => [row.processorId, row.isDefault, row.mandateId]).sort())
    .toEqual([['pm_bank', false, 'mandate_1'], ['pm_chosen', true, null]]);
});

it('fills only what a row lacks: what the running release wrote stands against an older audit, except a later skip', async () => {
  const f = await fixture(), old = new Date('2026-11-01T00:00:00Z'), otherInvoice = await factory('invoices', f.gymId, { householdId: f.household.id });
  const row = { householdId: f.household.id, skippedAt: old, revokedAt: f.clock.now(), collectionCompletedAt: f.clock.now(), collectionOutcome: 'completed' };
  await factory('unsavedPaymentMethods', f.gymId, { ...row, processorId: 'pm_full' });
  await factory('unsavedPaymentMethods', f.gymId, { householdId: f.household.id, processorId: 'pm_skip', skippedAt: old });
  const before = await f.unsaved();
  for (const id of ['pm_full', 'pm_skip']) await f.audit(skipped, { paymentMethodId: id, mandateId: 'mandate_old', setupId: 'seti_old' }, old);
  await f.audit(revoked, { paymentMethodId: 'pm_full', invoiceId: otherInvoice.id }, old);
  await f.audit(completed, { paymentMethodId: 'pm_full', outcome: 'unlinked' }, old);
  await catchUp(f.gymId);
  expect(await f.unsaved()).toEqual(before);

  await f.audit(revoked, { paymentMethodId: 'pm_skip', invoiceId: otherInvoice.id }, old);
  await catchUp(f.gymId);
  expect(await f.unsaved()).toEqual([before[0], { ...before[1], revokedAt: old, revokedInvoiceId: otherInvoice.id }]);
});

it('skips audits naming no method or no household of the gym, and leaves other gyms and households alone', async () => {
  const f = await fixture(), other = await fixture();
  await f.audit(revoked, { paymentMethodId: 7 });
  await f.audit(revoked, null);
  await f.audit(revoked, { paymentMethodId: 'pm_gone' }, undefined, uuidv7());
  await f.audit(revoked, { paymentMethodId: 'pm_foreign' }, undefined, other.household.id);
  await other.audit(revoked, { paymentMethodId: 'pm_other' });
  // An invoice of another household, or no invoice ID at all, isn't kept.
  const neighbour = await factory('households', f.gymId), theirs = await factory('invoices', f.gymId, { householdId: neighbour.id });
  await f.audit(revoked, { paymentMethodId: 'pm_a', invoiceId: theirs.id });
  await f.audit(revoked, { paymentMethodId: 'pm_b', invoiceId: 'not-an-id' });
  await catchUp(f.gymId);
  expect(await f.unsaved()).toMatchObject([{ householdId: f.household.id, processorId: 'pm_a', revokedInvoiceId: null },
    { householdId: f.household.id, processorId: 'pm_b', revokedInvoiceId: null }]);
  expect(await other.unsaved()).toEqual([]);
});

it('holds no household while it waits for an invoice a revocation holds, so neither deadlocks the other', async () => {
  const f = await fixture();
  await f.audit(revoked, { paymentMethodId: 'pm_bank', invoiceId: f.invoice.id });
  const locked = Promise.withResolvers<number>(), waiting = Promise.withResolvers<void>();
  const revocation = db.forGym(f.gymId, async tx => {
    // eslint-disable-next-line database/system-tables -- The holder's backend PID, for the lock-wait probe.
    const { pid } = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!;
    const [invoice] = await tx.select().from(invoices).where(eq(invoices.id, f.invoice.id)).for('update');
    locked.resolve(pid);
    await waiting.promise;
    // The waiting step holds no household, so the revocation goes on.
    expect(await tx.select({ id: households.id }).from(households).where(eq(households.id, f.household.id)).for('update', { noWait: true })).toHaveLength(1);
    await revokeBankMethod(tx, { gymId: f.gymId, actor: { kind: 'system' } }, f.clock, invoice!, 'pm_new');
  });
  const pid = await locked.promise, running = catchUp(f.gymId);
  try {
    // eslint-disable-next-line database/system-tables -- The lock-wait probe.
    await expect.poll(async () => (await db.system.db.execute<{ n: number }>(
      sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`))[0]!.n, { timeout: 5_000 }).toBe(1);
  } finally {
    waiting.resolve();
    await Promise.allSettled([revocation, running]);
  }
  await Promise.all([revocation, running]);
  expect((await f.unsaved()).map(row => row.processorId)).toEqual(['pm_bank', 'pm_new']);
});

it('waits for each busy invoice of a page, however many there are, and then saves every revocation', async () => {
  const f = await fixture(), bills: string[] = [];
  for (let n = 0; n < 11; n++) {
    const home = await factory('households', f.gymId), bill = await factory('invoices', f.gymId, { householdId: home.id, status: 'open', number: n + 2 });
    await f.audit(revoked, { paymentMethodId: 'pm_bank', invoiceId: bill.id }, undefined, home.id);
    bills.push(bill.id);
  }
  // Each invoice has its own holder, which lets go only once the step waits for it.
  const connection = openConnection(db.appUrl, bills.length), { forGym } = scopedDatabase(connection.db);
  const holders = new Map<number, () => void>(), held: Promise<void>[] = [];
  for (const id of bills) {
    const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
    held.push(forGym(f.gymId, async tx => {
      await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, id)).for('update');
      // eslint-disable-next-line database/system-tables -- The holder's backend PID, for the lock-wait probe.
      locked.resolve((await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!.pid);
      await release.promise;
    }));
    holders.set(await locked.promise, release.resolve);
  }
  const running = catchUp(f.gymId);
  running.catch(() => undefined);
  try {
    while (holders.size) {
      let blocker: number | undefined;
      await expect.poll(async () => {
        // eslint-disable-next-line database/system-tables -- The lock-wait probe.
        const rows = await db.system.db.execute<{ pid: number }>(sql`select unnest(pg_blocking_pids(pid)) as pid from pg_stat_activity where datname = current_database()`);
        return blocker = rows.find(row => holders.has(row.pid))?.pid;
      }, { timeout: 5_000, interval: 10 }).toBeDefined();
      holders.get(blocker!)!();
      holders.delete(blocker!);
    }
  } finally {
    for (const release of holders.values()) release();
    await Promise.allSettled([...held, running]);
    await connection.close();
  }
  await running;
  expect((await f.unsaved()).map(row => row.revokedInvoiceId).sort()).toEqual([...bills].sort());
});
