// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from './definition.js';
import { idSchema, instantSchema, dateSchema, moneySchema, currencySchema } from './common.js';
import type { RoutePermission } from '../permissions.js';

const count = z.int().nonnegative();
const metricMoney = moneySchema.extend({ amountCents: moneySchema.shape.amountCents.nonnegative() });
const common = { titleKey: z.string().min(1), status: z.enum(['ready', 'not_configured', 'unavailable']) };
export const dashboardMemberSchema = z.strictObject({
  memberId: idSchema, firstName: z.string(), lastName: z.string(), lastSeenAt: instantSchema.nullable(),
});
export const matDashboardWidgetSchema = z.discriminatedUnion('id', [
  z.strictObject({ ...common, id: z.literal('active_members'), count }),
  z.strictObject({ ...common, id: z.literal('not_seen'), days: z.literal(14), count,
    members: z.array(dashboardMemberSchema).max(100) }),
  z.strictObject({ ...common, id: z.literal('promotion_ready'), count,
    members: z.array(dashboardMemberSchema.extend({ programId: idSchema, rankId: idSchema })).max(100) }),
  // Shown only when the gym turns it on. `count` is every holder and type that needs action: expiring, expired, missing
  // among active members or staff, or waiting for review; each state has its own count.
  z.strictObject({ ...common, id: z.literal('credentials'), count,
    states: z.strictObject({ expiring: count, expired: count, missing: count, pending: count }) }),
  // Active members whose birthday is the gym's today (29 February birthdays on 28 February in other years), each with the
  // age the birthday marks. Not shown while nobody has one.
  z.strictObject({ ...common, id: z.literal('birthdays_today'), count,
    members: z.array(z.strictObject({ memberId: idSchema, firstName: z.string(), lastName: z.string(), age: count })).max(100) }),
]);
export const billingDashboardWidgetSchema = z.discriminatedUnion('id', [
  z.strictObject({ ...common, id: z.literal('mrr'), money: metricMoney }),
  z.strictObject({ ...common, id: z.literal('past_due'), money: metricMoney, invoiceCount: count }),
  z.strictObject({ ...common, id: z.literal('upcoming_charges'), money: metricMoney, invoiceCount: count,
    from: dateSchema, through: dateSchema }).refine((value) => value.from <= value.through, 'Invalid date range'),
  z.strictObject({ ...common, id: z.literal('disputes'), money: metricMoney, count }),
  // What disputes lost in the last `days` took out of the books, as the revenue report counts it. Shown only when there is one.
  z.strictObject({ ...common, id: z.literal('lost_disputes'), money: metricMoney, count, days: z.literal(30) }),
]);
/** A registry extension has a namespaced ID and a rendering kind the UI already knows. */
export const extensionDashboardWidgetSchema = z.strictObject({
  ...common, id: z.string().regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/),
  kind: z.literal('count'), count,
  // An optional shortlist under the count. A widget that lists items and has none left is not shown. Links stay under
  // `/admin`: no `.` or `..` segments and no percent-encoding in the path, which browsers would resolve outside it.
  // A query string of letters, digits and `-._~=&%` may follow the path: it can't change the path a browser resolves.
  items: z.array(z.strictObject({ label: z.string().min(1).max(200),
    href: z.string().regex(/^\/admin(?:\/(?!\.\.?(?:[/#?]|$))[A-Za-z0-9\-._~]*)*(?:\?[A-Za-z0-9\-._~=&%]*)?(?:#[A-Za-z0-9\-._~%]+)?$/) })).max(20).optional(),
});
export const dashboardWidgetSchema = z.union([
  matDashboardWidgetSchema, billingDashboardWidgetSchema, extensionDashboardWidgetSchema,
]);
/** hasRankedPrograms says whether the gym has any active program whose rank system has ranks. */
export const matDashboardResponseSchema = z.strictObject({ data: z.strictObject({
  generatedAt: instantSchema, hasRankedPrograms: z.boolean(), widgets: z.array(z.union([matDashboardWidgetSchema, extensionDashboardWidgetSchema]))
    .refine((widgets) => new Set(widgets.map((widget) => widget.id)).size === widgets.length, 'Duplicate widget'),
}) });
/**
 * Cancelled private lessons whose payment staff still owe back (cash, check or other, or a card or bank payment left to
 * them by a Stripe disconnect), with what is owed as one total per currency (a lesson paid before a currency change
 * keeps its own). `invoices` names up to 20 of the owed invoices by invoice number, each with what it still owes back.
 * `invoiceCount` counts every owed invoice, so a client can say how many the list leaves out. Absent while nothing is
 * owed.
 */
export const billingRefundsOwedInvoiceSchema = metricMoney.extend({ invoiceId: idSchema, number: z.int32().positive().nullable() });
export const billingRefundsOwedSchema = z.strictObject({
  count: count.positive(),
  totals: z.array(metricMoney).min(1)
    .refine((totals) => new Set(totals.map((total) => total.currency)).size === totals.length, 'Duplicate currency'),
  invoices: z.array(billingRefundsOwedInvoiceSchema).min(1).max(20),
  invoiceCount: count.positive(),
}).refine((owed) => owed.invoiceCount >= owed.invoices.length, 'Invoice count below the named invoices');
export const billingDashboardResponseSchema = z.strictObject({ data: z.strictObject({
  generatedAt: instantSchema, currency: currencySchema,
  widgets: z.array(billingDashboardWidgetSchema)
    .refine((widgets) => new Set(widgets.map((widget) => widget.id)).size === widgets.length, 'Duplicate widget'),
  refundsOwed: billingRefundsOwedSchema.optional(),
}).refine((value) => value.widgets.every((widget) => widget.money.currency === value.currency),
  'All widgets must use the gym currency') });
export const dashboardContracts = {
  mat: { method: 'get', path: '/api/dashboard',
    permission: { kind: 'staff', capability: 'members.read' } satisfies RoutePermission,
    response: matDashboardResponseSchema },
  billing: { method: 'get', path: '/api/dashboard/billing',
    permission: { kind: 'staff', capability: 'billing.read' } satisfies RoutePermission,
    response: billingDashboardResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type DashboardWidget = z.infer<typeof dashboardWidgetSchema>;
export type MatDashboardWidget = z.infer<typeof matDashboardWidgetSchema>;
export type BirthdaysDashboardWidget = Extract<MatDashboardWidget, { id: 'birthdays_today' }>;
export type BillingDashboardWidget = z.infer<typeof billingDashboardWidgetSchema>;
export type MatDashboardResponse = z.infer<typeof matDashboardResponseSchema>;
export type BillingDashboardResponse = z.infer<typeof billingDashboardResponseSchema>;
export type BillingRefundsOwed = z.infer<typeof billingRefundsOwedSchema>;
