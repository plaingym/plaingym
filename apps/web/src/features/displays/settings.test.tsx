// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render as baseRender, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { canStaff, type StaffRole } from '@plaingym/shared';
import { ShellServicesContext } from '../../app/context.js';
import { createRegistries } from '../../lib/registries.js';
import { sectionHashLifetimeMs, useSectionHash } from '../settings/section-hash.js';
import { GymDisplaysSettings } from './settings.js';

const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), DELETE: vi.fn() }));
vi.mock('../../lib/api.js', async (original) => ({ ...await original<typeof import('../../lib/api.js')>(), api: client }));
function render(content: ReactNode = <GymDisplaysSettings/>) {
  const services = ({ signInWithPassword: async () => {}, requestMagicLink: async () => {}, signOut: async () => {}, loadBootstrap: async () => ({
    gym: { id: 'gym', name: 'Gym', timezone: 'America/Los_Angeles', currency: 'USD', enabledModules: [] },
    session: null, login: { password: true, magicLink: false } }) });
  return baseRender(<QueryClientProvider client={new QueryClient()}><ShellServicesContext.Provider value={services}>
    {content}</ShellServicesContext.Provider></QueryClientProvider>);
}
/** A section a link opened, with Gym displays below it. */
function LinkedPage() {
  useSectionHash('linked', true);
  return <div><section id="linked" tabIndex={-1}>Linked</section><GymDisplaysSettings/></div>;
}
const first = 'A'.repeat(43), second = 'B'.repeat(42) + '_';
const reply = (status: number, data?: unknown) => ({ response: { ok: status < 300, status }, data });
const state = (token: string | null, revision: number) => ({ data: { link: token ? { token, createdAt: '2026-12-02T18:00:00Z' } : null, revision } });
const link = (token: string) => window.location.origin + '/display/' + token;
beforeEach(() => { client.GET.mockReset(); client.POST.mockReset(); client.DELETE.mockReset(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

describe('a settings link above Gym displays', () => {
  it.each(['link', 'leaderboard', 'documents'])('stays on its section when the %s read fails after it has landed', async (late) => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '#linked');
    let fail!: () => void;
    const failure = new Promise((_resolve, reject) => { fail = () => reject(new Error('down')); });
    client.GET.mockImplementation((path: string) => {
      if (path === '/api/displays/' + late) return failure;
      if (path === '/api/displays/link') return Promise.resolve(reply(200, state(first, 1)));
      return new Promise(() => {});
    });
    const original = HTMLElement.prototype.scrollIntoView, scrolled: string[] = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { scrolled.push(this.id || this.getAttribute('role') || ''); };
    try {
      render(<LinkedPage/>);
      await act(() => vi.advanceTimersByTimeAsync(sectionHashLifetimeMs + 100));
      expect(document.activeElement?.id).toBe('linked');
      scrolled.length = 0;
      await act(async () => { fail(); await vi.advanceTimersByTimeAsync(100); });
      expect(screen.getByRole('alert').textContent).toContain('The request failed');
      expect(document.activeElement?.id).toBe('linked');
      expect(scrolled).toEqual([]);
    } finally { HTMLElement.prototype.scrollIntoView = original; }
  });
});

describe('settings sections for gym displays and timers', () => {
  const visible = (role: StaffRole) => createRegistries().settingsSections.all()
    .filter((entry) => entry.enabled && entry.permission.kind === 'staff' && canStaff([role], entry.permission.capability))
    .map((entry) => entry.id);
  it('shows Timers to coaches and Gym displays only to owners and admins; front desk sees neither', () => {
    for (const role of ['owner', 'admin'] as const) {
      expect(visible(role)).toEqual(expect.arrayContaining(['settingsSections.displays.link', 'settingsSections.timers.settings']));
    }
    expect(visible('coach')).toContain('settingsSections.timers.settings');
    expect(visible('coach')).not.toContain('settingsSections.displays.link');
    expect(visible('front_desk')).not.toContain('settingsSections.timers.settings');
    expect(visible('front_desk')).not.toContain('settingsSections.displays.link');
  });
});

describe('the display link', () => {
  it('creates the link and shows its address, QR code and open link', async () => {
    client.GET.mockResolvedValue(reply(200, state(null, 0)));
    client.POST.mockResolvedValue(reply(200, state(first, 1)));
    const user = userEvent.setup(); render();
    await user.click(await screen.findByRole('button', { name: 'Create display link' }));
    expect(client.POST).toHaveBeenCalledWith('/api/displays/link', { body: { revision: 0 } });
    expect(await screen.findByText(link(first))).toBeDefined();
    expect((screen.getByAltText('QR code of the display link') as HTMLImageElement).src.startsWith('data:image/svg+xml')).toBe(true);
    expect(screen.getByRole('link', { name: 'Open display' }).getAttribute('href')).toBe(link(first));
    expect(screen.getByText('Display link created.')).toBeDefined();
  });
  it('regenerates only after the confirm and shows the new address', async () => {
    client.GET.mockResolvedValue(reply(200, state(first, 1)));
    client.POST.mockResolvedValue(reply(200, state(second, 2)));
    const user = userEvent.setup(); render();
    await user.click(await screen.findByRole('button', { name: 'Regenerate' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/stop working at once/)).toBeDefined();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(client.POST).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Regenerate' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Make a new link' }));
    expect(client.POST).toHaveBeenCalledWith('/api/displays/link', { body: { revision: 1 } });
    expect(await screen.findByText(link(second))).toBeDefined();
    expect(screen.queryByText(link(first))).toBeNull();
  });
  it('turns the link off after the confirm', async () => {
    client.GET.mockResolvedValue(reply(200, state(first, 1)));
    client.DELETE.mockResolvedValue(reply(200, state(null, 2)));
    const user = userEvent.setup(); render();
    await user.click(await screen.findByRole('button', { name: 'Turn off' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Turn off the link' }));
    expect(client.DELETE).toHaveBeenCalledWith('/api/displays/link', { body: { revision: 1 } });
    expect(await screen.findByText('Display link turned off.')).toBeDefined();
    expect(screen.queryByText(link(first))).toBeNull();
    expect(screen.getByRole('button', { name: 'Create display link' })).toBeDefined();
  });
  it('reloads the link after a change made somewhere else', async () => {
    client.GET.mockResolvedValueOnce(reply(200, state(first, 1))).mockResolvedValue(reply(200, state(second, 3)));
    client.POST.mockResolvedValue(reply(409, { error: { code: 'conflict' } }));
    const user = userEvent.setup(); render();
    await user.click(await screen.findByRole('button', { name: 'Regenerate' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Make a new link' }));
    expect(await screen.findByText(/changed somewhere else/)).toBeDefined();
    expect(screen.getByText(link(second))).toBeDefined();
  });
  it('moves focus to the error of a change the person made', async () => {
    client.GET.mockImplementation((path: string) => path === '/api/displays/link' ? Promise.resolve(reply(200, state(null, 0))) : new Promise(() => {}));
    client.POST.mockResolvedValue(reply(500));
    const user = userEvent.setup(); render();
    await user.click(await screen.findByRole('button', { name: 'Create display link' }));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(alert));
  });
  it('shows a safe error when the link cannot load', async () => {
    client.GET.mockRejectedValue(new Error('private details'));
    render();
    expect((await screen.findByRole('alert')).textContent).toContain('The request failed');
    expect(document.body.textContent).not.toContain('private details');
  });
});
