// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CustomerRedactionsHealthDetails } from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
import { ErasedCustomers } from './erased-customers.js';
vi.mock('../../lib/api.js', () => ({ api: { GET: vi.fn(), POST: vi.fn() } }));
const POST = vi.mocked(api.POST), memberId = '00000000-0000-4000-8000-000000000001', id = '00000000-0000-4000-8000-000000000002';
const customers: NonNullable<CustomerRedactionsHealthDetails['customers']> = [{ customerId: 'cus_erased', household: null },
  { customerId: 'cus_kept', household: { id, name: 'Silva family', memberId } }];
function start(details: CustomerRedactionsHealthDetails = { abandoned: 2, customers }) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } }), invalidate = vi.spyOn(client, 'invalidateQueries');
  const view = render(<QueryClientProvider client={client}><ErasedCustomers gymId="gym-a" tile={{ id: 'customer_redactions', status: 'error',
    message: 'Check', checkedAt: '2026-10-22T12:00:00Z', details }}/></QueryClientProvider>);
  return { ...view, invalidate };
}
const answer = (status: number) => POST.mockResolvedValue({ response: new Response(null, { status }), data: { data: { confirmed: true } } } as never);
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('lists each customer, linking a household that still uses one, and confirms a deleted customer only after asking', async () => {
  const { invalidate } = start();
  answer(200);
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  expect(screen.getByRole('link', { name: 'Household: Silva family' }).getAttribute('href')).toBe('/admin/members/' + memberId);
  fireEvent.click(screen.getByRole('button', { name: 'I deleted it: cus_erased' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Confirm the customer is deleted' }));
  expect(dialog.getByText(/once you have deleted cus_erased in Stripe/)).toBeDefined();
  expect(POST).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(POST).toHaveBeenCalledWith('/api/health/erased-customers/confirm', { body: { customerId: 'cus_erased' } }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['health', 'gym-a'] });
});
it('warns against deleting a customer its household still uses, and Cancel confirms nothing', () => {
  start();
  fireEvent.click(screen.getByRole('button', { name: 'I removed the details: cus_kept' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Confirm the details are removed' }));
  expect(dialog.getByText(/Don’t delete the customer/)).toBeDefined();
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(POST).not.toHaveBeenCalled();
});
it('says when the customer was settled meanwhile and refreshes, and lets another failure be tried again', async () => {
  const { invalidate } = start();
  answer(500);
  fireEvent.click(screen.getByRole('button', { name: 'I deleted it: cus_erased' }));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.click(dialog.getByRole('button', { name: 'Confirm' }));
  expect(await dialog.findByText('The customer could not be confirmed. Try again.')).toBeDefined();
  expect(invalidate).not.toHaveBeenCalled();
  answer(404);
  fireEvent.click(dialog.getByRole('button', { name: 'Confirm' }));
  expect(await dialog.findByText('This customer no longer needs checking.')).toBeDefined();
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['health', 'gym-a'] });
  expect(dialog.queryByRole('button', { name: 'Confirm' })).toBeNull();
});
it('says which customers only wait for Stripe to be connected', () => {
  start({ abandoned: 1, waiting: 1, customers: [customers[1]!, { ...customers[0]!, waiting: true }] });
  const [givenUp, waiting] = screen.getAllByRole('listitem');
  expect(within(givenUp!).queryByText('Waiting for Stripe to be connected')).toBeNull();
  expect(within(waiting!).getByText('Waiting for Stripe to be connected')).toBeDefined();
  expect(within(waiting!).getByRole('button', { name: 'I deleted it: cus_erased' })).toBeDefined();
});
it('shows nothing without customers, as from an app that predates the list', () => {
  expect(start({ abandoned: 1 }).container.textContent).toBe('');
});
