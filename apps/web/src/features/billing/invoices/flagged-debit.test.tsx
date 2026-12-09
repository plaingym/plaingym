// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { FlaggedDebit, Invoice, InvoiceDetail, ShellBootstrap } from '@plaingym/shared/contracts';
import { formatMinorUnits } from '@plaingym/shared/money';
import { ShellServicesContext } from '../../../app/context.js';
import { createShellServices } from '../../../app/services.js';
import { loadLanguage } from '../../../lib/i18n.js';
import { createInvoiceClient } from './api.js';
import { InvoiceDetails, type InvoiceAccess } from './detail.js';

afterEach(cleanup);
/** The flagged debit actions' buttons, named for their result. */
const submitAction = /^(Stop waiting|Record debit)$/;
const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const createdAt = '2026-10-25T12:00:00Z', gymId = id(1), home = id(2);
const invoice: Invoice = { id: id(3), createdAt, householdId: home, kind: 'one_off', status: 'processing', number: 42,
  dueOn: '2026-10-25', periodStartsOn: null, periodEndsOn: null, amountCents: 2500, currency: 'USD', paidAt: null, needsReview: false,
  disputeId: null, disputeStatus: null };
const flagged: InvoiceDetail = { invoice, payments: [], refunds: [], lineItems: [], debitFlagged: true, debitMismatch: true };
const debit: FlaggedDebit = { paymentIntentId: 'pi_3Q0settledDebit', amountCents: 2500, currency: 'USD', stripeCustomerId: 'cus_payer',
  householdCustomerId: 'cus_household', settledAt: '2026-10-24T18:30:00.000Z' };
const owner: InvoiceAccess = { record: true, refund: true, links: true, settleDebit: true };
const path = `/api/billing/invoices/${invoice.id}/record-flagged-debit`;
const refusal = (reason: string, status = 409) => Response.json({ error: { code: status === 503 ? 'unavailable' : 'conflict',
  message: 'Refused', details: { reason: [reason] } } }, { status });
const bootstrap: ShellBootstrap = { gym: { id: gymId, name: 'Gym', timezone: 'UTC', currency: 'USD', enabledModules: [] },
  session: { userId: id(10), displayName: 'Owner', roles: ['owner'], member: false }, login: { password: true, magicLink: false } };

/** `answer` replies to each record-flagged-debit request; by default a check shows `debit` and a record pays the invoice. */
function start(access: InvoiceAccess, answer?: (body: unknown) => Response | undefined, shown: InvoiceDetail = flagged) {
  const bodies: unknown[] = [];
  let current = shown;
  const client = createInvoiceClient(async (input, init) => {
    const url = new URL(String(input), 'http://gym.test');
    if (url.pathname === '/api/billing/invoices/' + invoice.id) return Response.json({ data: current });
    if (url.pathname === path && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { confirm?: unknown };
      bodies.push(body);
      const response = answer?.(body) ?? Response.json({ data: { debit,
        invoice: body.confirm ? { ...invoice, status: 'paid', paidAt: debit.settledAt } : null } });
      if (response.ok && body.confirm) current = { ...shown, invoice: { ...invoice, status: 'paid', paidAt: debit.settledAt },
        debitFlagged: false, debitMismatch: false };
      return response;
    }
    if (url.pathname.endsWith('/payment-methods')) return Response.json({ data: [], pagination: { limit: 25, offset: 0, total: 0 } });
    if (url.pathname === '/api/households/' + home) return Response.json({ data: { id: home, name: 'Rivera household', email: null, phone: null,
      sms: { phoneValid: false, phoneE164: null, notices: null }, address: {}, pinSet: false, revision: 1, createdAt } });
    return Response.json({}, { status: 503 });
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={client} access={access}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
  return bodies;
}
const button = 'Record this settled bank debit';

const stopWaiting = 'Stop waiting for this bank debit';

it('offers the record only to an owner, on a processing invoice whose debit was flagged for its customer', async () => {
  start({ record: true, refund: true, links: true });
  await screen.findByRole('button', { name: stopWaiting });
  expect(screen.queryByRole('button', { name: button })).toBeNull();
  cleanup();
  start(owner, undefined, { ...flagged, debitFlagged: false, debitMismatch: false });
  await screen.findByRole('heading', { name: 'Invoice items' });
  expect(screen.queryByRole('button', { name: button })).toBeNull();
  cleanup();
  start(owner);
  expect(await screen.findByRole('button', { name: button })).toBeDefined();
  expect(screen.getByRole('button', { name: stopWaiting })).toBeDefined();
});

// The detail names no reason: a `pending` and an `attempt_resolved` finding both arrive as flagged without a mismatch.
it.each([
  ['a pending or attempt_resolved finding', { ...flagged, debitMismatch: false }],
  ['a detail without the field', (({ debitMismatch: _mismatch, ...rest }) => rest)(flagged)],
] as const)('offers an owner only to stop waiting for a debit not flagged for its customer: %s', async (_name, shown) => {
  start(owner, undefined, shown);
  expect(await screen.findByRole('button', { name: stopWaiting })).toBeDefined();
  expect(screen.queryByRole('button', { name: button })).toBeNull();
});

it("shows Stripe's payment as read now, then records exactly that payment and customer", async () => {
  const bodies = start(owner);
  fireEvent.click(await screen.findByRole('button', { name: button }));
  await screen.findByText(/Stripe reports this bank debit as settled, but it was paid by a Stripe customer other than this household's/);
  const form = screen.getByRole('button', { name: submitAction }).closest('form')!;
  await within(form).findByText('pi_3Q0settledDebit');
  expect(within(form).getByText('cus_payer')).toBeDefined();
  expect(within(form).getByText('cus_household')).toBeDefined();
  expect(within(form).getByText(formatMinorUnits(2500, 'USD', 'en'))).toBeDefined();
  expect(within(form).getByText('Settled').nextElementSibling?.textContent).toMatch(/2026/);
  expect(bodies).toEqual([{}]);
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await screen.findByText('The bank debit is recorded and the invoice is paid.');
  expect(bodies).toEqual([{}, { confirm: { paymentIntentId: 'pi_3Q0settledDebit', stripeCustomerId: 'cus_payer' } }]);
  await waitFor(() => expect(screen.queryByRole('button', { name: button })).toBeNull());
});

it('offers no confirm until the check answers, and shows why the check was refused', async () => {
  const bodies = start(owner, () => refusal('debit_open'));
  fireEvent.click(await screen.findByRole('button', { name: button }));
  const failed = await screen.findByRole('alert');
  expect(failed.textContent).toContain("Stripe's payment couldn't be shown");
  expect(failed.textContent).toContain('Stripe still shows this debit as open, so there is no settled payment to record yet.');
  expect(failed.textContent).not.toContain('Cancel the payment');
  expect((screen.getByRole('button', { name: submitAction }) as HTMLButtonElement).disabled).toBe(true);
  expect(bodies).toEqual([{}]);
});

it("shows a record's refusal in the form and reads Stripe again when the debit changed", async () => {
  const bodies = start(owner, body => (body as { confirm?: unknown }).confirm ? refusal('debit_changed') : Response.json({ data: { debit, invoice: null } }));
  fireEvent.click(await screen.findByRole('button', { name: button }));
  await screen.findByText('pi_3Q0settledDebit');
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  expect((await screen.findByRole('alert')).textContent).toContain('Stripe now reports a different debit or customer than the one shown.');
  await waitFor(() => expect(bodies).toHaveLength(3));
  expect(bodies[2]).toEqual({});
  cleanup();
  start(owner, body => (body as { confirm?: unknown }).confirm ? refusal('payments_unavailable', 503) : Response.json({ data: { debit, invoice: null } }));
  fireEvent.click(await screen.findByRole('button', { name: button }));
  await screen.findByText('pi_3Q0settledDebit');
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  expect((await screen.findByRole('alert')).textContent).toContain("Stripe couldn't be reached, so nothing was recorded. Try again shortly.");
});

it('drops the shown payment and the confirm when the read after a changed debit is refused', async () => {
  let checks = 0;
  const bodies = start(owner, body => (body as { confirm?: unknown }).confirm ? refusal('debit_changed')
    : ++checks > 1 ? refusal('debit_not_flagged') : Response.json({ data: { debit, invoice: null } }));
  fireEvent.click(await screen.findByRole('button', { name: button }));
  await screen.findByText('pi_3Q0settledDebit');
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await screen.findByText("Stripe's payment couldn't be shown");
  expect(screen.queryByText('pi_3Q0settledDebit')).toBeNull();
  expect(screen.queryByText('cus_payer')).toBeNull();
  expect((screen.getByRole('button', { name: submitAction }) as HTMLButtonElement).disabled).toBe(true);
  expect(bodies).toEqual([{}, { confirm: { paymentIntentId: 'pi_3Q0settledDebit', stripeCustomerId: 'cus_payer' } }, {}]);
});

it('lays the payment out for a 360 px phone: one column, long Stripe IDs wrap, full-width confirm', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  start(owner);
  fireEvent.click(await screen.findByRole('button', { name: button }));
  const id = await screen.findByText('pi_3Q0settledDebit');
  const list = id.closest('dl')!;
  // Base classes are the phone layout; the second column starts only at `sm:`.
  expect(list.className.split(' ')).toEqual(expect.arrayContaining(['grid', 'min-w-0', 'sm:grid-cols-2']));
  expect(list.className).not.toMatch(/(^| )grid-cols-/);
  for (const text of ['pi_3Q0settledDebit', 'cus_payer', 'cus_household']) expect(screen.getByText(text).className).toContain('break-all');
  expect(screen.getByRole('button', { name: submitAction }).className).toContain('w-full');
});

it('shows the dialog in Portuguese', async () => {
  await loadLanguage('pt-BR', 'BR');
  try {
    const bodies = start(owner, body => (body as { confirm?: unknown }).confirm ? refusal('debit_amount_mismatch') : undefined);
    fireEvent.click(await screen.findByRole('button', { name: 'Registrar este débito bancário concluído' }));
    await screen.findByText(/O Stripe informa este débito bancário como concluído/);
    const form = (await screen.findByText('pi_3Q0settledDebit')).closest('form')!;
    for (const label of ['Pagamento no Stripe', 'Pago pelo cliente do Stripe', 'Cliente do Stripe desta família', 'Concluído em'])
      expect(within(form).getByText(label)).toBeDefined();
    expect(within(form).getByText('Valor').nextElementSibling?.textContent).toBe(formatMinorUnits(2500, 'USD', 'pt-BR'));
    fireEvent.click(within(form).getByRole('button', { name: 'Registrar débito' }));
    expect((await screen.findByRole('alert')).textContent).toContain('O valor ou a moeda deste débito no Stripe não é o da fatura');
    expect(bodies).toHaveLength(2);
    expect(document.body.textContent).not.toContain('billing/payments:');
  } finally { await loadLanguage('en', null); }
});
