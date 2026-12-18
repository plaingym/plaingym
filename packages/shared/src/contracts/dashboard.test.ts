// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  matDashboardResponseSchema, billingDashboardResponseSchema, dashboardContracts,
  extensionDashboardWidgetSchema, billingRefundsOwedSchema,
} from './index.js';
import { canStaff, staffRoles } from '../permissions.js';

const generatedAt = '2026-10-21T20:00:00Z';
const matWidget = { id: 'active_members', titleKey: 'dashboard.active_members', status: 'ready', count: 20 };
const moneyWidget = { id: 'mrr', titleKey: 'dashboard.mrr', status: 'ready', money: { amountCents: 10000, currency: 'CAD' } };

describe('dashboard contracts', () => {
  it('keeps billing widgets off the general staff dashboard', () => {
    expect(matDashboardResponseSchema.parse({ data: { generatedAt, hasRankedPrograms: true, widgets: [matWidget] } }).data.widgets).toHaveLength(1);
    expect(matDashboardResponseSchema.safeParse({ data: { generatedAt, hasRankedPrograms: true, widgets: [moneyWidget] } }).success).toBe(false);
    expect(matDashboardResponseSchema.safeParse({ data: { generatedAt, hasRankedPrograms: true, widgets: [{ ...matWidget, money: moneyWidget.money }] } }).success).toBe(false);
    expect(matDashboardResponseSchema.safeParse({ data: { generatedAt, widgets: [matWidget] } }).success).toBe(false);
  });
  it('requires integer cents and one explicit gym currency across billing widgets', () => {
    const response = { data: { generatedAt, currency: 'CAD', widgets: [moneyWidget] } };
    expect(billingDashboardResponseSchema.parse(response)).toEqual(response);
    expect(billingDashboardResponseSchema.safeParse({ data: { ...response.data, currency: 'USD' } }).success).toBe(false);
    expect(billingDashboardResponseSchema.safeParse({ data: { ...response.data, widgets: [{ ...moneyWidget,
      money: { amountCents: 10.1, currency: 'CAD' } }] } }).success).toBe(false);
  });
  it('keeps the cash owed back to a positive count with one total per currency, in any currency', () => {
    const invoice = { invoiceId: '019a0000-0000-7000-8000-000000000012', number: 12, amountCents: 8000, currency: 'USD' };
    const owed = { count: 1, totals: [{ amountCents: 8000, currency: 'USD' }], invoices: [invoice], invoiceCount: 1 };
    expect(billingRefundsOwedSchema.parse(owed)).toEqual(owed);
    expect(billingRefundsOwedSchema.parse({ ...owed, invoiceCount: 25 })).toEqual({ ...owed, invoiceCount: 25 });
    expect(billingRefundsOwedSchema.safeParse({ ...owed, invoiceCount: 0 }).success).toBe(false);
    expect(billingRefundsOwedSchema.safeParse({ ...owed, invoiceCount: 1.5 }).success).toBe(false);
    expect(billingRefundsOwedSchema.safeParse({ count: 1, totals: owed.totals, invoices: owed.invoices }).success).toBe(false);
    expect(billingRefundsOwedSchema.safeParse({ ...owed, count: 2, invoiceCount: 1,
      invoices: [invoice, { ...invoice, invoiceId: '019a0000-0000-7000-8000-000000000013', number: 13 }] }).success).toBe(false);
    expect(billingRefundsOwedSchema.safeParse({ ...owed, count: 0 }).success).toBe(false);
    expect(billingRefundsOwedSchema.safeParse({ ...owed, totals: [] }).success).toBe(false);
    expect(billingRefundsOwedSchema.safeParse({ ...owed, count: 2, totals: [owed.totals[0], { amountCents: 100, currency: 'USD' }] }).success).toBe(false);
    expect(billingRefundsOwedSchema.safeParse({ count: 1, totals: owed.totals, invoiceCount: 1 }).success).toBe(false);
    expect(billingRefundsOwedSchema.safeParse({ ...owed, invoices: [] }).success).toBe(false);
    expect(billingRefundsOwedSchema.safeParse({ ...owed, count: 21, invoiceCount: 21, invoices: Array.from({ length: 21 }, (_, index) => ({ ...invoice,
      invoiceId: `019a0000-0000-7000-8000-${String(index).padStart(12, '0')}`, number: index + 1 })) }).success).toBe(false);
    expect(billingRefundsOwedSchema.safeParse({ ...owed, invoices: [{ ...invoice, amountCents: -1 }] }).success).toBe(false);
    expect(billingRefundsOwedSchema.safeParse({ ...owed, invoices: [{ ...invoice, status: 'paid' }] }).success).toBe(false);
    const response = { data: { generatedAt, currency: 'CAD', widgets: [moneyWidget], refundsOwed: owed } };
    expect(billingDashboardResponseSchema.parse(response)).toEqual(response);
  });
  it('counts lost disputes over the last 30 days, in the gym currency', () => {
    const lost = { id: 'lost_disputes', titleKey: 'dashboard/billing:lost_disputes', status: 'ready',
      money: { amountCents: 700, currency: 'CAD' }, count: 2, days: 30 };
    const response = { data: { generatedAt, currency: 'CAD', widgets: [moneyWidget, lost] } };
    expect(billingDashboardResponseSchema.parse(response)).toEqual(response);
    for (const wrong of [{ ...lost, days: 7 }, { ...lost, count: -1 }, { ...lost, money: { amountCents: 700, currency: 'USD' } }])
      expect(billingDashboardResponseSchema.safeParse({ data: { ...response.data, widgets: [wrong] } }).success).toBe(false);
    expect(matDashboardResponseSchema.safeParse({ data: { generatedAt, hasRankedPrograms: true, widgets: [lost] } }).success).toBe(false);
  });
  it('rejects backwards upcoming-charge ranges and duplicate widget identities', () => {
    const upcoming = { id: 'upcoming_charges', titleKey: 'dashboard.upcoming', status: 'ready',
      money: { amountCents: 100, currency: 'CAD' }, invoiceCount: 1, from: '2026-11-01', through: '2026-10-21' };
    expect(billingDashboardResponseSchema.safeParse({ data: { generatedAt, currency: 'CAD', widgets: [upcoming] } }).success).toBe(false);
    expect(matDashboardResponseSchema.safeParse({ data: { generatedAt, hasRankedPrograms: true, widgets: [matWidget, matWidget] } }).success).toBe(false);
  });
  it('supports registered count widgets without allowing an extension to impersonate a built-in', () => {
    const extension = { id: 'example.custom-count', kind: 'count', titleKey: 'example.count', status: 'ready', count: 10 };
    expect(extensionDashboardWidgetSchema.parse(extension)).toEqual(extension);
    expect(extensionDashboardWidgetSchema.safeParse({ ...extension, id: 'mrr' }).success).toBe(false);
    expect(matDashboardResponseSchema.parse({ data: { generatedAt, hasRankedPrograms: false, widgets: [extension] } }).data.widgets[0]?.id).toBe(extension.id);
  });
  it('lets an extension widget list at most twenty admin links, and nothing else', () => {
    const extension = { id: 'example.custom-count', kind: 'count', titleKey: 'example.count', status: 'ready', count: 30 };
    const link = { label: 'Adams household', href: '/admin/members/019ab4f0-0000-7000-8000-000000000002#memberTabs.portal-access' };
    expect(extensionDashboardWidgetSchema.parse({ ...extension, items: [link] })).toEqual({ ...extension, items: [link] });
    for (const href of ['/admin/schedule?session=019ab4f0-0000-7000-8000-000000000002', '/admin/x?a=1&b=%20#top']) {
      const queried = { ...extension, items: [{ label: 'Link', href }] };
      expect(extensionDashboardWidgetSchema.parse(queried), href).toEqual(queried);
    }
    expect(extensionDashboardWidgetSchema.safeParse({ ...extension, items: Array.from({ length: 21 }, () => link) }).success).toBe(false);
    for (const href of ['https://example.test/admin/x', '//example.test/admin/x', '/portal/x', '/admin/x y', 'javascript:alert(1)', '/admin/x#a b',
      '/admin/../portal/x', '/admin/x/../../api/x', '/admin/..', '/admin/./x', '/admin/%2e%2e/portal/x', '/administrator', '/admin..',
      '/admin/..?x', '/admin/.?x', '/admin/x/..?x', '/admin/x?a b', '/admin/x?a/b', '/admin/x??a'])
      expect(extensionDashboardWidgetSchema.safeParse({ ...extension, items: [{ label: 'Link', href }] }).success, href).toBe(false);
    expect(extensionDashboardWidgetSchema.safeParse({ ...extension, items: [{ label: '', href: '/admin/x' }] }).success).toBe(false);
    expect(extensionDashboardWidgetSchema.safeParse({ ...extension, items: [{ label: 'Link', href: '/admin/x', extra: 1 }] }).success).toBe(false);
  });
  it('denies billing widgets to coaches while allowing them to read mat widgets', () => {
    for (const role of staffRoles) {
      expect(canStaff([role], dashboardContracts.mat.permission.capability)).toBe(true);
      expect(canStaff([role], dashboardContracts.billing.permission.capability)).toBe(role !== 'coach');
    }
  });
});
