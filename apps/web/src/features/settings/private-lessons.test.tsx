// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GymSettings, PrivateLessonSettings as Rules } from '@plaingym/shared/contracts';
import { bootstrapKey } from '../../app/context.js';
import { Route as SettingsRoute } from '../../routes/admin/settings/index.js';
import { createRegistries } from '../../lib/registries.js';
import { PrivateLessonSettings, privateLessonSettingsKey } from './private-lessons.js';
import { DropInSettings } from './drop-in.js';
import { gymSettingsKey } from './gym-settings.js';
import { holdTimeouts, stalledRequests } from './save-timeout.test-helper.js';
const SettingsPage = SettingsRoute.options.component!;

const client = vi.hoisted(() => ({ GET: vi.fn(), PATCH: vi.fn() }));
const billing = vi.hoisted(() => ({ charges: vi.fn() }));
const session = vi.hoisted(() => ({ roles: ['owner'] as string[] }));
vi.mock('../../lib/api.js', async (original) => ({ ...await original<typeof import('../../lib/api.js')>(), api: client, createApiClient: () => client }));
vi.mock('../billing/catalog/api.js', async (original) => ({ ...await original<typeof import('../billing/catalog/api.js')>(), billingClient: billing }));
vi.mock('../../app/context.js', async (original) => ({ ...await original<typeof import('../../app/context.js')>(),
  useBootstrap: () => ({ isPending: false, isError: false, data: { gym: { enabledModules: [] }, session: { roles: session.roles } } }) }));
// The page renders only this section, so the other sections' requests stay out of the test.
vi.mock('../../lib/registries.js', async (original) => {
  const actual = await original<typeof import('../../lib/registries.js')>();
  return { ...actual, createRegistries: () => {
    const registries = actual.createRegistries();
    const own = registries.settingsSections.all().filter((section) => section.id === 'settingsSections.settings.private-lessons');
    return { ...registries, settingsSections: { all: () => own, forModules: () => own } };
  } };
});

const id = (n: number) => '01900000-0000-7000-8000-' + String(n).padStart(12, '0');
const gym: GymSettings = { id: id(1), name: 'Gym', slug: 'gym', timezone: 'America/Vancouver', currency: 'CAD', address: {}, branding: {},
  websiteEnabled: false, existingSiteUrl: null, bookingWindowDays: 14, cancellationCutoffMinutes: 60, openMatCountsAsClass: false,
  billingEnabled: false, bankDebitsEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false, smsDailyCap: 1000, retryDays: [3, 7],
  dropInChargeTypeId: null, revision: 3, createdAt: '2026-10-26T12:00:00Z', updatedAt: '2026-10-26T12:00:00Z' };
const rules: Rules = { enabled: false, audience: 'anyone', paymentMode: 'online', waiversRequired: true, lateCancelKeeps: true,
  windowDays: 30, minNoticeHours: 12, cutoffHours: 24, stepMinutes: 30, revision: 3 };
const reply = (status: number, data?: unknown) => ({ response: { ok: status < 300, status }, data });
const path = '/api/settings/private-lessons';
const offHelp = 'Existing bookings, packs and credits stay. Staff can still cancel, refund and mark them.';
const conflict = 'The settings changed elsewhere. The latest values are shown; review your changes and save again.';
/** How many times the rules have been asked for. */
const reads = () => client.GET.mock.calls.filter(([url]) => url === path).length;
/** What the server holds; the gym and the private lesson rules share its revision. */
let stored: { gym: GymSettings; rules: Rules };
const move = (changes: Partial<Rules> = {}) => {
  const revision = stored.gym.revision + 1;
  stored = { gym: { ...stored.gym, revision }, rules: { ...stored.rules, ...changes, revision } };
};
let cache: QueryClient;
const start = (children = <PrivateLessonSettings/>) => render(<QueryClientProvider client={cache}>{children}</QueryClientProvider>);
const field = async (name: string) => await screen.findByRole('spinbutton', { name }) as HTMLInputElement;
const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
const radio = (group: string, name: string) => within(screen.getByRole('group', { name: group })).getByRole('radio', { name }) as HTMLInputElement;
const saveButton = () => screen.getByRole('button', { name: 'Save private lesson settings' });

beforeEach(() => {
  client.GET.mockReset(); client.PATCH.mockReset(); billing.charges.mockReset(); billing.charges.mockResolvedValue([]);
  session.roles = ['owner']; stored = { gym, rules };
  client.GET.mockImplementation(async (url: string) => reply(200, { data: url === path ? stored.rules : stored.gym }));
  client.PATCH.mockImplementation(async (url: string, { body }: { body: Record<string, unknown> & { revision: number } }) => {
    if (body.revision !== stored.gym.revision) return reply(409);
    const changes = Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'revision'));
    if (url === path) { move(changes); return reply(200, { data: stored.rules }); }
    move(); stored = { ...stored, gym: { ...stored.gym, ...changes } };
    return reply(200, { data: stored.gym });
  });
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(cleanup);

describe('private lesson settings', () => {
  it('registers a section for settings managers, shown while private lessons are off', () => {
    const [section] = createRegistries().settingsSections.forModules(new Set());
    expect(section).toMatchObject({ id: 'settingsSections.settings.private-lessons', enabled: true, labelKey: 'settings/private-lessons:title',
      permission: { kind: 'staff', capability: 'settings.manage' }, component: PrivateLessonSettings });
    expect(section).not.toHaveProperty('moduleId');
  });
  it.each(['owner', 'admin'])('shows the section to %s', async (role) => {
    session.roles = [role]; start(<SettingsPage/>);
    expect(await screen.findByRole('form', { name: 'Private lessons' })).toBeDefined();
  });
  it.each(['coach', 'front_desk'])('shows no section, and asks for nothing, for %s', (role) => {
    session.roles = [role]; start(<SettingsPage/>);
    expect(screen.queryByRole('heading', { name: 'Private lessons' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Private lessons' })).toBeNull();
    expect(client.GET).not.toHaveBeenCalled();
  });
  it('shows the saved rules with their help', async () => {
    start();
    expect((await field('Booking window (days ahead)')).value).toBe('30');
    expect((await field('Minimum notice (hours)')).value).toBe('12');
    expect((await field('Cancellation cutoff (hours before the start)')).value).toBe('24');
    expect((screen.getByRole('combobox', { name: 'Start-time step' }) as HTMLSelectElement).value).toBe('30');
    expect(box('Private lessons on').checked).toBe(false);
    expect(box('Require waivers at booking').checked).toBe(true);
    expect(box('A late cancellation keeps the payment').checked).toBe(true);
    expect(radio('Who books online', 'Anyone').checked).toBe(true);
    expect(radio('Payment', 'Online').checked).toBe(true);
    expect(screen.getByText('When billing isn\'t live, a booking that would pay online is confirmed with an invoice paid at the gym.')).toBeDefined();
    expect(screen.getByText('Changes apply to new bookings.')).toBeDefined();
    expect(screen.getByText(offHelp)).toBeDefined();
  });
  it('saves every rule against the revision it read, then saves again without a reload', async () => {
    const invalidate = vi.spyOn(cache, 'invalidateQueries'), user = userEvent.setup(); start();
    const days = await field('Booking window (days ahead)');
    await user.click(box('Private lessons on'));
    expect(screen.queryByText(offHelp)).toBeNull();
    await user.click(radio('Who books online', 'Members only'));
    await user.click(radio('Payment', 'Online or at the gym'));
    await user.click(box('Require waivers at booking'));
    await user.click(box('A late cancellation keeps the payment'));
    await user.clear(days); await user.type(days, '60');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Start-time step' }), '15');
    await user.click(saveButton());
    expect((await screen.findByRole('status')).textContent).toBe('Private lesson settings saved.');
    const body = { enabled: true, audience: 'members', paymentMode: 'online_or_gym', waiversRequired: false, lateCancelKeeps: false,
      windowDays: 60, minNoticeHours: 12, cutoffHours: 24, stepMinutes: 15 };
    expect(client.PATCH).toHaveBeenLastCalledWith(path, { signal: expect.any(AbortSignal), body: { ...body, revision: 3 } });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: bootstrapKey });
    expect(days.value).toBe('60');
    await user.click(box('Private lessons on'));
    await user.click(saveButton());
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenLastCalledWith(path,
      { signal: expect.any(AbortSignal), body: { ...body, enabled: false, revision: 4 } }));
    expect(screen.queryByText(/changed elsewhere/)).toBeNull();
  });
  it('says the settings changed elsewhere on a stale revision and shows the latest ones', async () => {
    const user = userEvent.setup(); start();
    const days = await field('Booking window (days ahead)');
    await user.clear(days); await user.type(days, '60');
    move({ windowDays: 90 });
    await user.click(saveButton());
    expect((await screen.findByRole('alert')).textContent).toBe(conflict);
    await vi.waitFor(() => expect(days.value).toBe('90'));
    await user.clear(days); await user.type(days, '45');
    await vi.waitFor(() => expect(saveButton()).toHaveProperty('disabled', false));
    await user.click(saveButton());
    expect((await screen.findByRole('status')).textContent).toBe('Private lesson settings saved.');
    expect(stored.rules).toMatchObject({ windowDays: 45, revision: 5 });
  });
  it('waits for the latest values after a stale save before saying they are shown', async () => {
    const answered = Promise.withResolvers<void>();
    let holding = false;
    client.GET.mockImplementation(async (url: string) => {
      if (url === path && holding) await answered.promise;
      return reply(200, { data: url === path ? stored.rules : stored.gym });
    });
    const user = userEvent.setup(); start();
    const days = await field('Booking window (days ahead)');
    await user.clear(days); await user.type(days, '60');
    move({ windowDays: 90 }); holding = true;
    await user.click(saveButton());
    // The gym settings have been read again, so the page is waiting on the rules alone.
    await vi.waitFor(() => expect(reads()).toBeGreaterThan(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(days.matches(':disabled')).toBe(true);
    expect(saveButton().matches(':disabled')).toBe(true);
    answered.resolve();
    expect((await screen.findByRole('alert')).textContent).toBe(conflict);
    await vi.waitFor(() => expect(days.value).toBe('90'));
    await vi.waitFor(() => expect(saveButton().matches(':disabled')).toBe(false));
    expect(days.matches(':disabled')).toBe(false);
  });
  it('says the latest values couldn\'t be loaded when the read after a stale save fails, until a retry succeeds', async () => {
    let failing = false;
    client.GET.mockImplementation(async (url: string) => url === path && failing ? reply(500)
      : reply(200, { data: url === path ? stored.rules : stored.gym }));
    const user = userEvent.setup(); start();
    const days = await field('Booking window (days ahead)');
    await user.clear(days); await user.type(days, '60');
    move({ windowDays: 90 }); failing = true;
    await user.click(saveButton());
    const unread = 'Someone else changed these settings, and the latest values couldn\'t be loaded.';
    expect(await screen.findByText(unread)).toBeDefined();
    // It takes the focus, so a reader down at the Save button sees it.
    await vi.waitFor(() => expect(document.activeElement?.textContent).toContain(unread));
    expect(screen.queryByText(/changed elsewhere/)).toBeNull();
    expect(days.matches(':disabled')).toBe(true);
    expect(saveButton().matches(':disabled')).toBe(true);
    const before = reads();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(reads()).toBeGreaterThan(before));
    await vi.waitFor(() => expect(cache.isFetching()).toBe(0));
    expect(screen.getByText(unread)).toBeDefined();
    expect(days.matches(':disabled')).toBe(true);
    failing = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(days.value).toBe('90'));
    await vi.waitFor(() => expect(saveButton().matches(':disabled')).toBe(false));
    expect(screen.queryByText(unread)).toBeNull();
    // The typed value was replaced, so the page still says the save was refused.
    expect((await screen.findByRole('alert')).textContent).toBe(conflict);
  });
  it('joins a rules read already in flight when a stale save is answered', async () => {
    const answered = Promise.withResolvers<void>(), refused = Promise.withResolvers<void>();
    let holding = false;
    client.GET.mockImplementation(async (url: string) => {
      if (url === path && holding) await answered.promise;
      return reply(200, { data: url === path ? stored.rules : stored.gym });
    });
    client.PATCH.mockImplementation(async () => { await refused.promise; return reply(409); });
    const user = userEvent.setup(); start();
    const days = await field('Booking window (days ahead)');
    await user.clear(days); await user.type(days, '60');
    await user.click(saveButton());
    await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalled());
    holding = true;
    // The gym stays at its revision, so nothing but the stale save asks for the rules after this read starts.
    void cache.refetchQueries({ queryKey: privateLessonSettingsKey });
    await vi.waitFor(() => expect(reads()).toBe(2));
    refused.resolve();
    await vi.waitFor(() => expect(client.GET.mock.calls.filter(([url]) => url !== path)).toHaveLength(2));
    await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
    expect(screen.queryByRole('alert')).toBeNull();
    answered.resolve();
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The settings changed elsewhere, so the private lesson settings weren’t saved. Check them and save again.');
    expect(reads()).toBe(2);
    expect(days.value).toBe('60');
    expect(days.matches(':disabled')).toBe(false);
  });
  it('keeps unsaved input when another section saves, and saves it against the new revision', async () => {
    const user = userEvent.setup(); start(<><PrivateLessonSettings/><DropInSettings/></>);
    const days = await field('Booking window (days ahead)');
    await user.clear(days); await user.type(days, '60');
    await user.click(await screen.findByRole('button', { name: 'Save drop-in fee' }));
    await screen.findByText('Drop-in fee saved.');
    await vi.waitFor(() => expect(client.GET.mock.calls.filter(([url]) => url === path)).toHaveLength(2));
    await vi.waitFor(() => expect(saveButton()).toHaveProperty('disabled', false));
    expect(days.value).toBe('60');
    await user.click(saveButton());
    expect(await screen.findByText('Private lesson settings saved.')).toBeDefined();
    expect(stored.rules).toMatchObject({ windowDays: 60, revision: 5 });
  });
  it('keeps unsaved input when only its own reread fails and is retried', async () => {
    let failing = false;
    client.GET.mockImplementation(async (url: string) => url === path && failing ? reply(500)
      : reply(200, { data: url === path ? stored.rules : stored.gym }));
    const user = userEvent.setup(); start(<><PrivateLessonSettings/><DropInSettings/></>);
    const days = await field('Booking window (days ahead)');
    await user.clear(days); await user.type(days, '60');
    failing = true;
    await user.click(await screen.findByRole('button', { name: 'Save drop-in fee' }));
    const retry = await screen.findByRole('button', { name: 'Try again' });
    failing = false;
    await user.click(retry);
    await vi.waitFor(() => expect(saveButton()).toHaveProperty('disabled', false));
    expect(days.value).toBe('60');
  });
  it('drops a field error when changed saved rules replace the input', async () => {
    const user = userEvent.setup(); start(<><PrivateLessonSettings/><DropInSettings/></>);
    const days = await field('Booking window (days ahead)');
    await user.clear(days); await user.type(days, '0');
    await user.click(saveButton());
    expect(days.getAttribute('aria-invalid')).toBe('true');
    stored = { ...stored, rules: { ...stored.rules, windowDays: 90 } };
    await user.click(await screen.findByRole('button', { name: 'Save drop-in fee' }));
    await vi.waitFor(() => expect(days.value).toBe('90'));
    await vi.waitFor(() => expect(days.getAttribute('aria-invalid')).toBe('false'));
    expect(screen.queryByText('Enter a whole number of days from 1 to 365.')).toBeNull();
  });
  it('reads the rules and the shell summary again after a save that times out', async () => {
    const timers = holdTimeouts(), invalidate = vi.spyOn(cache, 'invalidateQueries');
    try {
      client.PATCH.mockImplementation(stalledRequests().answer);
      const user = userEvent.setup(); start();
      await field('Booking window (days ahead)');
      await user.click(box('Private lessons on'));
      const before = timers.held();
      await user.click(saveButton());
      await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalled());
      expect(timers.held()).toBeGreaterThan(before);
      timers.expire();
      expect((await screen.findByRole('alert')).textContent).toContain('took too long');
      expect(invalidate).toHaveBeenCalledWith({ queryKey: bootstrapKey });
    } finally { timers.restore(); }
  });
  it('reads the shell summary again once a stale save shows a switch changed elsewhere', async () => {
    const answered = Promise.withResolvers<void>(), invalidate = vi.spyOn(cache, 'invalidateQueries');
    let holding = false;
    client.GET.mockImplementation(async (url: string) => {
      if (url === path && holding) await answered.promise;
      return reply(200, { data: url === path ? stored.rules : stored.gym });
    });
    const user = userEvent.setup(); start();
    await field('Booking window (days ahead)');
    move({ enabled: true }); holding = true;
    await user.click(saveButton());
    await vi.waitFor(() => expect(reads()).toBeGreaterThan(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: bootstrapKey });
    answered.resolve();
    expect((await screen.findByRole('alert')).textContent).toBe(conflict);
    await vi.waitFor(() => expect(box('Private lessons on').checked).toBe(true));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: bootstrapKey });
  });
  it('reads the shell summary again once a retry loads the rules after a stale save', async () => {
    const invalidate = vi.spyOn(cache, 'invalidateQueries');
    let failing = false;
    client.GET.mockImplementation(async (url: string) => url === path && failing ? reply(500)
      : reply(200, { data: url === path ? stored.rules : stored.gym }));
    const user = userEvent.setup(); start();
    await field('Booking window (days ahead)');
    move({ enabled: true }); failing = true;
    await user.click(saveButton());
    await screen.findByText('Someone else changed these settings, and the latest values couldn\'t be loaded.');
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: bootstrapKey });
    failing = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(box('Private lessons on').checked).toBe(true));
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: bootstrapKey }));
  });
  it('keeps the fields disabled after a save that times out until the latest values are in', async () => {
    const timers = holdTimeouts(), answered = Promise.withResolvers<void>();
    let holding = false;
    client.GET.mockImplementation(async (url: string) => {
      if (url === path && holding) await answered.promise;
      return reply(200, { data: url === path ? stored.rules : stored.gym });
    });
    try {
      client.PATCH.mockImplementation(stalledRequests().answer);
      const user = userEvent.setup(); start();
      const days = await field('Booking window (days ahead)');
      const before = timers.held();
      await user.click(saveButton());
      await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalled());
      expect(timers.held()).toBeGreaterThan(before);
      move({ windowDays: 90 }); holding = true;
      timers.expire();
      await vi.waitFor(() => expect(reads()).toBeGreaterThan(1));
      await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
      expect(screen.queryByText(/took too long/)).toBeNull();
      expect(days.matches(':disabled')).toBe(true);
      answered.resolve();
      expect((await screen.findByRole('alert')).textContent).toContain('took too long');
      await vi.waitFor(() => expect(days.value).toBe('90'));
      await vi.waitFor(() => expect(days.matches(':disabled')).toBe(false));
    } finally { timers.restore(); }
  });
  it('says the latest values couldn\'t be loaded when the read after a timed-out save fails, until a retry succeeds', async () => {
    const timers = holdTimeouts();
    let failing = false;
    client.GET.mockImplementation(async (url: string) => url === path && failing ? reply(500)
      : reply(200, { data: url === path ? stored.rules : stored.gym }));
    try {
      client.PATCH.mockImplementation(stalledRequests().answer);
      const user = userEvent.setup(); start();
      const days = await field('Booking window (days ahead)');
      const before = timers.held();
      await user.click(saveButton());
      await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalled());
      expect(timers.held()).toBeGreaterThan(before);
      move({ windowDays: 90 }); failing = true;
      timers.expire();
      const unread = 'The save took too long to answer and may still have gone through, and the latest values couldn\'t be loaded.';
      expect(await screen.findByText(unread)).toBeDefined();
      expect(screen.getByRole('button', { name: 'Try again' })).toBeDefined();
      expect(screen.queryByText(/before saving again/)).toBeNull();
      expect(days.matches(':disabled')).toBe(true);
      expect(saveButton().matches(':disabled')).toBe(true);
      failing = false;
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      await vi.waitFor(() => expect(days.value).toBe('90'));
      await vi.waitFor(() => expect(saveButton().matches(':disabled')).toBe(false));
      expect(days.matches(':disabled')).toBe(false);
      expect((await screen.findByRole('alert')).textContent).toBe(
        'The save took too long to answer and may still have gone through. Check the private lesson settings shown before saving again.');
      expect(screen.queryByText(unread)).toBeNull();
    } finally { timers.restore(); }
  });
  it('offers no save while the gym settings can\'t be read after a timed-out save, until a retry succeeds', async () => {
    const timers = holdTimeouts();
    let failing = false;
    client.GET.mockImplementation(async (url: string) => url !== path && failing ? reply(500)
      : reply(200, { data: url === path ? stored.rules : stored.gym }));
    try {
      client.PATCH.mockImplementation(stalledRequests().answer);
      const user = userEvent.setup(); start();
      const days = await field('Booking window (days ahead)');
      const before = timers.held();
      await user.click(saveButton());
      await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalled());
      expect(timers.held()).toBeGreaterThan(before);
      move({ windowDays: 90 }); failing = true;
      timers.expire();
      expect(await screen.findByText('The request failed. Please try again.')).toBeDefined();
      expect(screen.getByRole('button', { name: 'Try again' })).toBeDefined();
      expect(await screen.findByText(/took too long/)).toBeDefined();
      expect(days.matches(':disabled')).toBe(true);
      expect(saveButton().matches(':disabled')).toBe(true);
      expect(client.PATCH).toHaveBeenCalledTimes(1);
      failing = false;
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      await vi.waitFor(() => expect(days.matches(':disabled')).toBe(false));
      await vi.waitFor(() => expect(saveButton().matches(':disabled')).toBe(false));
    } finally { timers.restore(); }
  });
  it('keeps the fields disabled after a retry until the rules are read again too', async () => {
    const timers = holdTimeouts();
    let failing = false;
    client.GET.mockImplementation(async (url: string) => url !== path && failing ? reply(500)
      : reply(200, { data: url === path ? stored.rules : stored.gym }));
    try {
      client.PATCH.mockImplementation(stalledRequests().answer);
      const user = userEvent.setup(); start();
      const days = await field('Booking window (days ahead)');
      const before = timers.held();
      await user.click(saveButton());
      await vi.waitFor(() => expect(client.PATCH).toHaveBeenCalled());
      expect(timers.held()).toBeGreaterThan(before);
      move({ windowDays: 90 }); failing = true;
      timers.expire();
      expect(await screen.findByText('The request failed. Please try again.')).toBeDefined();
      expect(await screen.findByText(/took too long/)).toBeDefined();
      expect(days.matches(':disabled')).toBe(true);
      const rules = Promise.withResolvers<void>();
      failing = false;
      client.GET.mockImplementation(async (url: string) => url === path ? (await rules.promise, reply(200, { data: stored.rules }))
        : reply(200, { data: stored.gym }));
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      await vi.waitFor(() => expect(cache.getQueryState(gymSettingsKey)?.status).toBe('success'));
      await act(() => new Promise<void>((resolve) => { setTimeout(resolve); }));
      expect(days.matches(':disabled')).toBe(true);
      rules.resolve();
      await vi.waitFor(() => expect(days.matches(':disabled')).toBe(false));
      expect(days.value).toBe('90');
    } finally { timers.restore(); }
  });
  it('reads again when its first read answers after another section has saved', async () => {
    const answered = Promise.withResolvers<void>(), old = stored.rules;
    let reads = 0;
    client.GET.mockImplementation(async (url: string) => {
      if (url !== path) return reply(200, { data: stored.gym });
      if (++reads > 1) return reply(200, { data: stored.rules });
      await answered.promise;
      return reply(200, { data: old });
    });
    const user = userEvent.setup(); start(<><PrivateLessonSettings/><DropInSettings/></>);
    await user.click(await screen.findByRole('button', { name: 'Save drop-in fee' }));
    await screen.findByText('Drop-in fee saved.');
    answered.resolve();
    await field('Booking window (days ahead)');
    await vi.waitFor(() => expect(saveButton()).toHaveProperty('disabled', false));
    expect(reads).toBe(2);
    await user.click(saveButton());
    expect(await screen.findByText('Private lesson settings saved.')).toBeDefined();
  });
  it.each([['Booking window (days ahead)', '0', 'Enter a whole number of days from 1 to 365.'],
    ['Booking window (days ahead)', '366', 'Enter a whole number of days from 1 to 365.'],
    ['Minimum notice (hours)', '169', 'Enter a whole number of hours from 0 to 168.'],
    ['Cancellation cutoff (hours before the start)', '', 'Enter a whole number of hours from 0 to 168.']])(
    'refuses %s of "%s" before sending it', async (name, value, error) => {
      const user = userEvent.setup(); start();
      const input = await field(name);
      await user.clear(input); if (value) await user.type(input, value);
      await user.click(saveButton());
      expect((await screen.findByRole('alert')).textContent).toBe(error);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(client.PATCH).not.toHaveBeenCalled();
    });
  it('explains a failed save without private details, keeping the input', async () => {
    client.PATCH.mockResolvedValue(reply(500, { error: { message: 'private SQL error' } }));
    const user = userEvent.setup(); start();
    const days = await field('Booking window (days ahead)');
    await user.clear(days); await user.type(days, '60');
    await user.click(saveButton());
    expect((await screen.findByRole('alert')).textContent).toBe('The request failed. Please try again.');
    expect(days.value).toBe('60');
    expect(document.body.textContent).not.toContain('private SQL');
  });
  it('offers a retry when the settings fail to load', async () => {
    client.GET.mockImplementation(async (url: string) => url === path ? reply(500) : reply(200, { data: stored.gym }));
    const user = userEvent.setup(); start();
    const retry = await screen.findByRole('button', { name: 'Reload saved private lesson settings' });
    client.GET.mockImplementation(async (url: string) => reply(200, { data: url === path ? stored.rules : stored.gym }));
    await user.click(retry);
    expect(await field('Booking window (days ahead)')).toBeDefined();
  });
});
