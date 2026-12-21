// SPDX-License-Identifier: AGPL-3.0-only
import { lt, ne, or } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Isolated parameterized modulo and dashboard aggregate SQL under forGym.
import { sql } from 'drizzle-orm';
import { invoices, forGym } from '@plaingym/db';
import { terminalDisputeStatuses } from '@plaingym/shared/contracts';
import { minimumChargeAmount, minorUnitStep } from '@plaingym/shared/money';
import { sqlInstant } from '@plaingym/shared/time';
import { owedLessons } from '../billing/alerts/refund-owed.js';

/** What the aggregate's `refunds_owed` column holds: one row per currency, in currency order. */
const parseRefundsOwed = (value: string) => (JSON.parse(value) as { currency: string; count: number | string; total: number | string }[])
  .map(row => ({ currency: row.currency, count: Number(row.count), amountCents: Number(row.total) }));
/**
 * What the aggregate's `refunds_owed_invoices` column holds: up to 20 invoices with a lesson still owed back, one row
 * per invoice and currency, in invoice number order.
 */
const parseOwedInvoices = (value: string) => (JSON.parse(value) as {
  invoiceId: string; number: number | string | null; currency: string; total: number | string;
}[]).map(row => ({ invoiceId: row.invoiceId, number: row.number === null ? null : Number(row.number),
  amountCents: Number(row.total), currency: row.currency }));

/** Called within forGym, with an invoice currency filter matching this currency. */
export function skippedAmountCondition(currency: string) {
  const minimum = minimumChargeAmount(currency), step = minorUnitStep(currency);
  return or(lt(invoices.amountCents, minimum ?? 0),
    ne(sql<number>`mod(${invoices.amountCents}, ${step}::integer)`, 0));
}

/** What the aggregate's `lost_disputes` column holds: one row per currency. */
const parseLostDisputes = (value: string) => (JSON.parse(value) as { currency: string; count: number | string; total: number | string }[])
  .map(row => ({ currency: row.currency, count: Number(row.count), amountCents: Number(row.total) }));

/** Isolated SQL aggregation, always executed inside the caller's gym RLS transaction. `lostSince` starts the lost disputes. */
export function readBillingTotals(scope: typeof forGym, gymId: string, currency: string, from: string, through: string, lostSince: Date) {
  // One open-dispute rule for both the relevant set and the disputes total.
  const openDispute = sql`(dispute_id is not null and (dispute_status is null
    or dispute_status not in (${sql.join(terminalDisputeStatuses.map(status => sql`${status}`), sql`, `)})))`;
  return scope(gymId, async tx => {
    // eslint-disable-next-line database/system-tables -- Reviewed aggregate uses gym-owned tables under this scope's forced RLS.
    const [row] = await tx.execute<{
      mrr: string; past_due: string; past_due_count: string; upcoming: string; upcoming_count: string;
      disputes: string; dispute_count: string; refunds_owed: string; refunds_owed_invoices: string;
      refunds_owed_invoice_count: string; lost_disputes: string;
      mismatch: boolean;
    }>(sql`
      with dues as (
        select * from memberships where gym_id = ${gymId}
          and (status = 'active' or next_due_on <= ${through}::date)
      ), relevant_invoices as (
        select * from invoices where gym_id = ${gymId} and (
          status = 'past_due' or (status = 'open' and due_on < ${from}::date)
          or due_on between ${from}::date and ${through}::date
          or ${openDispute}
        )
      ), estimates as (
        select household_id, next_due_on as due_on, sum(amount_cents)::bigint as amount
        from dues where status in ('active', 'trial') and next_due_on between ${from}::date and ${through}::date
        group by household_id, next_due_on
      ), upcoming as (
        select e.amount from estimates e where not exists (
          select 1 from relevant_invoices i where i.kind = 'cycle' and i.status <> 'draft'
            and i.household_id = e.household_id and i.due_on = e.due_on
        )
        union all
        select amount_cents from relevant_invoices
          where status = 'open' and due_on between ${from}::date and ${through}::date
      ), overdue as (
        select amount_cents from relevant_invoices where amount_cents > 0
          and (status = 'past_due' or (status = 'open' and due_on < ${from}::date))
      ), disputed as (
        select amount_cents from relevant_invoices where ${openDispute}
      ), owed_lessons as (${owedLessons(gymId)}
      ), owed as (
        select currency, count(distinct id) as count, sum(amount) as total from owed_lessons where amount > 0 group by currency
      ), owed_invoice_rows as (
        select o.invoice_id, i.number, o.currency, sum(o.amount) as total from owed_lessons o
        join invoices i on i.gym_id = ${gymId} and i.id = o.invoice_id
        where o.amount > 0 group by o.invoice_id, i.number, o.currency
      ), owed_invoices as (
        select * from owed_invoice_rows order by number nulls last, invoice_id limit 20
      ), lost as (
        select p.currency, count(*) as count, sum(d.reversed_amount_cents) as total from invoice_dispute_records d
        join payments p on p.gym_id = d.gym_id and p.id = d.payment_id
        where d.gym_id = ${gymId} and d.reversed_at >= ${sqlInstant(lostSince)} and d.reversed_amount_cents > 0 group by p.currency
      )
      select
        (select floor((coalesce(sum(amount_cents::bigint * case when "interval" = 'annual' then 1 else 12 end), 0) + 6) / 12) from dues where status = 'active')::text as mrr,
        (select coalesce(sum(amount_cents), 0) from overdue)::text as past_due,
        (select count(*) from overdue)::text as past_due_count,
        (select coalesce(sum(amount), 0) from upcoming)::text as upcoming,
        (select count(*) from upcoming)::text as upcoming_count,
        (select coalesce(sum(amount_cents), 0) from disputed)::text as disputes,
        (select count(*) from disputed)::text as dispute_count,
        (select coalesce(json_agg(json_build_object('currency', currency, 'count', count, 'total', total) order by currency), '[]')
          from owed)::text as refunds_owed,
        (select coalesce(json_agg(json_build_object('invoiceId', invoice_id, 'number', number, 'currency', currency, 'total', total)
          order by number nulls last, invoice_id), '[]') from owed_invoices)::text as refunds_owed_invoices,
        (select count(*) from owed_invoice_rows)::text as refunds_owed_invoice_count,
        (select coalesce(json_agg(json_build_object('currency', currency, 'count', count, 'total', total) order by currency), '[]')
          from lost)::text as lost_disputes,
        (exists(select 1 from dues where currency <> ${currency})
          or exists(select 1 from relevant_invoices where currency <> ${currency})) as mismatch
    `);
    return { ...row!, refundsOwed: parseRefundsOwed(row!.refunds_owed),
      lostDisputes: parseLostDisputes(row!.lost_disputes),
      refundsOwedInvoices: parseOwedInvoices(row!.refunds_owed_invoices),
      refundsOwedInvoiceCount: Number(row!.refunds_owed_invoice_count) };
  });
}
