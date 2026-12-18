// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LeaderboardDisplaySettings } from './leaderboard.settings.js';

const client = vi.hoisted(() => ({ GET: vi.fn(), PUT: vi.fn() }));
vi.mock('../../lib/api.js', async (original) => ({ ...await original<typeof import('../../lib/api.js')>(), api: client }));
const token = 'A'.repeat(43);
const reply = (status: number, data?: unknown) => ({ response: { ok: status < 300, status }, data });
const settings = (enabled: boolean, includeMinors: boolean, revision: number, style = 'podium', showPhotos = true, undatedMembers = 0) =>
  ({ data: { enabled, includeMinors, style, showPhotos, revision, undatedMembers } });
const kept = { style: 'podium', showPhotos: true };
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
    expect(client.PUT).toHaveBeenCalledWith('/api/displays/leaderboard', { body: { enabled: true, includeMinors: false, ...kept, revision: 3 } });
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
    expect(screen.getByText(/without a birth date counts as under 18, even when they pay for themselves, unless a payer's portal login is linked to them/)).toBeDefined();
    await user.click(minors);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(client.PUT).toHaveBeenCalledWith('/api/displays/leaderboard', { body: { enabled: true, includeMinors: true, ...kept, revision: 1 } });
    expect(((await screen.findByRole('checkbox', { name: 'Include members under 18' })) as HTMLInputElement).checked).toBe(true);
  });
  it('says how many members a missing birth date leaves out, only while members under 18 are, and never saves the count', async () => {
    client.GET.mockResolvedValue(reply(200, settings(true, false, 1, 'podium', true, 1200)));
    client.PUT.mockResolvedValue(reply(200, settings(true, true, 2, 'podium', true, 1200)));
    const user = userEvent.setup(), note = /left out because they have no birth date/;
    render(<LeaderboardDisplaySettings token={token} revision={1} onRevision={() => {}}/>);
    expect((await screen.findByText(note)).textContent).toBe('1,200 members are left out because they have no birth date.');
    await user.click(screen.getByRole('checkbox', { name: 'Include members under 18' }));
    expect(screen.queryByText(note)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(client.PUT).toHaveBeenCalledWith('/api/displays/leaderboard', { body: { enabled: true, includeMinors: true, ...kept, revision: 1 } });
    cleanup();
    client.GET.mockResolvedValue(reply(200, settings(true, false, 1, 'podium', true, 1)));
    render(<LeaderboardDisplaySettings token={token} revision={1} onRevision={() => {}}/>);
    expect((await screen.findByText(note)).textContent).toBe('1 member is left out because they have no birth date.');
    cleanup();
    client.GET.mockResolvedValue(reply(200, settings(true, false, 1)));
    render(<LeaderboardDisplaySettings token={token} revision={1} onRevision={() => {}}/>);
    await screen.findByRole('checkbox', { name: 'Include members under 18' });
    expect(screen.queryByText(note)).toBeNull();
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
    expect(client.PUT).toHaveBeenLastCalledWith('/api/displays/leaderboard', { body: { enabled: false, includeMinors: true, ...kept, revision: 5 } });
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
    expect(client.PUT).toHaveBeenCalledWith('/api/displays/leaderboard', { body: { enabled: false, includeMinors: true, ...kept, revision: 4 } });
    expect(await screen.findByText('Leaderboard settings saved.')).toBeDefined();
    expect(onRevision).toHaveBeenLastCalledWith(5);
  });
  it('picks the board style from six choices, each with its help, and saves it keeping the stored photo switch', async () => {
    client.GET.mockResolvedValue(reply(200, settings(true, false, 2, 'podium', false)));
    client.PUT.mockResolvedValue(reply(200, settings(true, false, 3, 'race', false)));
    const onRevision = vi.fn(), user = userEvent.setup();
    render(<LeaderboardDisplaySettings token={token} revision={2} onRevision={onRevision}/>);
    const group = await screen.findByRole('group', { name: 'Board style' });
    const radios = within(group).getAllByRole('radio') as HTMLInputElement[];
    expect(radios.map((radio) => radio.value)).toEqual(['list', 'podium', 'pips', 'week_grid', 'race', 'pulse']);
    for (const [index, name] of ['List', 'Podium', 'Pips', 'Week grid', 'Race', 'Gym pulse'].entries())
      expect(within(group).getByRole('radio', { name })).toBe(radios[index]);
    expect((within(group).getByRole('radio', { name: 'Podium' }) as HTMLInputElement).checked).toBe(true);
    const race = within(group).getByRole('radio', { name: 'Race' });
    expect(race.getAttribute('aria-describedby')).toBe('leaderboard-style-race-help');
    expect(screen.getByText('Bars that grow through the week as places change.')).toBeDefined();
    // Phone first: the choices stack, each a full-width touch target, two columns from the sm breakpoint.
    expect(group.querySelector('div.grid')!.className).toMatch(/^grid min-w-0 gap-2 sm:grid-cols-2$/);
    for (const radio of radios) expect(radio.closest('label')!.className).toMatch(/\bmin-h-11\b.*\bmin-w-0\b/);
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    // A click anywhere on the choice picks it.
    await user.click(screen.getByText('Bars that grow through the week as places change.'));
    expect((race as HTMLInputElement).checked).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(client.PUT).toHaveBeenCalledWith('/api/displays/leaderboard',
      { body: { enabled: true, includeMinors: false, style: 'race', showPhotos: false, revision: 2 } });
    expect(await screen.findByText('Leaderboard settings saved.')).toBeDefined();
    expect(onRevision).toHaveBeenLastCalledWith(3);
    expect((within(group).getByRole('radio', { name: 'Race' }) as HTMLInputElement).checked).toBe(true);
  });
  it('turns member photos off and on with the switch, explaining whose photo shows, as a full-width touch target', async () => {
    client.GET.mockResolvedValue(reply(200, settings(true, false, 4)));
    client.PUT.mockResolvedValueOnce(reply(200, settings(true, false, 5, 'podium', false)))
      .mockResolvedValueOnce(reply(200, settings(true, false, 6, 'podium', true)));
    const onRevision = vi.fn(), user = userEvent.setup();
    const { rerender } = render(<LeaderboardDisplaySettings token={token} revision={4} onRevision={onRevision}/>);
    const photos = await screen.findByRole('checkbox', { name: 'Show member photos' }) as HTMLInputElement;
    expect(photos.checked).toBe(true);
    expect(photos.getAttribute('aria-describedby')).toBe('leaderboard-photos-hint');
    expect(screen.getByText(/photo shows only while they have one and have opted in to showing it/)).toBeDefined();
    // Phone first: the whole row is the touch target, at least 44 px tall.
    expect(photos.closest('label')!.className).toMatch(/\bflex\b.*\bmin-h-11\b/);
    await user.click(photos);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(client.PUT).toHaveBeenLastCalledWith('/api/displays/leaderboard',
      { body: { enabled: true, includeMinors: false, style: 'podium', showPhotos: false, revision: 4 } });
    expect(await screen.findByText('Leaderboard settings saved.')).toBeDefined();
    expect(onRevision).toHaveBeenLastCalledWith(5);
    rerender(<LeaderboardDisplaySettings token={token} revision={5} onRevision={onRevision}/>);
    const off =screen.getByRole('checkbox', { name: 'Show member photos' }) as HTMLInputElement;
    expect(off.checked).toBe(false);
    await user.click(off);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(client.PUT).toHaveBeenLastCalledWith('/api/displays/leaderboard',
      { body: { enabled: true, includeMinors: false, style: 'podium', showPhotos: true, revision: 5 } });
    expect(onRevision).toHaveBeenLastCalledWith(6);
  });
  it('shows an error when the settings cannot load, leaving focus where it is', async () => {
    client.GET.mockResolvedValue(reply(500));
    render(<LeaderboardDisplaySettings token={token} revision={0} onRevision={() => {}}/>);
    expect((await screen.findByRole('alert')).textContent).toBe('The leaderboard settings could not be loaded.Try again');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });
  it('offers Try again for settings that cannot load, by keyboard, and moves focus to a failure of that', async () => {
    client.GET.mockResolvedValueOnce(reply(500)).mockResolvedValueOnce(reply(500)).mockResolvedValue(reply(200, settings(false, false, 1)));
    const user = userEvent.setup();
    render(<LeaderboardDisplaySettings token={token} revision={1} onRevision={() => {}}/>);
    const first = await screen.findByRole('button', { name: 'Try again' });
    await user.tab();
    expect(document.activeElement).toBe(first);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(client.GET).toHaveBeenCalledTimes(2));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(alert));
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('checkbox', { name: 'Show the leaderboard' })).toBeDefined();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Weekly leaderboard' }));
  });
  it('keeps Save off while it reads the settings for the link\'s new revision, then saves from that revision', async () => {
    let answer!: (value: unknown) => void;
    client.GET.mockResolvedValueOnce(reply(200, settings(true, false, 1)))
      .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    client.PUT.mockResolvedValue(reply(200, settings(false, false, 3)));
    const user = userEvent.setup();
    const view = render(<LeaderboardDisplaySettings token={token} revision={1} onRevision={() => {}}/>);
    await user.click(await screen.findByRole('checkbox', { name: 'Show the leaderboard' }));
    const button = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    view.rerender(<LeaderboardDisplaySettings token={token} revision={2} onRevision={() => {}}/>);
    expect(button.disabled).toBe(true);
    await act(async () => { answer(reply(200, settings(true, false, 2))); });
    expect(button.disabled).toBe(false);
    await user.click(button);
    expect(client.PUT).toHaveBeenCalledWith('/api/displays/leaderboard', { body: { enabled: false, includeMinors: false, ...kept, revision: 2 } });
    expect(await screen.findByText('Leaderboard settings saved.')).toBeDefined();
  });
  it.each(['before', 'after'])('reads again when the link changes during the first load, whose answer comes %s the new one', async (order) => {
    const answers: ((value: unknown) => void)[] = [];
    client.GET.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    client.PUT.mockResolvedValue(reply(200, settings(false, false, 3)));
    const user = userEvent.setup();
    const view = render(<LeaderboardDisplaySettings token={token} revision={1} onRevision={() => {}}/>);
    view.rerender(<LeaderboardDisplaySettings token={token} revision={2} onRevision={() => {}}/>);
    expect(answers).toHaveLength(2);
    const old = () => act(async () => { answers[0]!(reply(200, settings(false, false, 1))); });
    if (order === 'before') {
      await old();
      expect(screen.queryByRole('checkbox')).toBeNull();
    }
    await act(async () => { answers[1]!(reply(200, settings(true, false, 2))); });
    if (order === 'after') await old();
    const enabled = screen.getByRole('checkbox', { name: 'Show the leaderboard' }) as HTMLInputElement;
    expect(enabled.checked).toBe(true);
    await user.click(enabled);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(client.PUT).toHaveBeenCalledWith('/api/displays/leaderboard', { body: { enabled: false, includeMinors: false, ...kept, revision: 2 } });
  });
  it('keeps Save off and offers Try again when the read for the link\'s new revision fails', async () => {
    client.GET.mockResolvedValueOnce(reply(200, settings(true, false, 1))).mockResolvedValueOnce(reply(500))
      .mockResolvedValue(reply(200, settings(true, false, 2)));
    const user = userEvent.setup();
    const view = render(<LeaderboardDisplaySettings token={token} revision={1} onRevision={() => {}}/>);
    const enabled = await screen.findByRole('checkbox', { name: 'Show the leaderboard' }) as HTMLInputElement;
    await user.click(enabled);
    view.rerender(<LeaderboardDisplaySettings token={token} revision={2} onRevision={() => {}}/>);
    const retry = await screen.findByRole('button', { name: 'Try again' });
    const button = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await user.click(retry);
    await waitFor(() => expect(button.disabled).toBe(false));
    // The saved settings didn't change, so the unsaved change is still there.
    expect(enabled.checked).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it.each([['changed elsewhere', true], ['unchanged', false]])(
    'offers a Try again that only reads when the read after a conflict fails (settings %s)', async (_name, changed) => {
      client.GET.mockResolvedValueOnce(reply(200, settings(false, false, 1))).mockResolvedValueOnce(reply(500))
        .mockResolvedValueOnce(reply(200, settings(false, changed, 5)));
      client.PUT.mockResolvedValue(reply(409));
      const user = userEvent.setup();
      render(<LeaderboardDisplaySettings token={token} revision={1} onRevision={() => {}}/>);
      await user.click(await screen.findByRole('checkbox', { name: 'Show the leaderboard' }));
      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect((await screen.findByRole('alert')).textContent).toBe('The leaderboard settings could not be loaded.Try again');
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(client.GET).toHaveBeenCalledTimes(3);
      expect(client.PUT).toHaveBeenCalledTimes(1);
      const enabled = screen.getByRole('checkbox', { name: 'Show the leaderboard' }) as HTMLInputElement;
      if (changed) expect((await screen.findByRole('alert')).textContent).toContain('changed somewhere else');
      else await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      // The unsaved change stays only when what was saved didn't change.
      expect(enabled.checked).toBe(!changed);
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(changed);
    });
  it('moves focus to the error of a save the person made', async () => {
    client.GET.mockResolvedValue(reply(200, settings(false, false, 1)));
    client.PUT.mockResolvedValue(reply(500));
    const user = userEvent.setup();
    render(<LeaderboardDisplaySettings token={token} revision={1} onRevision={() => {}}/>);
    await user.click(await screen.findByRole('checkbox', { name: 'Show the leaderboard' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(alert));
  });
});
