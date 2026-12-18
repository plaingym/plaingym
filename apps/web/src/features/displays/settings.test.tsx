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

const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), DELETE: vi.fn() }));
vi.mock('../../lib/api.js', async (original) => ({ ...await original<typeof import('../../lib/api.js')>(), api: client }));
const demo = vi.hoisted(() => ({ mode: undefined as 'sandbox' | 'showcase' | undefined, status: 'ready' as 'pending' | 'error' | 'ready' }));
vi.mock('../demo/notice.js', async (original) => ({ ...await original<typeof import('../demo/notice.js')>(), useDemoMode: () => demo.mode,
  useDemoDiscoveryStatus: () => demo.status }));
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
beforeEach(() => {
  demo.mode = undefined; demo.status = 'ready';
  client.GET.mockReset(); client.POST.mockReset(); client.PUT.mockReset(); client.DELETE.mockReset();
});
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
      expect(screen.getByRole('alert').textContent).toContain('could not be loaded.');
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

describe('the QR codes in a demo', () => {
  it.each([['showcase', 'ready'], ['sandbox', 'ready'], [undefined, 'ready'], [undefined, 'pending'], [undefined, 'error']] as const)(
    'are offered on a private copy and a gym once discovery has answered; the links stay (%s, %s)', async (mode, status) => {
    demo.mode = mode; demo.status = status;
    const offered = status === 'ready' && mode !== 'showcase';
    const creed = { id: '01936f3e-0000-7000-8000-000000000001', title: 'Our creed', kind: 'text', body: 'Show up.', file: null, position: 0, revision: 1,
      createdAt: '2026-12-02T18:00:00.000Z' };
    client.GET.mockImplementation(async (path: string) => reply(200, path === '/api/displays/link' ? state(first, 1)
      : path === '/api/displays/leaderboard' ? { data: { enabled: true, includeMinors: false, style: 'podium', showPhotos: true, revision: 1, undatedMembers: 0 } } : { data: [creed] }));
    render();
    for (const address of [link(first), link(first) + '/leaderboard', link(first) + '/documents/' + creed.id]) {
      expect((await screen.findByText(address)).tagName).toBe('CODE');
    }
    for (const name of ['Open display', 'Open leaderboard', 'Open']) expect(screen.getByRole('link', { name })).toBeDefined();
    const codes = offered ? ['QR code of the display link', 'QR code of the leaderboard page', 'QR code of Our creed'] : [];
    expect(screen.queryAllByRole('img').map((image) => image.getAttribute('alt'))).toEqual(codes);
    // Nothing tells of a code that isn't there: the help that names the PDF's QR code is offered only with the codes.
    expect(screen.queryAllByRole('button', { name: 'More about Documents' })).toHaveLength(offered ? 1 : 0);
    expect(screen.queryAllByText(/QR code/)).toHaveLength(0);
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
  describe('the timers\' addresses', () => {
    const timer = { id: '019a0000-0000-7000-8000-000000000001', name: 'Sparring', rounds: 5, roundSeconds: 300, restSeconds: 60,
      prepSeconds: 10, warningSeconds: 10, publicKey: 'k'.repeat(22), run: { status: 'idle', startedAt: null, elapsedMs: 0, revision: 1 },
      revision: 1, createdAt: '2026-12-02T18:00:00Z' };
    const serve = (timers: () => Promise<unknown>) => client.GET.mockImplementation((path: string) => path === '/api/timers' ? timers()
      : path === '/api/displays/link' ? Promise.resolve(reply(200, state(first, 1))) : new Promise(() => {}));
    const list = (...data: unknown[]) => () => Promise.resolve(reply(200, { data, serverTime: '2026-12-02T18:00:00Z' }));
    const box = () => screen.queryByRole('checkbox', { name: 'Also change timer addresses' }) as HTMLInputElement | null;
    const confirm = () => within(screen.getByRole('dialog')).getByRole('button', { name: 'Make a new link' }) as HTMLButtonElement;

    it('changes them only when ticked, by keyboard, and starts unticked each time', async () => {
      serve(list(timer));
      client.POST.mockResolvedValue(reply(200, state(second, 2)));
      const user = userEvent.setup(); render();
      const open = await screen.findByRole('button', { name: 'Regenerate' });
      await user.click(open);
      const offered = await screen.findByRole('checkbox', { name: 'Also change timer addresses' });
      expect((offered as HTMLInputElement).checked).toBe(false);
      expect(document.getElementById(offered.getAttribute('aria-describedby')!)!.textContent).toContain('opened again');
      offered.focus();
      await user.keyboard(' ');
      expect(box()!.checked).toBe(true);
      // A ticked box is a change, so closing asks first.
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
      await user.click(screen.getByRole('button', { name: 'Discard changes' }));
      await user.click(open);
      await waitFor(() => expect(box()).not.toBeNull());
      expect(box()!.checked).toBe(false);
      await user.click(box()!);
      confirm().focus();
      await user.keyboard('{Enter}');
      expect(client.POST).toHaveBeenCalledWith('/api/displays/link', { body: { revision: 1, changeTimerAddresses: true } });
      expect(await screen.findByText(/New display link and timer addresses made/)).toBeDefined();
    });
    it('shows no box when the gym has no timers', async () => {
      serve(list());
      client.POST.mockResolvedValue(reply(200, state(second, 2)));
      const user = userEvent.setup(); render();
      await user.click(await screen.findByRole('button', { name: 'Regenerate' }));
      await waitFor(() => expect(confirm().disabled).toBe(false));
      expect(box()).toBeNull();
      await user.click(confirm());
      expect(client.POST).toHaveBeenCalledWith('/api/displays/link', { body: { revision: 1 } });
    });
    it('waits for the timers before the confirm can be pressed', async () => {
      let answer!: (value: unknown) => void;
      serve(() => new Promise((resolve) => { answer = resolve; }));
      const user = userEvent.setup(); render();
      await user.click(await screen.findByRole('button', { name: 'Regenerate' }));
      expect(confirm().disabled).toBe(true);
      expect(box()).toBeNull();
      await act(async () => { answer(await list(timer)()); });
      expect(confirm().disabled).toBe(false);
      expect(box()).not.toBeNull();
    });
    it('offers the box when the timers cannot be read', async () => {
      serve(() => Promise.reject(new Error('down')));
      const user = userEvent.setup(); render();
      await user.click(await screen.findByRole('button', { name: 'Regenerate' }));
      await waitFor(() => expect(box()).not.toBeNull());
      expect(confirm().disabled).toBe(false);
    });
    it('is not offered when turning the link off', async () => {
      serve(list(timer));
      const user = userEvent.setup(); render();
      await user.click(await screen.findByRole('button', { name: 'Turn off' }));
      expect(box()).toBeNull();
      expect(client.GET).not.toHaveBeenCalledWith('/api/timers');
    });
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
  it('offers a Try again that only reads when the read after a conflict fails', async () => {
    let reads = 0;
    client.GET.mockImplementation((path: string) => {
      if (path !== '/api/displays/link') return new Promise(() => {});
      reads += 1;
      return Promise.resolve(reads === 2 ? reply(500) : reply(200, reads === 1 ? state(null, 0) : state(second, 3)));
    });
    client.POST.mockResolvedValue(reply(409, { error: { code: 'conflict' } }));
    const user = userEvent.setup(); render();
    await user.click(await screen.findByRole('button', { name: 'Create display link' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The display link could not be loaded.Try again');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(link(second))).toBeDefined();
    // The read that works still says the change was refused, so the link shown isn't taken for its result.
    expect(screen.getByRole('alert').textContent).toBe('The display link was changed somewhere else. It has been reloaded.');
    expect(client.POST).toHaveBeenCalledTimes(1);
  });
  it.each([['is read again', true], ['cannot be read again', false]])(
    'sends the revision a gym\'s first document made, when the link %s', async (_name, readable) => {
      // As the server answers: no display settings until the first document makes them, at revision 1.
      const creed = { id: '01936f3e-0000-7000-8000-000000000001', title: 'Our creed', kind: 'text', body: 'Show up.', file: null, position: 0, revision: 1,
        createdAt: '2026-12-02T18:00:00.000Z' };
      let added = false;
      client.GET.mockImplementation(async (path: string) => {
        if (path === '/api/displays/link') return added && !readable ? reply(500) : reply(200, state(null, added ? 1 : 0));
        if (path === '/api/displays/leaderboard') return reply(200, { data: { enabled: false, includeMinors: false, style: 'podium', showPhotos: true, revision: added ? 1 : 0, undatedMembers: 0 } });
        return reply(200, { data: added ? [creed] : [] });
      });
      client.POST.mockImplementation(async (path: string, { body }: { body: { revision?: number } }) => {
        if (path === '/api/displays/documents') { added = true; return reply(201, { data: creed }); }
        return body.revision === 1 ? reply(200, state(first, 2)) : reply(409, { error: { code: 'conflict' } });
      });
      const user = userEvent.setup(); render();
      await user.click(await screen.findByRole('button', { name: 'Add a document' }));
      const dialog = within(screen.getByRole('dialog'));
      await user.type(dialog.getByLabelText('Title'), 'Our creed');
      await user.type(dialog.getByLabelText('Text', { selector: 'textarea' }), 'Show up.');
      await user.click(dialog.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText('Document added.')).toBeDefined();
      expect(screen.queryByRole('alert')).toBeNull();
      if (!readable) return;
      await user.click(screen.getByRole('button', { name: 'Create display link' }));
      expect(client.POST).toHaveBeenLastCalledWith('/api/displays/link', { body: { revision: 1 } });
      expect(await screen.findByText('Display link created.')).toBeDefined();
    });
  it('moves focus to the error of a change the person made', async () => {
    client.GET.mockImplementation((path: string) => path === '/api/displays/link' ? Promise.resolve(reply(200, state(null, 0))) : new Promise(() => {}));
    client.POST.mockResolvedValue(reply(500));
    const user = userEvent.setup(); render();
    await user.click(await screen.findByRole('button', { name: 'Create display link' }));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(alert));
  });
  it('offers Try again for a link that cannot load, by keyboard, and moves focus to a failure of that', async () => {
    let reads = 0;
    client.GET.mockImplementation((path: string) => {
      if (path !== '/api/displays/link') return new Promise(() => {});
      return Promise.resolve(++reads < 3 ? reply(500) : reply(200, state(first, 1)));
    });
    const user = userEvent.setup(); render();
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(document.activeElement).toBe(document.body);
    await user.tab();
    expect(document.activeElement).toBe(retry);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(reads).toBe(2));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(alert));
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(link(first))).toBeDefined();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Gym displays' }));
  });
  it('shows a safe error when the link cannot load', async () => {
    client.GET.mockRejectedValue(new Error('private details'));
    render();
    expect((await screen.findByRole('alert')).textContent).toBe('The display link could not be loaded.Try again');
    expect(document.body.textContent).not.toContain('private details');
  });
});

describe('after the read of the link that follows a gym\'s first document has failed', () => {
  const creed = { id: '01936f3e-0000-7000-8000-000000000001', title: 'Our creed', kind: 'text', body: 'Show up.', file: null, position: 0, revision: 1,
    createdAt: '2026-12-02T18:00:00.000Z' };
  /** Answers as the server does: no display settings until the first document makes them, at revision 1. */
  function gym() {
    const server = { revision: 0, token: null as string | null, enabled: false, added: false, failures: 1 };
    const leaderboard = () => reply(200, { data: { enabled: server.enabled, includeMinors: false, style: 'podium', showPhotos: true, revision: server.revision, undatedMembers: 0 } });
    const refusal = () => reply(409, { error: { code: 'conflict' } });
    client.GET.mockImplementation(async (path: string) => {
      if (path === '/api/displays/link') return server.added && server.failures-- > 0 ? reply(500) : reply(200, state(server.token, server.revision));
      if (path === '/api/displays/leaderboard') return leaderboard();
      return reply(200, { data: server.added ? [creed] : [] });
    });
    client.POST.mockImplementation(async (path: string, { body }: { body: { revision?: number } }) => {
      if (path === '/api/displays/documents') { server.added = true; server.revision = 1; return reply(201, { data: creed }); }
      if (body.revision !== server.revision) return refusal();
      server.token = second; server.revision += 1;
      return reply(200, state(server.token, server.revision));
    });
    client.PUT.mockImplementation(async (_path: string, { body }: { body: { revision: number; enabled: boolean } }) => {
      if (body.revision !== server.revision) return refusal();
      server.enabled = body.enabled; server.revision += 1;
      return leaderboard();
    });
    return server;
  }
  async function addDocument() {
    const user = userEvent.setup(); render();
    const panel = within(await screen.findByRole('region', { name: 'Weekly leaderboard' }));
    await panel.findByRole('checkbox', { name: 'Show the leaderboard' });
    await user.click(await screen.findByRole('button', { name: 'Add a document' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.type(dialog.getByLabelText('Title'), 'Our creed');
    await user.type(dialog.getByLabelText('Text', { selector: 'textarea' }), 'Show up.');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Document added.')).toBeDefined();
    const createLink = async () => {
      await user.click(screen.getByRole('button', { name: 'Create display link' }));
    };
    const saveLeaderboard = async () => {
      await user.click(panel.getByRole('checkbox', { name: 'Show the leaderboard' }));
      await user.click(panel.getByRole('button', { name: 'Save' }));
    };
    return { user, panel, createLink, saveLeaderboard };
  }
  it('keeps the leaderboard\'s Save off while the link is read again, then saves the change', async () => {
    const server = gym();
    server.failures = 0;
    const answer = client.GET.getMockImplementation()!;
    let release: (() => void) | undefined;
    client.GET.mockImplementation(async (path: string) => {
      if (path !== '/api/displays/link' || !server.added) return answer(path);
      await new Promise<void>((resolve) => { release = resolve; });
      return answer(path);
    });
    const { panel, saveLeaderboard } = await addDocument();
    await saveLeaderboard();
    expect(panel.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
    expect(client.PUT).not.toHaveBeenCalled();
    await act(async () => { release!(); });
    await waitFor(() => expect(panel.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false));
    expect(panel.getByRole('checkbox', { name: 'Show the leaderboard' })).toHaveProperty('checked', true);
    await userEvent.click(panel.getByRole('button', { name: 'Save' }));
    expect(await panel.findByText('Leaderboard settings saved.')).toBeDefined();
    expect(server).toMatchObject({ enabled: true, revision: 2 });
  });
  it.each(['the link', 'the leaderboard'])('changes %s first, then the other, with no refusal', async (which) => {
    const server = gym();
    const { createLink, saveLeaderboard } = await addDocument();
    const actions = [[createLink, 'Display link created.'], [saveLeaderboard, 'Leaderboard settings saved.']] as const;
    for (const [act, done] of which === 'the link' ? actions : [actions[1], actions[0]]) {
      await act();
      expect(await screen.findByText(done)).toBeDefined();
      expect(screen.queryByRole('alert')).toBeNull();
    }
    expect(server).toMatchObject({ token: second, enabled: true, revision: 3 });
  });
  it('still refuses to create a link somebody else has made since', async () => {
    const server = gym();
    const { createLink } = await addDocument();
    Object.assign(server, { token: first, revision: 2 });
    await createLink();
    expect((await screen.findByRole('alert')).textContent).toBe('The display link was changed somewhere else. It has been reloaded.');
    expect(screen.getByText(link(first))).toBeDefined();
    expect(client.POST).not.toHaveBeenCalledWith('/api/displays/link', expect.anything());
  });
  it('still refuses a leaderboard save over one somebody else has made since', async () => {
    const server = gym();
    const { panel, saveLeaderboard } = await addDocument();
    // Somebody else turned the leaderboard on: ticking the box here would then save it off again.
    Object.assign(server, { enabled: true, revision: 2 });
    await saveLeaderboard();
    expect(await panel.findByText('The display settings were changed somewhere else. They have been reloaded.')).toBeDefined();
    expect(client.PUT).not.toHaveBeenCalled();
    expect(panel.getByRole('checkbox', { name: 'Show the leaderboard' })).toHaveProperty('checked', true);
  });
  it('changes nothing while the link still cannot be read, and keeps the unsaved change', async () => {
    const server = gym();
    server.failures = 3;
    const { user, panel, createLink, saveLeaderboard } = await addDocument();
    await createLink();
    expect((await screen.findByRole('alert')).textContent).toBe('The request failed. Try again.');
    await saveLeaderboard();
    expect(await panel.findByText('The request failed. Try again.')).toBeDefined();
    expect(client.PUT).not.toHaveBeenCalled();
    expect(client.POST).toHaveBeenCalledTimes(1);
    expect(panel.getByRole('checkbox', { name: 'Show the leaderboard' })).toHaveProperty('checked', true);
    await user.click(panel.getByRole('button', { name: 'Save' }));
    expect(await panel.findByText('Leaderboard settings saved.')).toBeDefined();
    expect(server.enabled).toBe(true);
  });
  it.each(['link', 'leaderboard'])('keeps the link\'s buttons off while a leaderboard save reads the %s first', async (held) => {
    const server = gym();
    const { createLink, saveLeaderboard } = await addDocument();
    const answer = client.GET.getMockImplementation()!;
    let release: (() => void) | undefined;
    client.GET.mockImplementation(async (path: string) => {
      if (path !== '/api/displays/' + held || release) return answer(path);
      await new Promise<void>((resolve) => { release = resolve; });
      return answer(path);
    });
    await saveLeaderboard();
    expect(screen.getByRole('button', { name: 'Create display link' })).toHaveProperty('disabled', true);
    await createLink();
    await act(async () => { release!(); });
    expect(await screen.findByText('Leaderboard settings saved.')).toBeDefined();
    expect(client.POST).not.toHaveBeenCalledWith('/api/displays/link', expect.anything());
    await createLink();
    expect(await screen.findByText('Display link created.')).toBeDefined();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(server).toMatchObject({ token: second, enabled: true, revision: 3 });
  });
  it('keeps the leaderboard\'s Save off while a link change is sent, and the unsaved change', async () => {
    const server = gym();
    server.failures = 0;
    const { user, panel, createLink } = await addDocument();
    const answer = client.POST.getMockImplementation()!;
    let release: (() => void) | undefined;
    client.POST.mockImplementation(async (path: string, options: unknown) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return answer(path, options);
    });
    const save = () => panel.getByRole('button', { name: 'Save' });
    await user.click(panel.getByRole('checkbox', { name: 'Show the leaderboard' }));
    await waitFor(() => expect(save()).toHaveProperty('disabled', false));
    await createLink();
    expect(save()).toHaveProperty('disabled', true);
    await act(async () => { release!(); });
    await waitFor(() => expect(save()).toHaveProperty('disabled', false));
    await user.click(save());
    expect(await panel.findByText('Leaderboard settings saved.')).toBeDefined();
    expect(server).toMatchObject({ token: second, enabled: true, revision: 3 });
  });
  it('keeps a saved leaderboard when an older read of it answers after the save', async () => {
    const server = gym();
    const { panel, saveLeaderboard } = await addDocument();
    const answer = client.GET.getMockImplementation()!;
    let reads = 0, release: (() => void) | undefined;
    client.GET.mockImplementation(async (path: string) => {
      if (path !== '/api/displays/leaderboard') return answer(path);
      const read = ++reads;
      // The save's own read, taking a moment as a request does: somebody else made the link since the link was read.
      if (read === 1) {
        Object.assign(server, { token: first, revision: 2 });
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // The panel's read, started as the link's revision moved: it answers late, with what was there before the save.
      if (read === 2) {
        const old = reply(200, { data: { enabled: false, includeMinors: false, style: 'podium', showPhotos: true, revision: 1, undatedMembers: 0 } });
        return new Promise((resolve) => { release = () => resolve(old); });
      }
      return answer(path);
    });
    await saveLeaderboard();
    expect(await panel.findByText('Leaderboard settings saved.')).toBeDefined();
    await act(async () => { release!(); });
    expect(panel.queryByText('The display settings were changed somewhere else. They have been reloaded.')).toBeNull();
    expect(panel.getByRole('checkbox', { name: 'Show the leaderboard' })).toHaveProperty('checked', true);
  });
});
