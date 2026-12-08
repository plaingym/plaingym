// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Reviewed upsert of gym-owned unsaved method rows from the gym's own audit rows, used inside forGym only.
import { sql } from 'drizzle-orm';
import { auditEvents, households, invoices, type Transaction } from '@plaingym/db';
import type { AuditCatchupStep } from '../../../core/audit-catchup.js';
import { holdGymSettings } from '../../settings/settings.js';

const revoked = 'billing.payment_method.unsaved_revoked', skipped = 'billing.payment_method.incomplete_bank_skipped',
  completed = 'billing.payment_method.deferred_collection_completed';

/** Another transaction holds an invoice the step needs. */
class InvoicesBusy extends Error {
  constructor(readonly invoiceIds: string[]) { super('Invoices of unsaved payment methods stayed locked'); }
}
/** Each further try follows a wait for the transaction in the way; a step that fails runs again with the next catch-up. */
const maxTries = 10;

/** Waits for the transaction that holds each invoice against a key share lock, one invoice at a time, and keeps no lock on any. */
async function waitForInvoices(tx: Transaction, gymId: string, busy: InvoicesBusy) {
  for (const id of busy.invoiceIds) await tx.transaction(async savepoint => {
    await savepoint.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.gymId, gymId), eq(invoices.id, id))).for('key share');
    throw busy;
  }).catch((error: unknown) => { if (error !== busy) throw error; });
}

/**
 * Unsaved bank methods' revocations, skips and collections, by the rule of migration `0070_unsaved_payment_methods`: the
 * first audit of each kind for a household and method. A method without a row gets one. An existing row only gains a
 * kind it doesn't have, with everything that kind records: a revocation its invoice, a skip its mandate and setup, a
 * completion its outcome. An audited skip earlier than the row's also replaces it, as the first skip decides which
 * default was chosen since.
 *
 * Lock order: gym settings, then all the page's households by ID, then their invoices. A household is locked
 * `for no key update`, which keeps out every writer of these rows but not a new row naming the household, such as a
 * campaign's links, created in another order. The step holds no invoice while it waits for a household. A bank debit's
 * revocation takes the invoice first, so the step never waits for an invoice while it holds a household either: when
 * some are busy, it lets go of everything but the gym settings, waits for each busy one in turn, and starts over.
 */
export const unsavedMethodsCatchup: AuditCatchupStep = {
  key: 'unsaved_payment_methods',
  actions: [revoked, skipped, completed],
  async apply(tx, gymId, rows) {
    const named = [...new Set(rows.filter(row => row.targetType === 'household').map(row => row.targetId))];
    if (!named.length) return;
    await holdGymSettings(tx, gymId);
    for (let tries = 1; ; tries++) {
      try {
        // Rolling back to the savepoint releases the locks taken since.
        return await tx.transaction(savepoint => applyHouseholds(savepoint, gymId, named));
      } catch (error) {
        if (!(error instanceof InvoicesBusy) || tries === maxTries) throw error;
        await waitForInvoices(tx, gymId, error);
      }
    }
  },
};

async function applyHouseholds(tx: Transaction, gymId: string, named: string[]) {
  const homes = (await tx.select({ id: households.id }).from(households).where(and(eq(households.gymId, gymId), inArray(households.id, named)))
    .orderBy(asc(households.id)).for('no key update')).map(home => home.id);
  if (!homes.length) return;
  // Every revocation is audited under the household's lock, so these name each invoice a row written below can. The row's
  // foreign key locks that invoice.
  const revocations = await tx.select({ householdId: auditEvents.targetId, after: auditEvents.after }).from(auditEvents)
    .where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, revoked), inArray(auditEvents.targetId, homes)));
  const audited = new Map(revocations.flatMap(({ householdId, after }) => {
    const invoiceId = (after as { invoiceId?: unknown } | null)?.invoiceId;
    return typeof invoiceId === 'string' ? [[householdId + '\n' + invoiceId, invoiceId] as const] : [];
  }));
  if (audited.size) {
    const found = await tx.select({ id: invoices.id, householdId: invoices.householdId }).from(invoices).where(and(eq(invoices.gymId, gymId),
      inArray(invoices.householdId, homes), inArray(sql`${invoices.id}::text`, [...new Set(audited.values())])));
    // Another household's invoice isn't kept, so it needs no lock.
    const ids = found.filter(row => audited.has(row.householdId + '\n' + row.id)).map(row => row.id).sort();
    const locked = new Set(ids.length ? (await tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.gymId, gymId), inArray(invoices.id, ids)))
      .orderBy(asc(invoices.id)).for('key share', { skipLocked: true })).map(row => row.id) : []);
    const busy = ids.filter(id => !locked.has(id));
    if (busy.length) throw new InvoicesBusy(busy);
  }
  // eslint-disable-next-line database/system-tables -- Names only audit_events, invoices and unsaved_payment_methods, all gym-owned, with every value bound.
  await tx.execute(sql`
      with found as (
        select a.id, a.target_id as household_id, a.after ->> 'paymentMethodId' as processor_id, a.action, a.after, a.occurred_at
        from audit_events a
        where a.gym_id = ${gymId} and a.target_type = 'household' and ${inArray(sql`a.target_id`, homes)}
          and a.action in (${revoked}, ${skipped}, ${completed}) and jsonb_typeof(a.after -> 'paymentMethodId') = 'string'
      ), firsts as (
        select distinct on (household_id, processor_id, action) *
        from found
        order by household_id, processor_id, action, occurred_at, id
      ), methods as (
        select household_id, processor_id, (array_agg(id order by occurred_at, id))[1] as id
        from found
        group by household_id, processor_id
      )
      insert into unsaved_payment_methods as kept (id, gym_id, household_id, processor_id, revoked_at, revoked_invoice_id,
        skipped_at, skip_mandate_id, skip_setup_id, collection_completed_at, collection_outcome)
      select m.id, ${gymId}::uuid, m.household_id, m.processor_id, r.occurred_at, i.id, s.occurred_at,
        case when jsonb_typeof(s.after -> 'mandateId') = 'string' then s.after ->> 'mandateId' end,
        case when jsonb_typeof(s.after -> 'setupId') = 'string' then s.after ->> 'setupId' end,
        c.occurred_at,
        case when c.id is null then null
          when c.after ->> 'outcome' in ('abandoned', 'unlinked') then c.after ->> 'outcome' else 'completed' end
      from methods m
      left join firsts r on r.household_id = m.household_id and r.processor_id = m.processor_id and r.action = ${revoked}
      left join invoices i on i.gym_id = ${gymId} and i.household_id = r.household_id and i.id::text = r.after ->> 'invoiceId'
      left join firsts s on s.household_id = m.household_id and s.processor_id = m.processor_id and s.action = ${skipped}
      left join firsts c on c.household_id = m.household_id and c.processor_id = m.processor_id and c.action = ${completed}
      on conflict (gym_id, household_id, processor_id) do update set
        revoked_at = coalesce(kept.revoked_at, excluded.revoked_at),
        revoked_invoice_id = case when kept.revoked_at is null then excluded.revoked_invoice_id else kept.revoked_invoice_id end,
        skipped_at = least(kept.skipped_at, excluded.skipped_at),
        skip_mandate_id = case when kept.skipped_at is null or excluded.skipped_at < kept.skipped_at
          then excluded.skip_mandate_id else kept.skip_mandate_id end,
        skip_setup_id = case when kept.skipped_at is null or excluded.skipped_at < kept.skipped_at
          then excluded.skip_setup_id else kept.skip_setup_id end,
        collection_completed_at = coalesce(kept.collection_completed_at, excluded.collection_completed_at),
        collection_outcome = coalesce(kept.collection_outcome, excluded.collection_outcome)
      where (kept.revoked_at is null and excluded.revoked_at is not null)
        or (kept.skipped_at is null and excluded.skipped_at is not null)
        or excluded.skipped_at < kept.skipped_at
        or (kept.collection_completed_at is null and excluded.collection_completed_at is not null)`);
}
