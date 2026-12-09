// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { canStaff, staffRoles } from '@plaingym/shared';
import { healthTileSchema } from '@plaingym/shared/contracts';
import { HealthTiles } from '../health/page.js';
import { AutoUpdateSettings } from './updates.js';
import { registration } from './updates.registrations.js';
const client = vi.hoisted(() => ({ GET: vi.fn(), PUT: vi.fn() }));
vi.mock('../../lib/api.js', () => ({ api: client }));
const reply = (status: number, data?: unknown) => ({ response: { ok: status < 300, status }, data });
let stored: { enabled: boolean; available: boolean; revision: number; windowStart: number; channel?: 'stable' | 'nightly' } = { enabled: true, available: true, revision: 1, windowStart: 2 };
/** The server's rule: the revision sent must be the current one, and each save moves it on. */
beforeEach(() => {
  stored = { enabled: true, available: true, revision: 1, windowStart: 2 };
  client.GET.mockReset(); client.PUT.mockReset();
  client.GET.mockImplementation(async () => reply(200, { data: stored }));
  client.PUT.mockImplementation(async (_path: string, { body }: { body: { enabled: boolean; revision: number; windowStart?: number } }) => {
    if (body.revision !== stored.revision) return reply(409);
    stored = { ...stored, enabled: body.enabled, windowStart: body.windowStart ?? stored.windowStart, revision: stored.revision + 1 };
    return reply(200, { data: stored });
  });
});
afterEach(cleanup);
const section = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AutoUpdateSettings/></QueryClientProvider>);
const toggle = async () => await screen.findByRole('checkbox', { name: 'Install patch releases automatically each night' }) as HTMLInputElement;

describe('Settings → Updates', () => {
  it('is registered for owners only', () => {
    const entry = registration.settingsSections?.[0];
    expect(entry).toMatchObject({ enabled: true, labelKey: 'health/auto-update:title', component: AutoUpdateSettings });
    for (const role of staffRoles) expect(canStaff([role], entry!.permission.kind === 'staff' ? entry!.permission.capability : 'settings.manage')).toBe(role === 'owner');
  });
  it('shows the switch on by default and explains what runs each night', async () => {
    section();
    expect((await toggle()).checked).toBe(true);
    expect(screen.getByText(/takes a backup, installs it, checks that the app is healthy/)).toBeDefined();
    expect(client.GET).toHaveBeenCalledWith('/api/health/auto-update', expect.objectContaining({ cache: 'no-store' }));
  });
  it.each([[undefined, 'Stable releases'], ['stable', 'Stable releases'], ['nightly', 'Nightly prereleases']] as const)('names the channel %s as %s', async (channel, name) => {
    stored = { ...stored, ...channel ? { channel } : {} };
    section();
    expect(await screen.findByText('Update channel: ' + name)).toBeDefined();
    // The warning stays visible; how to leave the channel sits in a closed disclosure.
    if (channel === 'nightly') {
      expect(screen.getByText(/not for a gym's live data/).textContent).toContain('UPDATE_CHANNEL=nightly');
      expect(screen.getByText(/To leave the channel, set UPDATE_CHANNEL=stable/).closest('details')?.open).toBe(false);
    }
    else expect(screen.getByText('This server follows stable releases.')).toBeDefined();
    // The switch, its summary and the window's help say what the channel installs by itself.
    const nightly = channel === 'nightly';
    expect(screen.getByRole('checkbox', { name: nightly ? 'Install newer nightlies and releases automatically each night' : 'Install patch releases automatically each night' })).toBeDefined();
    expect(screen.queryByText('A newer nightly or minor release of this major installs by itself unless it changes the database; a new major waits for you.') !== null).toBe(nightly);
    expect(screen.queryByText(/Minor and major releases always wait for you/) !== null).toBe(!nightly);
    expect(screen.getByText(nightly ? 'Nightly prereleases install in these three hours, in the gym\'s timezone.'
      : 'Patch releases install in these three hours, in the gym\'s timezone.')).toBeDefined();
    expect(screen.queryByText(nightly ? /^Patch releases install/ : /^Nightly prereleases install/)).toBeNull();
  });
  it('says neither channel\'s summary until the setting has loaded, nor after it fails to load', async () => {
    const summaries = () => [screen.queryByText(/Minor and major releases always wait for you/), screen.queryByText(/installs by itself unless it changes the database/)];
    let answer: (value: unknown) => void = () => undefined;
    client.GET.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    stored = { ...stored, channel: 'nightly' };
    section();
    expect(await screen.findByText('Loading the update setting…')).toBeDefined();
    expect(summaries()).toEqual([null, null]);
    answer(reply(200, { data: stored }));
    expect(await screen.findByText(/installs by itself unless it changes the database/)).toBeDefined();
    cleanup();
    client.GET.mockResolvedValueOnce(reply(500));
    section();
    expect(await screen.findByText('Unable to load the update setting. Refresh to try again.')).toBeDefined();
    expect(summaries()).toEqual([null, null]);
  });
  it('turns automatic updates off and on with the current revision', async () => {
    const user = userEvent.setup();
    section();
    await user.click(await toggle());
    await waitFor(async () => expect((await toggle()).checked).toBe(false));
    expect(await screen.findByText('Saved.')).toBeDefined();
    await user.click(await toggle());
    await waitFor(async () => expect((await toggle()).checked).toBe(true));
    expect(client.PUT.mock.calls.map(([path, { body }]) => [path, body])).toEqual([
      ['/api/health/auto-update', { enabled: false, revision: 1 }], ['/api/health/auto-update', { enabled: true, revision: 2 }]]);
  });
  it('shows the stored nightly window and saves a new start hour with the current revision', async () => {
    stored = { ...stored, enabled: false, windowStart: 4 };
    const user = userEvent.setup();
    section();
    const select = await screen.findByRole('combobox', { name: 'Nightly update window' }) as HTMLSelectElement;
    expect(select.value).toBe('4');
    expect(select.selectedOptions[0]!.textContent).toBe('04:00–07:00');
    const options = [...select.options].map(option => option.textContent);
    expect(options).toHaveLength(22);
    expect([options[0], options.at(-1)]).toEqual(['00:00–03:00', '21:00–00:00']);
    await user.selectOptions(select, '21:00–00:00');
    await waitFor(async () => expect((await screen.findByRole('combobox', { name: 'Nightly update window' }) as HTMLSelectElement).value).toBe('21'));
    expect(await screen.findByText('Saved.')).toBeDefined();
    expect(client.PUT.mock.calls.map(([path, { body }]) => [path, body])).toEqual([
      ['/api/health/auto-update', { enabled: false, windowStart: 21, revision: 1 }]]);
    // The switch keeps the chosen window.
    await user.click(await toggle());
    await waitFor(() => expect(stored).toMatchObject({ enabled: true, windowStart: 21, revision: 3 }));
  });
  it('shows another owner\'s window instead of overwriting it', async () => {
    const user = userEvent.setup();
    section();
    const select = await screen.findByRole('combobox', { name: 'Nightly update window' });
    stored = { ...stored, windowStart: 0, revision: 2 };
    await user.selectOptions(select, '21:00–00:00');
    expect(await screen.findByText('Someone else changed this setting. It now shows their choice.')).toBeDefined();
    await waitFor(async () => expect((await screen.findByRole('combobox', { name: 'Nightly update window' }) as HTMLSelectElement).value).toBe('0'));
    expect(client.PUT).toHaveBeenCalledTimes(1);
  });
  it('shows another owner\'s change instead of overwriting it', async () => {
    const user = userEvent.setup();
    section();
    const box = await toggle();
    // Someone else turned it off meanwhile; this page still shows on.
    stored = { ...stored, enabled: false, revision: 2 };
    await user.click(box);
    expect(await screen.findByText('Someone else changed this setting. It now shows their choice.')).toBeDefined();
    await waitFor(async () => expect((await toggle()).checked).toBe(false));
    expect(client.PUT).toHaveBeenCalledTimes(1);
  });
  it('says another owner\'s change couldn\'t be loaded, and keeps the controls disabled until it is', async () => {
    const user = userEvent.setup();
    section();
    const box = await toggle();
    stored = { ...stored, enabled: false, revision: 2 };
    client.GET.mockResolvedValueOnce(reply(500));
    await user.click(box);
    expect(await screen.findByText("Someone else changed this setting, and it couldn't be loaded again")).toBeDefined();
    expect(screen.getByText("The switch and the window may not show their choice yet, so they're disabled until it loads.")).toBeDefined();
    expect(screen.queryByText('Someone else changed this setting. It now shows their choice.')).toBeNull();
    expect((await toggle()).checked).toBe(true);
    expect((await toggle()).disabled).toBe(true);
    expect((screen.getByRole('combobox', { name: 'Nightly update window' }) as HTMLSelectElement).disabled).toBe(true);
    expect(client.PUT).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Someone else changed this setting. It now shows their choice.')).toBeDefined();
    await waitFor(async () => expect((await toggle()).checked).toBe(false));
    expect((await toggle()).disabled).toBe(false);
    expect(screen.queryByText("Someone else changed this setting, and it couldn't be loaded again")).toBeNull();
  });
  it('says so when a save fails and keeps the saved value', async () => {
    client.PUT.mockResolvedValue(reply(500));
    const user = userEvent.setup();
    section();
    await user.click(await toggle());
    expect((await screen.findByRole('alert')).textContent).toBe('Unable to save. Try again.');
    expect((await toggle()).checked).toBe(true);
  });
  it('shows a skipped night and its reason on the health page tile', () => {
    const tile = healthTileSchema.parse({ id: 'automatic_updates', status: 'warning', checkedAt: '2026-11-03T16:30:00Z',
      message: 'Version v1.2.4 was not installed. The backup before the update failed. The next nightly check tries again.',
      details: { enabled: true, lastAttemptAt: '2026-11-03T16:05:00Z', result: 'skipped', fromVersion: 'v1.2.3', toVersion: 'v1.2.4' } });
    render(<HealthTiles tiles={[tile]}/>);
    expect(screen.getByRole('heading', { name: 'Automatic updates' })).toBeDefined();
    expect(screen.getByText('Needs attention')).toBeDefined();
    expect(screen.getByText(/The backup before the update failed/)).toBeDefined();
    expect(screen.getByText('Skipped')).toBeDefined();
    expect(screen.getByText('v1.2.4')).toBeDefined();
    expect(screen.getByText('Version not installed')).toBeDefined();
    expect(screen.getByText('Running version')).toBeDefined();
  });
  it("shows the tile's times as a date and time in the gym's timezone, not as ISO strings", () => {
    const tile = healthTileSchema.parse({ id: 'automatic_updates', status: 'healthy', checkedAt: '2026-11-12T00:30:00Z',
      message: 'Version v1.2.4 is the newest patch release.',
      details: { enabled: true, lastAttemptAt: '2026-11-12T00:20:31Z', result: 'up_to_date', fromVersion: 'v1.2.4', toVersion: null } });
    render(<HealthTiles tiles={[tile]} timezone="America/New_York"/>);
    expect(document.body.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    const attempt = screen.getByText(/^Nov 11, 2026, 7:20\sPM$/);
    expect(attempt.closest('time')?.getAttribute('dateTime')).toBe('2026-11-12T00:20:31Z');
    expect(screen.getByText(/7:30\sPM$/)).toBeDefined();
  });
  it('shows disk sizes with units, not byte counts', () => {
    const tile = healthTileSchema.parse({ id: 'disk', status: 'healthy', checkedAt: '2026-11-12T00:30:00Z', message: 'Free space.',
      details: { uploads: { totalBytes: 269_427_478_528, availableBytes: 999 }, backupStaging: null, sameFilesystem: false } });
    render(<HealthTiles tiles={[tile]}/>);
    expect(screen.getByText('Uploads volume capacity')).toBeDefined();
    expect(screen.getByText('269 GB')).toBeDefined();
    expect(screen.getByText('999 B')).toBeDefined();
    expect(document.body.textContent).not.toContain('269,427,478,528');
  });
  it('labels the versions for what the attempt did and leaves out a version it has none of', () => {
    const tile = (result: 'up_to_date' | 'updated' | 'rolled_back', toVersion: string | null) => healthTileSchema.parse({ id: 'automatic_updates',
      status: 'healthy', checkedAt: '2026-11-04T16:30:00Z', message: 'Version v1.2.4 is the newest patch release.',
      details: { enabled: true, lastAttemptAt: '2026-11-04T16:05:00Z', result, fromVersion: 'v1.2.4', toVersion } });
    render(<HealthTiles tiles={[tile('up_to_date', null)]}/>);
    expect(screen.getByText('Running version')).toBeDefined();
    expect(screen.getByText('Last check')).toBeDefined();
    expect(screen.queryByText('Updated version')).toBeNull();
    expect(screen.queryByText('Unknown')).toBeNull();
    cleanup();
    render(<HealthTiles tiles={[tile('updated', 'v1.2.5')]}/>);
    expect(screen.getByText('Previous version')).toBeDefined();
    expect(screen.getByText('Updated version')).toBeDefined();
    cleanup();
    render(<HealthTiles tiles={[{ ...tile('rolled_back', 'v1.2.5'), status: 'warning' }]}/>);
    expect(screen.getByText('Tried version')).toBeDefined();
    expect(screen.queryByText('Updated version')).toBeNull();
  });
  it('disables the switch where no timer reads it, and offers a retry when loading fails', async () => {
    stored = { ...stored, available: false };
    section();
    expect((await toggle()).disabled).toBe(true);
    expect((screen.getByRole('combobox', { name: 'Nightly update window' }) as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByText(/install that serves several gyms/).closest('[role="status"]')).not.toBeNull();
    cleanup();
    client.GET.mockResolvedValueOnce(reply(500));
    section();
    expect(await screen.findByText('Unable to load the update setting. Refresh to try again.')).toBeDefined();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect((await toggle()).checked).toBe(true);
  });
});
