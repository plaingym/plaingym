// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { canStaff } from '@plaingym/shared';
import { releaseInvoiceHoldContract as contract } from './invoices.js';
import { collectAgainContract, invoiceLineItemSchema, invoiceListQuerySchema, recordFlaggedDebitContract, releaseInvoiceProcessingContract,
  settleCheckoutContract, voidInvoiceContract } from './invoices.js';

const planId = '019a08bf-1234-7000-8000-000000000003';
it('requires an audited reason for an owner or admin to void an invoice', () => {
  for (const role of ['owner', 'admin', 'front_desk', 'coach'] as const)
    expect(canStaff([role], voidInvoiceContract.permission.capability)).toBe(role === 'owner' || role === 'admin');
  expect(voidInvoiceContract.body.parse({ reason: '  Issued in error  ' })).toEqual({ reason: 'Issued in error' });
  for (const body of [{}, { reason: '' }, { reason: '   ' }, { reason: 'a'.repeat(1001) }, { reason: 'Reason', amountCents: 100 }])
    expect(voidInvoiceContract.body.safeParse(body).success).toBe(false);
});
const line = {
  id: '019a08bf-1234-7000-8000-000000000001', createdAt: '2026-10-21T12:00:00.000Z',
  householdId: '019a08bf-1234-7000-8000-000000000002', invoiceId: '019a08bf-1234-7000-8000-000000000004',
  membershipId: null, chargeTypeId: null, description: 'Line', amountCents: 1000, currency: 'USD', quantity: 1,
  taxRateId: null, taxRateMillionths: null, taxInclusive: null,
};

it('carries a nullable plan on membership and signup-fee lines only', () => {
  for (const kind of ['membership', 'signup_fee'] as const) {
    expect(invoiceLineItemSchema.parse({ ...line, kind, planId })).toMatchObject({ kind, planId });
    expect(invoiceLineItemSchema.parse({ ...line, kind, planId: null })).toMatchObject({ kind, planId: null });
    expect(invoiceLineItemSchema.safeParse({ ...line, kind }).success).toBe(false);
  }
  for (const kind of ['charge', 'discount'] as const) {
    expect(invoiceLineItemSchema.parse({ ...line, kind, planId: null })).toMatchObject({ kind, planId: null });
    expect(invoiceLineItemSchema.safeParse({ ...line, kind, planId }).success).toBe(false);
  }
  const tax = { ...line, kind: 'tax', taxRateMillionths: 50_000, taxInclusive: false };
  expect(invoiceLineItemSchema.parse({ ...tax, planId: null })).toMatchObject({ kind: 'tax', planId: null });
  expect(invoiceLineItemSchema.safeParse({ ...tax, planId }).success).toBe(false);
});

it('lets only an owner or admin collect reversed money again, for the exact amount they confirmed', () => {
  expect(collectAgainContract).toMatchObject({ method: 'post', path: '/api/billing/invoices/{invoiceId}/collect-again', successStatus: 201 });
  for (const role of ['owner', 'admin', 'front_desk', 'coach'] as const)
    expect(canStaff([role], collectAgainContract.permission.capability)).toBe(role === 'owner' || role === 'admin');
  expect(collectAgainContract.body.parse({ amountCents: 700, currency: 'USD' })).toEqual({ amountCents: 700, currency: 'USD' });
  for (const body of [{}, { amountCents: 700 }, { amountCents: 0, currency: 'USD' }, { amountCents: -1, currency: 'USD' },
    { amountCents: 1.5, currency: 'USD' }, { amountCents: 700, currency: 'USD', charge: true }])
    expect(collectAgainContract.body.safeParse(body).success).toBe(false);
});

it('accepts only the explicit dispute filters', () => {
  for (const dispute of ['open', 'lost']) expect(invoiceListQuerySchema.parse({ dispute }).dispute).toBe(dispute);
  expect(invoiceListQuerySchema.parse({}).dispute).toBeUndefined();
  for (const dispute of ['true', 'false', true, false, 'closed', ''])
    expect(invoiceListQuerySchema.safeParse({ dispute }).success).toBe(false);
});

it('accepts only the explicit cash owed back filter', () => {
  expect(invoiceListQuerySchema.parse({ refundOwed: 'cash' }).refundOwed).toBe('cash');
  expect(invoiceListQuerySchema.parse({}).refundOwed).toBeUndefined();
  for (const refundOwed of ['true', 'false', true, 'card', ''])
    expect(invoiceListQuerySchema.safeParse({ refundOwed }).success).toBe(false);
});

it('keeps billed unit terms on membership lines and distinguishes unknown terms from an undiscounted price', () => {
  const membership = { ...line, kind: 'membership', planId, billedUnitAmountCents: 10_000, billedDiscount: null };
  expect(invoiceLineItemSchema.parse(membership)).toMatchObject({ billedUnitAmountCents: 10_000, billedDiscount: null });
  expect(invoiceLineItemSchema.parse({ ...membership, billedUnitAmountCents: null })).toMatchObject({ billedUnitAmountCents: null });
  for (const kind of ['charge', 'discount', 'signup_fee', 'tax'])
    expect(invoiceLineItemSchema.safeParse({ ...membership, kind }).success).toBe(false);
  expect(invoiceLineItemSchema.safeParse({ ...membership, billedUnitAmountCents: -1 }).success).toBe(false);
});

it('limits review confirmation to owners and admins without a payment body', () => {
  expect(contract.path).toBe('/api/billing/invoices/{invoiceId}/release-hold');
  for (const role of ['owner', 'admin', 'front_desk', 'coach'] as const)
    expect(canStaff([role], contract.permission.capability)).toBe(role === 'owner' || role === 'admin');
  expect(contract.body.parse({})).toEqual({});
  expect(contract.body.safeParse({ amountCents: 100 }).success).toBe(false);
  expect(contract.params.safeParse({ invoiceId: 'invalid' }).success).toBe(false);
});

it('limits stopping a bank-debit wait to owners and admins without a body', () => {
  expect(releaseInvoiceProcessingContract.path).toBe('/api/billing/invoices/{invoiceId}/release-processing');
  expect(releaseInvoiceProcessingContract.method).toBe('post');
  for (const role of ['owner', 'admin', 'front_desk', 'coach'] as const)
    expect(canStaff([role], releaseInvoiceProcessingContract.permission.capability)).toBe(role === 'owner' || role === 'admin');
  expect(releaseInvoiceProcessingContract.body.parse({})).toEqual({});
  expect(releaseInvoiceProcessingContract.body.safeParse({ paymentIntentId: 'pi_1' }).success).toBe(false);
  expect(releaseInvoiceProcessingContract.params.safeParse({ invoiceId: 'invalid' }).success).toBe(false);
});

it('limits settling a completed Checkout to owners and admins, with a check before the confirmed action', () => {
  expect(settleCheckoutContract.path).toBe('/api/billing/invoices/{invoiceId}/settle-checkout');
  expect(settleCheckoutContract.method).toBe('post');
  for (const role of ['owner', 'admin', 'front_desk', 'coach'] as const)
    expect(canStaff([role], settleCheckoutContract.permission.capability)).toBe(role === 'owner' || role === 'admin');
  expect(settleCheckoutContract.body.parse({})).toEqual({});
  for (const action of ['record', 'release'] as const)
    expect(settleCheckoutContract.body.parse({ confirm: { paymentIntentId: 'pi_1', action } })).toEqual({ confirm: { paymentIntentId: 'pi_1', action } });
  for (const body of [{ confirm: { paymentIntentId: 'pi_1' } }, { confirm: { action: 'record' } }, { confirm: { paymentIntentId: 'pi_1', action: 'refund' } },
    { confirm: { paymentIntentId: 'pi_1', action: 'record', amountCents: 100 } }, { action: 'record' }])
    expect(settleCheckoutContract.body.safeParse(body).success).toBe(false);
  // Stripe's amount can be in a currency with more minor units than an invoice amount holds.
  const payment = { paymentIntentId: 'pi_1', mismatch: 'currency', status: 'succeeded', amountCents: 3_000_000_000, currency: 'IDR',
    stripeCustomerId: 'cus_1', householdCustomerId: null, refunded: false, canRecord: true, canRelease: true };
  expect(settleCheckoutContract.response.parse({ data: { payment, invoice: null } }).data.payment).toEqual(payment);
  expect(settleCheckoutContract.response.safeParse({ data: { payment: { ...payment, mismatch: 'gym' }, invoice: null } }).success).toBe(false);
});

it('limits recording a flagged bank debit to owners, with a check before the confirmed record', () => {
  expect(recordFlaggedDebitContract.path).toBe('/api/billing/invoices/{invoiceId}/record-flagged-debit');
  expect(recordFlaggedDebitContract.method).toBe('post');
  for (const role of ['owner', 'admin', 'front_desk', 'coach'] as const)
    expect(canStaff([role], recordFlaggedDebitContract.permission.capability)).toBe(role === 'owner');
  expect(recordFlaggedDebitContract.body.parse({})).toEqual({});
  const confirm = { paymentIntentId: 'pi_1', stripeCustomerId: 'cus_1' };
  expect(recordFlaggedDebitContract.body.parse({ confirm })).toEqual({ confirm });
  for (const body of [{ confirm: { paymentIntentId: 'pi_1' } }, { confirm: { ...confirm, amountCents: 100 } }, { paymentIntentId: 'pi_1' }])
    expect(recordFlaggedDebitContract.body.safeParse(body).success).toBe(false);
  const debit = { paymentIntentId: 'pi_1', amountCents: 5000, currency: 'USD', stripeCustomerId: 'cus_1',
    householdCustomerId: null, settledAt: '2026-12-01T12:00:00.000Z' };
  expect(recordFlaggedDebitContract.response.parse({ data: { debit, invoice: null } }).data.debit).toEqual(debit);
  expect(recordFlaggedDebitContract.response.safeParse({ data: { debit: { ...debit, currency: 'usd' }, invoice: null } }).success).toBe(false);
});
