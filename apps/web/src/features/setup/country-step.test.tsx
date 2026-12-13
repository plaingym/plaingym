// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ShellServicesContext } from '../../app/context.js';
import type { ShellServices } from '../../app/services.js';
import { loadLanguage } from '../../lib/i18n.js';
import { reloadPage } from '../../lib/reload.js';
import { readSetupChoice } from '../../lib/setup-choice.js';
import { createSetupClient } from './api.js';
import { SetupWizard } from './wizard.js';

vi.mock('../../lib/reload.js', () => ({ reloadPage: vi.fn() }));
const services: ShellServices = {
  loadBootstrap: vi.fn(async () => ({ gym: { id: 'gym', name: 'Academy', timezone: 'UTC', currency: 'USD', enabledModules: [] },
    session: { userId: 'owner', displayName: 'Test User', roles: ['owner'] as const, member: false }, login: { password: true, magicLink: false } })),
  signInWithPassword: vi.fn(async () => {}), requestMagicLink: vi.fn(async () => {}), signOut: vi.fn(async () => {}),
};
const restoreJob = '019a0af0-9c00-7000-8000-0000000000bb';
/** A faked setup server from `step`: the status, the start, the gym details and a restore that completes at once. */
function start(step = 0) {
  let currentStep = step, revision = 1;
  const fetcher = vi.fn(async (path: RequestInfo | URL, options?: RequestInit) => {
    const name = String(path), body = options?.body ? JSON.parse(String(options.body)) as Record<string, unknown> : {};
    if (name === '/api/setup' || name === '/api/setup/start') {
      if (name.endsWith('start')) currentStep = 1;
      return Response.json({ data: { currentStep, completedSteps: [], completed: false, revision, googleSkipped: false, backupsLater: false } });
    }
    if (name.endsWith('/gym')) { currentStep = 3; revision++; return Response.json({ data: { ...body, revision } }); }
    if (name === '/api/setup/restore') return Response.json({ data: { status: 'running', jobId: restoreJob, phase: 'verifying' } });
    if (name.startsWith('/api/setup/restore/')) return Response.json({ data: { status: 'restored', jobId: restoreJob, billingEnabled: false, next: 'login' } });
    return Response.json({}, { status: 500 });
  });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={query}><ShellServicesContext.Provider value={services}>
    <SetupWizard client={createSetupClient(fetcher as typeof fetch)} /></ShellServicesContext.Provider></QueryClientProvider>);
  return { fetcher };
}
const body = (fetcher: ReturnType<typeof start>['fetcher'], path: string) =>
  JSON.parse(String(fetcher.mock.calls.find(([called]) => called === path)?.[1]?.body)) as Record<string, unknown>;
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement | HTMLSelectElement;
async function pick(query: string, option: string) {
  const search = screen.getByRole('combobox', { name: 'Country' });
  await userEvent.clear(search); await userEvent.type(search, query);
  await userEvent.click(await screen.findByRole('option', { name: option }));
}
beforeEach(() => { sessionStorage.clear(); localStorage.clear(); vi.clearAllMocks(); });
afterEach(async () => { cleanup(); await loadLanguage('en', null); });

describe('the setup wizard\'s start and country screens', () => {
  it('offers start fresh or restore first, then asks the country only for a fresh start and fills Brazil', async () => {
    start();
    expect(await screen.findByRole('heading', { name: 'Start fresh or restore a backup' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Start fresh' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Restore a backup' })).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'Where is your gym?' })).toBeNull();
    // A restore never asks where the gym is.
    await userEvent.click(screen.getByRole('button', { name: 'Restore a backup' }));
    expect(screen.queryByRole('heading', { name: 'Where is your gym?' })).toBeNull();
    expect(screen.getByLabelText('Snapshot ID')).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: 'Back' }));
    await userEvent.click(screen.getByRole('button', { name: 'Start fresh' }));
    expect(await screen.findByRole('heading', { name: 'Where is your gym?' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Back' })).toBeDefined();
    expect(screen.queryByText(/Step \d+ of 9/)).toBeNull();
    await pick('Brasil', 'Brazil (Brasil)');
    expect(field('Language').value).toBe('pt-BR');
    expect(field('Billing currency (three letters)').value).toBe('BRL');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    // Kept in the browser, since no gym exists yet, and the page starts again in Portuguese on the owner step.
    expect(readSetupChoice()).toEqual({ region: 'BR', language: 'pt-BR', currency: 'BRL' });
    expect(sessionStorage.getItem('setup.freshReload')).toBe('1');
    expect(reloadPage).toHaveBeenCalledOnce();
  });
  it('says what is missing under each field, with no browser bubble, and keeps nothing', async () => {
    start();
    await userEvent.click(await screen.findByRole('button', { name: 'Start fresh' }));
    const search = await screen.findByRole('combobox', { name: 'Country' }), currency = field('Billing currency (three letters)');
    expect((search.closest('form') as HTMLFormElement).noValidate).toBe(true);
    await userEvent.clear(currency);
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByText('Choose your country from the list.')).toBeDefined();
    expect(screen.getByText('Fill in this field.')).toBeDefined();
    expect([search.getAttribute('aria-invalid'), currency.getAttribute('aria-invalid')]).toEqual(['true', 'true']);
    expect(document.activeElement).toBe(search);
    expect(readSetupChoice()).toBeNull();
    await userEvent.type(currency, 'br');
    expect(screen.getByText('Enter a three-letter currency code, such as USD or EUR.')).toBeDefined();
    await userEvent.type(currency, 'l');
    expect(currency.getAttribute('aria-invalid')).toBeNull();
    await pick('Brasil', 'Brazil (Brasil)');
    expect(screen.queryByText('Choose your country from the list.')).toBeNull();
  });
  it('shows the owner step in Portuguese once the page reloads in the chosen language', async () => {
    localStorage.setItem('setup.country', JSON.stringify({ region: 'BR', language: 'pt-BR', currency: 'BRL' }));
    sessionStorage.setItem('setup.freshReload', '1');
    await loadLanguage('pt-BR', 'BR');
    start();
    expect(await screen.findByRole('heading', { name: 'Crie sua conta de proprietário' })).toBeDefined();
    expect(screen.getByText('Brasil · Português (Brasil) · BRL')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Mudar país' })).toBeDefined();
    expect(sessionStorage.getItem('setup.freshReload')).toBeNull();
  });
  it('lets Canada keep English and bill in US dollars, and the gym details save all three', async () => {
    start();
    await userEvent.click(await screen.findByRole('button', { name: 'Start fresh' }));
    await screen.findByRole('heading', { name: 'Where is your gym?' });
    await pick('canada', 'Canada');
    expect([field('Language').value, field('Billing currency (three letters)').value]).toEqual(['en', 'CAD']);
    await userEvent.clear(field('Billing currency (three letters)')); await userEvent.type(field('Billing currency (three letters)'), 'usd');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(readSetupChoice()).toEqual({ region: 'CA', language: 'en', currency: 'USD' });
    cleanup();
    const { fetcher } = start(2);
    expect(await screen.findByText('Canada · English · USD')).toBeDefined();
    expect(field('Billing currency (three letters)').value).toBe('USD');
    await userEvent.type(screen.getByLabelText('Gym name'), 'Mat Academy');
    await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    await screen.findByText('Step 4 of 9');
    expect(body(fetcher, '/api/setup/gym')).toMatchObject({ name: 'Mat Academy', language: 'en', region: 'CA', currency: 'USD' });
    // The gym holds the choice now.
    expect(readSetupChoice()).toBeNull();
  });
  it('finds a country by its code with the keyboard, and changes the choice from the next screen', async () => {
    start();
    await userEvent.click(await screen.findByRole('button', { name: 'Start fresh' }));
    await screen.findByRole('heading', { name: 'Where is your gym?' });
    const search = screen.getByRole('combobox', { name: 'Country' });
    await userEvent.type(search, 'BR');
    expect(screen.getAllByRole('option')[0]!.textContent).toBe('Brazil (Brasil)');
    await userEvent.keyboard('{ArrowDown}{ArrowUp}{Enter}');
    expect(search.getAttribute('aria-expanded')).toBe('false');
    expect(field('Language').value).toBe('pt-BR');
    // Each filled value can be changed before continuing.
    await userEvent.selectOptions(field('Language'), 'en');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(readSetupChoice()).toEqual({ region: 'BR', language: 'en', currency: 'BRL' });
    // The page starts again for the country's formats; until it has, the country screen stays.
    expect(reloadPage).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText('Your name')).toBeNull();
    cleanup();
    start();
    expect(await screen.findByRole('heading', { name: 'Create your owner account' })).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: 'Change country' }));
    expect(await screen.findByRole('heading', { name: 'Where is your gym?' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Country' })).toHaveProperty('value', 'Brazil (Brasil)');
    expect(field('Language').value).toBe('en');
  });
  it('keeps what was typed on the owner step while the country screen is open', async () => {
    localStorage.setItem('setup.country', JSON.stringify({ region: 'US', language: 'en', currency: 'USD' }));
    // The page already shows the kept country's formats, so continuing needs no reload.
    await loadLanguage('en', 'US');
    start();
    await userEvent.click(await screen.findByRole('button', { name: 'Start fresh' }));
    await userEvent.type(await screen.findByLabelText('Your name'), 'Ana Lima');
    await userEvent.type(screen.getByLabelText('Password'), 'owner-password-123');
    await userEvent.click(screen.getByRole('button', { name: 'Change country' }));
    await screen.findByRole('heading', { name: 'Where is your gym?' });
    expect(screen.queryByRole('button', { name: 'Save and continue' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(reloadPage).not.toHaveBeenCalled();
    expect(await screen.findByRole('heading', { name: 'Create your owner account' })).toBeDefined();
    expect([field('Your name').value, field('Password').value]).toEqual(['Ana Lima', 'owner-password-123']);
  });
  it('stays on this page when the browser can\'t keep the choice, so a reload doesn\'t lose it', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage off'); });
    try {
      start();
      await userEvent.click(await screen.findByRole('button', { name: 'Start fresh' }));
      await screen.findByRole('heading', { name: 'Where is your gym?' });
      await pick('Brasil', 'Brazil (Brasil)');
      await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
      expect(reloadPage).not.toHaveBeenCalled();
      expect(await screen.findByRole('heading', { name: 'Create your owner account' })).toBeDefined();
      expect(screen.getByText('Brazil · Português (Brasil) · BRL')).toBeDefined();
    } finally { setItem.mockRestore(); }
  });
  it('fills the gym details with a newly chosen country\'s currency, not an earlier draft\'s', async () => {
    localStorage.setItem('setup.country', JSON.stringify({ region: 'US', language: 'en', currency: 'USD' }));
    localStorage.setItem('setup.draft.gym.2', JSON.stringify({ gymName: 'Mat Academy', currency: 'USD' }));
    start(2);
    expect(await screen.findByText('United States · English · USD')).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: 'Change country' }));
    await pick('canada', 'Canada');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    // The page starts again for Canada's formats.
    cleanup();
    start(2);
    expect(await screen.findByText('Canada · English · CAD')).toBeDefined();
    expect(field('Billing currency (three letters)').value).toBe('CAD');
    expect(field('Gym name').value).toBe('Mat Academy');
  });
  it('keeps the choice out of a restore, which brings the backup\'s own settings, and forgets it once restored', async () => {
    localStorage.setItem('setup.country', JSON.stringify({ region: 'BR', language: 'pt-BR', currency: 'BRL' }));
    const { fetcher } = start();
    await userEvent.click(await screen.findByRole('button', { name: 'Restore a backup' }));
    for (const [label, value] of [['S3-compatible endpoint URL', 'https://s3.example.test'], ['Storage bucket', 'gym-backups'], ['S3 access key ID', 'access'],
      ['S3 secret access key', 'secret'], ['Snapshot ID', 'snap'], ['Backup private key', 'AGE-SECRET-KEY-1QQ']] as const)
      await userEvent.type(screen.getByLabelText(label), value);
    await userEvent.click(screen.getByRole('button', { name: 'Restore a backup' }));
    expect(await screen.findByRole('heading', { name: 'Setup complete' })).toBeDefined();
    expect(JSON.stringify(body(fetcher, '/api/setup/restore'))).not.toMatch(/pt-BR|BRL|"BR"/);
    await waitFor(() => expect(readSetupChoice()).toBeNull());
  });
  it('chooses a language on the start screen for restore or fresh start, and Back returns there', async () => {
    start();
    expect(await screen.findByRole('heading', { name: 'Start fresh or restore a backup' })).toBeDefined();
    expect(field('Language').value).toBe('en');
    await userEvent.selectOptions(field('Language'), 'pt-BR');
    expect(readSetupChoice()).toEqual({ language: 'pt-BR' });
    expect(sessionStorage.getItem('setup.freshReload')).toBeNull();
    expect(reloadPage).toHaveBeenCalledOnce();
    cleanup();
    await loadLanguage('pt-BR', null);
    start();
    expect(await screen.findByRole('heading', { name: 'Começar do zero ou restaurar um backup' })).toBeDefined();
    expect(field('Idioma').value).toBe('pt-BR');
    // The chosen language reaches the restore form.
    await userEvent.click(screen.getByRole('button', { name: 'Restaurar um backup' }));
    expect(screen.getByLabelText('ID do snapshot')).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: 'Voltar' }));
    // A fresh start still asks the country with the chosen language preselected, and Back returns to the start screen.
    await userEvent.click(screen.getByRole('button', { name: 'Começar do zero' }));
    expect(await screen.findByRole('heading', { name: 'Onde fica sua academia?' })).toBeDefined();
    expect(field('Idioma').value).toBe('pt-BR');
    await userEvent.click(screen.getByRole('button', { name: 'Voltar' }));
    expect(await screen.findByRole('heading', { name: 'Começar do zero ou restaurar um backup' })).toBeDefined();
  });
  it('keeps the start screen language when a country is picked, filling only the currency', async () => {
    localStorage.setItem('setup.country', JSON.stringify({ language: 'pt-BR' }));
    await loadLanguage('pt-BR', null);
    start();
    await userEvent.click(await screen.findByRole('button', { name: 'Começar do zero' }));
    await screen.findByRole('heading', { name: 'Onde fica sua academia?' });
    const search = screen.getByRole('combobox', { name: 'País' });
    await userEvent.type(search, 'US');
    await userEvent.keyboard('{Enter}');
    expect(field('Idioma').value).toBe('pt-BR');
    await userEvent.click(screen.getByRole('button', { name: 'Continuar' }));
    expect(readSetupChoice()).toEqual({ region: 'US', language: 'pt-BR', currency: 'USD' });
  });
  it('offers no Back to the start screen once a gym is reserved, which a restore would be refused', async () => {
    start(1);
    expect(await screen.findByRole('heading', { name: 'Where is your gym?' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
  });
  it('shows the language a listed ?lang= put on the page, over the kept one, and lets it be changed', async () => {
    localStorage.setItem('setup.country', JSON.stringify({ language: 'en' }));
    window.history.replaceState(null, '', '/setup?lang=pt-BR');
    try {
      await loadLanguage('pt-BR', null);
      start();
      await screen.findByRole('heading', { name: 'Começar do zero ou restaurar um backup' });
      expect(field('Idioma').value).toBe('pt-BR');
      await userEvent.selectOptions(field('Idioma'), 'en');
      expect(window.location.search).toBe('');
      expect(reloadPage).toHaveBeenCalledOnce();
    } finally { window.history.replaceState(null, '', '/'); }
  });
  it('keeps the start screen language for the country step even when storage is off', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage off'); });
    try {
      start();
      await screen.findByRole('heading', { name: 'Start fresh or restore a backup' });
      await userEvent.selectOptions(field('Language'), 'pt-BR');
      expect(reloadPage).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: 'Start fresh' }));
      expect(await screen.findByRole('heading', { name: 'Where is your gym?' })).toBeDefined();
      expect(field('Language').value).toBe('pt-BR');
    } finally { setItem.mockRestore(); }
  });
});
