// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LeaderboardDisplaySettings } from './leaderboard.settings.js';

const client = vi.hoisted(() => ({ GET: vi.fn(), PUT: vi.fn() }));
vi.mock('../../lib/api.js', async (original) => ({ ...await original<typeof import('../../lib/api.js')>(), api: client }));
const token = 'A'.repeat(43);
const reply = (status: number, data?: unknown) => ({ response: { ok: status < 300, status }, data });
const settings = (enabled: boolean, includeMinors: boolean, revision: number) => ({ data: { enabled, includeMinors, revision } });
const page = window.location.origin + '/display/' + token + '/leaderboard';
beforeEach(() => { client.GET.mockReset(); client.PUT.mockReset(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('the leaderboard settings panel', () => {
  it('turns the leaderboard on with the shared revision and then shows its page and QR code', async () => {
    client.GET.mockResolvedValue(reply(200, settings(false, false, 3)));
    client.PUT.mockResolvedValue(reply(200, settings(true, false, 4)));
    const onRevision = vi.fn(), user = userEvent.setup();
    render(<LeaderboardDisplaySettings token={token} revision={3} onRevision={onRevision}/>);
    const enabled = await screen.findByRole('checkbox', { name: 'Show the leaderboard' });
    expect(client.GET).toHaveBeenCalledWith('/api/displays/leaderboard');
    expect(screen.queryByRole('link', { name: 'Open leaderboard' })).toBeNull();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(enabled);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(client.PUT).toHaveBeenCalledWith('/api/displays/leaderboard', { body: { enabled: true, includeMinors: false, revision: 3 } });
    expect(await screen.findByText('Leaderboard settings saved.')).toBeDefined();
    expect(onRevision).toHaveBeenLastCalledWith(4);
    expect(screen.getByRole('link', { name: 'Open leaderboard' }).getAttribute('href')).toBe(page);
    expect(screen.getByText(page)).toBeDefined();
    expect((screen.getByAltText('QR code of the leaderboard page') as HTMLImageElement).src.startsWith('data:image/svg+xml')).toBe(true);
  });
  it('includes members under 18 and explains how a member without a birth date counts', async () => {
    client.GET.mockResolvedValue(reply(200, settings(true, false, 1)));
    client.PUT.mockResolvedValue(reply(200, settings(true, true, 2)));
    const user = userEvent.setup();
    render(<LeaderboardDisplaySettings token={token} revision={1} onRevision={() => {}}/>);
    const minors = await screen.findByRole('checkbox', { name: 'Include members under 18' });
    expect(minors.getAttribute('aria-describedby')).toBe('leaderboard-minors-hint');
    expect(screen.getByText(/without a birth date counts as under 18 unless they pay for themselves/)).toBeDefined();
    await user.click(minors);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(client.PUT).toHaveBeenCalledWith('/api/displays/leaderboard', { body: { enabled: true, includeMinors: true, revision: 1 } });
    expect(((await screen.findByRole('checkbox', { name: 'Include members under 18' })) as HTMLInputElement).checked).toBe(true);
  });
  it('says the display link is needed while the leaderboard is on without one', async () => {
    client.GET.mockResolvedValue(reply(200, settings(true, false, 1)));
    render(<LeaderboardDisplaySettings token={null} revision={1} onRevision={() => {}}/>);
    expect(await screen.findByText('Create the display link above to show the leaderboard on a screen.')).toBeDefined();
    expect(screen.queryByRole('link', { name: 'Open leaderboard' })).toBeNull();
  });
  it('reloads after a conflict and says so, without giving the link a revision it has not loaded', async () => {
    client.GET.mockResolvedValueOnce(reply(200, settings(false, false, 1))).mockResolvedValueOnce(reply(200, settings(true, true, 5)));
    client.PUT.mockResolvedValueOnce(reply(409)).mockResolvedValueOnce(reply(200, settings(false, true, 6)));
    const onRevision = vi.fn(), user = userEvent.setup();
    render(<LeaderboardDisplaySettings token={token} revision={1} onRevision={onRevision}/>);
    await user.click(await screen.findByRole('checkbox', { name: 'Show the leaderboard' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('The display settings were changed somewhere else. They have been reloaded.')).toBeDefined();
    expect((screen.getByRole('checkbox', { name: 'Include members under 18' }) as HTMLInputElement).checked).toBe(true);
    // The link still shows what it loaded at revision 1, so it must keep that revision and refuse its own next change.
    await user.click(screen.getByRole('checkbox', { name: 'Show the leaderboard' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(client.PUT).toHaveBeenLastCalledWith('/api/displays/leaderboard', { body: { enabled: false, includeMinors: true, revision: 5 } });
    expect(await screen.findByText('Leaderboard settings saved.')).toBeDefined();
    expect(onRevision).not.toHaveBeenCalled();
  });
  it('reloads when the link\'s revision moves, dropping unsaved changes only if the settings changed elsewhere', async () => {
    client.GET.mockResolvedValueOnce(reply(200, settings(true, false, 1)))
      .mockResolvedValueOnce(reply(200, settings(true, false, 2))).mockResolvedValueOnce(reply(200, settings(true, true, 4)));
    client.PUT.mockResolvedValue(reply(200, settings(false, true, 5)));
    const onRevision = vi.fn(), user = userEvent.setup();
    const view = render(<LeaderboardDisplaySettings token={token} revision={1} onRevision={onRevision}/>);
    const enabled = await screen.findByRole('checkbox', { name: 'Show the leaderboard' }) as HTMLInputElement;
    await user.click(enabled);
    // The link changed itself (2): the leaderboard settings are the same, so the unsaved change stays.
    view.rerender(<LeaderboardDisplaySettings token={token} revision={2} onRevision={onRevision}/>);
    await vi.waitFor(() => expect(client.GET).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(enabled.checked).toBe(false));
    expect(screen.queryByText(/changed somewhere else/)).toBeNull();
    // The link reloaded after a conflict (4): someone included members under 18, so the panel shows that instead.
    view.rerender(<LeaderboardDisplaySettings token={token} revision={4} onRevision={onRevision}/>);
    expect(await screen.findByText('The display settings were changed somewhere else. They have been reloaded.')).toBeDefined();
    expect(enabled.checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: 'Include members under 18' }) as HTMLInputElement).checked).toBe(true);
    await user.click(enabled);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(client.PUT).toHaveBeenCalledWith('/api/displays/leaderboard', { body: { enabled: false, includeMinors: true, revision: 4 } });
    expect(await screen.findByText('Leaderboard settings saved.')).toBeDefined();
    expect(onRevision).toHaveBeenLastCalledWith(5);
  });
  it('shows an error when the settings cannot load', async () => {
    client.GET.mockResolvedValue(reply(500));
    render(<LeaderboardDisplaySettings token={token} revision={0} onRevision={() => {}}/>);
    expect(await screen.findByText('The request failed. Try again.')).toBeDefined();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});
