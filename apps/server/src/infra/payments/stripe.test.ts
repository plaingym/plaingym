// SPDX-License-Identifier: AGPL-3.0-only
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID, createHmac } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { runInTransaction } from '@plaingym/shared/transaction';
import { BankDebitUnavailable, CustomerCreationInProgress, CustomerDeleted, FakePayments, isProviderOutage, PaymentMethodCustomerDeleted, PaymentMethodUnusable, PaymentObjectNotForGym, PaymentObjectUntagged } from './index.js';
import { FixtureRecorder, replayPayments } from './recording.js';
import { recordingTransport, replayTransport, type PaymentTransport } from './transport.js';
import { StripePayments, STRIPE_API_VERSION, stripeTransport } from './stripe.js';
import { StripeFixtures } from './stripe-fixtures.js';
import { bankDebitContract, fullPaymentsContract, type Card } from './payments.contract.js';
import { stripeProvisioner, permissionProbes } from './setup.js';
import { webhookEndpointContract } from './webhook-endpoints.contract.js';
import { PaymentWebhookError } from './webhook-error.js';
import { TestClock } from '../../core/clock.js';
import type { Tape } from './recording.js';

const gymId = '00000000-0000-7000-8000-000000000001';
const detach = { owned: 'pm_4242', foreign: 'pm_foreign' };
const charge = { amount: 100, currency: 'usd', customerId: 'cus_fixture', paymentMethodId: 'pm_4242',
  invoiceId: 'invoice_fixture', attemptId: '1', idempotencyKey: 'invoice_fixture:1:create' };
const checkout = { mode: 'payment' as const, amount: 100, currency: 'usd', customerId: 'cus_fixture',
  successUrl: 'https://gym.invalid/success', cancelUrl: 'https://gym.invalid/cancel', saveForOffSession: true,
  idempotencyKey: 'checkout_fixture', invoiceId: 'invoice_fixture' };
it('serializes GET filters into the URL because SDK rawRequest only accepts POST bodies', async () => {
  const raw = vi.spyOn(Stripe.prototype, 'rawRequest').mockResolvedValue({ data: [], has_more: false });
  try {
    const transport = stripeTransport('rk_test_SYNTHETIC', { testOnly: true });
    await transport.request({ method: 'GET', path: '/v1/events', params: { limit: 10, created: { gte: 1, lte: 2 }, starting_after: 'evt_fixture' } });
    expect(raw).toHaveBeenLastCalledWith('GET', '/v1/events?limit=10&created%5Bgte%5D=1&created%5Blte%5D=2&starting_after=evt_fixture',
      undefined, { apiVersion: STRIPE_API_VERSION });
    const params = { amount: 100, allowed_payment_method_types: ['card'], metadata: { gym_id: gymId } };
    await transport.request({ method: 'POST', path: '/v1/payment_intents', params, idempotencyKey: 'create' });
    expect(raw).toHaveBeenLastCalledWith('POST', '/v1/payment_intents', params, { apiVersion: STRIPE_API_VERSION, idempotencyKey: 'create' });
  } finally { raw.mockRestore(); }
});
fullPaymentsContract('FakePayments', async (card = '4242') => {
  const payments = new FakePayments(gymId);
  payments.seedCustomer({ id: 'cus_fixture', email: 'payer@example.invalid' });
  payments.seedCustomer({ id: 'cus_foreign', email: 'foreign@example.invalid', gymId: 'other-gym' });
  for (const [id, customerId] of [[detach.owned, 'cus_fixture'], [detach.foreign, 'cus_foreign']] as const)
    payments.recordPaymentMethod({ id, customerId, brand: 'visa', last4: '4242', expiresMonth: 12, expiresYear: 2030 });
  payments.respondNextConfirmation(card === '0341' ? 'declined' : card === '3184' ? 'authentication_required' : 'succeeded');
  return { payments, charge, checkout, detach, completeCheckout: (id: string) => { payments.completeCheckout(id); },
    refundCancel: { holdNext: () => { payments.respondNextRefund('pending'); }, cancel: (id: string) => { payments.setRefundStatus(id, 'canceled'); } } };
});
function fixture(card: Card = '4242') {
  const transport = new StripeFixtures(gymId), recorder = new FixtureRecorder(gymId);
  transport.objects.set('cus_foreign', { id: 'cus_foreign', object: 'customer', metadata: { gym_id: 'other-gym' } });
  transport.objects.set(detach.foreign, { id: detach.foreign, object: 'payment_method', customer: 'cus_foreign', metadata: {} });
  const payments = new StripePayments(gymId, { transport: recordingTransport(transport, recorder), webhookSecret: 'fixture-signing-secret',
    clock: new TestClock('2026-10-23T12:00:00Z') });
  return { payments, charge: { ...charge, paymentMethodId: 'pm_' + card }, checkout, detach, transport, recorder,
    completeCheckout: (id: string) => transport.completeCheckout(id), since: new Date('2026-10-23T00:00:00Z'),
    refundCancel: { holdNext: () => { transport.nextRefundStatus = 'requires_action'; },
      cancel: (id: string) => { transport.objects.get(id)!.status = 'canceled'; } } };
}
const recordings = new Map<string, FixtureRecorder>();
bankDebitContract('FakePayments', () => {
  const payments = new FakePayments(gymId), customerId = charge.customerId;
  payments.seedCustomer({ id: customerId, email: 'payer@example.invalid' });
  payments.recordPaymentMethod({ id: 'pm_3155', customerId, expiresMonth: 12, expiresYear: 2030, last4: '3155' });
  payments.recordPaymentMethod({ id: 'pm_usbank_6789', customerId, type: 'us_bank_account', last4: '6789', bankName: 'STRIPE TEST BANK' });
  payments.recordPaymentMethod({ id: 'pm_acss_6789', customerId, type: 'acss_debit', last4: '6789', bankName: 'STRIPE TEST BANK' });
  payments.recordPaymentMethod({ id: 'pm_without_digits', customerId, type: 'us_bank_account', last4: '' });
  return { payments, charge, checkout, completeCheckout: (id, options) => payments.completeCheckout(id, options) };
});
bankDebitContract('StripePayments', () => {
  const f = fixture();
  for (const id of ['pm_0341', 'pm_4242', 'pm_3184', 'pm_usbank_1113', 'pm_usbank_2227']) {
    f.transport.objects.get(id)!.customer = null;
  }
  f.transport.objects.set('pm_without_digits', { ...f.transport.objects.get('pm_usbank_6789')!, id: 'pm_without_digits', us_bank_account: {} });
  return { ...f, completeCheckout: (id, options) => f.transport.completeCheckout(id, options) };
});
it.each(['payment', 'setup'] as const)('sends bank options on %s Checkout', async mode => {
  const { payments, transport } = fixture();
  async function open(bankDebit: { type: 'us_bank_account' } | { type: 'acss_debit'; intervalDescription: string }) {
    await payments.createCheckout({ ...checkout, mode, bankDebit, currency: bankDebit.type === 'acss_debit' ? 'cad' : 'usd', idempotencyKey: bankDebit.type });
    return transport.requests.filter(r => r.method === 'POST' && r.path === '/v1/checkout/sessions').at(-1)!.params!;
  }
  const us = await open({ type: 'us_bank_account' });
  expect(us.allowed_payment_method_types).toEqual(['card', 'us_bank_account']);
  expect(us.payment_method_options).toEqual({ us_bank_account: { verification_method: 'instant', financial_connections: { permissions: ['payment_method'] } } });
  const pad = await open({ type: 'acss_debit', intervalDescription: 'Monthly dues and occasional fees' });
  expect(pad.allowed_payment_method_types).toEqual(['card', 'acss_debit']);
  expect(pad.payment_method_options).toEqual({ acss_debit: { ...(mode === 'setup' ? { currency: 'cad' } : {}), verification_method: 'instant',
    mandate_options: { payment_schedule: 'combined', interval_description: 'Monthly dues and occasional fees', transaction_type: 'personal' } } });
  if (mode === 'setup') expect(pad.currency).toBe('cad');
  else expect(pad.line_items).toMatchObject([{ price_data: { currency: 'cad' } }]);
});
it.each([
  ['pm_usbank_6789', 'us_bank_account', undefined], ['pm_acss_6789', 'acss_debit', undefined],
  ['pm_usbank_2227', 'us_bank_account', 'insufficient_funds'], ['pm_usbank_1113', 'us_bank_account', 'account_closed'],
] as const)('confirms then settles %s and exposes the event snapshot', async (id, type, code) => {
  const { payments, transport } = fixture(), mandateId = type === 'acss_debit' ? 'mandate_setup' : undefined;
  const intent = await payments.createCharge({ ...charge, paymentMethodId: id, currency: type === 'acss_debit' ? 'cad' : 'usd', ...(mandateId ? { mandateId } : {}) });
  expect(transport.requests.at(-1)?.params?.allowed_payment_method_types).toEqual([type]);
  expect(transport.requests.at(-1)?.params).not.toHaveProperty('mandate');
  await payments.confirmCharge(intent.id, { idempotencyKey: 'confirm' });
  expect(transport.requests.at(-1)?.params?.mandate).toBe(mandateId);
  expect(transport.objects.get(intent.id)?.status).toBe('processing');
  const confirms = transport.requests.filter(r => r.method === 'POST' && r.path.endsWith('/confirm')).length;
  expect(await payments.confirmCharge(intent.id, { idempotencyKey: 'confirm-again' })).toMatchObject({ id: intent.id, status: 'processing', paymentMethodType: type });
  expect(transport.requests.filter(r => r.method === 'POST' && r.path.endsWith('/confirm'))).toHaveLength(confirms);
  const event = transport.settle(intent.id);
  expect(event).toMatchObject({ object: 'event', type: code ? 'payment_intent.payment_failed' : 'payment_intent.succeeded', livemode: false,
    data: { object: { id: intent.id, status: code ? 'requires_payment_method' : 'succeeded', ...(code ? { last_payment_error: { code } } : {}) } } });
  expect(await payments.findCharge({ kind: 'charge', id: intent.id })).toMatchObject({ status: code ? 'failed' : 'succeeded', paymentMethodType: type,
    ...(code ? { code: code === 'account_closed' ? 'payment_method_unusable' : code } : {}) });
});
it.each([
  'payment_method_types[1]',
  'allowed_payment_method_types[1]',
  'payment_method_options[us_bank_account]',
  'payment_method_options[us_bank_account][verification_method]',
  'payment_method_options[us_bank_account][financial_connections][permissions][0]',
  'payment_method_options[acss_debit][verification_method]',
  'payment_method_options[acss_debit][currency]',
])(
  'classifies a bank Checkout refusal for %s without changing a card error', async param => {
    const { transport, payments } = fixture(), send = transport.request.bind(transport);
    const error = Object.assign(new Error('Payment method unavailable'), { type: 'StripeInvalidRequestError', raw: { type: 'invalid_request_error', param } });
    vi.spyOn(transport, 'request').mockImplementation(input => input.path === '/v1/checkout/sessions' ? Promise.reject(error) : send(input));
    const bankDebit = param.includes('[acss_debit]') ? { type: 'acss_debit' as const, intervalDescription: 'Monthly dues' }
      : { type: 'us_bank_account' as const };
    const request = { ...checkout, bankDebit };
    await expect(payments.createCheckout(request)).rejects.toBeInstanceOf(BankDebitUnavailable);
    const recorder = new FixtureRecorder(gymId);
    await expect(recorder.wrap(payments).createCheckout(request)).rejects.toBeInstanceOf(BankDebitUnavailable);
    await expect(replayPayments(recorder.tape, gymId).createCheckout(request)).rejects.toBeInstanceOf(BankDebitUnavailable);
    await expect(payments.createCheckout(checkout)).rejects.toBe(error);
  });
it.each([
  'payment_method_options[acss_debit][mandate_options][payment_schedule]',
  'payment_method_options[acss_debit][mandate_options]',
  'payment_method_options[card][request_three_d_secure]',
  'customer',
])(
  'propagates Stripe Checkout refusals for %s', async param => {
    const { transport, payments } = fixture(), send = transport.request.bind(transport);
    const error = Object.assign(new Error('Invalid Checkout option'), { type: 'StripeInvalidRequestError', param });
    vi.spyOn(transport, 'request').mockImplementation(input => input.path === '/v1/checkout/sessions' ? Promise.reject(error) : send(input));
    await expect(payments.createCheckout({ ...checkout, bankDebit: { type: 'acss_debit', intervalDescription: 'Monthly dues' } })).rejects.toBe(error);
  });
it('preserves a rerecorded fake bank method type and clears its old gym tag', async () => {
  const customerId = charge.customerId, id = 'pm_rerecorded';
  const payments = new FakePayments(gymId, new TestClock('2026-10-23T12:00:00Z'));
  payments.seedCustomer({ id: customerId, email: 'payer@example.invalid' });
  payments.recordPaymentMethod({ id, customerId, type: 'us_bank_account', last4: '6789', gymId: 'other-gym' });
  const options = { types: ['us_bank_account'] as const };
  expect(await payments.listCustomerCards(customerId, options)).toEqual({ cards: [], nextCursor: null,
    skippedForeign: [{ id, type: 'us_bank_account' }] });

  payments.recordPaymentMethod({ id, customerId, last4: '0123' });
  const method = { id, customerId, last4: '0123', type: 'us_bank_account', createdAt: new Date('2026-10-23T12:00:00Z') };
  const reference = { kind: 'payment_method' as const, id };
  const recorder = new FixtureRecorder(gymId);
  const read = { status: 'found', value: { kind: 'payment_method', object: method } };
  expect(await recorder.wrap(payments).readPaymentObject(reference)).toEqual(read);
  expect(await replayPayments(recorder.tape, gymId).readPaymentObject(reference)).toEqual(read);
  expect(await payments.listCustomerCards(customerId, options)).toEqual({ cards: [method], nextCursor: null });
});
it('paginates fake changes after filtering bank methods without usable digits', async () => {
  const clock = new TestClock('2026-10-23T12:00:00Z'), payments = new FakePayments(gymId, clock);
  const since = clock.now(), customerId = charge.customerId;
  const incomplete = { id: 'pm_without_digits', customerId, type: 'us_bank_account' as const };
  payments.recordPaymentMethod({ id: 'pm_3155', customerId, expiresMonth: 12, expiresYear: 2030, last4: '3155' });
  payments.recordPaymentMethod({ ...incomplete, last4: '' });
  payments.recordPaymentMethod({ id: 'pm_acss_6789', customerId, type: 'acss_debit', last4: '6789' });

  const card = { kind: 'payment_method', object: { id: 'pm_3155' } };
  const bank = { kind: 'payment_method', object: { id: 'pm_acss_6789' } };
  expect(await payments.listChangesSince(since)).toMatchObject({ changes: [card, bank], nextCursor: null });
  const first = await payments.listChangesSince(since, { limit: 1 });
  expect(first.changes).toMatchObject([card]);
  expect(first.nextCursor).not.toBeNull();
  expect(await payments.listChangesSince(since, { limit: 1, cursor: first.nextCursor! }))
    .toMatchObject({ changes: [bank], nextCursor: null });

  payments.recordPaymentMethod({ ...incomplete, last4: '6789' });
  const { changes } = await payments.listChangesSince(since);
  expect(changes).toContainEqual(expect.objectContaining({
    kind: 'payment_method', object: expect.objectContaining({ id: incomplete.id, last4: '6789' }),
  }));
});
const recordName = 'StripePayments with synthetic API fixtures', replayName = 'StripePayments with recorded API replay';
const caseName = () => expect.getState().currentTestName!.replace(recordName, '').replace(replayName, '').trim();
fullPaymentsContract(recordName, async (card) => {
  const harness = fixture(card); recordings.set(caseName(), harness.recorder); return harness;
});
const fixturePath = new URL('./stripe.synthetic.json', import.meta.url);
if (process.env.PAYMENTS_WRITE_SYNTHETIC_FIXTURES === '1') {
  afterAll(() => writeFile(fixturePath, JSON.stringify({ $comment: 'SPDX-License-Identifier: AGPL-3.0-only; synthetic API data, no real Stripe run',
    tapes: Object.fromEntries([...recordings].map(([name, recorder]) => [name, recorder.tape])) }, null, 2) + '\n'));
} else {
  const stored = JSON.parse(await readFile(fixturePath, 'utf8')) as { tapes: Record<string, Tape> };
  fullPaymentsContract(replayName, async (card = '4242') => {
    const tape = stored.tapes[caseName()];
    if (!tape) throw new Error('No recorded scenario: ' + caseName());
    return { payments: new StripePayments(gymId, { transport: replayTransport(tape, gymId), webhookSecret: 'fixture-signing-secret', clock: new TestClock('2026-10-23T12:00:00Z') }),
      charge: { ...charge, paymentMethodId: 'pm_' + card }, checkout, detach, since: new Date('2026-10-23T00:00:00Z'),
      refundCancel: { holdNext: () => {}, cancel: () => {} } };
  });
}

it('replays a serialized transport recording through the actual Stripe adapter', async () => {
  const { payments, recorder } = fixture();
  const first = await payments.createCharge(charge);
  const confirmed = await payments.confirmCharge(first.id, { idempotencyKey: 'confirm' });
  const transport = replayTransport(JSON.parse(JSON.stringify(recorder.tape)), gymId);
  const replay = new StripePayments(gymId, { transport, webhookSecret: 'fixture-signing-secret' });
  expect(await replay.createCharge(charge)).toEqual(first);
  expect(await replay.confirmCharge(first.id, { idempotencyKey: 'confirm' })).toEqual(confirmed);
  transport.assertConsumed();
});
it('records and replays customer creation and typed in-flight conflicts at the Payments interface', async () => {
  const fake = new FakePayments(gymId), recorder = new FixtureRecorder(gymId), payments = recorder.wrap(fake);
  const request = { email: 'payer@example.invalid', name: 'Household', householdId: 'household_fixture', idempotencyKey: 'customer_fixture' };
  let release!: () => void;
  fake.holdNextCustomerCreation(new Promise<void>(resolve => { release = resolve; }));
  const first = payments.createCustomer(request);
  await expect(payments.createCustomer(request)).rejects.toBeInstanceOf(CustomerCreationInProgress);
  release();
  const customer = await first;
  expect(recorder.tape.exchanges.map(e => e.operation)).toEqual(['createCustomer', 'createCustomer']);
  const replay = replayPayments(JSON.parse(JSON.stringify(recorder.tape)), gymId);
  expect(await replay.createCustomer(request)).toEqual(customer);
  await expect(replay.createCustomer(request)).rejects.toBeInstanceOf(CustomerCreationInProgress);
});
it.each([
  [409, 'idempotency_key_in_use', true], [409, undefined, false],
  [400, 'idempotency_key_in_use', false], [400, 'parameter_invalid_empty', false], [400, 'idempotency_error', false],
] as const)('normalizes only an in-flight customer conflict (%s, %s)', async (statusCode, code, retryable) => {
  const { payments, transport } = fixture();
  const error = Object.assign(new Error('Provider failure'), { statusCode, code, type: 'StripeInvalidRequestError' });
  vi.spyOn(transport, 'request').mockRejectedValueOnce(error);
  const result = payments.createCustomer({ email: 'payer@example.invalid', name: 'Household', householdId: 'household_fixture', idempotencyKey: 'customer_fixture' });
  if (retryable) await expect(result).rejects.toMatchObject({ name: 'CustomerCreationInProgress', cause: error });
  else await expect(result).rejects.toBe(error);
});
it('tags all explicitly created objects and sends Endive parameters', async () => {
  const { payments, transport } = fixture();
  const customer = await payments.createCustomer({ email: 'new@example.invalid', name: 'New Household', householdId: 'household_fixture', idempotencyKey: 'customer_fixture' });
  expect(transport.objects.get(customer.id)?.metadata).toEqual({ gym_id: gymId, household_id: 'household_fixture' });
  await payments.createCheckout(checkout);
  await payments.createCheckout({ ...checkout, mode: 'setup', idempotencyKey: 'setup' });
  const intent = await payments.createCharge(charge);
  await payments.confirmCharge(intent.id, { idempotencyKey: 'confirm' });
  await payments.refund({ chargeId: intent.id, amount: 100, idempotencyKey: 'refund' });
  await stripeProvisioner(transport).register(gymId, 'https://gym.invalid', 1);
  const creates = transport.requests.filter((input) => input.method === 'POST' && !/\/(confirm|cancel|expire)$/.test(input.path));
  for (const input of creates) expect(input.params?.metadata).toMatchObject({ gym_id: gymId });
  expect(creates.find((input) => input.path === '/v1/payment_intents')?.params).toMatchObject({ confirm: false,
    allowed_payment_method_types: ['card'], metadata: { gym_id: gymId, invoice_id: charge.invoiceId, attempt_id: charge.attemptId, attempt_n: '1' } });
  const payment = creates.find((input) => input.path === '/v1/checkout/sessions');
  expect(payment?.params?.payment_intent_data).toMatchObject({ metadata: { gym_id: gymId }, setup_future_usage: 'off_session' });
  expect(payment?.params).not.toHaveProperty('payment_method_types');
  expect(payment?.params).not.toHaveProperty('expires_at');
  const expiresAt = new Date(Date.UTC(2026, 9, 29, 13, 0, 0));
  await payments.createCheckout({ ...checkout, idempotencyKey: 'short', expiresAt });
  const short = transport.requests.filter((input) => input.path === '/v1/checkout/sessions').at(-1);
  expect(short?.params?.expires_at).toBe(expiresAt.getTime() / 1000);
  expect(creates.find((input) => input.path === '/v1/webhook_endpoints')?.params?.api_version).toBe(STRIPE_API_VERSION);
  const enabled = creates.find((input) => input.path === '/v1/webhook_endpoints')?.params?.enabled_events;
  expect(enabled).toContain('payment_method.automatically_updated');
  expect(enabled).not.toContain('charge.dispute.funds_reinstated');
  expect(enabled).not.toContain('charge.dispute.funds_withdrawn');
});
it('turns Adaptive Pricing off on every payment Checkout, and says nothing about it on card setup', async () => {
  const { payments, transport } = fixture();
  for (const mode of ['payment', 'setup'] as const) for (const bankDebit of [undefined, { type: 'us_bank_account' as const }]) {
    await payments.createCheckout({ ...checkout, mode, ...(bankDebit ? { bankDebit } : {}), idempotencyKey: mode + String(!!bankDebit) });
    const params = transport.requests.filter((input) => input.method === 'POST' && input.path === '/v1/checkout/sessions').at(-1)!.params!;
    expect(params.mode).toBe(mode);
    if (mode === 'payment') expect(params.adaptive_pricing).toEqual({ enabled: false });
    else expect(params).not.toHaveProperty('adaptive_pricing');
  }
});
it('opens one new payment Checkout when its key was used with an earlier release\'s parameters, and raises any other key conflict', async () => {
  const { payments, transport } = fixture(), send = transport.request.bind(transport);
  const sessions = () => [...transport.objects.values()].filter((object) => object.object === 'checkout.session').length;
  // The earlier release's request, whose reply was lost.
  const earlier = vi.spyOn(transport, 'request').mockImplementation((input) => {
    const params = { ...input.params }; delete params.adaptive_pricing;
    return send({ ...input, ...(input.params ? { params } : {}) });
  });
  const lost = await payments.createCheckout(checkout);
  earlier.mockRestore();
  const opened = await payments.createCheckout(checkout);
  expect(opened.id).not.toBe(lost.id);
  expect((await payments.createCheckout(checkout)).id).toBe(opened.id);
  expect(sessions()).toBe(2);
  for (const changed of [{ amount: checkout.amount! + 1 }, { linkId: 'another-link' }, { mode: 'setup' as const }])
    await expect(payments.createCheckout({ ...checkout, ...changed })).rejects.toMatchObject({ type: 'StripeIdempotencyError' });
  expect(sessions()).toBe(2);
  vi.spyOn(transport, 'request').mockImplementation((input) => input.path === '/v1/checkout/sessions'
    ? Promise.reject(Object.assign(new Error('Key in use'), { type: 'StripeIdempotencyError', statusCode: 409 })) : send(input));
  await expect(payments.createCheckout(checkout)).rejects.toThrow('Key in use');
});
it('sends and reads amounts in the currency\'s minor units as stored, for zero- and three-decimal currencies too', async () => {
  for (const [currency, amount] of [['jpy', 2500], ['kwd', 2500], ['usd', 2500]] as const) {
    const { payments, transport } = fixture(), key = currency + ':1:create';
    const intent = await payments.createCharge({ ...charge, amount, currency, idempotencyKey: key });
    expect(transport.requests.find((input) => input.path === '/v1/payment_intents')?.params).toMatchObject({ amount, currency });
    expect(await payments.confirmCharge(intent.id, { idempotencyKey: currency + ':1:confirm' })).toMatchObject({ status: 'succeeded', amount, currency });
    const refund = await payments.refund({ chargeId: intent.id, amount: 1000, idempotencyKey: currency + ':refund' });
    expect(refund).toMatchObject({ amount: 1000, currency });
    expect(transport.requests.find((input) => input.path === '/v1/refunds')?.params).toMatchObject({ amount: 1000 });
    await payments.createCheckout({ ...checkout, amount, currency, idempotencyKey: currency + ':checkout' });
    expect(transport.requests.find((input) => input.path === '/v1/checkout/sessions')?.params?.line_items)
      .toMatchObject([{ quantity: 1, price_data: { currency, unit_amount: amount } }]);
  }
  const { payments } = fixture();
  for (const currency of ['JPY', 'jp', 'jpyy', '']) await expect(payments.createCharge({ ...charge, currency, idempotencyKey: 'bad:' + currency })).rejects.toThrow('lowercase ISO currency');
  for (const amount of [0, -100, 25.5]) await expect(payments.createCharge({ ...charge, amount, idempotencyKey: 'bad:' + amount })).rejects.toThrow('minor units');
});
it('charges a saved card in four requests, checking the payer and its gym through the expanded payment method', async () => {
  const { payments, transport } = fixture(), intent = await payments.createCharge(charge);
  const outcome = await payments.confirmCharge(intent.id, { idempotencyKey: 'confirm' });
  expect(transport.requests.map(({ method, path, params }) => [method, path, params?.expand])).toEqual([
    ['GET', '/v1/payment_methods/pm_4242', ['customer']], ['POST', '/v1/payment_intents', undefined],
    ['GET', '/v1/payment_intents/' + intent.id, ['latest_charge']], ['POST', '/v1/payment_intents/' + intent.id + '/confirm', ['latest_charge']],
  ]);
  // The success time is the Charge's creation time, from the confirmation itself; recording it reads nothing more.
  expect(outcome).toMatchObject({ status: 'succeeded', succeededAt: new Date(transport.now * 1000) });
  expect(await payments.findCharge({ kind: 'charge', id: intent.id }, { includeSuccessTime: true })).toEqual(outcome);
  expect(transport.requests).toHaveLength(5);
  const before = transport.requests.length;
  transport.objects.set('cus_other', { id: 'cus_other', object: 'customer', metadata: { gym_id: gymId } });
  transport.objects.set('pm_other', { id: 'pm_other', object: 'payment_method', customer: 'cus_other', metadata: {} });
  await expect(payments.createCharge({ ...charge, paymentMethodId: 'pm_other', idempotencyKey: 'other:1:create' }))
    .rejects.toThrow('not attached to payer');
  await expect(payments.createCharge({ ...charge, customerId: 'cus_foreign', paymentMethodId: detach.foreign, idempotencyKey: 'foreign:1:create' }))
    .rejects.toThrow('another gym');
  expect(transport.requests.slice(before).map(({ method }) => method)).toEqual(['GET', 'GET']);
});
it('refuses a saved method Stripe no longer has for the payer as unusable, before creating anything', async () => {
  const { payments, transport, charge } = fixture();
  transport.objects.set('cus_other', { id: 'cus_other', object: 'customer', metadata: { gym_id: gymId } });
  transport.objects.set('pm_other', { id: 'pm_other', object: 'payment_method', customer: 'cus_other', metadata: {} });
  transport.objects.set('pm_loose', { id: 'pm_loose', object: 'payment_method', customer: null, metadata: {} });
  // No customer, another customer of the gym, and a method Stripe answers 404 for.
  for (const paymentMethodId of ['pm_loose', 'pm_other', 'pm_gone']) {
    const error = await payments.createCharge({ ...charge, paymentMethodId, idempotencyKey: paymentMethodId + ':1:create' }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PaymentMethodUnusable);
    expect(error).toMatchObject({ name: 'PaymentMethodUnusable', message: 'Payment method is not attached to payer' });
  }
  // Another gym's customer is still refused as not this gym's, and a failed read stays that error.
  const foreign = await payments.createCharge({ ...charge, customerId: 'cus_foreign', paymentMethodId: detach.foreign, idempotencyKey: 'foreign:1:create' })
    .catch((caught: unknown) => caught);
  expect(foreign).toBeInstanceOf(PaymentObjectNotForGym);
  expect(foreign).not.toBeInstanceOf(PaymentMethodUnusable);
  expect(String(foreign)).toContain('another gym');
  const outage = Object.assign(new Error('Stripe outage'), { statusCode: 500 });
  vi.spyOn(transport, 'request').mockRejectedValueOnce(outage);
  await expect(payments.createCharge({ ...charge, idempotencyKey: 'outage:1:create' })).rejects.toBe(outage);
  expect(transport.requests.filter(({ method }) => method === 'POST')).toEqual([]);
});
it('reads the Charge for the success time only when the expanded one cannot supply it', async () => {
  const { payments, transport } = fixture(), intent = await payments.createCharge(charge);
  await payments.confirmCharge(intent.id, { idempotencyKey: 'confirm' });
  const chargeId = String(transport.objects.get(intent.id)!.latest_charge), stored = transport.objects.get(chargeId)!;
  // An expanded Charge of another intent or of none, or one without a valid time, gives no success time.
  for (const change of [{ payment_intent: 'pi_other' }, { payment_intent: null }, { created: 'later' }]) {
    const original = { ...stored }; Object.assign(stored, change);
    expect(await payments.findCharge({ kind: 'charge', id: intent.id })).not.toHaveProperty('succeededAt');
    Object.assign(stored, original);
  }
  vi.spyOn(transport, 'request').mockImplementationOnce(async (input) => {
    const object = await transport.request(input); return { ...object, latest_charge: chargeId };
  });
  const before = transport.requests.length;
  expect(await payments.findCharge({ kind: 'charge', id: intent.id }, { includeSuccessTime: true }))
    .toMatchObject({ status: 'succeeded', succeededAt: new Date(transport.now * 1000) });
  expect(transport.requests.slice(before).map(({ path }) => path)).toEqual(['/v1/payment_intents/' + intent.id, '/v1/charges/' + chargeId]);
});
it('classifies the SDK errors that mean the provider could not serve any request as outages', () => {
  const outages = [new Stripe.errors.StripeConnectionError({ message: 'timed out' }), new Stripe.errors.StripeAPIError({ message: 'server' }),
    new Stripe.errors.StripeRateLimitError({ message: 'slow down' }), new Stripe.errors.StripeAuthenticationError({ message: 'key' }),
    Object.assign(new Error('Bad gateway'), { statusCode: 502 })];
  // A permission the key lacks fails only the requests that need it, so it is not an outage.
  const others = [new Stripe.errors.StripePermissionError({ message: 'permission' }), Object.assign(new Error('Forbidden'), { statusCode: 403 }),
    new Stripe.errors.StripeCardError({ message: 'declined' }), new Stripe.errors.StripeInvalidRequestError({ message: 'missing' }),
    new Stripe.errors.StripeIdempotencyError({ message: 'reused' }), Object.assign(new Error('Missing'), { statusCode: 404 }),
    new Error('Payment object belongs to another gym'), undefined, 'timeout'];
  expect(outages.map(isProviderOutage)).toEqual(outages.map(() => true));
  expect(others.map(isProviderOutage)).toEqual(others.map(() => false));
});
it('moves fake refunds only as the processor can', async () => {
  const payments = new FakePayments(gymId), intent = await payments.createCharge(charge);
  await payments.confirmCharge(intent.id, { idempotencyKey: 'confirm' });
  const refund = await payments.refund({ chargeId: intent.id, amount: 40, idempotencyKey: 'refund' });
  expect(() => payments.setRefundStatus(refund.id, 'canceled')).toThrow('cannot move');
  expect(payments.setRefundStatus(refund.id, 'failed')).toMatchObject({ status: 'failed' });
  expect(() => payments.setRefundStatus(refund.id, 'succeeded')).toThrow('cannot move');
});
it('sends a reservation ID only when asked, and reads it from the refund itself, never its parent', async () => {
  const { payments, transport } = fixture(), intent = await payments.createCharge(charge);
  await payments.confirmCharge(intent.id, { idempotencyKey: 'confirm' });
  const plain = await payments.refund({ chargeId: intent.id, amount: 10, idempotencyKey: 'plain' });
  const request = { chargeId: intent.id, amount: 10, idempotencyKey: 'tagged', reservationId: 'reservation_1' };
  const tagged = await payments.refund(request);
  const sent = transport.requests.filter(input => input.method === 'POST' && input.path === '/v1/refunds');
  expect(sent.map(input => input.params?.metadata)).toEqual([
    { gym_id: gymId, invoice_id: 'invoice_fixture' }, { gym_id: gymId, invoice_id: 'invoice_fixture', reservation_id: 'reservation_1' }]);
  expect(sent.map(input => input.idempotencyKey)).toEqual(['plain', 'tagged']);
  expect(plain).not.toHaveProperty('reservationId');
  expect(tagged).toMatchObject({ reservationId: 'reservation_1', metadata: { gymId } });
  expect(await payments.readPaymentObject({ kind: 'refund', id: tagged.id })).toMatchObject({ value: { object: { reservationId: 'reservation_1' } } });
  expect((await payments.listRefunds(intent.id)).map(refund => refund.reservationId)).toEqual([undefined, 'reservation_1']);
  // A parent's metadata doesn't name a reservation.
  (transport.objects.get(intent.id)!.metadata as { reservation_id?: string }).reservation_id = 'reservation_2';
  expect(await payments.readPaymentObject({ kind: 'refund', id: plain.id })).toMatchObject({ value: { object: { id: plain.id } } });
  expect(await payments.readPaymentObject({ kind: 'refund', id: plain.id })).not.toMatchObject({ value: { object: { reservationId: expect.anything() } } });
});
it('refuses a fake refund retried with other parameters, a reservation ID included', async () => {
  const payments = new FakePayments(gymId), intent = await payments.createCharge(charge);
  await payments.confirmCharge(intent.id, { idempotencyKey: 'confirm' });
  const request = { chargeId: intent.id, amount: 40, idempotencyKey: 'refund', reservationId: 'reservation_1' };
  const refund = await payments.refund(request);
  expect(refund.reservationId).toBe('reservation_1');
  expect(await payments.refund(request)).toEqual(refund);
  await expect(payments.refund({ chargeId: intent.id, amount: 40, idempotencyKey: 'refund' })).rejects.toThrow();
  await expect(payments.refund({ ...request, reservationId: 'reservation_2' })).rejects.toThrow();
  const plain = { chargeId: intent.id, amount: 10, idempotencyKey: 'plain' };
  expect(await payments.refund(plain)).not.toHaveProperty('reservationId');
  await expect(payments.refund({ ...plain, reservationId: 'reservation_1' })).rejects.toThrow();
});
it('keeps a cancelled refund apart from a failed one and reads an action-needed refund as pending', async () => {
  const { payments, transport } = fixture(), intent = await payments.createCharge(charge);
  await payments.confirmCharge(intent.id, { idempotencyKey: 'confirm' });
  const statuses = { succeeded: 'succeeded', pending: 'pending', requires_action: 'pending', failed: 'failed', canceled: 'canceled' };
  for (const [stripe, status] of Object.entries(statuses)) {
    const id = 're_' + stripe;
    transport.objects.set(id, { id, object: 'refund', payment_intent: intent.id, amount: 10, currency: 'usd', status: stripe, metadata: {} });
    expect(await payments.readPaymentObject({ kind: 'refund', id })).toMatchObject({ status: 'found', value: { object: { status } } });
  }
});
it('reconciles untagged dashboard refunds and disputes through Charge -> PaymentIntent', async () => {
  const { payments, transport } = fixture(), intent = await payments.createCharge(charge);
  await payments.confirmCharge(intent.id, { idempotencyKey: 'confirm' });
  const chargeId = transport.objects.get(intent.id)!.latest_charge;
  transport.objects.set('re_dashboard', { id: 're_dashboard', object: 'refund', created: transport.now, charge: chargeId, amount: 10, currency: 'usd', status: 'succeeded', metadata: {} });
  transport.objects.set('dp_dashboard', { id: 'dp_dashboard', object: 'dispute', created: transport.now, charge: chargeId, amount: 100, currency: 'eur', status: 'needs_response', metadata: {} });
  expect(await payments.readPaymentObject({ kind: 'refund', id: 're_dashboard' })).toMatchObject({ status: 'found', value: { object: { chargeId: intent.id, metadata: { gymId } } } });
  expect(await payments.readPaymentObject({ kind: 'dispute', id: 'dp_dashboard' })).toMatchObject({ status: 'found', value: { object: { chargeId: intent.id, amount: 100, currency: 'eur', status: 'open' } } });
  const changes = await payments.listChangesSince(new Date('2026-10-01'));
  expect(changes.changes).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'refund' }), expect.objectContaining({ kind: 'dispute' })]));
});
it("lists the account's events by ID, newest first, reading only the object's kind and ID from another version's payload", async () => {
  const { payments, transport } = fixture(), since = new Date('2026-10-23T12:00:00Z');
  const at = (minutes: number) => new Date(since.getTime() + minutes * 60_000), intent = await payments.createCharge(charge);
  transport.objects.set('ch_1', { id: 'ch_1', object: 'charge', payment_intent: intent.id, metadata: {} });
  transport.objects.set('re_1', { id: 're_1', object: 'refund', charge: 'ch_1', metadata: {} });
  transport.objects.set('ch_direct', { id: 'ch_direct', object: 'charge', payment_intent: null, metadata: {} });
  const sent = [transport.send('refund.created', 're_1', at(-1)), transport.send('payment_intent.succeeded', intent.id, at(0), { api_version: '2015-01-01' }),
    transport.send('customer.updated', 'cus_fixture', at(1)), transport.send('charge.refunded', 'ch_1', at(2)),
    transport.send('refund.created', 're_1', at(3), { livemode: true }), transport.send('charge.refunded', 'ch_direct', at(4)),
    transport.send('charge.refunded', 'ch_gone', at(5), { data: { object: { id: 'ch_gone', object: 'charge' } } }), transport.send('refund.created', 're_1', at(6))];
  const listed = [{ id: sent[7]!.id, type: 'refund.created', createdAt: at(6), objectId: 're_1', objectKind: 'refund' },
    { id: sent[3]!.id, type: 'charge.refunded', createdAt: at(2), objectId: intent.id, objectKind: 'charge' },
    { id: sent[1]!.id, type: 'payment_intent.succeeded', createdAt: at(0), objectId: intent.id, objectKind: 'charge' }];
  const types = ['refund.created', 'charge.refunded', 'payment_intent.succeeded'];
  expect(await payments.listEventsSince(since, { types })).toEqual({ events: listed, nextCursor: null });
  // Too many types for Stripe's own filter are filtered from the full list.
  expect(await payments.listEventsSince(since, { types: [...types, ...Array.from({ length: 20 }, (_, index) => 'other.' + index)] })).toEqual({ events: listed, nextCursor: null });
  const events: unknown[] = [];
  let cursor: string | undefined;
  do {
    const page = await payments.listEventsSince(since, { types, limit: 2, ...(cursor ? { cursor } : {}) });
    events.push(...page.events); cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(events).toEqual(listed);
  // Stripe dropped the event a page ended on: the older ones are gone too.
  expect(await payments.listEventsSince(since, { types, cursor: 'evt_expired' })).toEqual({ events: [], nextCursor: null });
  await expect(payments.listEventsSince(since, { limit: 101 })).rejects.toThrow('Invalid event page');
  await expect(payments.listEventsSince(since, { cursor: 'evt/1' })).rejects.toThrow('Invalid event page');
  const denied = Object.assign(new Error('Permission denied'), { statusCode: 403 });
  await expect(new StripePayments(gymId, { webhookSecret: 'unused', transport: { async request() { throw denied; } } }).listEventsSince(since, { cursor: 'evt_1' })).rejects.toBe(denied);
});
describe('an object Stripe refuses to read', () => {
  /** A refund and a refunded charge, and every request refused whose path `refused` names. */
  function refusing(refused: (path: string) => Record<string, unknown> | undefined) {
    const { transport } = fixture(), since = new Date('2026-10-23T12:00:00Z');
    transport.objects.set('re_1', { id: 're_1', object: 'refund', charge: 'ch_1', metadata: {} });
    transport.objects.set('ch_1', { id: 'ch_1', object: 'charge', payment_intent: 'pi_1', metadata: {} });
    const event = transport.send('charge.refunded', 'ch_1', since);
    const requests: string[] = [];
    const payments = new StripePayments(gymId, { webhookSecret: 'unused', transport: { async request(input) {
      requests.push(input.path);
      const failure = refused(input.path);
      if (failure) throw Object.assign(new Error('Refused'), failure);
      return transport.request(input);
    } } });
    return { payments, since, event, requests };
  }
  const alone = (...paths: string[]) => (path: string) => paths.includes(path) ? { statusCode: 403 } : undefined;
  it('is named only when asked for, after a list of each kind an object read touches', async () => {
    const f = refusing(alone('/v1/refunds/re_1', '/v1/charges/ch_1')), reference = { kind: 'refund', id: 're_1' } as const;
    await expect(f.payments.readPaymentObject(reference)).rejects.toMatchObject({ statusCode: 403 });
    await expect(f.payments.listEventsSince(f.since)).rejects.toMatchObject({ statusCode: 403 });
    f.requests.length = 0;
    expect(await f.payments.readPaymentObject(reference, { passRefused: true })).toEqual({ status: 'unknown', reference, refused: '/v1/refunds/re_1' });
    // Every list the key's permission check asks for, besides those no object read touches.
    expect(f.requests.slice(1)).toEqual([...new Set(permissionProbes.filter(probe => probe.request.method === 'GET'
      && !['Webhook Endpoints', 'Events', 'Mandates'].includes(probe.resource)).map(probe => probe.request.path))]);
    f.requests.length = 0;
    expect(await f.payments.listEventsSince(f.since, { passRefused: true })).toEqual({ nextCursor: null,
      events: [{ id: f.event.id, type: 'charge.refunded', createdAt: f.since, objectId: 'ch_1', objectKind: 'charge', refused: '/v1/charges/ch_1' }] });
    expect(f.requests.slice(0, 2)).toEqual(['/v1/events', '/v1/charges/ch_1']);
  });
  it('is named as the one refused, also when it is behind the object asked for', async () => {
    const f = refusing(alone('/v1/charges/ch_1'));
    expect(await f.payments.readPaymentObject({ kind: 'refund', id: 're_1' }, { passRefused: true })).toMatchObject({ refused: '/v1/charges/ch_1' });
  });
  it('is judged by what the key may read now, not at an earlier refusal', async () => {
    let lists: Record<string, unknown> | undefined = { statusCode: 503 };
    const f = refusing(path => path === '/v1/refunds/re_1' ? { statusCode: 403 } : path === '/v1/refunds' ? lists : undefined);
    const read = () => f.payments.readPaymentObject({ kind: 'refund', id: 're_1' }, { passRefused: true });
    await expect(read()).rejects.toMatchObject({ statusCode: 503 });
    lists = undefined;
    expect(await read()).toMatchObject({ refused: '/v1/refunds/re_1' });
    lists = { statusCode: 403 };
    await expect(read()).rejects.toMatchObject({ statusCode: 403 });
  });
  it.each([
    ['a permission the key lacks', (path: string) => path.startsWith('/v1/charges') ? { statusCode: 403 } : undefined, { statusCode: 403 }],
    ['a permission it lacks for another kind', (path: string) => path === '/v1/disputes' || path === '/v1/charges/ch_1' ? { statusCode: 403 } : undefined, { statusCode: 403 }],
    ['a rate limit', (path: string) => path === '/v1/charges/ch_1' ? { statusCode: 429 } : undefined, { statusCode: 429 }],
    ['a rejected key', (path: string) => path === '/v1/charges/ch_1' ? { statusCode: 401 } : undefined, { statusCode: 401 }],
    ['an outage during the check', (path: string) => path === '/v1/charges/ch_1' ? { statusCode: 403 } : path === '/v1/refunds' ? { statusCode: 503 } : undefined, { statusCode: 503 }],
  ])('is not taken for one after %s', async (_name, refused, raised) => {
    const f = refusing(refused);
    await expect(f.payments.listEventsSince(f.since, { passRefused: true })).rejects.toMatchObject(raised);
  });
});
it('lists fake events under the type each change sends, with the IDs a webhook delivers', async () => {
  const clock = new TestClock('2026-10-23T12:00:00Z'), payments = new FakePayments(gymId, clock), since = clock.now();
  const intent = await payments.createCharge(charge);
  await payments.confirmCharge(intent.id, { idempotencyKey: 'confirm' });
  const refund = await payments.refund({ chargeId: intent.id, amount: 10, idempotencyKey: 'refund' });
  payments.setRefundStatus(refund.id, 'failed');
  const dispute = { id: 'dp_1', chargeId: intent.id, amount: 100 };
  payments.recordDispute({ ...dispute, status: 'open' });
  payments.recordDispute({ ...dispute, status: 'lost' });
  const session = await payments.createCheckout(checkout);
  payments.completeCheckout(session.id);
  const { events } = await payments.listEventsSince(since);
  expect(events.map(event => event.type).reverse()).toEqual(expect.arrayContaining(['payment_intent.created', 'payment_intent.succeeded', 'refund.created',
    'refund.failed', 'charge.dispute.created', 'charge.dispute.closed', 'checkout.session.completed']));
  const { createdAt, ...failed } = (await payments.listEventsSince(since, { types: ['refund.failed'] })).events[0]!;
  expect(createdAt).toEqual(clock.now());
  expect(failed).toEqual({ id: expect.any(String), type: 'refund.failed', objectId: refund.id, objectKind: 'refund' });
  const body = new TextEncoder().encode(JSON.stringify({ ...failed, gymId }));
  expect(await payments.parseWebhook(body, payments.signWebhook(body))).toEqual({ ...failed, gymId });
  const first = await payments.listEventsSince(since, { limit: 1 });
  payments.recordDispute({ ...dispute, id: 'dp_2', status: 'open' });
  expect((await payments.listEventsSince(since, { cursor: first.nextCursor! })).events).toEqual(events.slice(1));
  clock.advance(1000);
  expect(await payments.listEventsSince(clock.now())).toEqual({ events: [], nextCursor: null });
});
it('rejects foreign gym objects and mutates none of them', async () => {
  const { payments, transport } = fixture(), intent = await payments.createCharge(charge);
  transport.objects.get(intent.id)!.metadata = { gym_id: 'other' };
  expect(await payments.findCharge({ kind: 'charge', id: intent.id })).toMatchObject({ status: 'unknown' });
  expect(await payments.readPaymentObject({ kind: 'charge', id: intent.id })).toMatchObject({ status: 'unknown' });
  await expect(payments.confirmCharge(intent.id, { idempotencyKey: 'confirm' })).rejects.toThrow('another gym');
  expect((await payments.listChangesSince(new Date('2026-10-01'))).changes).toEqual([]);
  expect(transport.requests.filter((input) => input.path.endsWith('/confirm'))).toEqual([]);
});
it("marks an intent held for another gym or with no gym tag as not this gym's, and a missing one without that mark", async () => {
  const { payments, transport } = fixture(), intent = await payments.createCharge(charge);
  for (const metadata of [{ gym_id: 'other' }, {}]) {
    transport.objects.get(intent.id)!.metadata = metadata;
    expect(await payments.findCharge({ kind: 'charge', id: intent.id }))
      .toEqual({ status: 'unknown', reference: { kind: 'charge', id: intent.id }, notForGym: true });
  }
  expect(await payments.findCharge({ kind: 'charge', id: 'pi_absent' }))
    .toEqual({ status: 'unknown', reference: { kind: 'charge', id: 'pi_absent' } });
});
it.each(['charge', 'refund', 'dispute', 'setup', 'payment_method', 'checkout'] as const)(
  'skips an untagged %s and its untagged parents while retaining tagged changes on the same pages', async (kind) => {
    const { transport, payments: writer, since } = fixture(), intent = await writer.createCharge(charge);
    transport.objects.set('cus_dashboard', { id: 'cus_dashboard', object: 'customer', metadata: {} });
    transport.objects.set('pi_dashboard', { id: 'pi_dashboard', object: 'payment_intent', metadata: {},
      customer: 'cus_dashboard', amount: 100, currency: 'usd', status: 'succeeded' });
    transport.objects.set('ch_dashboard', { id: 'ch_dashboard', object: 'charge', payment_intent: 'pi_dashboard', metadata: {} });
    const sources = {
      charge: { id: 'pi_dashboard', object: 'payment_intent' },
      refund: { id: 're_dashboard', object: 'refund', charge: 'ch_dashboard' },
      dispute: { id: 'dp_dashboard', object: 'dispute', charge: 'ch_dashboard' },
      setup: { id: 'seti_dashboard', object: 'setup_intent', customer: 'cus_dashboard' },
      payment_method: { id: 'pm_dashboard', object: 'payment_method', customer: 'cus_dashboard' },
      checkout: { id: 'cs_dashboard', object: 'checkout.session' },
    };
    const source = { ...sources[kind], metadata: {}, created: transport.now };
    if (kind !== 'charge') transport.objects.set(source.id, source);
    const payments = new StripePayments(gymId, { webhookSecret: 'unused', clock: new TestClock('2026-10-23T12:00:00Z'),
      transport: { async request(input) {
        if (input.path === '/v1/events') return { has_more: false, data: [source, { id: intent.id, object: 'payment_intent' }]
          .map((object, index) => ({ id: 'evt_mixed_' + index, created: transport.now, data: { object } })) };
        return transport.request(input);
      } } });
    const changes = await payments.listChangesSince(since);
    expect(changes.nextCursor).toBeNull();
    expect(changes.changes.length).toBeGreaterThan(0);
    expect(changes.changes.every((change) => change.kind === 'charge' && change.object.status !== 'unknown' && change.object.id === intent.id)).toBe(true);
    expect(await payments.readPaymentObject({ kind, id: source.id })).toEqual({ status: 'unknown', reference: { kind, id: source.id } });
    expect(await payments.findCharge({ kind: 'charge', id: 'pi_dashboard' })).toMatchObject({ status: 'unknown' });
  });
it('skips legacy dashboard charges without a parent intent instead of fabricating a missing resource', async () => {
  const { payments, transport, since } = fixture(), intent = await payments.createCharge(charge);
  transport.objects.set('ch_legacy', { id: 'ch_legacy', object: 'charge', metadata: {}, payment_intent: null });
  transport.objects.set('re_legacy', { id: 're_legacy', object: 'refund', charge: 'ch_legacy', metadata: {} });
  expect((await payments.listChangesSince(since)).changes).toEqual([expect.objectContaining({ kind: 'charge', object: expect.objectContaining({ id: intent.id }) }),
    expect.objectContaining({ kind: 'charge', object: expect.objectContaining({ id: intent.id }) })]);
});
it.each(['payment_intent', 'charge'])('stops reconciliation on a genuinely missing %s with its reference and preserves other API errors', async (kind) => {
  const { transport, since } = fixture();
  const objectId = kind === 'payment_intent' ? 'pi_missing' : 'ch_missing';
  const payments = new StripePayments(gymId, { webhookSecret: 'unused', transport: { async request(input) {
    if (input.path === '/v1/events') return { has_more: false,
      data: [{ id: 'evt_missing', created: transport.now, data: { object: { id: objectId, object: kind } } }] };
    return transport.request(input);
  } } });
  await expect(payments.listChangesSince(since)).rejects.toThrow('Unresolved payment object: charge:' + objectId);
  const denied = Object.assign(new Error('Permission denied'), { statusCode: 403 });
  const unavailable = new StripePayments(gymId, { webhookSecret: 'unused', transport: { async request() { throw denied; } } });
  await expect(unavailable.listChangesSince(since)).rejects.toBe(denied);
});
it('keeps unknown network outcomes unknown and normalizes SCA in returned intents too', async () => {
  const { payments, transport } = fixture(), intent = await payments.createCharge(charge);
  transport.objects.get(intent.id)!.status = 'requires_payment_method';
  transport.objects.get(intent.id)!.last_payment_error = { code: 'authentication_required' };
  expect(await payments.findCharge({ kind: 'charge', id: intent.id })).toMatchObject({ status: 'action_required' });
  const unavailable = new StripePayments(gymId, { transport: { async request() { throw new Error('Network lost'); } }, webhookSecret: 'fixture' });
  await expect(unavailable.findCharge({ kind: 'charge', id: intent.id })).rejects.toThrow('Network lost');
  expect(await unavailable.expireCheckout('cs_unknown')).toEqual({ status: 'uncertain' });
});
it('reports complete and raced Checkout expiry and retains the explicit saved method', async () => {
  for (const mode of ['payment', 'setup'] as const) {
    const { payments, transport } = fixture(), session = await payments.createCheckout({ ...checkout, mode });
    transport.completeCheckout(session.id);
    expect(await payments.expireCheckout(session.id)).toMatchObject({ status: 'already_completed', session: { paymentMethodId: 'pm_3155' } });
    expect(await payments.readPaymentObject({ kind: 'checkout', id: session.id })).toMatchObject({ status: 'found', value: { object: { paymentMethodId: 'pm_3155' } } });
  }
  const { transport } = fixture();
  const raced: PaymentTransport = { async request(input) {
    if (input.path.endsWith('/expire')) { transport.completeCheckout(input.path.split('/').at(-2)!); throw new Error('Already complete'); }
    return transport.request(input);
  } };
  const payments = new StripePayments(gymId, { transport: raced, webhookSecret: 'fixture' });
  const session = await payments.createCheckout(checkout);
  expect(await payments.expireCheckout(session.id)).toMatchObject({ status: 'already_completed' });
});
it('keeps an on-session Checkout decline open while reporting its failed payment', async () => {
  const { payments, transport } = fixture(), session = await payments.createCheckout(checkout);
  // An open payment session has no intent until the payer's first attempt.
  expect(session.chargeId).toBeUndefined();
  const intent = transport.attemptCheckout(session.id);
  intent.last_payment_error = { code: 'card_declined' };
  expect(await payments.findCharge({ kind: 'checkout', id: session.id })).toMatchObject({ status: 'failed', code: 'declined' });
  expect(await payments.readPaymentObject({ kind: 'checkout', id: session.id })).toMatchObject({ status: 'found', value: { object: { status: 'open' } } });
});
it('verifies the untouched raw body, timestamp, and gym before returning an inbox event', async () => {
  const { payments } = fixture();
  const body = Buffer.from(JSON.stringify({ id: 'evt_fixture', object: 'event', created: 1, livemode: false,
    type: 'payment_intent.succeeded', data: { object: { id: 'pi_fixture', object: 'payment_intent', metadata: { gym_id: gymId } } } }, null, 2));
  const timestamp = Math.floor(new Date('2026-10-23T12:00:00Z').getTime() / 1000);
  const sign = (time: number) => 't=' + time + ',v1=' + createHmac('sha256', 'fixture-signing-secret').update(time + '.').update(body).digest('hex');
  expect(await payments.parseWebhook(body, sign(timestamp))).toMatchObject({ gymId, objectId: 'pi_fixture', objectKind: 'charge' });
  await expect(payments.parseWebhook(Buffer.from(JSON.stringify(JSON.parse(body.toString()))), sign(timestamp))).rejects.toMatchObject({ code: 'webhook_invalid' });
  await expect(payments.parseWebhook(body, sign(timestamp - 600))).rejects.toMatchObject({ code: 'webhook_invalid' });
  await expect(payments.parseWebhook(body, sign(timestamp + 600))).rejects.toMatchObject({ code: 'webhook_invalid' });
  await expect(payments.parseWebhook(body, 'invalid')).rejects.toBeInstanceOf(PaymentWebhookError);
  await expect(payments.parseWebhook(body, 'invalid')).rejects.toMatchObject({ code: 'webhook_invalid' });
});
function signedEvent(object: unknown, overrides = {}) {
  const body = Buffer.from(JSON.stringify({ id: 'evt_fixture', object: 'event', livemode: false,
    type: 'payment_intent.succeeded', data: { object }, ...overrides }));
  const timestamp = Math.floor(new Date('2026-10-23T12:00:00Z').getTime() / 1000);
  const signature = 't=' + timestamp + ',v1=' + createHmac('sha256', 'fixture-signing-secret').update(timestamp + '.').update(body).digest('hex');
  return [body, signature] as const;
}
it.each(['untagged', 'foreign', 'refund', 'dispute', 'payment_method', 'setup'])(
  'reports webhook_not_for_gym for a valid signed %s object', async (scenario) => {
    const { payments, transport } = fixture(), intent = await payments.createCharge(charge);
    const object = transport.objects.get(intent.id)!;
    object.metadata = scenario === 'foreign' ? { gym_id: 'other' } : {};
    const child = scenario === 'refund' ? { id: 're_unrelated', object: 'refund', payment_intent: intent.id }
      : scenario === 'dispute' ? { id: 'dp_unrelated', object: 'dispute', payment_intent: intent.id }
        : scenario === 'payment_method' ? { id: 'pm_unrelated', object: 'payment_method', customer: 'cus_unrelated' }
          : scenario === 'setup' ? { id: 'seti_unrelated', object: 'setup_intent', customer: null } : object;
    if (child !== object) transport.objects.set(String(child.id), child);
    transport.objects.set('cus_unrelated', { id: 'cus_unrelated', metadata: {} });
    await expect(payments.parseWebhook(...signedEvent(child))).rejects.toMatchObject({ code: 'webhook_not_for_gym' });
  });
it('routes signed untagged refunds through a tagged parent and saved methods through their tagged customer', async () => {
  const { payments, transport } = fixture(), intent = await payments.createCharge(charge);
  const refund = { id: 're_dashboard', object: 'refund', metadata: {}, payment_intent: intent.id, amount: 100, currency: 'usd' };
  transport.objects.set(refund.id, refund);
  expect(await payments.parseWebhook(...signedEvent(refund))).toMatchObject({ objectKind: 'refund', objectId: refund.id, gymId });
  const method = transport.objects.get('pm_4242')!; method.metadata = {};
  expect(await payments.parseWebhook(...signedEvent(method))).toMatchObject({ objectKind: 'payment_method', objectId: method.id, gymId });
});
it.each([{ livemode: true }, { data: null }, { id: null }, { type: null }, { object: 'not_an_event' }])(
  'reports webhook_invalid for signed malformed or mode-mismatched events: %j', async (overrides) => {
    const { payments } = fixture();
    await expect(payments.parseWebhook(...signedEvent({ id: 'pi_fixture', object: 'payment_intent' }, overrides)))
      .rejects.toMatchObject({ code: 'webhook_invalid' });
  });
it('reports webhook_invalid for signed malformed JSON or object payloads', async () => {
  const { payments } = fixture();
  for (const object of [null, [], { object: 'payment_intent' }, { id: 'pi_fixture' }, { id: 'pi_fixture', object: 'payment_intent', metadata: [] }])
    await expect(payments.parseWebhook(...signedEvent(object))).rejects.toMatchObject({ code: 'webhook_invalid' });
  const body = Buffer.from('{');
  const timestamp = Math.floor(new Date('2026-10-23T12:00:00Z').getTime() / 1000);
  const signature = 't=' + timestamp + ',v1=' + createHmac('sha256', 'fixture-signing-secret').update(timestamp + '.').update(body).digest('hex');
  await expect(payments.parseWebhook(body, signature)).rejects.toMatchObject({ code: 'webhook_invalid' });
});
it.each([
  new Error('Network unavailable'),
  Object.assign(new Error('Permission denied'), { statusCode: 403 }),
  Object.assign(new Error('No such parent'), { statusCode: 404, code: 'resource_missing' }),
])('preserves webhook parent-lookup failures for inbox retries: %s', async (error) => {
  const refund = { id: 're_fixture', object: 'refund', payment_intent: 'pi_parent' };
  const payments = new StripePayments(gymId, { clock: new TestClock('2026-10-23T12:00:00Z'), webhookSecret: 'fixture-signing-secret',
    transport: { async request(input) { if (input.path === '/v1/refunds/re_fixture') return refund; throw error; } } });
  await expect(payments.parseWebhook(...signedEvent(refund))).rejects.toBe(error);
});
it('validates the complete restricted-key profile and refuses incomplete profiles', async () => {
  for (const denied of ['Setup Intents', 'Mandates', 'Events', 'Disputes', 'Charges and Refunds']) {
    const transport = new StripeFixtures(gymId), observed: string[] = [];
    const restricted: PaymentTransport = { async request(input) {
      const resource = permissionProbes.find((probe) => probe.request.path === input.path && probe.request.method === input.method)!.resource;
      observed.push(resource);
      if (resource === denied) throw Object.assign(new Error('Permission denied'), { type: 'StripePermissionError', statusCode: 403 });
      return transport.request(input);
    } };
    await expect(stripeProvisioner(restricted).validate()).rejects.toThrow(denied);
    expect(observed).toContain(denied);
  }
  const transport = new StripeFixtures(gymId);
  await stripeProvisioner(transport).validate();
  expect(transport.requests).toContainEqual({ method: 'GET', path: '/v1/mandates/mandate_PlainGymPermissionProbe' });
});
it('adopts an imported customer once, so charges and email matching accept it, and refuses customers of other gyms', async () => {
  const { payments, transport } = fixture();
  transport.objects.set('cus_imported', { id: 'cus_imported', object: 'customer', email: 'imported@example.invalid', metadata: { legacy_id: '42' } });
  transport.objects.set('pm_imported', { id: 'pm_imported', object: 'payment_method', customer: 'cus_imported', card: { last4: '4242', exp_month: 12, exp_year: 2030 } });
  const imported = { ...charge, customerId: 'cus_imported', paymentMethodId: 'pm_imported', idempotencyKey: 'invoice_imported:1:create' };
  await expect(payments.createCharge(imported)).rejects.toThrow('no gym metadata');
  expect(await payments.findCustomerByEmail('imported@example.invalid')).toEqual([]);
  expect(await payments.adoptCustomer('cus_imported')).toEqual({ id: 'cus_imported', email: 'imported@example.invalid', adopted: true });
  expect(transport.objects.get('cus_imported')!.metadata).toEqual({ legacy_id: '42', gym_id: gymId });
  const writes = transport.requests.filter((request) => request.method === 'POST').length;
  expect(await payments.adoptCustomer('cus_imported')).toEqual({ id: 'cus_imported', email: 'imported@example.invalid', adopted: false });
  expect(transport.requests.filter((request) => request.method === 'POST')).toHaveLength(writes);
  expect(await payments.findCustomerByEmail('imported@example.invalid')).toEqual([{ id: 'cus_imported', email: 'imported@example.invalid' }]);
  await expect(payments.createCharge(imported)).resolves.toMatchObject({ id: expect.stringMatching(/^pi_/) });
  transport.objects.set('cus_foreign', { id: 'cus_foreign', object: 'customer', email: null, metadata: { gym_id: '00000000-0000-7000-8000-000000000002' } });
  await expect(payments.adoptCustomer('cus_foreign')).rejects.toThrow('another gym');
  transport.objects.set('cus_deleted', { id: 'cus_deleted', object: 'customer', deleted: true });
  await expect(payments.adoptCustomer('cus_deleted')).rejects.toThrow('deleted');
  await expect(payments.adoptCustomer('cus_missing')).rejects.toThrow();
  await expect(payments.adoptCustomer('../cus_fixture')).rejects.toThrow('Invalid processor ID');
});
it('tags an untagged customer without an idempotency key and re-tags after the gym metadata is removed', async () => {
  const { payments, transport } = fixture();
  transport.objects.set('cus_retag', { id: 'cus_retag', object: 'customer', email: 'retag@example.invalid', metadata: { legacy_id: '7' } });
  const posts = () => transport.requests.filter(request => request.method === 'POST' && request.path === '/v1/customers/cus_retag');

  expect(await payments.adoptCustomer('cus_retag')).toEqual({ id: 'cus_retag', email: 'retag@example.invalid', adopted: true });
  expect(posts()).toHaveLength(1);
  expect(posts()[0]).not.toHaveProperty('idempotencyKey');
  expect(transport.objects.get('cus_retag')!.metadata).toEqual({ legacy_id: '7', gym_id: gymId });

  delete (transport.objects.get('cus_retag')!.metadata as Record<string, unknown>).gym_id;
  expect(await payments.adoptCustomer('cus_retag')).toEqual({ id: 'cus_retag', email: 'retag@example.invalid', adopted: true });
  expect(posts()).toHaveLength(2);
  expect(posts()[1]).not.toHaveProperty('idempotencyKey');
  expect(transport.objects.get('cus_retag')!.metadata).toEqual({ legacy_id: '7', gym_id: gymId });

  expect(await payments.adoptCustomer('cus_retag')).toEqual({ id: 'cus_retag', email: 'retag@example.invalid', adopted: false });
  expect(posts()).toHaveLength(2);
});
it('distinguishes untagged, deleted and foreign customers on detach while keeping readPaymentObject unknown', async () => {
  const { payments, transport } = fixture();
  transport.objects.set('cus_untagged', { id: 'cus_untagged', object: 'customer', metadata: {} });
  transport.objects.set('pm_untagged', { id: 'pm_untagged', object: 'payment_method', type: 'card', created: transport.now,
    customer: 'cus_untagged', metadata: {}, card: { last4: '4242', exp_month: 12, exp_year: 2030 } });
  transport.objects.set('cus_deleted_card', { id: 'cus_deleted_card', object: 'customer', deleted: true });
  transport.objects.set('pm_deleted_card', { id: 'pm_deleted_card', object: 'payment_method', type: 'card', created: transport.now,
    customer: 'cus_deleted_card', metadata: {}, card: { last4: '4242', exp_month: 12, exp_year: 2030 } });
  transport.objects.set(detach.foreign, { id: detach.foreign, object: 'payment_method', type: 'card', created: transport.now,
    customer: 'cus_foreign', metadata: {}, card: { last4: '4242', exp_month: 12, exp_year: 2030 } });
  const capture = async (methodId: string) => {
    try { await payments.detachPaymentMethod(methodId); return undefined; }
    catch (error) { return error; }
  };

  const untagged = await capture('pm_untagged');
  expect(untagged).toBeInstanceOf(PaymentObjectUntagged);
  expect(untagged).toBeInstanceOf(PaymentObjectNotForGym);
  expect(untagged).toMatchObject({ name: 'Error', message: 'Payment object has no gym metadata' });

  const deleted = await capture('pm_deleted_card');
  expect(deleted).toBeInstanceOf(PaymentMethodCustomerDeleted);
  expect(deleted).toBeInstanceOf(PaymentObjectNotForGym);
  expect(deleted).not.toBeInstanceOf(PaymentObjectUntagged);
  expect(untagged).not.toBeInstanceOf(PaymentMethodCustomerDeleted);
  expect(deleted).toMatchObject({ name: 'Error', message: 'Customer was deleted' });

  const foreign = await capture(detach.foreign);
  expect(foreign).toBeInstanceOf(PaymentObjectNotForGym);
  expect(foreign).not.toBeInstanceOf(PaymentObjectUntagged);
  expect(foreign).toMatchObject({ name: 'Error', message: 'Payment object belongs to another gym' });

  for (const methodId of ['pm_untagged', 'pm_deleted_card', detach.foreign]) {
    expect(await payments.readPaymentObject({ kind: 'payment_method', id: methodId }))
      .toEqual({ status: 'unknown', reference: { kind: 'payment_method', id: methodId } });
  }
  await expect(payments.parseWebhook(...signedEvent(transport.objects.get('pm_deleted_card')))).rejects.toMatchObject({ code: 'webhook_not_for_gym' });
});
it('refuses the losing gym when two gyms sharing a Stripe account adopt one untagged customer concurrently', async () => {
  const otherGymId = '00000000-0000-7000-8000-000000000002';
  const transport = new StripeFixtures(gymId);
  transport.objects.set('cus_shared', { id: 'cus_shared', object: 'customer', email: 'shared@example.invalid', metadata: {} });
  const gymA = new StripePayments(gymId, { transport, webhookSecret: 'fixture-signing-secret' });
  const gymB = new StripePayments(otherGymId, { transport, webhookSecret: 'fixture-signing-secret' });

  const outcomes = await Promise.all([
    gymA.adoptCustomer('cus_shared').then(value => ({ gym: gymId, ok: true as const, value }), error => ({ gym: gymId, ok: false as const, error })),
    gymB.adoptCustomer('cus_shared').then(value => ({ gym: otherGymId, ok: true as const, value }), error => ({ gym: otherGymId, ok: false as const, error })),
  ]);
  expect(transport.requests.filter(request => request.method === 'POST' && request.path === '/v1/customers/cus_shared')).toHaveLength(2);
  const winners = outcomes.filter(outcome => outcome.ok);
  const losers = outcomes.filter(outcome => !outcome.ok);
  expect(winners).toHaveLength(1);
  expect(losers).toHaveLength(1);
  expect(winners[0]!.value).toEqual({ id: 'cus_shared', email: 'shared@example.invalid', adopted: true });
  expect(losers[0]!.error).toBeInstanceOf(PaymentObjectNotForGym);
  expect(losers[0]!.error).not.toBeInstanceOf(PaymentObjectUntagged);
  expect(losers[0]!.error).toMatchObject({ name: 'Error', message: 'Payment object belongs to another gym' });
  expect(transport.objects.get('cus_shared')!.metadata).toEqual({ gym_id: winners[0]!.gym });
});
it('rechecks the customer only when adoptCustomer writes a tag and raises CustomerDeleted if deleted before the recheck', async () => {
  const { payments, transport } = fixture();
  transport.objects.set('cus_count', { id: 'cus_count', object: 'customer', email: 'count@example.invalid', metadata: {} });
  const firstStart = transport.requests.length;
  expect(await payments.adoptCustomer('cus_count')).toEqual({ id: 'cus_count', email: 'count@example.invalid', adopted: true });
  expect(transport.requests.slice(firstStart).map(({ method, path }) => [method, path])).toEqual([
    ['GET', '/v1/customers/cus_count'], ['POST', '/v1/customers/cus_count'], ['GET', '/v1/customers/cus_count'],
  ]);

  const secondStart = transport.requests.length;
  expect(await payments.adoptCustomer('cus_count')).toEqual({ id: 'cus_count', email: 'count@example.invalid', adopted: false });
  expect(transport.requests.slice(secondStart).map(({ method, path }) => [method, path])).toEqual([
    ['GET', '/v1/customers/cus_count'],
  ]);

  transport.objects.set('cus_vanished', { id: 'cus_vanished', object: 'customer', email: 'vanished@example.invalid', metadata: {} });
  const deletingTransport: PaymentTransport = {
    async request(input) {
      const response = await transport.request(input);
      if (input.method === 'POST' && input.path === '/v1/customers/cus_vanished') {
        transport.objects.set('cus_vanished', { id: 'cus_vanished', object: 'customer', deleted: true });
      }
      return response;
    },
  };
  const deletingPayments = new StripePayments(gymId, { transport: deletingTransport, webhookSecret: 'fixture-signing-secret' });
  await expect(deletingPayments.adoptCustomer('cus_vanished')).rejects.toBeInstanceOf(CustomerDeleted);
});
it('retries an adoption recheck the provider cannot serve once and keeps the adoption when both reads fail', async () => {
  const outage = () => Object.assign(new Error('Stripe outage'), { statusCode: 503 });
  // Fails the given number of customer reads that follow the tag write, then answers as the fixtures do.
  const failRechecks = (transport: StripeFixtures, customerId: string, failures: number, error: () => Error = outage) => {
    const request = transport.request.bind(transport);
    let tagged = false, failed = 0;
    return vi.spyOn(transport, 'request').mockImplementation(async input => {
      if (input.path === '/v1/customers/' + customerId) {
        if (input.method === 'POST') tagged = true;
        else if (tagged && failed < failures) { failed++; transport.requests.push({ method: input.method, path: input.path }); throw error(); }
      }
      return request(input);
    });
  };
  const calls = (transport: StripeFixtures, customerId: string) =>
    transport.requests.filter(request => request.path === '/v1/customers/' + customerId).map(request => request.method);

  const once = fixture();
  once.transport.objects.set('cus_recheck', { id: 'cus_recheck', object: 'customer', email: 'recheck@example.invalid', metadata: {} });
  failRechecks(once.transport, 'cus_recheck', 1);
  expect(await once.payments.adoptCustomer('cus_recheck')).toEqual({ id: 'cus_recheck', email: 'recheck@example.invalid', adopted: true });
  expect(calls(once.transport, 'cus_recheck')).toEqual(['GET', 'POST', 'GET', 'GET']);
  expect(once.transport.objects.get('cus_recheck')!.metadata).toEqual({ gym_id: gymId });

  const twice = fixture();
  twice.transport.objects.set('cus_recheck', { id: 'cus_recheck', object: 'customer', email: 'recheck@example.invalid', metadata: {} });
  failRechecks(twice.transport, 'cus_recheck', 2);
  expect(await twice.payments.adoptCustomer('cus_recheck')).toEqual({ id: 'cus_recheck', email: 'recheck@example.invalid', adopted: true });
  expect(calls(twice.transport, 'cus_recheck')).toEqual(['GET', 'POST', 'GET', 'GET']);

  const missing = fixture();
  missing.transport.objects.set('cus_recheck', { id: 'cus_recheck', object: 'customer', email: 'recheck@example.invalid', metadata: {} });
  failRechecks(missing.transport, 'cus_recheck', 1, () => Object.assign(new Error('No such customer'), { statusCode: 404, code: 'resource_missing' }));
  await expect(missing.payments.adoptCustomer('cus_recheck')).rejects.toThrow('No such customer');
  expect(calls(missing.transport, 'cus_recheck')).toEqual(['GET', 'POST', 'GET']);

  // Another gym sharing the Stripe account tags the customer between the write and the recheck: still refused.
  const foreign = fixture();
  foreign.transport.objects.set('cus_recheck', { id: 'cus_recheck', object: 'customer', email: 'recheck@example.invalid', metadata: {} });
  const request = foreign.transport.request.bind(foreign.transport);
  vi.spyOn(foreign.transport, 'request').mockImplementation(async input => {
    const response = await request(input);
    if (input.method === 'POST' && input.path === '/v1/customers/cus_recheck')
      foreign.transport.objects.set('cus_recheck', { id: 'cus_recheck', object: 'customer', email: 'recheck@example.invalid',
        metadata: { gym_id: '00000000-0000-7000-8000-000000000002' } });
    return response;
  });
  await expect(foreign.payments.adoptCustomer('cus_recheck')).rejects.toThrow('another gym');
});
it.each(['concurrent', 'lost_response', 'missing', 'permission', 'failure'] as const)('handles detach %s without hiding a failed removal', async outcome => {
  const { payments, transport } = fixture();
  const request = transport.request.bind(transport);
  vi.spyOn(transport, 'request').mockImplementation(async input => {
    if (!input.path.endsWith('/detach')) return request(input);
    if (outcome === 'concurrent' || outcome === 'lost_response') {
      await request(input);
      throw Object.assign(new Error('Detach response unavailable'), { statusCode: outcome === 'concurrent' ? 400 : 500 });
    }
    if (outcome === 'missing') throw Object.assign(new Error('Missing'), { code: 'resource_missing', statusCode: 400 });
    throw Object.assign(new Error('Detach failed'), { statusCode: outcome === 'permission' ? 403 : 500 });
  });
  const removal = payments.detachPaymentMethod('pm_4242');
  if (outcome === 'permission') await expect(removal).rejects.toThrow('Check the Stripe permission for Payment Methods');
  else if (outcome === 'failure') await expect(removal).rejects.toThrow('Detach failed');
  else await expect(removal).resolves.toBeUndefined();
  expect(transport.requests.filter(input => input.path.endsWith('/detach'))).toHaveLength(['concurrent', 'lost_response'].includes(outcome) ? 1 : 0);
});
it('redacts a customer of this gym or an untagged one, keeping its metadata, and treats deleted or missing customers as done', async () => {
  const { payments, transport } = fixture();
  transport.objects.set('cus_erased', { id: 'cus_erased', object: 'customer', name: 'Pat Payer', email: 'pat@example.invalid',
    phone: '+15555550100', description: 'Pat, Tuesday class', address: { line1: '1 Mat Road', city: 'Austin', country: 'US' },
    shipping: { name: 'Pat Payer', phone: '+15555550100', address: { line1: '2 Gi Lane', country: 'US' } },
    individual_name: 'Pat Payer', business_name: 'Payer Gi Supply',
    invoice_settings: { custom_fields: [{ name: 'Member', value: 'Pat' }], default_payment_method: null },
    metadata: { gym_id: gymId, household_id: 'household_fixture' } });
  for (const id of ['txi_1', 'txi_2']) transport.objects.set(id, { id, object: 'tax_id', customer: 'cus_erased', type: 'eu_vat', value: 'DE123456789' });
  transport.objects.set('txi_other', { id: 'txi_other', object: 'tax_id', customer: 'cus_fixture', type: 'eu_vat', value: 'DE000' });
  await payments.redactCustomer('cus_erased');
  // Every personal field is cleared and the customer's tax IDs are deleted (another customer's stay); the ID and the metadata stay.
  expect(transport.objects.get('cus_erased')).toEqual({ id: 'cus_erased', object: 'customer', name: 'Erased member', email: null,
    phone: null, description: null, address: null, shipping: null, individual_name: null, business_name: null,
    invoice_settings: { custom_fields: null, default_payment_method: null }, metadata: { gym_id: gymId, household_id: 'household_fixture' } });
  expect([...transport.objects.keys()].filter(id => id.startsWith('txi_'))).toEqual(['txi_other']);
  expect(transport.requests.filter((request) => request.method === 'DELETE').map(request => request.path))
    .toEqual(['/v1/customers/cus_erased/tax_ids/txi_1', '/v1/customers/cus_erased/tax_ids/txi_2']);
  expect(transport.requests.filter((request) => request.method === 'POST')).toEqual([{ method: 'POST', path: '/v1/customers/cus_erased',
    params: { name: 'Erased member', email: '', phone: '', address: '', shipping: '', description: '',
      individual_name: '', business_name: '', invoice_settings: { custom_fields: '' } } }]);
  // A finished redaction is not written again.
  await payments.redactCustomer('cus_erased');
  expect(transport.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
  // Address and shipping objects whose fields are all null hold nothing, so an erased customer with them is not written again.
  transport.objects.set('cus_nulls', { id: 'cus_nulls', object: 'customer', name: 'Erased member', email: null, phone: null, description: null,
    address: { line1: null, city: null, country: null }, shipping: { name: null, phone: null, address: { line1: null } }, metadata: { gym_id: gymId } });
  await payments.redactCustomer('cus_nulls');
  expect(transport.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
  // One non-null value anywhere in a nested object still counts as personal data.
  transport.objects.set('cus_deep', { id: 'cus_deep', object: 'customer', name: 'Erased member', email: null,
    shipping: { name: null, address: { line1: null, city: 'Austin' } }, metadata: { gym_id: gymId } });
  await payments.redactCustomer('cus_deep');
  expect(transport.objects.get('cus_deep')).toMatchObject({ shipping: null });
  expect(transport.requests.filter((request) => request.method === 'POST')).toHaveLength(2);
  // A customer whose name and email were cleared by an earlier release still gets its other details cleared.
  transport.objects.set('cus_partial', { id: 'cus_partial', object: 'customer', name: 'Erased member', email: null, phone: '+15555550101',
    metadata: { gym_id: gymId } });
  await payments.redactCustomer('cus_partial');
  expect(transport.objects.get('cus_partial')).toMatchObject({ name: 'Erased member', phone: null, metadata: { gym_id: gymId } });
  expect(transport.requests.filter((request) => request.method === 'POST')).toHaveLength(3);
  transport.objects.set('cus_foreign', { id: 'cus_foreign', object: 'customer', name: 'Other', email: 'other@example.invalid', metadata: { gym_id: 'other' } });
  transport.objects.set('cus_untagged', { id: 'cus_untagged', object: 'customer', name: 'Dashboard', email: 'dash@example.invalid', metadata: {} });
  await expect(payments.redactCustomer('cus_foreign')).rejects.toThrow('another gym');
  // An imported customer ID is untagged until the charge runner adopts it; erasure still redacts it, without tagging it.
  await payments.redactCustomer('cus_untagged');
  expect(transport.objects.get('cus_untagged')).toMatchObject({ name: 'Erased member', email: null, metadata: {} });
  transport.objects.set('cus_deleted', { id: 'cus_deleted', object: 'customer', deleted: true });
  await expect(payments.redactCustomer('cus_deleted')).resolves.toBeUndefined();
  await expect(payments.redactCustomer('cus_missing')).resolves.toBeUndefined();
  await expect(payments.redactCustomer('../cus_fixture')).rejects.toThrow('Invalid processor ID');
  expect(transport.requests.filter((request) => request.method === 'POST')).toHaveLength(4);
  expect(transport.objects.get('cus_foreign')).toMatchObject({ name: 'Other', email: 'other@example.invalid' });
});
it('clears what an already erased customer still holds: a tax ID, invoice custom fields, an individual name', async () => {
  const { payments, transport } = fixture();
  // A customer erased by an earlier release still holds a tax ID; only that is removed, and nothing else is written.
  transport.objects.set('cus_tax', { id: 'cus_tax', object: 'customer', name: 'Erased member', email: null, metadata: { gym_id: gymId } });
  transport.objects.set('txi_late', { id: 'txi_late', object: 'tax_id', customer: 'cus_tax', type: 'us_ein', value: '12-3456789' });
  await payments.redactCustomer('cus_tax');
  expect(transport.objects.has('txi_late')).toBe(false);
  expect(transport.requests.filter((request) => request.method === 'POST')).toEqual([]);
  transport.objects.set('cus_fields', { id: 'cus_fields', object: 'customer', name: 'Erased member', email: null, individual_name: 'Pat Payer',
    invoice_settings: { custom_fields: [{ name: 'Member', value: 'Pat' }] }, metadata: { gym_id: gymId } });
  await payments.redactCustomer('cus_fields');
  expect(transport.objects.get('cus_fields')).toMatchObject({ name: 'Erased member', individual_name: null, invoice_settings: { custom_fields: null } });
  // Only the fields the customer holds are sent, so an API version without the business name is never sent it.
  expect(transport.requests.filter((request) => request.method === 'POST')).toEqual([{ method: 'POST', path: '/v1/customers/cus_fields',
    params: { name: 'Erased member', email: '', phone: '', address: '', shipping: '', description: '', individual_name: '', invoice_settings: { custom_fields: '' } } }]);
  // Null custom fields and names count as cleared: a second pass writes nothing.
  await payments.redactCustomer('cus_fields');
  expect(transport.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
  // A tax ID that vanished meanwhile is not an error; any other failed deletion is raised, so the queued job retries.
  transport.objects.set('txi_gone', { id: 'txi_gone', object: 'tax_id', customer: 'cus_tax', type: 'us_ein', value: '1' });
  const request = transport.request.bind(transport);
  vi.spyOn(transport, 'request').mockImplementation(async input => {
    if (input.method !== 'DELETE') return request(input);
    const gone = input.path.endsWith('txi_gone');
    throw Object.assign(new Error(gone ? 'No such tax ID' : 'Stripe outage'), gone ? { code: 'resource_missing', statusCode: 404 } : { statusCode: 500 });
  });
  await expect(payments.redactCustomer('cus_tax')).resolves.toBeUndefined();
  transport.objects.set('txi_down', { id: 'txi_down', object: 'tax_id', customer: 'cus_tax', type: 'us_ein', value: '2' });
  await expect(payments.redactCustomer('cus_tax')).rejects.toThrow('Stripe outage');
});
it('clears the customer’s own fields before reporting a key that can’t manage tax IDs', async () => {
  const { payments, transport } = fixture();
  transport.objects.set('cus_perm', { id: 'cus_perm', object: 'customer', name: 'Pat Payer', email: 'pat@example.invalid', metadata: { gym_id: gymId } });
  const request = transport.request.bind(transport);
  vi.spyOn(transport, 'request').mockImplementation(async input => {
    if (input.path.endsWith('/tax_ids')) throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
    return request(input);
  });
  await expect(payments.redactCustomer('cus_perm')).rejects.toThrow('Check the Stripe permission for Customers (tax IDs)');
  expect(transport.objects.get('cus_perm')).toMatchObject({ name: 'Erased member', email: null });
});
it('clears a card’s billing details before detaching it only when asked, and never for another gym’s card', async () => {
  const { payments, transport } = fixture();
  const billing = { name: 'Pat Payer', email: 'pat@example.invalid', phone: '+15555550100', address: { line1: '1 Mat Road', city: 'Austin', country: 'US' } };
  const card = (id: string, customer = 'cus_fixture') => transport.objects.set(id, { id, object: 'payment_method', customer, billing_details: structuredClone(billing), card: { last4: '4242' }, metadata: {} });
  const posts = (id: string) => transport.requests.filter(input => input.method === 'POST' && input.path.startsWith('/v1/payment_methods/' + id)).map(input => input.path);
  card('pm_staff'); card('pm_erased');
  // A staff removal leaves the billing details as they are.
  await payments.detachPaymentMethod('pm_staff');
  expect(transport.objects.get('pm_staff')).toMatchObject({ customer: null, billing_details: billing });
  // An erasure clears them while the card is attached, then detaches it.
  await payments.detachPaymentMethod('pm_erased', { redactBillingDetails: true });
  expect(transport.objects.get('pm_erased')).toMatchObject({ customer: null, billing_details: { name: null, email: null, phone: null, address: null } });
  expect(posts('pm_erased')).toEqual(['/v1/payment_methods/pm_erased', '/v1/payment_methods/pm_erased/detach']);
  expect(transport.requests.find(input => input.method === 'POST' && input.path === '/v1/payment_methods/pm_erased')!.params)
    .toEqual({ billing_details: { name: '', email: '', phone: '', address: '' } });
  // A card holding nothing is only detached. One already detached cannot be updated, so it is left alone and nothing is written.
  transport.objects.set('pm_empty', { id: 'pm_empty', object: 'payment_method', customer: 'cus_fixture', card: { last4: '4242' }, metadata: {},
    billing_details: { name: null, email: null, phone: null, address: { line1: null, city: null } } });
  await payments.detachPaymentMethod('pm_empty', { redactBillingDetails: true });
  expect(posts('pm_empty')).toEqual(['/v1/payment_methods/pm_empty/detach']);
  await payments.detachPaymentMethod('pm_staff', { redactBillingDetails: true });
  expect(posts('pm_staff')).toEqual(['/v1/payment_methods/pm_staff/detach']);
  expect(transport.objects.get('pm_staff')).toMatchObject({ billing_details: billing });
  // A failed clearing stops the detach, so the retry still finds the card attached.
  card('pm_retry');
  const request = transport.request.bind(transport);
  const failing = vi.spyOn(transport, 'request').mockImplementation(async input => {
    if (input.method === 'POST' && input.path === '/v1/payment_methods/pm_retry') throw Object.assign(new Error('Stripe outage'), { statusCode: 500 });
    return request(input);
  });
  await expect(payments.detachPaymentMethod('pm_retry', { redactBillingDetails: true })).rejects.toThrow('Stripe outage');
  expect(transport.objects.get('pm_retry')).toMatchObject({ customer: 'cus_fixture', billing_details: billing });
  failing.mockRestore();
  // A key without the Payment Methods permission is named, as for the detach, and the card stays attached.
  const refused = vi.spyOn(transport, 'request').mockImplementation(async input => {
    if (input.method === 'POST' && input.path === '/v1/payment_methods/pm_retry') throw Object.assign(new Error('Forbidden'), { statusCode: 403 });
    return request(input);
  });
  await expect(payments.detachPaymentMethod('pm_retry', { redactBillingDetails: true })).rejects.toThrow('Check the Stripe permission for Payment Methods');
  expect(transport.objects.get('pm_retry')).toMatchObject({ customer: 'cus_fixture', billing_details: billing });
  refused.mockRestore();
  await payments.detachPaymentMethod('pm_retry', { redactBillingDetails: true });
  expect(transport.objects.get('pm_retry')).toMatchObject({ customer: null, billing_details: { name: null } });
  // Another gym's card is refused before anything is cleared.
  card('pm_foreign_billing', 'cus_foreign');
  await expect(payments.detachPaymentMethod('pm_foreign_billing', { redactBillingDetails: true })).rejects.toThrow('another gym');
  expect(transport.objects.get('pm_foreign_billing')).toMatchObject({ customer: 'cus_foreign', billing_details: billing });
});
it('clears a fake card’s billing details only on an erasure detach, and a deleted fake customer raises CustomerDeleted', async () => {
  const payments = new FakePayments(gymId);
  payments.seedCustomer({ id: 'cus_cards', email: 'cards@example.invalid' });
  payments.seedCustomer({ id: 'cus_gone', email: 'gone@example.invalid', deleted: true, taxIds: ['DE1'] });
  // As Stripe's customer list, an email lookup leaves out deleted customers.
  expect(await payments.findCustomerByEmail('gone@example.invalid')).toEqual([]);
  for (const id of ['pm_staff', 'pm_erased']) {
    payments.recordPaymentMethod({ id, customerId: 'cus_cards', brand: 'visa', last4: '4242', expiresMonth: 12, expiresYear: 2030 });
    payments.setBillingDetails(id, { name: 'Pat Payer', email: 'pat@example.invalid' });
  }
  await payments.detachPaymentMethod('pm_staff');
  await payments.detachPaymentMethod('pm_erased', { redactBillingDetails: true });
  expect(payments.billingDetails('pm_staff')).toEqual({ name: 'Pat Payer', email: 'pat@example.invalid' });
  expect(payments.billingDetails('pm_erased')).toBeUndefined();
  await expect(payments.adoptCustomer('cus_gone')).rejects.toBeInstanceOf(CustomerDeleted);
  await expect(payments.redactCustomer('cus_gone')).resolves.toBeUndefined();
  expect(payments.customer('cus_gone')).toMatchObject({ taxIds: ['DE1'] });
});
it('redacts a fake customer like the provider and refuses another gym', async () => {
  const payments = new FakePayments(gymId);
  payments.seedCustomer({ id: 'cus_seeded', email: 'seeded@example.invalid', phone: '+15555550100', description: 'Seeded',
    address: { line1: '1 Mat Road' }, shipping: { name: 'Seeded', address: { line1: '2 Gi Lane' } },
    individualName: 'Pat Payer', businessName: 'Payer Gi Supply', customFields: [{ name: 'Member', value: 'Pat' }], taxIds: ['DE123456789'] });
  payments.seedCustomer({ id: 'cus_other', email: 'other@example.invalid', gymId: 'other-gym', phone: '+15555550102', taxIds: ['DE999'] });
  await payments.redactCustomer('cus_seeded');
  expect(payments.customer('cus_seeded')).toEqual({ name: 'Erased member', email: null, phone: null, address: null, shipping: null, description: null,
    individualName: null, businessName: null, customFields: null, taxIds: [] });
  await payments.redactCustomer('cus_seeded');
  await expect(payments.redactCustomer('cus_other')).rejects.toThrow('another gym');
  expect(payments.customer('cus_other')).toEqual({ name: null, email: 'other@example.invalid', phone: '+15555550102', address: null, shipping: null, description: null,
    individualName: null, businessName: null, customFields: null, taxIds: ['DE999'] });
  await expect(payments.redactCustomer('cus_missing')).resolves.toBeUndefined();
  await runInTransaction(async () => { await expect(payments.redactCustomer('cus_seeded')).rejects.toThrow('transaction'); });
});
it('blocks all provider operations inside a database transaction before any request', async () => {
  const { payments, transport } = fixture();
  await runInTransaction(async () => {
    const calls = [() => payments.createCustomer({ email: 'payer@example.invalid', name: 'Household', householdId: 'household_fixture', idempotencyKey: 'customer' }),
      () => payments.createCharge(charge), () => payments.confirmCharge('pi_fixture', { idempotencyKey: 'confirm' }),
      () => payments.cancelCharge('pi_fixture'), () => payments.findCharge({ kind: 'charge', id: 'pi_fixture' }),
      () => payments.readPaymentObject({ kind: 'setup', id: 'seti_fixture' }), () => payments.listChangesSince(new Date()),
      () => payments.listEventsSince(new Date()), () => payments.listRefunds('pi_fixture'),
      () => payments.refund({ chargeId: 'pi_fixture', amount: 1, idempotencyKey: 'refund' }), () => payments.createCheckout(checkout),
      () => payments.expireCheckout('cs_fixture'), () => payments.findCustomerByEmail('payer@example.invalid'),
      () => payments.adoptCustomer('cus_fixture'), () => payments.detachPaymentMethod('pm_4242'), () => payments.redactCustomer('cus_fixture'),
      () => payments.parseWebhook(new Uint8Array(), '')];
    for (const call of calls) await expect(call()).rejects.toThrow('transaction');
  });
  expect(transport.requests).toEqual([]);
  expect(() => stripeTransport('sk_live_SYNTHETIC', { testOnly: true })).toThrow('test-mode');
});

// Explicit opt-in only. Regular/offline runs never inspect credentials or make network calls.
if (process.env.STRIPE_CONTRACT_MODE === 'test-api') {
  const apiKey = process.env.STRIPE_TEST_RESTRICTED_KEY;
  if (!apiKey || !/^rk_test_[A-Za-z0-9]+$/.test(apiKey)) throw new Error('Provide STRIPE_TEST_RESTRICTED_KEY (rk_test_ only)');
  const fixturesPath = process.env.STRIPE_CONTRACT_FIXTURES;
  if (!fixturesPath) throw new Error('Provide STRIPE_CONTRACT_FIXTURES; see infra/payments/README.md');
  const fixtures = JSON.parse(await readFile(fixturesPath, 'utf8')) as { gymId: string; customerId: string; methods: Record<Card, string>; detach: { owned: string; foreign: string } };
  if (!fixtures.detach?.owned || !fixtures.detach.foreign) throw new Error('Provide dedicated owned and foreign detach fixtures');
  const recordings: FixtureRecorder[] = [];
  fullPaymentsContract('Stripe test API', async (card = '4242') => {
    const run = randomUUID(), recorder = new FixtureRecorder(fixtures.gymId); recordings.push(recorder);
    const payments = new StripePayments(fixtures.gymId, { transport: recordingTransport(stripeTransport(apiKey, { testOnly: true }), recorder), webhookSecret: 'unused' });
    return { payments, charge: { ...charge, customerId: fixtures.customerId, paymentMethodId: fixtures.methods[card], invoiceId: run, idempotencyKey: run + ':1:create' },
      checkout: { ...checkout, customerId: fixtures.customerId, idempotencyKey: run + ':checkout' }, detach: fixtures.detach };
  });
  // ¥2,500 is sent as 2500 (zero-decimal), €25.00 as 2500 (two-decimal); Stripe reads both back unchanged.
  it.each([['jpy', 2500], ['eur', 2500]] as const)('charges and refunds in %s minor units against the test API', async (currency, amount) => {
    const run = randomUUID(), recorder = new FixtureRecorder(fixtures.gymId); recordings.push(recorder);
    const payments = new StripePayments(fixtures.gymId, { transport: recordingTransport(stripeTransport(apiKey, { testOnly: true }), recorder), webhookSecret: 'unused' });
    const intent = await payments.createCharge({ ...charge, amount, currency, customerId: fixtures.customerId, paymentMethodId: fixtures.methods['4242'],
      invoiceId: run, idempotencyKey: run + ':1:create' });
    const outcome = await payments.confirmCharge(intent.id, { idempotencyKey: run + ':1:confirm' });
    console.log('Test-mode ' + currency + ' charge: ' + intent.id + ' ' + JSON.stringify(outcome));
    expect(outcome).toMatchObject({ status: 'succeeded', amount, currency });
    expect(await payments.findCharge({ kind: 'charge', id: intent.id })).toMatchObject({ status: 'succeeded', amount, currency });
    expect(await payments.refund({ chargeId: intent.id, amount: 1000, idempotencyKey: run + ':refund' })).toMatchObject({ amount: 1000, currency });
  });
  it('checks the full restricted-key profile against the test API', () => stripeProvisioner(stripeTransport(apiKey, { testOnly: true })).validate());
  it('registers a tagged test endpoint at the pinned API version', async () => {
    const recorder = new FixtureRecorder(fixtures.gymId); recordings.push(recorder);
    const provisioner = stripeProvisioner(recordingTransport(stripeTransport(apiKey, { testOnly: true }), recorder));
    const endpoint = await provisioner.register(fixtures.gymId, 'https://stripe-contract.invalid', new Date().getTime());
    expect(endpoint.endpointId).toMatch(/^we_/);
    expect(endpoint.webhookSecret).toMatch(/^whsec_/);
    console.log('Created test webhook endpoint: ' + endpoint.endpointId);
  });
  // Reuse, update, cleanup and removal run against a throwaway origin; every endpoint they create is deleted afterward.
  webhookEndpointContract('Stripe test API', () => {
    const recorder = new FixtureRecorder(fixtures.gymId); recordings.push(recorder);
    return { transport: recordingTransport(stripeTransport(apiKey, { testOnly: true }), recorder), gymId: fixtures.gymId,
      origin: 'https://r17-' + randomUUID() + '.invalid', base: Date.now() };
  });
  afterAll(async () => {
    if (process.env.STRIPE_RECORDING_OUTPUT) await writeFile(process.env.STRIPE_RECORDING_OUTPUT,
      JSON.stringify(recordings.map((recorder) => recorder.tape), null, 2), { mode: 0o600 });
  });
}
