// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient } from '@tanstack/react-query';
import { confirmKeyLabels } from '../../setup/backup-key.js';
import type { Integrations } from '@plaingym/shared/contracts';
import { health, integrations, refusal, renderSection, reply, serve } from './fixtures.test-helper.js';
import { destinationCheckTimeoutMs } from './backups.js';
import { gymSettingsKey, saveTimeoutMs } from '../gym-settings.js';
import { holdTimeouts, stalledRequests } from '../save-timeout.test-helper.js';
const client = vi.hoisted(() => ({ GET: vi.fn(), PUT: vi.fn(), POST: vi.fn(), DELETE: vi.fn() }));
vi.mock('../../../lib/api.js', () => ({ api: client, createApiClient: () => client }));

const privateKey = 'AGE-SECRET-KEY-1PRIVATEEXAMPLE', publicKey = 'age1newpublickey';
const destination = { endpoint: 'https://s3.example.test', region: 'auto', bucket: 'gym-backups' };
const configured: Integrations = { ...integrations, revision: 4, backups: { configured: true, destination, publicKey: 'age1currentkey', pending: null, retentionBudgetBytes: 8_000_000_000 } };
const pending: Integrations = { ...configured, revision: 5, backups: { ...configured.backups!, pending: { destination: { ...destination, bucket: 'new-bucket' }, publicKey } } };
let current: Integrations;
beforeEach(() => { for (const fn of Object.values(client)) fn.mockReset(); current = integrations; serve(client.GET, () => current, health(null, '2026-11-02T11:00:00Z')); });
afterEach(cleanup);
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

describe('Settings → Backups', () => {
  it('enables Back up now immediately when a first backup key is confirmed', async () => {
    current = { ...pending, backups: { ...pending.backups!, configured: false, destination: null, publicKey: null } };
    client.POST.mockImplementation(async () => { current = { ...configured, revision: 6 }; return reply(200, { data: current }); });
    const user = userEvent.setup(); renderSection();
    expect((await screen.findByRole('button', { name: 'Back up now' })).hasAttribute('disabled')).toBe(true);
    const form = screen.getByRole('form', { name: 'Confirm and start using it' });
    await user.type(within(form).getByLabelText('Paste your saved private key'), privateKey);
    await user.click(within(form).getByRole('checkbox', { name: /I saved my private key/ }));
    await user.click(within(form).getByRole('button', { name: 'Check the saved key' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Back up now' }).hasAttribute('disabled')).toBe(false));
  });
  it('refreshes health after confirming a new key and drops the old-key snapshot', async () => {
    current = pending;
    let changed = false;
    const after = health(null, null);
    Object.assign(after.data.tiles[0]!.details!, { noneUnderCurrentKey: true });
    const originalGet = client.GET.getMockImplementation()!;
    client.GET.mockImplementation((path: string) => path === '/api/health' && changed ? reply(200, after) : originalGet(path));
    client.POST.mockImplementation(async () => {
      changed = true;
      current = { ...configured, revision: 6, backups: { ...configured.backups!, publicKey } };
      return reply(200, { data: current });
    });
    const user = userEvent.setup(); renderSection();
    expect(await screen.findByText(/Last restorable snapshot/)).toBeDefined();
    const confirm = screen.getByRole('form', { name: 'Confirm and start using it' });
    await user.type(within(confirm).getByLabelText('Paste your saved private key'), privateKey);
    await user.click(within(confirm).getByRole('checkbox', { name: /I saved my private key/ }));
    await user.click(within(confirm).getByRole('button', { name: 'Check the saved key' }));
    expect(await screen.findByText('No restorable snapshot under this key at the current destination yet.')).toBeDefined();
    expect(screen.queryByText(/Last restorable snapshot/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Back up now' }).hasAttribute('disabled')).toBe(false);
  });
  it('waits longer than other saves while the destination is checked', async () => {
    expect(destinationCheckTimeoutMs).toBeGreaterThan(saveTimeoutMs);
    const user = userEvent.setup(); renderSection();
    await user.click(await screen.findByRole('button', { name: 'Set up backups' }));
    const setup = screen.getByRole('form', { name: 'Set up backups' });
    await user.type(within(setup).getByLabelText('Storage endpoint URL'), 'https://s3.example.test');
    await user.type(within(setup).getByLabelText('Bucket'), 'new-bucket');
    await user.type(within(setup).getByLabelText('S3 access key ID'), 'access-id');
    await user.type(within(setup).getByLabelText('S3 secret access key (not the Cloudflare API token value)'), 'access-secret');
    const stalled = stalledRequests(), timers = holdTimeouts(saveTimeoutMs, destinationCheckTimeoutMs);
    try {
      client.POST.mockImplementation(stalled.answer);
      await user.click(within(setup).getByRole('button', { name: 'Generate backup key' }));
      await vi.waitFor(() => expect(stalled.signals).toHaveLength(1));
      expect(timers.held(saveTimeoutMs)).toBe(0);
      expect(timers.held(destinationCheckTimeoutMs)).toBe(1);
    } finally { timers.restore(); }
  });
  it('sets up backups through the same two steps as setup: the private key is shown once, then confirmed', async () => {
    client.POST.mockResolvedValueOnce(reply(200, { data: { privateKey, publicKey, integrations: { ...pending, backups: { ...pending.backups!, configured: false, destination: null, publicKey: null } } } }))
      .mockResolvedValueOnce(reply(200, { data: { ...configured, revision: 6, backups: { ...configured.backups!, publicKey } } }));
    const user = userEvent.setup(); renderSection();
    expect(await screen.findByText(/Updates refuse to run until they are/)).toBeDefined();
    expect(screen.getByText(/Retention budget: 8 GB/)).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Set up backups' }));
    const setup = screen.getByRole('form', { name: 'Set up backups' });
    await user.type(within(setup).getByLabelText('Storage endpoint URL'), 'https://s3.example.test');
    await user.type(within(setup).getByLabelText('Bucket'), 'new-bucket');
    await user.type(within(setup).getByLabelText('S3 access key ID'), 'access-id');
    await user.type(within(setup).getByLabelText('S3 secret access key (not the Cloudflare API token value)'), 'access-secret');
    await user.click(within(setup).getByRole('button', { name: 'Generate backup key' }));
    expect(client.POST).toHaveBeenCalledWith('/api/settings/integrations/backups', { signal: expect.any(AbortSignal), body: { revision: 3, destination: { endpoint: 'https://s3.example.test',
      region: 'auto', bucket: 'new-bucket', accessKeyId: 'access-id', secretAccessKey: 'access-secret' } } });
    expect(await screen.findByText(privateKey)).toBeDefined();
    expect(screen.getByText(/It is shown only once/)).toBeDefined();
    // The parts are labelled, the key wraps, and the confirmation is its own section.
    expect(screen.getByRole('group', { name: 'Backup private key: keep it secret' }).textContent).toContain(privateKey);
    expect(screen.getByText(privateKey).className).toMatch(/break-all/);
    expect(screen.getByRole('group', { name: 'Public key: snapshots are encrypted to it; safe to share' }).textContent).toContain(publicKey);
    expect(screen.getByRole('button', { name: 'Copy to clipboard' })).toBeDefined();
    expect(within(screen.getByRole('region', { name: 'Confirm you saved the key' })).getByText(/Paste the private key from where you stored it/)).toBeDefined();
    expect(screen.queryByText(/this key is replaced/)).toBeNull();
    expect(screen.getByText(/wait for you to confirm the private key/)).toBeDefined();
    const confirm = screen.getByRole('form', { name: 'Confirm and start using it' });
    await user.type(within(confirm).getByLabelText('Paste your saved private key'), privateKey);
    // Nothing is sent until the owner says they saved the key.
    await user.click(within(confirm).getByRole('button', { name: 'Check the saved key' }));
    expect(client.POST).toHaveBeenCalledTimes(1);
    await user.click(within(confirm).getByRole('checkbox', { name: /I saved my private key/ }));
    await user.click(within(confirm).getByRole('button', { name: 'Check the saved key' }));
    expect(client.POST).toHaveBeenLastCalledWith('/api/settings/integrations/backups/confirm', { signal: expect.any(AbortSignal), body: { revision: 5, privateKey } });
    expect((await screen.findByRole('status')).textContent).toContain('now use the new destination');
    expect(document.body.textContent).not.toContain(privateKey);
    expect(document.body.textContent).not.toContain('access-secret');
  });
  it('shows the current destination, last snapshot and what happens to old snapshots after a change', async () => {
    current = configured; renderSection();
    expect(await screen.findByText('Snapshots go to bucket gym-backups at https://s3.example.test.')).toBeDefined();
    expect(await screen.findByText(/Last restorable snapshot/)).toBeDefined();
    expect(screen.getByText(/readable only with that key until retention removes them.*no longer manages the old one/)).toBeDefined();
    expect(screen.getByRole('button', { name: 'Change destination or key' })).toBeDefined();
  });
  it('replaces only the storage credentials, keeping the destination and key', async () => {
    current = configured;
    client.PUT.mockImplementation(async () => { current = { ...configured, revision: 5 }; return reply(200, { data: current }); });
    const user = userEvent.setup(); renderSection();
    await user.click(await screen.findByRole('button', { name: 'Change storage credentials' }));
    const form = screen.getByRole('form', { name: 'Change storage credentials' });
    expect([...form.querySelectorAll('input')].map((input) => input.id))
      .toEqual(['integrations-backup-credentials-accessKeyId', 'integrations-backup-credentials-secretAccessKey']);
    expect(within(form).getByText(/backup key and existing snapshots stay the same/)).toBeDefined();
    expect(within(form).queryByText(/replace the ones for the current bucket/)).toBeNull();
    expect((within(form).getByLabelText('S3 secret access key (not the Cloudflare API token value)') as HTMLInputElement).type).toBe('password');
    // Opening the other form closes this one, and back.
    await user.click(screen.getByRole('button', { name: 'Change destination or key' }));
    expect(screen.queryByRole('form', { name: 'Change storage credentials' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Change storage credentials' }));
    expect(screen.queryByRole('form', { name: 'Change destination or key' })).toBeNull();
    const replace = screen.getByRole('form', { name: 'Change storage credentials' });
    await user.type(within(replace).getByLabelText('S3 access key ID'), 'rotated-id');
    await user.type(within(replace).getByLabelText('S3 secret access key (not the Cloudflare API token value)'), 'rotated-secret');
    const healthReads = () => client.GET.mock.calls.filter(([path]) => path === '/api/health').length;
    await waitFor(() => expect(healthReads()).toBeGreaterThan(0));
    const readsBefore = healthReads();
    await user.click(within(replace).getByRole('button', { name: 'Check and save credentials' }));
    expect(client.PUT).toHaveBeenCalledExactlyOnceWith('/api/settings/integrations/backups/credentials', { signal: expect.any(AbortSignal),
      body: { revision: 3, accessKeyId: 'rotated-id', secretAccessKey: 'rotated-secret' } });
    expect((await screen.findByText(/Backups now use the new storage credentials/)).getAttribute('role')).toBe('status');
    // The last-snapshot line is read again with the new credentials, though its destination and key stayed.
    await waitFor(() => expect(healthReads()).toBeGreaterThan(readsBefore));
    expect(screen.queryByRole('form', { name: 'Change storage credentials' })).toBeNull();
    expect(client.POST).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('rotated-secret');
  });
  it('keeps the credentials form open when the destination refuses them', async () => {
    current = configured;
    client.PUT.mockResolvedValue(refusal(400, 'destination', 'unreachable'));
    const user = userEvent.setup(); renderSection();
    await user.click(await screen.findByRole('button', { name: 'Change storage credentials' }));
    const form = screen.getByRole('form', { name: 'Change storage credentials' });
    await user.type(within(form).getByLabelText('S3 access key ID'), 'wrong-id');
    await user.type(within(form).getByLabelText('S3 secret access key (not the Cloudflare API token value)'), 'wrong-secret');
    await user.click(within(form).getByRole('button', { name: 'Check and save credentials' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The storage destination refused the new credentials. Check the access key ID and secret; nothing was changed.');
    expect(screen.getByRole('form', { name: 'Change storage credentials' })).toBeDefined();
  });
  it('replaces the current bucket’s storage credentials while a new destination waits for confirmation', async () => {
    current = pending;
    client.PUT.mockImplementation(async () => { current = { ...pending, revision: 6 }; return reply(200, { data: current }); });
    const user = userEvent.setup(); renderSection();
    expect(await screen.findByRole('form', { name: 'Confirm and start using it' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Change destination or key' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Set up backups' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Change storage credentials' }));
    expect(screen.getByRole('form', { name: 'Confirm and start using it' })).toBeDefined();
    const form = screen.getByRole('form', { name: 'Change storage credentials' });
    expect([...form.querySelectorAll('input')].map((input) => input.id))
      .toEqual(['integrations-backup-credentials-accessKeyId', 'integrations-backup-credentials-secretAccessKey']);
    expect((within(form).getByLabelText('S3 secret access key (not the Cloudflare API token value)') as HTMLInputElement).type).toBe('password');
    expect(within(form).getByText(/backup key and existing snapshots stay the same/)).toBeDefined();
    expect(within(form).getByText('These keys replace the ones for the current bucket, gym-backups. The new destination waiting for its key keeps the keys it was set up with: if you rotated those too, choose Generate a new key instead and enter the new ones.')).toBeDefined();
    // Starting over closes the credentials form, and opening credentials again brings back the confirm form.
    await user.click(screen.getByRole('button', { name: 'Generate a new key instead' }));
    expect(screen.queryByRole('form', { name: 'Change storage credentials' })).toBeNull();
    expect(screen.getByRole('form', { name: 'Change destination or key' })).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Change storage credentials' }));
    expect(screen.queryByRole('form', { name: 'Change destination or key' })).toBeNull();
    expect(screen.getByRole('form', { name: 'Confirm and start using it' })).toBeDefined();
    const replace = screen.getByRole('form', { name: 'Change storage credentials' });
    await user.type(within(replace).getByLabelText('S3 access key ID'), 'rotated-id');
    await user.type(within(replace).getByLabelText('S3 secret access key (not the Cloudflare API token value)'), 'rotated-secret');
    const healthReads = () => client.GET.mock.calls.filter(([path]) => path === '/api/health').length;
    await waitFor(() => expect(healthReads()).toBeGreaterThan(0));
    const readsBefore = healthReads();
    await user.click(within(replace).getByRole('button', { name: 'Check and save credentials' }));
    expect(client.PUT).toHaveBeenCalledExactlyOnceWith('/api/settings/integrations/backups/credentials', { signal: expect.any(AbortSignal),
      body: { revision: 3, accessKeyId: 'rotated-id', secretAccessKey: 'rotated-secret' } });
    expect((await screen.findByText(/Backups now use the new storage credentials/)).getAttribute('role')).toBe('status');
    await waitFor(() => expect(healthReads()).toBeGreaterThan(readsBefore));
    expect(screen.queryByRole('form', { name: 'Change storage credentials' })).toBeNull();
    expect(screen.getByRole('form', { name: 'Confirm and start using it' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Change storage credentials' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Change destination or key' })).toBeNull();
    expect(document.body.textContent).not.toContain('rotated-secret');
  });
  it('explains that replacing credentials also updates a waiting change for the same bucket', async () => {
    current = { ...configured, revision: 5, backups: { ...configured.backups!, pending: { destination, publicKey } } };
    const user = userEvent.setup(); renderSection();
    await user.click(await screen.findByRole('button', { name: 'Change storage credentials' }));
    const form = screen.getByRole('form', { name: 'Change storage credentials' });
    expect(within(form).getByText('These keys replace the ones for gym-backups, for current snapshots and for the change waiting for its key.')).toBeDefined();
    expect(within(form).queryByText(/choose Generate a new key instead/)).toBeNull();
  });
  it('closes an open credentials form when the pending key is confirmed instead', async () => {
    current = pending;
    client.POST.mockImplementation(async () => { current = { ...configured, revision: 6, backups: { ...configured.backups!, publicKey } }; return reply(200, { data: current }); });
    const user = userEvent.setup(); renderSection();
    await user.click(await screen.findByRole('button', { name: 'Change storage credentials' }));
    expect(screen.getByRole('form', { name: 'Change storage credentials' })).toBeDefined();
    const confirm = screen.getByRole('form', { name: 'Confirm and start using it' });
    await user.type(within(confirm).getByLabelText('Paste your saved private key'), privateKey);
    await user.click(within(confirm).getByRole('checkbox', { name: /I saved my private key/ }));
    await user.click(within(confirm).getByRole('button', { name: 'Check the saved key' }));
    expect(await screen.findByText('Backups now use the new destination and key.')).toBeDefined();
    expect(screen.queryByRole('form', { name: 'Change storage credentials' })).toBeNull();
  });
  it.each([
    ['not set up', integrations, false],
    ['waiting for a first key', { ...pending, backups: { ...pending.backups!, configured: false, destination: null, publicKey: null } }, false],
    ['waiting for a new key', pending, true],
  ] as const)('offers credentials change only when configured (%s)', async (_, shown, offered) => {
    current = shown; renderSection();
    expect(await screen.findByRole('heading', { name: 'Backups' })).toBeDefined();
    if (offered) expect(screen.getByRole('button', { name: 'Change storage credentials' })).toBeDefined();
    else expect(screen.queryByRole('button', { name: 'Change storage credentials' })).toBeNull();
  });
  it('shows the retention budget in English digits under another default locale', async () => {
    const Original = Intl.NumberFormat;
    const german = vi.spyOn(Intl, 'NumberFormat').mockImplementation(function (locales?: Intl.LocalesArgument, options?: Intl.NumberFormatOptions) {
      return new Original(locales ?? 'de-DE', options);
    } as unknown as typeof Intl.NumberFormat);
    try {
      current = configured; renderSection();
      expect(await screen.findByText(/Retention budget: 8 GB/)).toBeDefined();
      cleanup();
      current = { ...configured, backups: { ...configured.backups!, retentionBudgetBytes: 8_500_000_000 } }; renderSection();
      expect(await screen.findByText(/Retention budget: 8\.5 GB/)).toBeDefined();
    } finally { german.mockRestore(); }
  });
  it('says a destination that refused its credentials changed nothing', async () => {
    client.POST.mockResolvedValue(refusal(400, 'destination', 'unreachable'));
    const user = userEvent.setup(); renderSection();
    await user.click(await screen.findByRole('button', { name: 'Set up backups' }));
    const setup = screen.getByRole('form', { name: 'Set up backups' });
    for (const [field, value] of [['Storage endpoint URL', 'https://typo.example.test'], ['Bucket', 'b'], ['S3 access key ID', 'id'], ['S3 secret access key (not the Cloudflare API token value)', 's']])
      await user.type(within(setup).getByLabelText(field!), value!);
    await user.click(within(setup).getByRole('button', { name: 'Generate backup key' }));
    expect((await screen.findByRole('alert')).textContent).toContain('nothing was changed');
    expect(screen.queryByText(/It is shown only once/)).toBeNull();
  });
  it('explains a key that doesn’t match the pending one', async () => {
    current = pending;
    client.POST.mockResolvedValue(refusal(400, 'privateKey', 'mismatch'));
    const user = userEvent.setup(); renderSection();
    const confirm = await screen.findByRole('form', { name: 'Confirm and start using it' });
    await user.type(within(confirm).getByLabelText('Paste your saved private key'), 'AGE-SECRET-KEY-1WRONG');
    await user.click(within(confirm).getByRole('checkbox', { name: /I saved my private key/ }));
    await user.click(within(confirm).getByRole('button', { name: 'Check the saved key' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe("This key doesn't match the one shown. Paste the whole key, starting with AGE-SECRET-KEY-.");
    // The error variant, focused so an owner scrolled down sees it.
    expect(alert.dataset.variant).toBe('error');
    await vi.waitFor(() => expect(document.activeElement).toBe(alert));
  });
  it('splits an R2 bucket address in the change form, labels the keys as S3, and keeps every field in a form', async () => {
    current = configured;
    client.POST.mockResolvedValueOnce(reply(200, { data: { privateKey, publicKey, integrations: current } }));
    const user = userEvent.setup(); renderSection();
    await user.click(await screen.findByRole('button', { name: 'Change destination or key' }));
    const form = screen.getByRole('form', { name: 'Change destination or key' });
    const endpoint = within(form).getByLabelText('Storage endpoint URL') as HTMLInputElement;
    const bucket = within(form).getByLabelText('Bucket') as HTMLInputElement;
    const fields = [endpoint, within(form).getByLabelText('Region'), bucket,
      within(form).getByLabelText('S3 access key ID'), within(form).getByLabelText('S3 secret access key (not the Cloudflare API token value)')] as HTMLInputElement[];
    expect(fields.every((input) => input.form !== null)).toBe(true);
    expect(new Set(fields.map((input) => input.form)).size).toBe(1);
    await user.clear(bucket);
    await user.clear(endpoint);
    await user.type(endpoint, 'https://account.r2.cloudflarestorage.com/o1test');
    await user.tab();
    expect(endpoint.value).toBe('https://account.r2.cloudflarestorage.com');
    expect(bucket.value).toBe('o1test');
    const described = (input: HTMLElement) => (input.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    expect(endpoint.getAttribute('aria-describedby')).toBe(endpoint.id + '-note');
    expect(document.getElementById(endpoint.id + '-note')?.textContent).toBe('Using bucket o1test from this address.');
    endpoint.focus();
    await user.tab();
    expect(described(endpoint)).toContain('Using bucket o1test from this address.');
    await user.type(bucket, 'x');
    expect(described(endpoint)).not.toContain('Using bucket o1test from this address.');
    await user.clear(bucket);
    await user.clear(endpoint);
    await user.type(endpoint, 'https://storage.example.com/minio');
    await user.tab();
    expect(endpoint.value).toBe('https://storage.example.com/minio');
    expect(bucket.value).toBe('');
    expect(described(endpoint)).not.toContain('Using bucket');
    await user.clear(endpoint);
    await user.type(endpoint, 'https://account.r2.cloudflarestorage.com/o1test');
    await user.tab();
    expect(described(endpoint)).toContain('Using bucket o1test from this address.');
    await user.type(endpoint, 'x');
    expect(described(endpoint)).not.toContain('Using bucket o1test from this address.');
    await user.clear(endpoint);
    await user.type(endpoint, 'https://account.r2.cloudflarestorage.com/o1test');
    await user.tab();
    expect(endpoint.value).toBe('https://account.r2.cloudflarestorage.com');
    expect(within(form).getByLabelText('S3 access key ID')).toBeDefined();
    expect(within(form).getByLabelText('S3 secret access key (not the Cloudflare API token value)')).toBeDefined();
    await user.type(within(form).getByLabelText('S3 access key ID'), 'access-id');
    await user.type(within(form).getByLabelText('S3 secret access key (not the Cloudflare API token value)'), 'access-secret');
    await user.click(within(form).getByRole('button', { name: 'Generate backup key' }));
    expect(client.POST).toHaveBeenCalledWith('/api/settings/integrations/backups', { signal: expect.any(AbortSignal), body: { revision: 3, destination: {
      endpoint: 'https://account.r2.cloudflarestorage.com', region: 'auto', bucket: 'o1test', accessKeyId: 'access-id', secretAccessKey: 'access-secret' } } });
  });
  it('offers no backup change while the gym settings can\'t be read again, until a retry succeeds', async () => {
    const user = userEvent.setup();
    /** Shows `value`, opens its form with `opener`, fails the gym read and returns the form's submit, disabled. */
    const failedForm = async (value: Integrations, opener: string | null, submit: string) => {
      current = value;
      const cache = newCache(); renderSection(undefined, cache);
      if (opener) await user.click(await screen.findByRole('button', { name: opener }));
      const button = await screen.findByRole('button', { name: submit });
      const readable = await failGymRead(cache);
      await vi.waitFor(() => expect(button.matches(':disabled')).toBe(true));
      return { button, readable };
    };
    const credentials = await failedForm(configured, 'Change storage credentials', 'Check and save credentials');
    credentials.readable();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(credentials.button.matches(':disabled')).toBe(false));
    cleanup();
    (await failedForm(configured, 'Change destination or key', 'Generate backup key')).readable();
    cleanup();
    await failedForm(pending, null, confirmKeyLabels.submit());
    expect(client.POST).not.toHaveBeenCalled();
    expect(client.PUT).not.toHaveBeenCalled();
  });
  it('has no backups part in multi-gym mode, and only the SMS cap is editable in a sandbox', async () => {
    current = { ...integrations, backups: null }; renderSection();
    expect(await screen.findByRole('heading', { name: 'Email' })).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'Backups' })).toBeNull();
    cleanup();
    current = { ...integrations, backups: null, sandbox: true }; renderSection();
    expect(await screen.findByText(/This sandbox uses the demo/)).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'Email' })).toBeNull();
    expect(await screen.findByRole('form', { name: 'SMS daily cap' })).toBeDefined();
    expect(screen.getAllByRole('form')).toHaveLength(1);
    expect(screen.queryByRole('heading', { name: 'Backups' })).toBeNull();
  });
});
