// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Integrations } from '@plaingym/shared/contracts';
import { integrations, refusal, renderSection, reply, serve, settings } from './fixtures.test-helper.js';
const client = vi.hoisted(() => ({ GET: vi.fn(), PUT: vi.fn(), POST: vi.fn(), DELETE: vi.fn() }));
vi.mock('../../../lib/api.js', () => ({ api: client, createApiClient: () => client }));

const path = '/api/settings/integrations/stripe';
const live: Integrations = { ...integrations, payments: { ...integrations.payments, configured: true, mode: 'live', webhookRegistered: true, accountLocked: true } };
const gone: Integrations = { ...integrations, revision: 4, payments: { ...integrations.payments, accountLocked: true } };
let current: Integrations;
beforeEach(() => { for (const fn of Object.values(client)) fn.mockReset(); current = live; serve(client.GET, () => current); });
afterEach(cleanup);
const open = async () => {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Disconnect Stripe' }));
  return { user, dialog: await screen.findByRole('dialog', { name: 'Disconnect Stripe?' }) };
};
const body = (leavePagesOpen: boolean) => ({ signal: expect.any(AbortSignal), body: { revision: 3, leavePagesOpen } });

describe('Disconnect Stripe', () => {
  it('says what stops and what stays, and disconnects only once confirmed', async () => {
    client.DELETE.mockImplementation(async () => { current = gone; return reply(200, { data: gone }); });
    renderSection();
    const first = await open();
    for (const text of [/members can't pay or save a card/, /Charges to saved cards/, /closed first/, /payment history/, /refunds and disputes of card payments in your Stripe Dashboard/])
      expect(within(first.dialog).getByText(text)).toBeTruthy();
    await first.user.click(within(first.dialog).getByRole('button', { name: 'Cancel' }));
    expect(client.DELETE).not.toHaveBeenCalled();
    const { user, dialog } = await open();
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect Stripe' }));
    expect(await screen.findByText('Stripe is disconnected.')).toBeTruthy();
    expect(client.DELETE).toHaveBeenCalledExactlyOnceWith(path, body(false));
    expect(screen.queryByRole('button', { name: 'Disconnect Stripe' })).toBeNull();
  });

  it('offers nothing to confirm while billing is on', async () => {
    const get = client.GET.getMockImplementation()!;
    client.GET.mockImplementation((url: string) => url === '/api/settings' ? Promise.resolve(reply(200, { data: { ...settings, billingEnabled: true } })) : get(url));
    renderSection();
    await screen.findByRole('switch', { name: 'Accept bank payments' });
    const { dialog } = await open();
    expect(within(dialog).getByText(/Turn it off under Go-live first/)).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Disconnect Stripe' })).toBeNull();
  });

  it('asks again when open pages can’t be closed, and only then leaves them open', async () => {
    client.DELETE.mockResolvedValueOnce(refusal(409, 'stripe', 'pages_open')).mockResolvedValueOnce(refusal(409, 'stripe', 'pages_open'))
      .mockImplementationOnce(async () => { current = gone; return reply(200, { data: gone }); });
    renderSection();
    const first = await open();
    await first.user.click(within(first.dialog).getByRole('button', { name: 'Disconnect Stripe' }));
    const warning = await screen.findByRole('dialog', { name: 'Payment pages may still be open' });
    expect(within(warning).getByText(/check your Stripe Dashboard for new payments/)).toBeTruthy();
    await first.user.click(within(warning).getByRole('button', { name: 'Cancel' }));
    expect(client.DELETE).toHaveBeenCalledTimes(1);
    const { user, dialog } = await open();
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect Stripe' }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Payment pages may still be open' })).getByRole('button', { name: 'Disconnect anyway' }));
    expect(await screen.findByText('Stripe is disconnected.')).toBeTruthy();
    expect(client.DELETE.mock.calls).toEqual([[path, body(false)], [path, body(false)], [path, body(true)]]);
  });

  it.each([
    [{ restrictedKey: ['payments_in_progress'], payments: ['2'], refunds: ['1'], events: ['0'], pages: ['3'] },
      ['Payments in progress: 2.', 'Refunds in progress: 1.', /may still be open: 3\./, /left to your staff/, /new payments over the next day/], [/Updates from Stripe/]],
    [{ stripe: ['events_pending'], payments: ['0'], refunds: ['0'], events: ['4'], pages: ['0'] },
      ['Updates from Stripe not processed yet: 4.'], [/Payments in progress:/, /Refunds in progress:/, /may still be open/, /left to your staff/, /over the next day/]],
  ])('names what a refused key leaves in progress, and only then disconnects (%j)', async (details, shown, hidden) => {
    client.DELETE.mockResolvedValueOnce(reply(409, { error: { code: 'conflict', message: 'private server text', details }, requestId: 'r' }))
      .mockImplementationOnce(async () => { current = gone; return reply(200, { data: gone }); });
    renderSection();
    const { user, dialog } = await open();
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect Stripe' }));
    const warning = await screen.findByRole('dialog', { name: 'Payments may still be in progress' });
    for (const text of [...shown, /Connect the same Stripe account again/]) expect(within(warning).getByText(text)).toBeTruthy();
    for (const text of hidden) expect(within(warning).queryByText(text)).toBeNull();
    expect(client.DELETE).toHaveBeenCalledTimes(1);
    await user.click(within(warning).getByRole('button', { name: 'Disconnect anyway' }));
    expect(await screen.findByText('Stripe is disconnected.')).toBeTruthy();
    expect(client.DELETE.mock.calls).toEqual([[path, body(false)], [path, body(true)]]);
  });

  it.each([
    [503, 'stripe', 'catchup_failed', /an app update is still finishing/],
    [409, 'stripe', 'billing_on', /Billing is on/], [409, 'stripe', 'events_pending', /update from Stripe is still being processed/],
    [409, 'restrictedKey', 'payments_in_progress', /a payment or refund is in progress/], [409, 'restrictedKey', 'busy', /another payment or change was being saved/],
    [503, 'stripe', 'unreachable', /Stripe didn't answer/], [409, 'stripe', 'not_configured', /already disconnected/],
  ])('explains a refusal (%s %s %s)', async (status, field, code, text) => {
    client.DELETE.mockResolvedValue(refusal(status, field, code));
    renderSection();
    const { user, dialog } = await open();
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect Stripe' }));
    expect((await screen.findByText(text)).closest('[role="alert"]')).toBeTruthy();
    expect(screen.queryByText('private server text')).toBeNull();
  });

  it('names the invoices whose completed payment must be settled first', async () => {
    client.DELETE.mockResolvedValue(reply(409, { error: { code: 'conflict', message: 'private server text', details: { stripe: ['checkout_review'], invoices: ['12', '31'] } } }));
    renderSection();
    const { user, dialog } = await open();
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect Stripe' }));
    expect(await screen.findByText(/must be settled first\..*Check with Stripe: #12, #31\./)).toBeTruthy();
  });

  it('is offered for settings that can’t be read, and not without a key or where the operator manages payments', async () => {
    current = { ...integrations, payments: { ...integrations.payments, unreadable: true } };
    renderSection();
    expect(await screen.findByText(/stored Stripe key can't be read/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Disconnect Stripe' })).toBeTruthy();
    for (const value of [integrations, { ...live, paymentsEditable: false }, { ...live, sandbox: true }]) {
      cleanup(); current = value; renderSection();
      // The daily text cap shows once the settings have loaded, in a sandbox too.
      await screen.findByRole('spinbutton');
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Disconnect Stripe' })).toBeNull());
    }
  });
});
