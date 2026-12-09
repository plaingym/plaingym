// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GymSettings } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../../app/context.js';
import { createShellServices } from '../../../app/services.js';
import { reloadPage } from '../../../lib/reload.js';
import { GeneralSettingsForm } from './form.js';
import { translationGuideUrl } from './language.js';

const client = vi.hoisted(() => ({ GET: vi.fn(), PATCH: vi.fn() }));
vi.mock('../../../lib/api.js', async (original) => ({ ...await original<typeof import('../../../lib/api.js')>(), api: client, createApiClient: () => client }));
vi.mock('../../../lib/reload.js', () => ({ reloadPage: vi.fn() }));
const id = (n: number) => '01900000-0000-7000-8000-' + String(n).padStart(12, '0');
/** A gym from before languages: English, no country, the switcher on. */
const upgraded: GymSettings = { id: id(1), name: 'Gym', slug: 'gym', timezone: 'America/Vancouver', currency: 'USD', address: {}, branding: {},
  websiteEnabled: false, existingSiteUrl: null, bookingWindowDays: 14, cancellationCutoffMinutes: 60,
  billingEnabled: false, bankDebitsEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false, smsDailyCap: 1000, retryDays: [3, 7], dropInChargeTypeId: null,
  language: 'en', region: null, languageSwitcher: true, revision: 3, createdAt: '2026-10-26T12:00:00Z', updatedAt: '2026-10-26T12:00:00Z' };
const reply = (status: number, data?: unknown, error?: unknown) => ({ response: { ok: status < 300, status }, data, error });
/** A 409's body, as the server answers a refused currency change or a stale revision. */
const conflictBody = (message: string, details?: Record<string, string[]>) => ({ error: { code: 'conflict', message, ...(details ? { details } : {}) }, requestId: 'test' });
// The panel matches the refusal by its marker, so a reworded message still shows the currency text.
const locked = conflictBody('Changing the currency is not allowed once billing has started', { fields: ['currency'] });
let gym: GymSettings;
async function panel(stored: GymSettings) {
  gym = stored;
  client.GET.mockImplementation(async () => reply(200, { data: gym }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(vi.fn(async () => { throw new Error('not used'); }))}><GeneralSettingsForm/></ShellServicesContext.Provider>
  </QueryClientProvider>);
  return within(await screen.findByRole('form', { name: 'Language and region' }));
}
async function pick(form: Awaited<ReturnType<typeof panel>>, query: string, option: string) {
  const search = form.getByRole('combobox', { name: 'Country' });
  await userEvent.clear(search); await userEvent.type(search, query);
  await userEvent.click(await form.findByRole('option', { name: option }));
}
const sent = () => client.PATCH.mock.calls.map((call) => { const [path, options] = call as [string, { body: unknown }]; return [path, options.body]; });
beforeEach(() => {
  client.GET.mockReset(); client.PATCH.mockReset(); vi.mocked(reloadPage).mockReset();
  client.PATCH.mockImplementation(async (_path: string, { body }: { body: { revision: number } & Partial<GymSettings> }) => {
    if (body.revision !== gym.revision) return reply(409);
    gym = { ...gym, ...body, revision: body.revision + 1 };
    return reply(200, { data: gym });
  });
});
afterEach(cleanup);

describe('Settings → General → Language and region', () => {
  it('shows an upgraded gym as English with no country and the switcher on, with the machine translation note', async () => {
    const form = await panel(upgraded);
    expect(form.getByRole('combobox', { name: 'Country' })).toHaveProperty('value', '');
    expect((form.getByLabelText('Language') as HTMLSelectElement).value).toBe('en');
    expect(form.getByLabelText('Billing currency')).toHaveProperty('value', 'USD');
    expect(form.getByRole('checkbox', { name: 'Let visitors and members choose their language' })).toHaveProperty('checked', true);
    expect(form.queryByText(/machine translated/)).toBeNull();
    await userEvent.click(form.getByRole('button', { name: 'More about Language' }));
    expect(form.getByText(/machine translated/)).toBeDefined();
    expect(form.getByRole('link', { name: 'read the translation guide' }).getAttribute('href')).toBe(translationGuideUrl);
  });
  it('is a link target of its own, brought into view and focused once the settings are read', async () => {
    window.history.replaceState(null, '', '/admin/settings#language-and-region');
    try {
      await panel(upgraded);
      const target = screen.getByRole('form', { name: 'Language and region' });
      expect(target.id).toBe('language-and-region');
      await vi.waitFor(() => expect(document.activeElement).toBe(target));
    } finally { window.history.replaceState(null, '', '/'); }
  });
  it('fills Brazil\'s language and currency, saves them with the gym revision and starts the page again in Portuguese', async () => {
    const form = await panel(upgraded);
    await pick(form, 'brazil', 'Brazil (Brasil)');
    expect((form.getByLabelText('Language') as HTMLSelectElement).value).toBe('pt-BR');
    expect(form.getByLabelText('Billing currency')).toHaveProperty('value', 'BRL');
    await userEvent.click(form.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(reloadPage).toHaveBeenCalledOnce());
    expect(sent()).toEqual([['/api/settings/language', { revision: 3, language: 'pt-BR', region: 'BR', currency: 'BRL', languageSwitcher: true }]]);
  });
  it('saves Canada with US dollars, and only the switcher without starting the page again', async () => {
    const form = await panel({ ...upgraded, region: 'CA', currency: 'CAD' });
    expect(form.getByRole('combobox', { name: 'Country' })).toHaveProperty('value', 'Canada');
    await userEvent.clear(form.getByLabelText('Billing currency')); await userEvent.type(form.getByLabelText('Billing currency'), 'usd');
    await userEvent.click(form.getByRole('checkbox', { name: 'Let visitors and members choose their language' }));
    await userEvent.click(form.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Changes saved.')).toBeDefined();
    expect(sent()).toEqual([['/api/settings/language', { revision: 3, language: 'en', region: 'CA', currency: 'USD', languageSwitcher: false }]]);
    expect(reloadPage).not.toHaveBeenCalled();
  });
  it('shows the refusal of a currency change once billing records exist, and keeps what was typed', async () => {
    const form = await panel({ ...upgraded, region: 'US' });
    // The server refuses the currency at the gym's current revision, so the reload finds the gym unchanged.
    client.PATCH.mockResolvedValue(reply(409, undefined, locked));
    await pick(form, 'BR', 'Brazil (Brasil)');
    await userEvent.click(form.getByRole('button', { name: 'Save changes' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/currency can't change once billing records exist/);
    expect(reloadPage).not.toHaveBeenCalled();
    expect(form.getByLabelText('Billing currency')).toHaveProperty('value', 'BRL');
  });
  it('saves only the currency of a gym with no country, sending none', async () => {
    const form = await panel(upgraded);
    await userEvent.clear(form.getByLabelText('Billing currency')); await userEvent.type(form.getByLabelText('Billing currency'), 'cad');
    await userEvent.click(form.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Changes saved.')).toBeDefined();
    expect(sent()).toEqual([['/api/settings/language', { revision: 3, language: 'en', region: null, currency: 'CAD', languageSwitcher: true }]]);
    expect(reloadPage).not.toHaveBeenCalled();
  });
  it('holds back a country name typed without picking it, with and without a country to start from', async () => {
    for (const region of [null, 'CA']) {
      const form = await panel({ ...upgraded, region });
      const search = form.getByRole('combobox', { name: 'Country' }) as HTMLInputElement;
      await userEvent.clear(search); await userEvent.type(search, 'braz');
      await userEvent.click(form.getByRole('button', { name: 'Save changes' }));
      expect(search.validity.valid).toBe(false);
      expect(sent()).toEqual([]);
      cleanup();
    }
  });
  it('shows a stored language no pack has, and saves only once another is chosen', async () => {
    const form = await panel({ ...upgraded, region: 'US', language: 'xx-YY' });
    const select = form.getByLabelText('Language') as HTMLSelectElement;
    expect([select.value, select.selectedOptions[0]!.text]).toEqual(['xx-YY', 'xx-YY']);
    await userEvent.click(form.getByRole('button', { name: 'Save changes' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The app no longer has the language xx-YY. Choose another to save these settings.');
    expect(sent()).toEqual([]);
    expect(select.value).toBe('xx-YY');
    await userEvent.selectOptions(select, 'en');
    await userEvent.click(form.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(reloadPage).toHaveBeenCalledOnce());
    expect(sent()).toEqual([['/api/settings/language', { revision: 3, language: 'en', region: 'US', currency: 'USD', languageSwitcher: true }]]);
  });
  it('doesn\'t blame the currency for a stale save whose reload failed', async () => {
    const form = await panel({ ...upgraded, region: 'US' });
    client.GET.mockResolvedValue(reply(500));
    client.PATCH.mockResolvedValue(reply(409, undefined, conflictBody('The record changed since it was read')));
    await userEvent.clear(form.getByLabelText('Billing currency')); await userEvent.type(form.getByLabelText('Billing currency'), 'cad');
    await userEvent.click(form.getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(screen.getAllByRole('alert').map((alert) => alert.textContent).join(' ')).toMatch(/Something changed elsewhere/));
    expect(document.body.textContent).not.toMatch(/currency can't change/);
  });
  it('says the settings changed elsewhere when the revision is stale', async () => {
    const form = await panel({ ...upgraded, region: 'US' });
    gym = { ...gym, name: 'Renamed elsewhere', revision: 4 };
    await userEvent.click(form.getByRole('checkbox', { name: 'Let visitors and members choose their language' }));
    await userEvent.click(form.getByRole('button', { name: 'Save changes' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/changed elsewhere/i);
    expect(reloadPage).not.toHaveBeenCalled();
  });
});
