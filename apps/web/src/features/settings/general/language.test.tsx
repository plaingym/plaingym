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
  websiteEnabled: false, existingSiteUrl: null, bookingWindowDays: 14, cancellationCutoffMinutes: 60, openMatCountsAsClass: false,
  billingEnabled: false, bankDebitsEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false, smsDailyCap: 1000, retryDays: [3, 7], dropInChargeTypeId: null,
  language: 'en', region: null, languageSwitcher: true, revision: 3, createdAt: '2026-10-26T12:00:00Z', updatedAt: '2026-10-26T12:00:00Z' };
const reply = (status: number, data?: unknown) => ({ response: { ok: status < 300, status }, data });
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
    expect(form.getByText(/machine translated/)).toBeDefined();
    expect(form.getByRole('link', { name: 'read the translation guide' }).getAttribute('href')).toBe(translationGuideUrl);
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
    client.PATCH.mockResolvedValue(reply(409));
    await pick(form, 'BR', 'Brazil (Brasil)');
    await userEvent.click(form.getByRole('button', { name: 'Save changes' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/currency can't change once billing records exist/);
    expect(reloadPage).not.toHaveBeenCalled();
    expect(form.getByLabelText('Billing currency')).toHaveProperty('value', 'BRL');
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
