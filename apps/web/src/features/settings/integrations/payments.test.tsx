// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { focusManager, QueryClient } from '@tanstack/react-query';
import { gymSettingsKey } from '../gym-settings.js';
import userEvent from '@testing-library/user-event';
import type { Integrations } from '@plaingym/shared/contracts';
import { health, integrations, refusal, renderSection, reply, serve, settings } from './fixtures.test-helper.js';
import { holdTimeouts, stalledRequests } from '../save-timeout.test-helper.js';
import { GoLiveSettings } from '../go-live.js';
const client = vi.hoisted(() => ({ GET: vi.fn(), PUT: vi.fn(), POST: vi.fn(), DELETE: vi.fn() }));
vi.mock('../../../lib/api.js', () => ({ api: client, createApiClient: () => client }));

const connected: Integrations = { ...integrations, revision: 4, payments: { configured: true, mode: 'test', webhookRegistered: true, accountLocked: true,
  testData: { customers: 1200, cards: 2400, checkouts: 3600, payments: 4800, importedCustomers: 6800, importedCards: 7200, disputes: 5600 }, importedCustomersOnly: false } };
const live: Integrations = { ...connected, revision: 5, payments: { ...connected.payments, mode: 'live', accountLocked: false, testData: null } };
let current: Integrations;
beforeEach(() => { for (const fn of Object.values(client)) fn.mockReset(); current = integrations; serve(client.GET, () => current, health('2026-11-02T11:00:00Z', null)); });
afterEach(cleanup);
const form = async () => screen.findByRole('form', { name: 'Payments' });
const newCache = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
/** The gym settings fail to read again under the section shown from `cache`; the returned function makes them readable. */
async function failGymRead(cache: QueryClient) {
  await vi.waitFor(() => expect(cache.getQueryState(gymSettingsKey)?.status).toBe('success'));
  const served = client.GET.getMockImplementation()!;
  client.GET.mockImplementation(async (path: string) => path === '/api/settings' ? reply(500) : served(path));
  await act(() => cache.refetchQueries({ queryKey: gymSettingsKey }));
  expect(cache.getQueryState(gymSettingsKey)?.status).toBe('error');
  return () => { client.GET.mockImplementation(served); };
}
async function submit(user: ReturnType<typeof userEvent.setup>, key: string) {
  const payments = await form();
  await user.type(within(payments).getByLabelText('Restricted Stripe key'), key);
  await user.click(within(payments).getByRole('button', { name: 'Check and save key' }));
  return payments;
}

describe('Settings → Payments', () => {
  it.each(['USD', 'CAD', 'EUR'])('shows the refusal and saves bank payments only for supported currencies (%s)', async currency => {
    const get = client.GET.getMockImplementation()!;
    client.GET.mockImplementation((path: string) => path === '/api/settings' ? Promise.resolve(reply(200, { data: { ...settings, currency } }))
      : path === '/api/settings/payments/bank-debits' ? Promise.resolve(reply(200, { data: { unavailableAt: '2026-11-09T12:00:00Z' } })) : get(path));
    client.PUT.mockResolvedValue(reply(200, { data: { ...settings, currency, bankDebitsEnabled: true, revision: settings.revision + 1 } }));
    renderSection();
    const toggle = await screen.findByRole('switch', { name: 'Accept bank payments' });
    await screen.findByText(/Stripe refused bank payments on Nov 9, 2026/);
    if (currency === 'EUR') {
      expect((toggle as HTMLInputElement).disabled).toBe(true);
      expect(screen.getByText('Bank payments are available for USD and CAD.')).toBeTruthy();
    } else {
      expect(screen.getByText(/activate the method in Stripe first/i)).toBeTruthy();
      expect(screen.getByRole('button', { name: 'More about Accept bank payments' }).closest('label')).toBeNull();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'More about Accept bank payments' }));
      expect((await screen.findByRole('dialog', { name: 'Accept bank payments' })).textContent).toContain('Stripe Dashboard');
      await user.click(toggle);
      await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(true));
      expect(client.PUT).toHaveBeenCalledWith('/api/settings/payments/bank-debits', { signal: expect.any(AbortSignal), body: { revision: settings.revision, bankDebitsEnabled: true } });
    }
  });
  it.each([true, false])('shares the checklist and clears mode notices after a rerun, with Payments configured: %s', async configured => {
    current = configured ? live : integrations;
    const get = client.GET.getMockImplementation()!;
    const modeMessage = 'Resolve pending payment attempts or refunds. The last check read Stripe test mode. Check restored payments again in live mode before turning billing on.';
    const checklist = { revision: 3, billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false,
      items: [{ id: 'reconciliation_complete', status: 'needs_attention', modeChanged: true, message: modeMessage }],
      restoreReconciliation: { restoreId: '00000000-0000-7000-8000-000000000003', snapshotAt: '2026-11-01T12:00:00Z',
        checkedAt: '2026-11-02T12:00:00Z', inspected: 0, unresolved: 0, stripeConfigured: true, stripeMode: 'test' } };
    client.GET.mockImplementation((path: string) => path === '/api/settings/go-live' ? Promise.resolve(reply(200, { data: checklist })) : get(path));
    client.POST.mockResolvedValue(reply(200, { data: { ...checklist, items: [{ id: 'reconciliation_complete', status: 'ready', message: 'All clear' }],
      restoreReconciliation: { ...checklist.restoreReconciliation, stripeMode: 'live' } } }));
    renderSection(<GoLiveSettings/>);
    await waitFor(() => expect(screen.getAllByRole('note')).toHaveLength(configured ? 2 : 1));
    expect(client.GET.mock.calls.filter(([path]) => path === '/api/settings/go-live')).toHaveLength(1);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Check restored payments again' }));
    await screen.findByText('All clear');
    expect(screen.queryByRole('note')).toBeNull();
    expect(client.GET.mock.calls.filter(([path]) => path === '/api/settings/go-live')).toHaveLength(1);
  });
  it('refreshes the Payments restore note on window focus', async () => {
    current = live;
    const get = client.GET.getMockImplementation()!;
    const modeMessage = 'Resolve pending payment attempts or refunds. The last check read Stripe test mode. Check restored payments again in live mode before turning billing on.';
    const base = { revision: 3, billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false,
      restoreReconciliation: { restoreId: '00000000-0000-7000-8000-000000000003', snapshotAt: '2026-11-01T12:00:00Z',
        checkedAt: '2026-11-02T12:00:00Z', inspected: 0, unresolved: 0, stripeConfigured: true, stripeMode: 'test' } };
    let reads = 0;
    client.GET.mockImplementation((path: string) => {
      if (path !== '/api/settings/go-live') return get(path);
      reads += 1;
      return Promise.resolve(reply(200, { data: { ...base,
        items: [{ id: 'reconciliation_complete', status: reads === 1 ? 'needs_attention' : 'ready',
          ...(reads === 1 ? { modeChanged: true } : {}), message: reads === 1 ? modeMessage : 'All clear' }],
      } }));
    });
    renderSection();
    expect(await screen.findByRole('note')).toBeDefined();
    act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
    await waitFor(() => expect(screen.queryByRole('note')).toBeNull());
    expect(client.GET.mock.calls.filter(([path]) => path === '/api/settings/go-live')).toHaveLength(2);
  });
  it('does not infer a mode warning when the server has no saved-mode audit', async () => {
    current = live;
    const get = client.GET.getMockImplementation()!;
    client.GET.mockImplementation((path: string) => path === '/api/settings/go-live' ? Promise.resolve(reply(200, { data: {
      revision: 3, billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false,
      items: [{ id: 'reconciliation_complete', status: 'needs_attention', message: 'Resolve pending payment attempts or refunds.' }],
      restoreReconciliation: { restoreId: '00000000-0000-7000-8000-000000000003', snapshotAt: '2026-11-01T12:00:00Z',
        checkedAt: '2026-11-02T12:00:00Z', inspected: 0, unresolved: 0, stripeConfigured: true, stripeMode: 'test' },
    } })) : get(path));
    renderSection(); await screen.findByText('Stripe is connected in live mode.');
    await waitFor(() => expect(client.GET).toHaveBeenCalledWith('/api/settings/go-live'));
    expect(screen.queryByRole('note')).toBeNull();
  });
  it.each(['test', 'live'] as const)('names the %s-mode restore check after a mode switch', async checkedMode => {
    current = checkedMode === 'test' ? live : connected;
    const get = client.GET.getMockImplementation()!;
    client.GET.mockImplementation((path: string) => path === '/api/settings/go-live' ? Promise.resolve(reply(200, { data: {
      revision: current.revision, billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false, items: [{ id: 'reconciliation_complete', status: 'needs_attention',
        modeChanged: true,
        message: `Resolve pending payment attempts or refunds. The last check read Stripe ${checkedMode} mode. Check restored payments again in ${current.payments.mode} mode before turning billing on.` }], restoreReconciliation: {
        restoreId: '00000000-0000-7000-8000-000000000003', snapshotAt: '2026-11-01T12:00:00Z',
        checkedAt: '2026-11-02T12:00:00Z', inspected: 0, unresolved: 0, stripeConfigured: true, stripeMode: checkedMode,
      },
    } })) : get(path));
    renderSection();
    const note = await screen.findByRole('note');
    expect(note.textContent).toContain(`last check read Stripe ${checkedMode} mode`);
    expect(note.textContent).toContain(`again in ${current.payments.mode} mode before turning billing on`);
  });
  it('marks the restore note by modeChanged rather than message text', async () => {
    current = live;
    const get = client.GET.getMockImplementation()!;
    let modeChanged: boolean | undefined = true;
    let message = 'Custom wording';
    client.GET.mockImplementation((path: string) => path === '/api/settings/go-live' ? Promise.resolve(reply(200, { data: {
      revision: current.revision, billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false,
      items: [{ id: 'reconciliation_complete', status: 'needs_attention', message, ...(modeChanged ? { modeChanged } : {}) }],
    } })) : get(path));
    renderSection();
    expect((await screen.findByRole('note')).textContent).toBe('Custom wording');
    modeChanged = undefined;
    message = 'Resolve pending payment attempts or refunds. The last check read Stripe test mode. Check restored payments again in live mode before turning billing on.';
    act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
    await waitFor(() => expect(client.GET.mock.calls.filter(([path]) => path === '/api/settings/go-live')).toHaveLength(2));
    expect(screen.queryByRole('note')).toBeNull();
  });
  it('reloads an operator-managed refusal and hides the payment form', async () => {
    renderSection();
    client.PUT.mockImplementation(async () => { current = { ...integrations, integrationsEditable: false, paymentsEditable: false };
      return refusal(403, 'integrations', 'operator_managed'); });
    await submit(userEvent.setup(), 'rk_test_candidate');
    expect((await screen.findByRole('alert')).textContent).toMatch(/Whoever runs this install manages email, SMS and payments/);
    expect(screen.queryByRole('form', { name: 'Payments' })).toBeNull();
    expect(document.body.textContent).not.toContain("Stripe couldn't check");
  });
  it('reloads a refused bank debit switch, and leaves neither the switch nor the form usable', async () => {
    renderSection();
    const toggle = await screen.findByRole('switch', { name: 'Accept bank payments' }) as HTMLInputElement;
    expect(toggle.disabled).toBe(false);
    client.PUT.mockImplementation(async () => { current = { ...integrations, integrationsEditable: false, paymentsEditable: false };
      return refusal(403, 'integrations', 'operator_managed'); });
    await userEvent.setup().click(toggle);
    expect((await screen.findByRole('alert')).textContent).toMatch(/^Whoever runs this install manages email, SMS and payments/);
    await waitFor(() => expect(toggle.disabled).toBe(true));
    expect(toggle.checked).toBe(false);
    expect(screen.queryByRole('form', { name: 'Payments' })).toBeNull();
  });
  it('explains the billing pause after connecting Stripe when the restore check ran without it', async () => {
    const get = client.GET.getMockImplementation()!;
    client.GET.mockImplementation((path: string) => path === '/api/settings/go-live' ? Promise.resolve(reply(200, { data: {
      revision: 4, billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false, items: [], restoreReconciliation: {
        restoreId: '00000000-0000-7000-8000-000000000003', snapshotAt: '2026-11-01T12:00:00Z',
        checkedAt: '2026-11-02T12:00:00Z', inspected: 0, unresolved: 0, stripeConfigured: false,
      },
    } })) : get(path));
    client.PUT.mockResolvedValue(reply(200, { data: connected }));
    const user = userEvent.setup(); renderSection();
    await submit(user, 'rk_test_abc123');
    expect((await screen.findByRole('note')).textContent).toContain('Billing is paused.');
    expect(screen.getByRole('note').textContent).toContain('Check restored payments again');
    expect(screen.getByRole('note').textContent).toContain('turn billing back on');
  });
  it('connects a key with the shared revision and shows the mode and webhook status, never the key', async () => {
    client.PUT.mockResolvedValue(reply(200, { data: connected }));
    const user = userEvent.setup(); renderSection();
    expect(await screen.findByText(/Stripe isn’t connected/)).toBeDefined();
    const payments = await submit(user, 'rk_test_abc123');
    expect(client.PUT).toHaveBeenCalledWith('/api/settings/integrations/stripe', { signal: expect.any(AbortSignal), body: { revision: 3, restrictedKey: 'rk_test_abc123' } });
    expect((await screen.findByRole('status')).textContent).toBe('The new Stripe key is saved.');
    expect(screen.getByText('Stripe is connected in test mode.')).toBeDefined();
    expect(screen.getByText(/Webhook endpoint registered/)).toBeDefined();
    expect(screen.getByText(/A new test key must be for the same Stripe account/)).toBeDefined();
    expect((within(payments).getByLabelText('Restricted Stripe key') as HTMLInputElement).value).toBe('');
    expect(document.body.textContent).not.toContain('rk_test_abc123');
  });
  it('shows the last Stripe event from the health checks', async () => {
    current = connected; renderSection();
    expect(await screen.findByText(/Last Stripe event received/)).toBeDefined();
    expect(client.GET).toHaveBeenCalledWith('/api/health', expect.objectContaining({ cache: 'no-store' }));
  });
  it('refuses a malformed key without sending it', async () => {
    const user = userEvent.setup(); renderSection();
    await submit(user, 'sk_test_secret');
    expect((await screen.findByRole('alert')).textContent).toContain('rk_test_');
    expect(client.PUT).not.toHaveBeenCalled();
  });
  it.each([['account_locked', 'rk_test_other', 'another account can’t charge or refund them'], ['missing_permission', 'rk_live_other', 'permissions'],
    ['payments_in_progress', 'rk_test_other', 'still being processed'], ['busy', 'rk_test_other', 'Another change for this gym was being saved']])(
    'explains a %s refusal', async (code, key, words) => {
      current = connected;
      client.PUT.mockResolvedValue(refusal(code === 'missing_permission' ? 400 : 409, 'restrictedKey', code));
      const user = userEvent.setup(); renderSection();
      await submit(user, key);
      expect((await screen.findByRole('alert')).textContent).toContain(words);
      expect(document.body.textContent).not.toContain('private server text');
      expect(screen.queryByRole('form', { name: 'Switch to live mode' })).toBeNull();
    });
  it('lists what a switch from test to live clears and keeps, and sends the key again only once confirmed', async () => {
    current = connected;
    client.PUT.mockResolvedValueOnce(refusal(409, 'restrictedKey', 'mode_locked'));
    const user = userEvent.setup(); renderSection();
    expect(await screen.findByText(/A live key can replace it once you confirm/)).toBeDefined();
    await submit(user, 'rk_live_abc123');
    const confirm = await screen.findByRole('form', { name: 'Switch to live mode' });
    expect(screen.queryByRole('form', { name: 'Payments' })).toBeNull();
    for (const line of ['Households’ test Stripe customers: 1,200.', 'Saved test cards: 2,400.', 'Open Stripe payment and card pages: 3,600.', 'Open test disputes: 5,600.', 'Test card payments: 4,800.'])
      expect(within(confirm).getByText(new RegExp(line.replace('.', '\\.')))).toBeDefined();
    expect(within(confirm).getByText(/marked “Stripe test mode”/)).toBeDefined();
    // Imported references are listed as kept: they may be the gym's live customers and cards.
    expect(within(confirm).getByText(/Imported Stripe customers: 6,800, and imported cards: 7,200\./)).toBeDefined();
    expect(document.body.textContent).not.toContain('rk_live_abc123');
    // Nothing is sent until the owner ticks the confirmation.
    await user.click(within(confirm).getByRole('button', { name: 'Clear test data and switch to live' }));
    expect(client.PUT).toHaveBeenCalledTimes(1);
    client.PUT.mockResolvedValueOnce(reply(200, { data: live }));
    await user.click(within(confirm).getByRole('checkbox', { name: /I understand the test data/ }));
    await user.click(within(confirm).getByRole('button', { name: 'Clear test data and switch to live' }));
    expect(client.PUT).toHaveBeenLastCalledWith('/api/settings/integrations/stripe', { signal: expect.any(AbortSignal), body: { revision: 3, restrictedKey: 'rk_live_abc123', clearTestData: true } });
    expect((await screen.findByRole('status')).textContent).toContain('Stripe is now in live mode');
    expect(screen.getByText('Stripe is connected in live mode.')).toBeDefined();
    expect(screen.queryByRole('form', { name: 'Switch to live mode' })).toBeNull();
    expect(await screen.findByRole('form', { name: 'Payments' })).toBeDefined();
  });
  it('keeps the confirmed switch open to try again when another change was being saved', async () => {
    current = connected;
    client.PUT.mockResolvedValueOnce(refusal(409, 'restrictedKey', 'mode_locked'));
    const user = userEvent.setup(); renderSection();
    await submit(user, 'rk_live_abc123');
    const confirm = await screen.findByRole('form', { name: 'Switch to live mode' });
    client.PUT.mockResolvedValueOnce(refusal(409, 'restrictedKey', 'busy'));
    await user.click(within(confirm).getByRole('checkbox', { name: /I understand the test data/ }));
    await user.click(within(confirm).getByRole('button', { name: 'Clear test data and switch to live' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Another change for this gym was being saved');
    expect(alert.textContent).not.toContain('still being processed');
    expect(document.body.textContent).not.toContain('private server text');
    expect(screen.getByRole('form', { name: 'Switch to live mode' })).toBe(confirm);
    client.PUT.mockResolvedValueOnce(reply(200, { data: live }));
    await user.click(within(confirm).getByRole('button', { name: 'Clear test data and switch to live' }));
    expect(client.PUT).toHaveBeenLastCalledWith('/api/settings/integrations/stripe', { signal: expect.any(AbortSignal), body: { revision: 3, restrictedKey: 'rk_live_abc123', clearTestData: true } });
    expect((await screen.findByRole('status')).textContent).toContain('Stripe is now in live mode');
  });
  it('says the upgrade is still finishing, for a first live key and for a confirmed switch, which stays open', async () => {
    current = connected;
    const finishing = 'The app’s last upgrade is still finishing, so the key wasn’t switched. Try again in a few minutes.';
    client.PUT.mockResolvedValueOnce(refusal(503, 'restrictedKey', 'catchup_failed'));
    const user = userEvent.setup(); renderSection();
    await submit(user, 'rk_live_abc123');
    expect((await screen.findByRole('alert')).textContent).toContain(finishing);
    expect(screen.queryByRole('form', { name: 'Switch to live mode' })).toBeNull();
    client.PUT.mockResolvedValueOnce(refusal(409, 'restrictedKey', 'mode_locked'));
    await submit(user, 'rk_live_abc123');
    const confirm = await screen.findByRole('form', { name: 'Switch to live mode' });
    client.PUT.mockResolvedValueOnce(refusal(503, 'restrictedKey', 'catchup_failed'));
    await user.click(within(confirm).getByRole('checkbox', { name: /I understand the test data/ }));
    await user.click(within(confirm).getByRole('button', { name: 'Clear test data and switch to live' }));
    expect((await screen.findByRole('alert')).textContent).toContain(finishing);
    expect(screen.getByRole('form', { name: 'Switch to live mode' })).toBe(confirm);
  });
  it('drops the waiting live key when the owner keeps test mode', async () => {
    current = connected;
    client.PUT.mockResolvedValueOnce(refusal(409, 'restrictedKey', 'mode_locked'));
    const user = userEvent.setup(); renderSection();
    await submit(user, 'rk_live_abc123');
    const confirm = await screen.findByRole('form', { name: 'Switch to live mode' });
    await user.click(within(confirm).getByRole('button', { name: 'Keep test mode' }));
    expect(await screen.findByRole('form', { name: 'Payments' })).toBeDefined();
    expect(client.PUT).toHaveBeenCalledTimes(1);
  });
  it('refuses a test key for a live gym without offering a switch', async () => {
    current = { ...live, payments: { ...live.payments, accountLocked: true } };
    client.PUT.mockResolvedValue(refusal(409, 'restrictedKey', 'mode_locked'));
    const user = userEvent.setup(); renderSection();
    await submit(user, 'rk_test_back');
    expect((await screen.findByRole('alert')).textContent).toContain('a test key can’t replace the live one');
    expect(screen.queryByRole('form', { name: 'Switch to live mode' })).toBeNull();
  });
  it('says a key from any account is accepted while only imported customer IDs exist', async () => {
    current = { ...integrations, payments: { ...integrations.payments, importedCustomersOnly: true } };
    renderSection();
    const note = await screen.findByText(/With a live key, customers the account can’t read get new ones the first time they pay or save a card/);
    expect(note.textContent).toContain('A test key can’t read live customers');
  });
  it('says Stripe couldn’t check the key when it is unreachable', async () => {
    client.PUT.mockResolvedValue(reply(503, { error: { code: 'unavailable', message: 'private server text' }, requestId: 'r' }));
    const user = userEvent.setup(); renderSection();
    await submit(user, 'rk_test_abc');
    expect((await screen.findByRole('alert')).textContent).toContain('couldn’t check the key');
  });
  it('aborts a key check that times out and says it may still have gone through', async () => {
    const user = userEvent.setup(); renderSection();
    await form();
    const stalled = stalledRequests(), timers = holdTimeouts();
    try {
      client.PUT.mockImplementation(stalled.answer);
      await submit(user, 'rk_test_abc123');
      await vi.waitFor(() => expect(stalled.signals).toHaveLength(1));
      timers.expire();
      expect(stalled.signals[0]!.aborted).toBe(true);
      expect((await screen.findByRole('alert')).textContent).toContain('may still have gone through');
    } finally { timers.restore(); }
  });
  it('offers no key check or live switch while the gym settings can\'t be read again, until a retry succeeds', async () => {
    current = connected;
    const user = userEvent.setup(), first = newCache(); renderSection(undefined, first);
    const payments = await form();
    const readable = await failGymRead(first);
    const check = within(payments).getByRole('button', { name: 'Check and save key' });
    await vi.waitFor(() => expect(check.matches(':disabled')).toBe(true));
    expect(within(payments).getByLabelText('Restricted Stripe key').matches(':disabled')).toBe(false);
    readable();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(check.matches(':disabled')).toBe(false));
    expect(client.PUT).not.toHaveBeenCalled();
    cleanup();

    const cache = newCache(); renderSection(undefined, cache);
    client.PUT.mockResolvedValueOnce(refusal(409, 'restrictedKey', 'mode_locked'));
    await submit(user, 'rk_live_abc123');
    const confirm = await screen.findByRole('form', { name: 'Switch to live mode' });
    await failGymRead(cache);
    await vi.waitFor(() => expect(within(confirm).getByRole('button', { name: 'Clear test data and switch to live' }).matches(':disabled')).toBe(true));
    expect(client.PUT).toHaveBeenCalledTimes(1);
  });
});
