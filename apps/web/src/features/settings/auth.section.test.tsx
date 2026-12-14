// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { googleCallbackPath, type GoogleLogin } from '@plaingym/shared/contracts';
import { GoogleLoginSettings, googleLoginKey } from './auth.js';
import { registration } from './auth.registrations.js';
import { gymSettingsKey } from './gym-settings.js';
import { refusal, reply, settings } from './integrations/fixtures.test-helper.js';
import { holdTimeouts, stalledRequests } from './save-timeout.test-helper.js';

const server = vi.hoisted(() => ({ GET: vi.fn(), PUT: vi.fn(), DELETE: vi.fn() }));
vi.mock('../../lib/api.js', async (original) => ({ ...await original<typeof import('../../lib/api.js')>(), api: server, createApiClient: () => server }));

const off: GoogleLogin = { source: 'none', editable: true, unreadable: false, clientId: null, clientSecretSet: false, removeBlocked: false, revision: 3 };
let google: GoogleLogin;
let cache: QueryClient;
function section() {
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={cache}><div data-testid="section"><GoogleLoginSettings/></div></QueryClientProvider>);
}
const removeDialog = () => screen.getByRole('dialog', { name: 'Turn off Google sign-in?' });
const confirmRemove = async () => userEvent.click(within(removeDialog()).getByRole('button', { name: 'Turn off Google sign-in' }));
/** The text an input's `aria-describedby` points at, as the owner hears it. */
const described = (input: HTMLElement) => (input.getAttribute('aria-describedby') ?? '').split(' ')
  .map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
beforeEach(() => {
  google = off;
  server.GET.mockReset(); server.PUT.mockReset(); server.DELETE.mockReset();
  server.GET.mockImplementation(async (path: string) => path === '/api/settings' ? reply(200, { data: settings }) : reply(200, { data: google }));
});
afterEach(cleanup);

describe('Settings → Google sign-in', () => {
  it('is registered for owners and renders nothing where the gym can’t have Google sign-in', async () => {
    expect(registration.settingsSections?.[0]).toMatchObject({ enabled: true, permission: { kind: 'staff', capability: 'integrations.manage' }, component: GoogleLoginSettings });
    google = { ...off, editable: false };
    const view = section();
    await waitFor(() => expect(server.GET).toHaveBeenCalledWith('/api/settings/integrations/google'));
    await waitFor(() => expect(view.getByTestId('section').innerHTML).toBe(''));
  });
  it('says the install’s configuration sets Google, with nothing to enter', async () => {
    google = { ...off, source: 'install', editable: false };
    section();
    expect(await screen.findByRole('heading', { name: 'Google sign-in' })).toBeDefined();
    expect(screen.getByText(/operator set up the Google OAuth client in the server's configuration/)).toBeDefined();
    expect(screen.getByText(window.location.origin + googleCallbackPath)).toBeDefined();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('stores the gym’s client, then shows its ID and the secret only as set', async () => {
    section();
    expect(await screen.findByText(/Enter your gym's Google OAuth client/)).toBeDefined();
    expect(screen.getByText(window.location.origin + googleCallbackPath)).toBeDefined();
    const secret = screen.getByLabelText('Client secret') as HTMLInputElement;
    expect(secret.type).toBe('password');
    const saved: GoogleLogin = { ...off, source: 'gym', clientId: 'gym-client.apps.googleusercontent.com', clientSecretSet: true, revision: 4 };
    server.PUT.mockImplementation(async () => { google = saved; return reply(200, { data: { ...saved, check: 'accepted' } }); });
    await userEvent.type(screen.getByLabelText('Client ID'), ' gym-client.apps.googleusercontent.com ');
    await userEvent.type(secret, 'gym-secret');
    const invalidate = vi.spyOn(cache, 'invalidateQueries');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('status')).textContent).toMatch(/^Saved. Google accepted this client ID and secret. Google checks the redirect address only at sign-in/);
    expect(server.PUT).toHaveBeenCalledWith('/api/settings/integrations/google',
      { signal: expect.any(AbortSignal), body: { revision: 3, clientId: 'gym-client.apps.googleusercontent.com', clientSecret: 'gym-secret' } });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['shell', 'bootstrap'] });
    expect(screen.getByText('Client ID: gym-client.apps.googleusercontent.com')).toBeDefined();
    expect(screen.getByText('Client secret: set')).toBeDefined();
    // The form closes: the secret is nowhere on the page.
    expect(screen.queryByLabelText('Client secret')).toBeNull();
    expect(document.body.innerHTML).not.toContain('gym-secret');
  });
  it('refuses a client Google rejected with a field error, and warns when Google could not check one', async () => {
    section();
    await screen.findByText(/Enter your gym's Google OAuth client/);
    server.PUT.mockResolvedValueOnce(refusal(400, 'reason', 'google_rejected'));
    await userEvent.type(screen.getByLabelText('Client ID'), 'wrong-client');
    await userEvent.type(screen.getByLabelText('Client secret'), 'wrong-secret');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/doesn't recognise this client ID and secret/);
    expect(alert.dataset.variant).toBe('error');
    await waitFor(() => expect(document.activeElement).toBe(alert));
    for (const name of ['Client ID', 'Client secret']) expect(screen.getByLabelText(name).getAttribute('aria-invalid')).toBe('true');
    await userEvent.type(screen.getByLabelText('Client ID'), 'x');
    for (const name of ['Client ID', 'Client secret']) expect(screen.getByLabelText(name).getAttribute('aria-invalid')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/doesn't recognise this client ID and secret/)).toBeNull();
    const saved: GoogleLogin = { ...off, source: 'gym', clientId: 'unchecked-client', clientSecretSet: true, revision: 4 };
    server.PUT.mockImplementation(async () => { google = saved; return reply(200, { data: { ...saved, check: 'unknown' } }); });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('status')).textContent).toMatch(/^Saved, but Google couldn't be asked to check this client/);
  });
  it('says which GOOGLE_* variable is malformed and why', async () => {
    google = { ...off, installProblem: { variable: 'GOOGLE_CLIENT_SECRET', reason: 'too_long' } };
    section();
    expect(await screen.findByText(/GOOGLE_CLIENT_SECRET in the server's .env file is longer than 512 characters/)).toBeDefined();
    // The gym's own client can still be entered.
    expect(screen.getByLabelText('Client ID')).toBeDefined();
    cleanup();
    google = { ...off, editable: false, installProblem: { variable: 'GOOGLE_CLIENT_ID', reason: 'whitespace' } };
    section();
    expect(await screen.findByText(/GOOGLE_CLIENT_ID in the server's .env file contains a space/)).toBeDefined();
  });
  it('replaces the client and turns it off only after confirmation, unless Google is the owner’s only way in', async () => {
    google = { ...off, source: 'gym', clientId: 'gym-client', clientSecretSet: true, removeBlocked: true };
    section();
    expect(await screen.findByText(/Google is your only way to sign in/)).toBeDefined();
    const blocked = screen.getByRole('button', { name: 'Turn off Google sign-in' }) as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    fireEvent.click(blocked);
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Replace client' }));
    expect((screen.getByLabelText('Client ID') as HTMLInputElement).value).toBe('');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Client ID')).toBeNull();
    cleanup();

    google = { ...google, removeBlocked: false };
    section();
    server.DELETE.mockResolvedValueOnce(refusal(409, 'google', 'only_sign_in'));
    await userEvent.click(await screen.findByRole('button', { name: 'Turn off Google sign-in' }));
    await confirmRemove();
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Google is your only way to sign in. Set up email or a password before turning it off.');
    server.DELETE.mockImplementation(async () => { google = { ...off, revision: 4 }; return reply(200, { data: google }); });
    await userEvent.click(screen.getByRole('button', { name: 'Turn off Google sign-in' }));
    await confirmRemove();
    expect(await screen.findByRole('status')).toHaveProperty('textContent', 'Google sign-in is off.');
    expect(server.DELETE).toHaveBeenLastCalledWith('/api/settings/integrations/google', { signal: expect.any(AbortSignal), body: { revision: 3 } });
    expect(screen.getByLabelText('Client ID')).toBeDefined();
  });
  it('asks before turning Google sign-in off, and Cancel or Escape sends nothing', async () => {
    google = { ...off, source: 'gym', clientId: 'gym-client', clientSecretSet: true };
    section();
    const trigger = await screen.findByRole('button', { name: 'Turn off Google sign-in' });
    await userEvent.click(trigger);
    expect(server.DELETE).not.toHaveBeenCalled();
    const dialog = removeDialog();
    expect(within(dialog).getByRole('heading', { name: 'Turn off Google sign-in?' })).toBeDefined();
    expect(within(dialog).getByText('People who sign in with Google will need another way in: an email link or a password.')).toBeDefined();
    expect(within(dialog).getByText("The client secret is deleted and can't be shown again. To turn Google sign-in back on, enter the client ID and secret again.")).toBeDefined();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(server.DELETE).not.toHaveBeenCalled();
    await userEvent.click(trigger);
    fireEvent(removeDialog(), new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(server.DELETE).not.toHaveBeenCalled();
  });
  it('sends one DELETE with the revision when removal is confirmed, even on a double click', async () => {
    google = { ...off, source: 'gym', clientId: 'gym-client', clientSecretSet: true };
    section();
    server.DELETE.mockImplementation(async () => { google = { ...off, revision: 4 }; return reply(200, { data: google }); });
    await userEvent.click(await screen.findByRole('button', { name: 'Turn off Google sign-in' }));
    const confirm = within(removeDialog()).getByRole('button', { name: 'Turn off Google sign-in' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(await screen.findByRole('status')).toHaveProperty('textContent', 'Google sign-in is off.');
    expect(server.DELETE).toHaveBeenCalledTimes(1);
    expect(server.DELETE).toHaveBeenCalledWith('/api/settings/integrations/google', { signal: expect.any(AbortSignal), body: { revision: 3 } });
  });
  it('shows a Google refusal once, on the focused alert, while the sr-only line still describes both fields', async () => {
    section();
    await screen.findByText(/Enter your gym's Google OAuth client/);
    server.PUT.mockResolvedValueOnce(refusal(400, 'reason', 'google_rejected'));
    const clientId = screen.getByLabelText('Client ID');
    await userEvent.type(clientId, 'wrong-client');
    await userEvent.type(screen.getByLabelText('Client secret'), 'wrong-secret');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect(alert.dataset.variant).toBe('error');
    const line = document.getElementById('settings-google-rejected');
    expect(line).not.toBeNull();
    expect(line!.className).toBe('sr-only');
    const shown = screen.getAllByText(/doesn't recognise this client ID and secret/)
      .filter((element) => !element.classList.contains('sr-only'));
    expect(shown).toHaveLength(1);
    expect(alert.contains(shown[0]!)).toBe(true);
    for (const name of ['Client ID', 'Client secret']) {
      const input = screen.getByLabelText(name);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(line!.id);
    }
    await userEvent.type(clientId, 'x');
    for (const name of ['Client ID', 'Client secret']) expect(screen.getByLabelText(name).getAttribute('aria-invalid')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/doesn't recognise this client ID and secret/)).toBeNull();
  });
  it('does not leave the fields marked invalid after a refused Replace is cancelled and reopened', async () => {
    google = { ...off, source: 'gym', clientId: 'gym-client', clientSecretSet: true };
    section();
    await userEvent.click(await screen.findByRole('button', { name: 'Replace client' }));
    server.PUT.mockResolvedValueOnce(refusal(400, 'reason', 'google_rejected'));
    await userEvent.type(screen.getByLabelText('Client ID'), 'wrong-client');
    await userEvent.type(screen.getByLabelText('Client secret'), 'wrong-secret');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('alert');
    expect(screen.getByLabelText('Client ID').getAttribute('aria-invalid')).toBe('true');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: 'Replace client' }));
    expect(screen.queryByRole('alert')).toBeNull();
    for (const name of ['Client ID', 'Client secret']) expect(screen.getByLabelText(name).getAttribute('aria-invalid')).toBeNull();
  });
  it('checks the Google client only when it is saved, not as it is typed', async () => {
    section();
    await screen.findByText(/Enter your gym's Google OAuth client/);
    const clientId = screen.getByLabelText('Client ID'), secret = screen.getByLabelText('Client secret');
    await userEvent.type(clientId, 'test123');
    await userEvent.tab();
    expect(described(clientId)).toContain('Checked with Google on save.');
    expect(described(clientId)).not.toContain('Looks right');
    expect(described(secret)).not.toContain('Looks right');
    expect(clientId.getAttribute('aria-invalid')).toBeNull();
    expect(secret.getAttribute('aria-invalid')).toBeNull();
  });
  it('breaks the client ID and redirect address after dots and slashes without changing their text', async () => {
    google = { ...off, source: 'gym', clientId: 'gym-client.apps.googleusercontent.com', clientSecretSet: true };
    section();
    const clientLine = await screen.findByText(/^Client ID:/);
    expect(clientLine.textContent).toBe('Client ID: gym-client.apps.googleusercontent.com');
    const clientBreaks = [...clientLine.querySelectorAll('wbr')];
    expect(clientBreaks).toHaveLength(3);
    for (const wbr of clientBreaks) expect(wbr.previousSibling?.textContent).toMatch(/\.$/);
    const expected = window.location.origin + googleCallbackPath;
    const redirect = screen.getByText(expected);
    expect(redirect.textContent).toBe(expected);
    const redirectBreaks = [...redirect.querySelectorAll('wbr')];
    expect(redirectBreaks).toHaveLength([...expected].filter((character) => character === '/' || character === '.').length);
    for (const wbr of redirectBreaks) expect(wbr.previousSibling?.textContent).toMatch(/[./]$/);
  });
  it('keeps the Google buttons at their content width', async () => {
    google = { ...off, source: 'gym', clientId: 'gym-client', clientSecretSet: true };
    section();
    const replace = await screen.findByRole('button', { name: 'Replace client' });
    expect(replace.parentElement?.className).toContain('items-start');
    await userEvent.click(replace);
    expect(screen.getByRole('button', { name: 'Save' }).parentElement?.className).toContain('items-start');
  });
  it('offers removal of an unreadable stored client while Google remains off', async () => {
    google = { ...off, unreadable: true };
    section();
    expect((await screen.findByRole('alert')).textContent).toContain("The stored Google client can't be read");
    const remove = screen.getByRole('button', { name: 'Turn off Google sign-in' });
    expect((remove as HTMLButtonElement).disabled).toBe(false);
    server.DELETE.mockImplementation(async () => { google = { ...off, revision: 4 }; return reply(200, { data: google }); });
    await userEvent.click(remove);
    await confirmRemove();
    await screen.findByRole('status');
    expect(server.DELETE).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/stored Google client can't be read/)).toBeNull();
  });
  it('says when the settings could not be loaded', async () => {
    server.GET.mockImplementation(async (path: string) => path === '/api/settings' ? reply(200, { data: settings }) : reply(500));
    section();
    expect(await screen.findByText('Google sign-in settings could not be loaded.')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeDefined();
  });
  it('requests a missing Google sign-in read once even when listed mounts the section, and reloads on click', async () => {
    function SettingsHarness() {
      const listed = registration.settingsSections![0]!.listed!();
      return <div data-testid="section">{listed ? <GoogleLoginSettings/> : null}</div>;
    }
    const googleCalls = () => server.GET.mock.calls.filter(([path]) => path === '/api/settings/integrations/google');
    let status = 404;
    server.GET.mockImplementation(async (path: string) => path === '/api/settings' ? reply(200, { data: settings })
      : status === 200 ? reply(200, { data: google }) : reply(status));
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={cache}><SettingsHarness/></QueryClientProvider>);
    expect(await screen.findByText('Google sign-in settings could not be loaded.')).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(googleCalls()).toHaveLength(1);
    expect(screen.getByText('Google sign-in settings could not be loaded.')).toBeDefined();

    status = 200;
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(await screen.findByText(/Enter your gym's Google OAuth client/)).toBeDefined();
    expect(screen.getByLabelText('Client ID')).toBeDefined();
    expect(googleCalls()).toHaveLength(2);

    cleanup();
    server.GET.mockClear();
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={cache}><SettingsHarness/></QueryClientProvider>);
    expect(await screen.findByText(/Enter your gym's Google OAuth client/)).toBeDefined();
    expect(googleCalls()).toHaveLength(1);
  });
  it.each([
    ['Save', off],
    ['Turn off Google sign-in', { ...off, source: 'gym', clientId: 'gym-client', clientSecretSet: true } satisfies GoogleLogin],
  ] as const)('offers no %s while the gym settings can\'t be read again, until a retry succeeds', async (name, state) => {
    google = state;
    section();
    const button = await screen.findByRole('button', { name });
    await waitFor(() => expect(cache.getQueryState(gymSettingsKey)?.status).toBe('success'));
    server.GET.mockImplementation(async (path: string) => path === '/api/settings' ? reply(500) : reply(200, { data: google }));
    await act(() => cache.refetchQueries({ queryKey: gymSettingsKey }));
    expect(cache.getQueryState(gymSettingsKey)?.status).toBe('error');
    await waitFor(() => expect(button.matches(':disabled')).toBe(true));
    server.GET.mockImplementation(async (path: string) => path === '/api/settings' ? reply(200, { data: settings }) : reply(200, { data: google }));
    await act(() => cache.refetchQueries({ queryKey: gymSettingsKey }));
    await waitFor(() => expect(button.matches(':disabled')).toBe(false));
  });
  const readSettings = () => server.GET.mockImplementation(async (path: string) => path === '/api/settings' ? reply(200, { data: settings }) : reply(200, { data: google }));
  async function failGymRead() {
    await waitFor(() => expect(cache.getQueryState(gymSettingsKey)?.status).toBe('success'));
    server.GET.mockImplementation(async (path: string) => path === '/api/settings' ? reply(500) : reply(200, { data: google }));
    await act(() => cache.refetchQueries({ queryKey: gymSettingsKey }));
    expect(cache.getQueryState(gymSettingsKey)?.status).toBe('error');
  }
  /** Lets the query cache's batched notifications reach the screen, before asserting what it doesn't show. */
  const settle = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve); }));
  it('says why while the gym settings can\'t be read again, with a retry, unless there is nothing to save', async () => {
    const failure = 'That didn\'t work. Please try again.';
    section();
    const save = await screen.findByRole('button', { name: 'Save' });
    await failGymRead();
    expect(await screen.findByText(failure)).toBeDefined();
    readSettings();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText(failure)).toBeNull());
    await waitFor(() => expect(save.matches(':disabled')).toBe(false));
    cleanup();
    google = { ...off, source: 'install', editable: false };
    section();
    await screen.findByRole('heading', { name: 'Google sign-in' });
    await failGymRead();
    await settle();
    expect(screen.queryByText(failure)).toBeNull();
  });
  it('offers no turn-off from the open dialog while the gym settings can\'t be read again', async () => {
    google = { ...off, source: 'gym', clientId: 'gym-client', clientSecretSet: true };
    section();
    await userEvent.click(await screen.findByRole('button', { name: 'Turn off Google sign-in' }));
    await failGymRead();
    await waitFor(() => expect(within(removeDialog()).getByRole('button', { name: 'Turn off Google sign-in' }).matches(':disabled')).toBe(true));
    await confirmRemove();
    expect(server.DELETE).not.toHaveBeenCalled();
  });
  it('keeps the section when a later read of the Google settings fails, and says so only with nothing to show', async () => {
    const failure = 'Google sign-in settings could not be loaded.';
    section();
    expect(await screen.findByLabelText('Client secret')).toBeDefined();
    await act(() => cache.fetchQuery({ queryKey: googleLoginKey, queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
    await settle();
    expect(cache.getQueryState(googleLoginKey)?.status).toBe('error');
    expect(screen.getByLabelText('Client secret')).toBeDefined();
    expect(screen.queryByText(failure)).toBeNull();
    cleanup();
    server.GET.mockImplementation(async (path: string) => path === '/api/settings' ? reply(200, { data: settings }) : reply(500));
    section();
    expect(await screen.findByText(failure)).toBeDefined();
  });
  it.each(['Save', 'Turn off Google sign-in'] as const)('says %s did not happen when the reread after a 409 fails, and holds both until a read works', async (action) => {
    const unread = 'Your change wasn\'t saved, and the latest Google sign-in settings couldn\'t be loaded.';
    google = { ...off, source: 'gym', clientId: 'gym-client', clientSecretSet: true };
    section();
    await userEvent.click(await screen.findByRole('button', { name: 'Replace client' }));
    await userEvent.type(screen.getByLabelText('Client ID'), 'typed-client');
    await userEvent.type(screen.getByLabelText('Client secret'), 'typed-secret');
    await waitFor(() => expect(cache.getQueryState(gymSettingsKey)?.status).toBe('success'));
    server.GET.mockImplementation(async (path: string) => path === '/api/settings' ? reply(200, { data: { ...settings, revision: 4 } }) : reply(500));
    server.PUT.mockResolvedValue(refusal(409, 'revision', 'stale'));
    server.DELETE.mockResolvedValue(refusal(409, 'revision', 'stale'));
    await userEvent.click(screen.getByRole('button', { name: action }));
    if (action !== 'Save') await confirmRemove();
    expect(await screen.findByText(unread)).toBeDefined();
    expect(screen.queryByText(/They have been reloaded/)).toBeNull();
    const save = screen.getByRole('button', { name: 'Save' }), remove = screen.getByRole('button', { name: 'Turn off Google sign-in' });
    expect(save.matches(':disabled')).toBe(true);
    expect(remove.matches(':disabled')).toBe(true);
    // A retry that fails too changes nothing.
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await settle();
    expect(screen.getByText(unread)).toBeDefined();
    expect(save.matches(':disabled')).toBe(true);
    expect(remove.matches(':disabled')).toBe(true);
    google = { ...google, clientId: 'other-client', revision: 4 };
    server.GET.mockImplementation(async (path: string) => path === '/api/settings' ? reply(200, { data: { ...settings, revision: 4 } }) : reply(200, { data: google }));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect((await screen.findByRole('alert')).textContent).toBe('These settings changed in another window. They have been reloaded; try again.');
    expect(screen.queryByText(unread)).toBeNull();
    expect(screen.getByText('Client ID: other-client')).toBeDefined();
    expect(save.matches(':disabled')).toBe(false);
    expect(remove.matches(':disabled')).toBe(false);
  });
  it('retries a failed read of both the gym and the Google settings with one button', async () => {
    section();
    await screen.findByText(/Enter your gym's Google OAuth client/);
    await userEvent.type(screen.getByLabelText('Client ID'), 'typed-client');
    await userEvent.type(screen.getByLabelText('Client secret'), 'typed-secret');
    await waitFor(() => expect(cache.getQueryState(gymSettingsKey)?.status).toBe('success'));
    server.GET.mockImplementation(async () => reply(500));
    server.PUT.mockResolvedValue(refusal(409, 'revision', 'stale'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText(/latest Google sign-in settings couldn't be loaded/);
    expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
    readSettings();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' }).matches(':disabled')).toBe(false));
    expect(cache.getQueryState(gymSettingsKey)?.status).toBe('success');
  });
  it('aborts a save that times out', async () => {
    section();
    expect(await screen.findByText(/Enter your gym's Google OAuth client/)).toBeDefined();
    const stalled = stalledRequests(), timers = holdTimeouts();
    try {
      server.PUT.mockImplementation(stalled.answer);
      await userEvent.type(screen.getByLabelText('Client ID'), 'gym-client.apps.googleusercontent.com');
      await userEvent.type(screen.getByLabelText('Client secret'), 'gym-secret');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(stalled.signals).toHaveLength(1));
      timers.expire();
      expect(stalled.signals[0]!.aborted).toBe(true);
      expect(await screen.findByRole('alert')).toBeDefined();
    } finally { timers.restore(); }
  });
});
