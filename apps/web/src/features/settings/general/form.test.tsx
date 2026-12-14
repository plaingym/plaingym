// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { GymSettings, ShellBootstrap } from '@plaingym/shared/contracts';
import { ShellServicesContext, useBootstrap } from '../../../app/context.js';
import { createShellServices } from '../../../app/services.js';
import { createInvoiceClient } from '../../billing/invoices/api.js';
import { OneOffEditor } from '../../billing/invoices/editor.js';
import { GeneralSettingsForm } from './form.js';
import { gymSettingsKey, useGymSettings } from '../gym-settings.js';
const client = vi.hoisted(() => ({ GET: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));
vi.mock('../../../lib/api.js', async (original) => ({ ...await original<typeof import('../../../lib/api.js')>(), api: client, createApiClient: () => client }));
vi.mock('../../../lib/reload.js', () => ({ reloadPage: vi.fn() }));
const id = (n: number) => '01900000-0000-7000-8000-' + String(n).padStart(12, '0');
const settings: GymSettings = { id: id(1), name: 'Gym', slug: 'gym', timezone: 'America/Vancouver', currency: 'CAD', address: {}, branding: {},
  websiteEnabled: false, existingSiteUrl: null, bookingWindowDays: 14, cancellationCutoffMinutes: 60,
  billingEnabled: false, bankDebitsEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false, smsDailyCap: 1000, retryDays: [3, 7], dropInChargeTypeId: null, revision: 3,
  createdAt: '2026-10-26T12:00:00Z', updatedAt: '2026-10-26T12:00:00Z' };
const reply = (status: number, data?: unknown) => ({ response: { ok: status < 300, status }, data });
const empty = { data: [], pagination: { limit: 100, offset: 0, total: 0 } };
afterEach(cleanup);

const renderForm = (stored: GymSettings, companion?: ReactNode) => {
  client.GET.mockResolvedValue(reply(200, { data: stored }));
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(vi.fn(async () => { throw new Error('not used'); }))}><GeneralSettingsForm/>{companion}</ShellServicesContext.Provider>
  </QueryClientProvider>);
  return screen.findByRole('form', { name: 'Gym details' });
};
const refusedZone = { response: { ok: false, status: 400 }, error: { error: { code: 'invalid_request', message: 'The request is invalid.', details: { timezone: ['invalid_timezone'] } }, requestId: 'r' } };

describe('general settings while the gym settings can\'t be read again', () => {
  it('offers no save in any of its forms, until a retry succeeds', async () => {
    client.PATCH.mockReset();
    client.GET.mockResolvedValue(reply(200, { data: settings }));
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={cache}><ShellServicesContext.Provider value={createShellServices(vi.fn(async () => { throw new Error('not used'); }))}>
      <GeneralSettingsForm/>
    </ShellServicesContext.Provider></QueryClientProvider>);
    await screen.findByRole('form', { name: 'Gym details' });
    const buttons = screen.getAllByRole('button', { name: 'Save changes' });
    expect(buttons).toHaveLength(3);
    client.GET.mockResolvedValue(reply(500));
    await act(() => cache.refetchQueries({ queryKey: gymSettingsKey }));
    expect(cache.getQueryState(gymSettingsKey)?.status).toBe('error');
    await vi.waitFor(() => expect(buttons.map((button) => button.matches(':disabled'))).toEqual([true, true, true]));
    expect(screen.getByRole('form', { name: 'Gym details' })).toBeDefined();
    client.GET.mockResolvedValue(reply(200, { data: settings }));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    // A successful reload starts the forms over, so the buttons are queried again.
    await vi.waitFor(() => expect(screen.getAllByRole('button', { name: 'Save changes' }).map((button) => button.matches(':disabled'))).toEqual([false, false, false]));
  });
});

describe('general settings brand', () => {
  const colored = { ...settings, branding: { primaryColor: '#123456', accentColor: '#abcdef', headingFont: 'lora' as const } };
  const save = (form: HTMLElement) => fireEvent.click(within(form).getByRole('button', { name: 'Save changes' }));

  it('sends the chosen tokens, leaving out the ones the gym never set', async () => {
    client.PATCH.mockReset();
    client.PATCH.mockResolvedValue(reply(200, { data: { ...settings, revision: 4 } }));
    const form = await renderForm(settings);
    fireEvent.change(within(form).getByLabelText('Accent color'), { target: { value: '#ff8800' } });
    fireEvent.change(within(form).getByLabelText('Body font'), { target: { value: 'atkinson' } });
    fireEvent.change(within(form).getByLabelText('Corners'), { target: { value: 'square' } });
    save(form);
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalled());
    expect(client.PATCH.mock.calls[0]![1].body.branding)
      .toEqual({ primaryColor: '#2563eb', logoKey: null, accentColor: '#ff8800', bodyFont: 'atkinson', cornerRadius: 'square' });
  });

  const chosen = 'a'.repeat(32), designed = 'b'.repeat(32);
  const uploaded = { headingFont: 'upload:' + chosen, uploadedFonts: [{ id: chosen, name: 'old-club.woff2', key: 'gym/brand/fonts/1' }] };
  /** The form of a gym with a chosen upload, whose website design holds another font. */
  async function renderUploaded() {
    // The settings read and the design's answer, which the Brand fields ask for once they are up.
    client.GET.mockImplementation(async (path: string) => path === '/api/website/design'
      ? reply(200, { data: { draft: { assets: [{ name: 'Club.woff2', contentType: 'font/woff2', bytes: 1, file: designed + '.woff2' },
        { name: 'hero.png', contentType: 'image/png', bytes: 1, file: 'c'.repeat(32) + '.png' }] }, published: null, previous: null } })
      : reply(200, { data: { ...settings, branding: uploaded } }));
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ShellServicesContext.Provider value={createShellServices(vi.fn(async () => { throw new Error('not used'); }))}><GeneralSettingsForm/></ShellServicesContext.Provider>
    </QueryClientProvider>);
    return screen.findByRole('form', { name: 'Gym details' });
  }

  it('says uploads are off only when the refused save would have stored a font', async () => {
    client.PATCH.mockReset();
    client.PATCH.mockResolvedValue(reply(403));
    const shown = await renderUploaded();
    save(shown);
    await screen.findByRole('alert');
    expect(screen.queryByText('Uploads are turned off here.')).toBeNull();
    // Both font selects offer the design's font once the design has answered.
    await vi.waitFor(() => expect(within(shown).getAllByRole('option', { name: 'Club.woff2 (uploaded)', hidden: true })).toHaveLength(2));
    fireEvent.change(within(shown).getByLabelText('Body font'), { target: { value: 'upload:' + designed } });
    save(shown);
    await screen.findByText('Uploads are turned off here.');
  });

  it('offers the gym\'s uploaded fonts beside the bundled ones, the chosen one selected', async () => {
    client.PATCH.mockReset();
    client.PATCH.mockResolvedValue(reply(200, { data: { ...settings, branding: uploaded, revision: 4 } }));
    const shown = await renderUploaded();
    const heading = within(shown).getByLabelText<HTMLSelectElement>('Heading font');
    await vi.waitFor(() => expect([...heading.options].map((option) => option.textContent))
      .toEqual(['Device default', 'Inter', 'Lora', 'Oswald', 'Atkinson Hyperlegible Next', 'Club.woff2 (uploaded)', 'old-club.woff2 (uploaded)']));
    expect(heading.value).toBe('upload:' + chosen);
    fireEvent.change(within(shown).getByLabelText('Body font'), { target: { value: 'upload:' + designed } });
    save(shown);
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalled());
    expect(client.PATCH.mock.calls[0]![1].body.branding).toMatchObject({ headingFont: 'upload:' + chosen, bodyFont: 'upload:' + designed });
    expect(client.PATCH.mock.calls[0]![1].body.branding).not.toHaveProperty('uploadedFonts');
  });

  it('clears a token put back to its default', async () => {
    client.PATCH.mockReset();
    client.PATCH.mockResolvedValue(reply(200, { data: { ...colored, revision: 4 } }));
    const form = await renderForm(colored);
    fireEvent.click(within(form).getByRole('checkbox', { name: 'Custom accent color' }));
    fireEvent.change(within(form).getByLabelText('Heading font'), { target: { value: '' } });
    save(form);
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalled());
    expect(client.PATCH.mock.calls[0]![1].body.branding)
      .toEqual({ primaryColor: '#123456', logoKey: null, accentColor: null, headingFont: null });
  });

  it('shows a refused background color at its field', async () => {
    client.PATCH.mockReset();
    client.PATCH.mockResolvedValue({ response: { ok: false, status: 400 },
      error: { error: { code: 'invalid_request', message: 'The request is invalid.', details: { 'branding.backgroundColor': ['custom'] } }, requestId: 'r' } });
    const form = await renderForm(settings);
    fireEvent.change(within(form).getByLabelText('Background color'), { target: { value: '#777777' } });
    expect((within(form).getByRole('checkbox', { name: 'Custom background color' }) as HTMLInputElement).checked).toBe(true);
    save(form);
    expect((await within(form).findByRole('alert')).textContent).toContain('Text can\'t be read on this color.');
    expect(within(form).getByLabelText('Background color').getAttribute('aria-invalid')).toBe('true');
  });

  it('removes the display background at once, apart from Save', async () => {
    client.DELETE.mockReset();
    client.DELETE.mockResolvedValue(reply(200, { data: { ...settings, revision: 4 } }));
    const form = await renderForm({ ...settings, branding: { displayBackgroundKey: `${settings.id}/brand/display/${id(9)}` } });
    fireEvent.click(within(form).getByRole('button', { name: 'Remove image' }));
    expect(await within(form).findByText('Display background removed.')).toBeDefined();
    expect(client.DELETE).toHaveBeenCalledWith('/api/settings/display-background', expect.objectContaining({ body: { revision: 3 } }));
    expect(within(form).queryByRole('button', { name: 'Remove image' })).toBeNull();
  });
});

describe('general settings timezone', () => {
  it('omits the raw logo key input and preserves the uploaded logo when saving General', async () => {
    client.PATCH.mockReset();
    const stored = { ...settings, branding: { logoKey: `${settings.id}/website/logo/existing.png`, primaryColor: '#123456' } };
    client.PATCH.mockResolvedValue(reply(200, { data: { ...stored, revision: 4 } }));
    const form = await renderForm(stored);
    expect(within(form).queryByLabelText('Logo storage key')).toBeNull();
    fireEvent.click(within(form).getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalledWith('/api/settings', expect.objectContaining({ body: expect.objectContaining({ branding: stored.branding }) })));
  });
  it('preserves a logo upload that finishes ahead of a queued General save', async () => {
    let finish!: () => void, started = false;
    const pending = new Promise<void>(done => { finish = done; });
    const logoKey = `${settings.id}/website/logo/new.png`;
    function LogoUpload() {
      const gym = useGymSettings();
      return <button onClick={() => void gym.save(async revision => {
        started = true; await pending;
        return reply(200, { data: { ...settings, branding: { logoKey }, revision: revision + 1 } });
      })}>Finish website logo upload</button>;
    }
    client.PATCH.mockReset();
    client.PATCH.mockImplementation(async (_path: string, { body }: { body: Partial<GymSettings> }) => reply(200, { data: { ...settings, ...body, revision: 5 } }));
    const form = await renderForm(settings, <LogoUpload/>);
    fireEvent.click(screen.getByRole('button', { name: 'Finish website logo upload' }));
    await vi.waitFor(() => expect(started).toBe(true));
    fireEvent.click(within(form).getByRole('button', { name: 'Save changes' }));
    expect(client.PATCH).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalledWith('/api/settings', expect.objectContaining({
      body: expect.objectContaining({ revision: 4, branding: expect.objectContaining({ logoKey }) }),
    })));
  });
  it('does not send a timezone that is unchanged, so a stored zone the rule refuses still saves', async () => {
    client.PATCH.mockReset();
    client.PATCH.mockImplementation(async (path: string, { body }: { body: Partial<GymSettings> }) => reply(200, { data: { ...settings, timezone: 'CET', ...body, revision: 4 } }));
    const general = await renderForm({ ...settings, timezone: 'CET' });
    expect((within(general).getByLabelText('Timezone') as HTMLInputElement).value).toBe('CET');
    fireEvent.change(within(general).getByLabelText('Gym name'), { target: { value: 'Renamed' } });
    fireEvent.click(within(general).getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalledTimes(1));
    const body = client.PATCH.mock.calls[0]![1].body as Record<string, unknown>;
    expect(body).toMatchObject({ revision: 3, name: 'Renamed' });
    expect(body).not.toHaveProperty('timezone');
    expect(await screen.findByText('Changes saved.')).toBeDefined();
  });
  it('shows the rule at the timezone field when a new zone is refused, clears it on edit, and sends the zone again', async () => {
    client.PATCH.mockReset();
    client.PATCH.mockResolvedValueOnce(refusedZone);
    const general = await renderForm(settings);
    const field = within(general).getByLabelText('Timezone');
    expect(within(general).getByText('UTC or a region such as America/Vancouver.')).toBeDefined();
    fireEvent.change(field, { target: { value: 'PST' } });
    fireEvent.click(within(general).getByRole('button', { name: 'Save changes' }));
    const error = await within(general).findByRole('alert');
    expect(error.textContent).toContain('Use UTC or a region such as America/Vancouver');
    expect(client.PATCH).toHaveBeenCalledWith('/api/settings', { signal: expect.any(AbortSignal), body: expect.objectContaining({ timezone: 'PST' }) });
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field.getAttribute('aria-describedby')).toContain(error.id);
    // The refusal is about the field, not the page: no generic failure message, and the typed value stays.
    expect(screen.queryByText('Unable to save or load settings.')).toBeNull();
    expect((field as HTMLInputElement).value).toBe('PST');
    fireEvent.change(field, { target: { value: 'America/Toronto' } });
    expect(within(general).queryByRole('alert')).toBeNull();
    expect(field.getAttribute('aria-invalid')).toBe('false');
  });
  it('keeps the timezone error through another section\'s save and drops it when Reload restores the stored zone', async () => {
    client.PATCH.mockReset();
    client.PATCH.mockResolvedValueOnce(refusedZone);
    client.PATCH.mockImplementation(async (path: string, { body }: { body: Partial<GymSettings> }) => reply(200, { data: { ...settings, ...body, revision: 4 } }));
    const general = await renderForm(settings);
    fireEvent.change(within(general).getByLabelText('Timezone'), { target: { value: 'PST' } });
    fireEvent.click(within(general).getByRole('button', { name: 'Save changes' }));
    expect(await within(general).findByRole('alert')).toBeDefined();
    const booking = screen.getByRole('form', { name: 'Class and booking rules' });
    fireEvent.click(within(booking).getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalledWith('/api/settings/booking', expect.anything()));
    expect(await screen.findByText('Changes saved.')).toBeDefined();
    // The general form still holds the refused value, so its error stays.
    expect((within(screen.getByRole('form', { name: 'Gym details' })).getByLabelText('Timezone') as HTMLInputElement).value).toBe('PST');
    expect(within(screen.getByRole('form', { name: 'Gym details' })).getByRole('alert')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Reload settings' }));
    await vi.waitFor(() => expect((within(screen.getByRole('form', { name: 'Gym details' })).getByLabelText('Timezone') as HTMLInputElement).value)
      .toBe('America/Vancouver'));
    const field = within(screen.getByRole('form', { name: 'Gym details' })).getByLabelText('Timezone');
    expect(within(screen.getByRole('form', { name: 'Gym details' })).queryByRole('alert')).toBeNull();
    expect(field.getAttribute('aria-invalid')).toBe('false');
  });
  it('shows every field the server refused at its own input, and clears each one as it is edited', async () => {
    client.PATCH.mockReset();
    client.PATCH.mockResolvedValueOnce({ response: { ok: false, status: 400 }, error: { error: { code: 'invalid_request', message: 'The request is invalid.',
      details: { name: ['invalid'], timezone: ['invalid_timezone'], 'address.country': ['invalid'], existingSiteUrl: ['invalid'] } }, requestId: 'r' } });
    const general = await renderForm(settings);
    fireEvent.change(within(general).getByLabelText('Timezone'), { target: { value: 'PST' } });
    fireEvent.click(within(general).getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(within(general).getAllByRole('alert')).toHaveLength(4));
    const said = { 'Gym name': 'Enter the gym', Timezone: 'Use UTC or a region', Country: 'two-letter country code',
      'Existing website URL': 'http:// or https://' };
    for (const [label, text] of Object.entries(said)) {
      const input = within(general).getByLabelText(label);
      expect(input.getAttribute('aria-invalid'), label).toBe('true');
      const error = document.getElementById(input.getAttribute('aria-describedby')!.split(' ').pop()!)!;
      expect(error.textContent, label).toContain(text);
    }
    // The timezone keeps its help text beside its error.
    expect(within(general).getByLabelText('Timezone').getAttribute('aria-describedby')).toMatch(/-timezone-help /);
    expect(within(general).getByLabelText('Street address').getAttribute('aria-invalid')).toBe('false');
    // Every refused field has its place in the form, so the page shows no generic failure.
    expect(screen.queryByText('Unable to save or load settings.')).toBeNull();
    fireEvent.change(within(general).getByLabelText('Country'), { target: { value: 'CA' } });
    expect(within(general).getByLabelText('Country').getAttribute('aria-invalid')).toBe('false');
    expect(within(general).getAllByRole('alert')).toHaveLength(3);
    expect(within(general).getByLabelText('Gym name').getAttribute('aria-invalid')).toBe('true');
  });
  it('adds the page message when a refusal also names something the form has no input for', async () => {
    client.PATCH.mockReset();
    client.PATCH.mockResolvedValueOnce({ response: { ok: false, status: 400 }, error: { error: { code: 'invalid_request', message: 'The request is invalid.',
      details: { name: ['invalid'], revision: ['invalid'] } }, requestId: 'r' } });
    const general = await renderForm(settings);
    fireEvent.click(within(general).getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Unable to save or load settings.')).toBeDefined();
    expect(within(general).getByLabelText('Gym name').getAttribute('aria-invalid')).toBe('true');
  });
  it('keeps the generic message for a 400 about another field', async () => {
    client.PATCH.mockReset();
    client.PATCH.mockResolvedValueOnce({ response: { ok: false, status: 400 }, error: { error: { code: 'invalid_request', message: 'The request is invalid.' }, requestId: 'r' } });
    const general = await renderForm(settings);
    fireEvent.click(within(general).getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Unable to save or load settings.')).toBeDefined();
    expect(within(general).queryByRole('alert')).toBeNull();
    expect(client.PATCH.mock.calls[0]![1].body).not.toHaveProperty('timezone');
  });
  it('omits an unchanged address when saving, so a stored unsupported country like UK does not block other edits', async () => {
    client.PATCH.mockReset();
    const stored = { ...settings, address: { line1: '10 High St', city: 'London', country: 'UK' } };
    client.PATCH.mockImplementation(async (_path: string, { body }: { body: Partial<GymSettings> }) => reply(200, { data: { ...stored, ...body, revision: 4 } }));
    const general = await renderForm(stored);
    fireEvent.change(within(general).getByLabelText('Gym name'), { target: { value: 'Renamed UK' } });
    fireEvent.click(within(general).getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalledTimes(1));
    const body = client.PATCH.mock.calls[0]![1].body as Record<string, unknown>;
    expect(body).toMatchObject({ revision: 3, name: 'Renamed UK' });
    expect(body).not.toHaveProperty('address');
    expect(await screen.findByText('Changes saved.')).toBeDefined();
  });
  it('omits an address whose stored values only differ from the typed ones by surrounding spaces', async () => {
    client.PATCH.mockReset();
    const stored = { ...settings, address: { line1: '10 High St ', city: ' London', country: 'UK' } };
    client.PATCH.mockImplementation(async (_path: string, { body }: { body: Partial<GymSettings> }) => reply(200, { data: { ...stored, ...body, revision: 4 } }));
    const general = await renderForm(stored);
    fireEvent.change(within(general).getByLabelText('Gym name'), { target: { value: 'Renamed Padded' } });
    fireEvent.click(within(general).getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalledTimes(1));
    expect(client.PATCH.mock.calls[0]![1].body).not.toHaveProperty('address');
  });
  it('sends the full address with stored UK when another address field changes, and marks country on 400 unsupported_country', async () => {
    client.PATCH.mockReset();
    client.PATCH.mockResolvedValueOnce({ response: { ok: false, status: 400 }, error: { error: { code: 'invalid_request',
      message: 'The request is invalid.', details: { 'address.country': ['unsupported_country'] } }, requestId: 'r' } });
    const stored = { ...settings, address: { line1: '10 High St', city: 'London', country: 'UK' } };
    const general = await renderForm(stored);
    fireEvent.change(within(general).getByLabelText('City'), { target: { value: 'Manchester' } });
    fireEvent.click(within(general).getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalledTimes(1));
    expect(client.PATCH).toHaveBeenCalledWith('/api/settings', { signal: expect.any(AbortSignal), body: expect.objectContaining({
      address: { line1: '10 High St', line2: '', city: 'Manchester', region: '', postalCode: '', country: 'UK' },
    }) });
    const countryInput = within(general).getByLabelText('Country');
    await vi.waitFor(() => expect(countryInput.getAttribute('aria-invalid')).toBe('true'));
    const [help, error] = countryInput.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)!);
    // The label alone doesn't say the field takes a code, and a typed name would be cut to two letters, so the hint stays visible.
    expect(help!.textContent).toBe('Two-letter country code, such as US.');
    expect(error!.textContent).toContain('two-letter country code');
  });
  it('sends uppercased country when changed from GB to canada, and sends address without country when emptied', async () => {
    client.PATCH.mockReset();
    const stored = { ...settings, address: { line1: '10 High St', city: 'London', country: 'GB' } };
    client.PATCH.mockResolvedValueOnce({ response: { ok: false, status: 400 }, error: { error: { code: 'invalid_request',
      message: 'The request is invalid.', details: { 'address.country': ['invalid'] } }, requestId: 'r' } })
      .mockImplementationOnce(async (_path: string, { body }: { body: Partial<GymSettings> }) => reply(200, { data: { ...stored, ...body, revision: 4 } }));
    const general = await renderForm(stored);
    const countryInput = within(general).getByLabelText('Country');
    fireEvent.change(countryInput, { target: { value: 'canada' } });
    fireEvent.click(within(general).getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(countryInput.getAttribute('aria-invalid')).toBe('true'));
    expect(client.PATCH).toHaveBeenNthCalledWith(1, '/api/settings', { signal: expect.any(AbortSignal), body: expect.objectContaining({
      address: { line1: '10 High St', line2: '', city: 'London', region: '', postalCode: '', country: 'CANADA' },
    }) });
    fireEvent.change(countryInput, { target: { value: '' } });
    fireEvent.click(within(general).getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalledTimes(2));
    const secondBody = client.PATCH.mock.calls[1]![1].body as { address?: Record<string, unknown> };
    expect(secondBody.address).toEqual({ line1: '10 High St', line2: '', city: 'London', region: '', postalCode: '' });
    expect(secondBody.address).not.toHaveProperty('country');
    expect(await screen.findByText('Changes saved.')).toBeDefined();
  });
});

describe('general settings and the cached shell summary', () => {
  it('shows the new currency in the one-off invoice editor right after saving, within the summary\'s stale time', async () => {
    const stored: GymSettings = { ...settings, language: 'en', region: 'CA', languageSwitcher: true };
    let saved = stored;
    const loadBootstrap = vi.fn(async (): Promise<ShellBootstrap> => ({
      gym: { id: settings.id, name: saved.name, timezone: saved.timezone, currency: saved.currency, enabledModules: [] },
      session: { userId: id(2), displayName: 'Test User', roles: ['owner'], member: false }, login: { password: true, magicLink: false } }));
    client.GET.mockResolvedValue(reply(200, { data: stored }));
    client.PATCH.mockImplementation(async (path: string, { body }: { body: Partial<GymSettings> }) => {
      saved = { ...saved, ...body, revision: saved.revision + 1 };
      return reply(200, { data: saved });
    });
    const invoices = createInvoiceClient(vi.fn(async () => Response.json(empty)) as unknown as typeof fetch);
    // The shell's own stale time: without invalidation, the editor would keep the old currency for 30 seconds.
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    render(<QueryClientProvider client={cache}><ShellServicesContext.Provider value={createShellServices(loadBootstrap)}>
      <GeneralSettingsForm/>
      <OneOffEditor gymId={settings.id} householdId={id(3)} custom catalog client={invoices} close={() => {}} created={() => {}}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
    const editor = screen.getByRole('dialog');
    fireEvent.change(await within(editor).findByLabelText('Amount from'), { target: { value: 'custom' } });
    expect(within(editor).getByLabelText('Amount (CAD)')).toBeDefined();

    const currency = await screen.findByRole('form', { name: 'Language and region' });
    fireEvent.change(within(currency).getByLabelText('Billing currency'), { target: { value: 'usd' } });
    fireEvent.click(within(currency).getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalledWith('/api/settings/language', { signal: expect.any(AbortSignal),
      body: { revision: 3, language: 'en', region: 'CA', currency: 'USD', languageSwitcher: true } }));
    expect(await within(editor).findByLabelText('Amount (USD)')).toBeDefined();
    expect(loadBootstrap).toHaveBeenCalledTimes(2);

    // A timezone change (the general form) refreshes it too.
    const general = screen.getByRole('form', { name: 'Gym details' });
    fireEvent.change(within(general).getByLabelText('Timezone'), { target: { value: 'America/Toronto' } });
    fireEvent.click(within(general).getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(loadBootstrap).toHaveBeenCalledTimes(3));
    expect(client.PATCH).toHaveBeenLastCalledWith('/api/settings', { signal: expect.any(AbortSignal), body: expect.objectContaining({ revision: 4, timezone: 'America/Toronto' }) });
  });

  it('refreshes the country staff phone fields preselect right after a new country is saved, within the summary\'s stale time', async () => {
    let saved = settings;
    const loadBootstrap = vi.fn(async (): Promise<ShellBootstrap> => ({
      gym: { id: settings.id, name: saved.name, timezone: saved.timezone, currency: saved.currency, enabledModules: [], ...(saved.address.country ? { country: saved.address.country } : {}) },
      session: { userId: id(2), displayName: 'Test User', roles: ['owner'], member: false }, login: { password: true, magicLink: false } }));
    client.GET.mockResolvedValue(reply(200, { data: settings }));
    client.PATCH.mockReset();
    client.PATCH.mockImplementation(async (_path: string, { body }: { body: Partial<GymSettings> }) => {
      saved = { ...saved, ...body, revision: saved.revision + 1 };
      return reply(200, { data: saved });
    });
    /** Reads the country as the staff phone fields do. */
    function Preselected() { return <p data-testid="preselected">{useBootstrap().data?.gym.country ?? 'none'}</p>; }
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    render(<QueryClientProvider client={cache}><ShellServicesContext.Provider value={createShellServices(loadBootstrap)}>
      <GeneralSettingsForm/><Preselected/>
    </ShellServicesContext.Provider></QueryClientProvider>);
    const general = await screen.findByRole('form', { name: 'Gym details' });
    expect(screen.getByTestId('preselected').textContent).toBe('none');
    expect(loadBootstrap).toHaveBeenCalledTimes(1);
    fireEvent.change(within(general).getByLabelText('Country'), { target: { value: 'gb' } });
    fireEvent.click(within(general).getByRole('button', { name: 'Save changes' }));
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalledWith('/api/settings', expect.objectContaining({ body: expect.objectContaining({ address: expect.objectContaining({ country: 'GB' }) }) })));
    await vi.waitFor(() => expect(screen.getByTestId('preselected').textContent).toBe('GB'));
    expect(loadBootstrap).toHaveBeenCalledTimes(2);
  });
});
