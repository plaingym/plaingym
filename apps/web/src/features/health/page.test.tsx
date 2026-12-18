// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import type { StaffRole } from '@plaingym/shared';
import type { ShellBootstrap } from '../../app/services.js';
import { healthTileIds, healthTileSchema, maxDismissedChargeRuns, type HealthTile } from '@plaingym/shared/contracts';
import { HealthPage, HealthTiles, bytesLabel, durationLabel } from './page.js';
import { useBootstrap } from '../../app/context.js';
import { api } from '../../lib/api.js';
import { loadLanguage } from '../../lib/i18n.js';
vi.mock('../../app/context.js', () => ({ useBootstrap: vi.fn() }));
vi.mock('../../lib/api.js', () => ({ api: { GET: vi.fn(), POST: vi.fn() } }));
const checkedAt = '2026-10-22T12:00:00Z';
const tiles = (failing = false): HealthTile[] => healthTileIds.map((id) => ({ id, status: failing && id === 'last_charge_run' ? 'error' : 'not_configured', details: null, checkedAt: null, message: 'Not set up' }));
function bootstrap(roles: StaffRole[] = ['owner'], gymId = 'gym-a', testInstall = false) {
  const data: ShellBootstrap = { gym: { id: gymId, name: 'Academy', timezone: 'UTC', currency: 'USD', enabledModules: [] }, session: { userId: 'owner', displayName: 'Test User', roles, member: false }, login: { password: true, magicLink: false },
    ...(testInstall ? { testInstall } : {}) };
  vi.mocked(useBootstrap).mockReturnValue(new QueryObserver(new QueryClient(), { queryKey: ['bootstrap'], queryFn: async () => data, initialData: data }).getCurrentResult());
}
function start() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><HealthPage/></QueryClientProvider>);
  return { ...view, client };
}
const ok = (data: unknown) => ({ response: new Response(), data }) as never;
const GET = vi.mocked(api.GET) as unknown as ReturnType<typeof vi.fn>, POST = vi.mocked(api.POST) as unknown as ReturnType<typeof vi.fn>;
/** Serve the tiles, and the open charge failure reports from `reports` (read again after every dismissal); the charge-run tile reports failures while any report is open. */
function serve(reports: () => unknown[] = () => []) {
  GET.mockImplementation(async (path: string) => ok(path === '/api/health/charge-failures' ? { data: reports() }
    : path === '/api/health/backups' ? { data: { available: true, configured: true, pruningHeld: false, revision: 1, manual: null } }
    : { data: { generatedAt: checkedAt, tiles: tiles(reports().length > 0) } }));
}
const healthCalls = () => GET.mock.calls.filter(([path]) => path === '/api/health').length;
beforeEach(() => { bootstrap(); serve(); });
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe('health page', () => {
  it('shows the exhausted effects tile and reads its invoice list only while it reports an error', async () => {
    GET.mockImplementation(async (path: string) => ok(path === '/api/health/effect-failures' ? { data: [{
      effectId: '00000000-0000-4000-8000-000000000001', invoiceId: '00000000-0000-4000-8000-000000000002',
      number: 73, kind: 'receipt', refund: null, exhaustedAt: checkedAt,
    }] } : path === '/api/health/backups' ? { data: { available: false, configured: false, pruningHeld: false, revision: 1, manual: null } }
      : { data: { generatedAt: checkedAt, tiles: tiles().map(tile => tile.id === 'invoice_effects'
        ? { ...tile, status: 'error', checkedAt, message: 'Invoice work needs attention', details: { exhausted: 1 } } : tile) } }));
    start();
    expect(await screen.findByRole('heading', { name: 'Invoice effects' })).toBeDefined();
    expect(await screen.findByRole('link', { name: 'Invoice #73' })).toBeDefined();
    expect(GET).toHaveBeenCalledWith('/api/health/effect-failures', expect.objectContaining({ cache: 'no-store' }));
  });
  it('names the damaged rollback snapshot even when pruning has resumed', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const backup = healthTileSchema.parse({ id: 'last_backup', status: 'warning', checkedAt, message: 'Backup check',
      details: { latestRestorableAt: checkedAt, ageSeconds: 0, overdue: false, retainedBytes: 100, retentionBudgetBytes: 1000,
        pruningStopped: false, keyReminder: true, damagedGuardSnapshot: id } });
    render(<HealthTiles tiles={[backup]}/>);
    expect(screen.getByText(`Rollback snapshot ${id} is damaged and cannot be restored.`, { exact: false }).textContent).toContain('30 days');
    expect(document.body.textContent).not.toContain('health/status:');
  });
  it('renders a missing rollback notice beside a recent restorable snapshot without exposing the detail key', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const backup = healthTileSchema.parse({ id: 'last_backup', status: 'warning', checkedAt,
      message: 'The rollback snapshot is missing and cannot be restored.',
      details: { latestRestorableAt: checkedAt, ageSeconds: 0, overdue: false, retainedBytes: 100, retentionBudgetBytes: 1000,
        pruningStopped: false, keyReminder: true, missingGuardSnapshot: id } });
    render(<HealthTiles tiles={[backup]}/>);
    expect(screen.getByText('Needs attention')).toBeDefined();
    expect(screen.getByText('The rollback snapshot is missing and cannot be restored.')).toBeDefined();
    expect(screen.getByText(`Rollback snapshot ${id} named by the active schema guard is missing`, { exact: false }).textContent).toContain('another verified backup');
    expect(document.body.textContent).not.toContain('health/status:');
    expect(document.body.textContent).not.toContain('missingGuardSnapshot');
  });
  it('renders every contracted tile in order, including not set up tiles', async () => {
    start();
    expect(await screen.findByRole('heading', { name: 'System health' })).toBeDefined();
    await waitFor(() => expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(healthTileIds.length));
    expect(screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.id)).toEqual(healthTileIds.map((id) => 'health-' + id));
    expect(api.GET).toHaveBeenCalledWith('/api/health', expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(healthCalls()).toBe(2));
  });
  it('links the updating guide under the update tile, whatever the update check says', async () => {
    start();
    await waitFor(() => expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(healthTileIds.length));
    const card = document.getElementById('health-update_available')!.closest('[aria-labelledby="health-update_available"]') as HTMLElement;
    const link = within(card).getByRole('link', { name: 'Updating guide' });
    expect(link.getAttribute('href')).toBe('https://github.com/plaingym/plaingym/blob/main/docs/updating.md');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noreferrer');
    // Only that tile has it.
    expect(screen.getAllByRole('link', { name: 'Updating guide' })).toHaveLength(1);
  });
  it.each(['healthy', 'warning', 'error', 'not_configured', 'unavailable'] as const)('renders %s with text, safe details, source link and key reminder', (status) => {
    const backup = healthTileSchema.parse({ id: 'last_backup', status, checkedAt, message: 'Backup check',
      details: { latestRestorableAt: checkedAt, ageSeconds: 60, overdue: false, retainedBytes: 100, retentionBudgetBytes: 1000, pruningStopped: false, keyReminder: true } });
    const version = healthTileSchema.parse({ id: 'version', status, checkedAt, message: 'Version check', details: { version: '0.1.0', sourceUrl: 'https://example.test/source/v0.1.0' } });
    render(<HealthTiles tiles={[backup, version]}/>);
    expect(screen.getByText(/Keep your backup private key safe/)).toBeDefined();
    expect(screen.getByText('Snapshot age').parentElement!.querySelector('dd')!.textContent).toBe('1 minute');
    expect(screen.getByText('Storage used').parentElement!.querySelector('dd')!.textContent).toBe('100 B');
    expect(screen.getByRole('link', { name: 'Source code' }).getAttribute('href')).toBe('https://example.test/source/v0.1.0');
    expect(document.body.textContent).not.toContain('health/status:');
  });
  it.each([['nightly', 'Nightly prereleases'], ['stable', 'Stable releases']] as const)('names the %s channel on the update tile', (channel, name) => {
    const update = healthTileSchema.parse({ id: 'update_available', status: 'healthy', checkedAt, message: 'Update check',
      details: { currentVersion: '1.1.0', latestVersion: '1.2.0-nightly.3', available: false, releaseUrl: 'https://github.com/plaingym/plaingym/releases/tag/v1.2.0-nightly.3', channel } });
    render(<HealthTiles tiles={[update]}/>);
    expect(screen.getByText('Update channel').parentElement!.querySelector('dd')!.textContent).toBe(name);
  });
  it("links a nightly prerelease's source code at its tag", () => {
    const source = 'https://github.com/plaingym/plaingym/tree/v1.2.0-nightly.3';
    render(<HealthTiles tiles={[healthTileSchema.parse({ id: 'version', status: 'healthy', checkedAt, message: 'Version check', details: { version: '1.2.0-nightly.3', sourceUrl: source } })]}/>);
    expect(screen.getByRole('link', { name: 'Source code' }).getAttribute('href')).toMatch(/\/tree\/v1\.2\.0-nightly\.3$/);
  });
  it('displays safe load errors and permits retry', async () => {
    GET.mockRejectedValueOnce(new Error('private SQL password'));
    start();
    expect((await screen.findByRole('alert')).textContent).toContain('Unable to load system health');
    expect(document.body.textContent).not.toContain('private SQL');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByRole('heading', { name: 'Email' });
  });
  const readFailed = "The latest health check couldn't be read";
  const retryRead = () => within(screen.getByText(readFailed).closest('[role="alert"]') as HTMLElement).getByRole('button', { name: 'Try again' });
  it('says when a background read of the tiles fails, and keeps the tiles', async () => {
    const { client } = start();
    const email = await screen.findByRole('heading', { name: 'Email' });
    const key = ['health', 'gym-a'];
    await waitFor(() => expect(client.getQueryState(key)?.status).toBe('success'));
    expect(screen.queryByText(readFailed)).toBeNull();
    await act(() => client.fetchQuery({ queryKey: key, queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
    await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
    expect(client.getQueryState(key)?.status).toBe('error');
    expect(client.getQueryData(key)).toBeDefined();
    expect(screen.getByText(readFailed)).toBeDefined();
    expect(screen.getByText('These tiles are from an earlier check, so they may be out of date.')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Email' })).toBe(email);
    const reads = healthCalls();
    fireEvent.click(retryRead());
    await waitFor(() => expect(screen.queryByText(readFailed)).toBeNull());
    expect(healthCalls()).toBeGreaterThan(reads);
  });
  it("says when Refresh can't read the tiles", async () => {
    start();
    await screen.findByRole('heading', { name: 'Email' });
    const served = GET.getMockImplementation() as (path: string, ...rest: unknown[]) => Promise<unknown>;
    GET.mockImplementation(async (path: string, ...rest: unknown[]) => path === '/api/health' ? Promise.reject(new Error('offline')) : served(path, ...rest));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText(readFailed);
    expect(screen.getByRole('heading', { name: 'Email' })).toBeDefined();
    GET.mockImplementation(served);
    fireEvent.click(retryRead());
    await waitFor(() => expect(screen.queryByText(readFailed)).toBeNull());
  });
  /** Makes one read hang until `giveUp` ends the time limit the page put on it, as an unanswered fetch would. */
  function silentRead(hung = '/api/health') {
    const limit = new AbortController(), timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
    const served = GET.getMockImplementation() as (path: string) => Promise<unknown>;
    GET.mockImplementation((path: string, options: { signal: AbortSignal }) => path !== hung ? served(path)
      : new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason))));
    return { timeout, giveUp: () => act(async () => { limit.abort(new DOMException('timed out', 'TimeoutError')); }), restore: () => { timeout.mockRestore(); GET.mockImplementation(served); } };
  }
  const refresh = () => screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement;
  /** Whether Refresh says it is off. It is never `disabled`, which would drop the keyboard focus. */
  const reading = () => { expect(refresh().disabled).toBe(false); return refresh().getAttribute('aria-disabled') === 'true'; };
  it('keeps the focus on Refresh through a read and a poll, and ignores a press while one runs', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      start();
      await screen.findByRole('heading', { name: 'Email' });
      const served = GET.getMockImplementation() as (path: string) => Promise<unknown>;
      let answer!: () => Promise<void>;
      GET.mockImplementation((path: string) => path !== '/api/health' ? served(path)
        : new Promise(resolve => { answer = () => act(async () => { resolve(await served(path)); }); }));
      const button = refresh();
      act(() => button.focus());
      fireEvent.click(button);
      await waitFor(() => expect(reading()).toBe(true));
      const calls = healthCalls();
      fireEvent.click(button);
      expect(healthCalls()).toBe(calls);
      expect(document.activeElement).toBe(button);
      await answer();
      await waitFor(() => expect(reading()).toBe(false));
      expect(document.activeElement).toBe(button);
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(healthCalls()).toBe(calls + 1);
      expect(reading()).toBe(true);
      expect(document.activeElement).toBe(button);
      await answer();
      await waitFor(() => expect(reading()).toBe(false));
      expect(document.activeElement).toBe(button);
    } finally { vi.useRealTimers(); }
  });
  it('gives up on a first read that never answers', async () => {
    const silent = silentRead();
    try {
      start();
      expect(reading()).toBe(true);
      expect(silent.timeout).toHaveBeenCalledWith(15_000);
      await silent.giveUp();
      expect((await screen.findByRole('alert')).textContent).toContain('Unable to load system health');
      expect(reading()).toBe(false);
    } finally { silent.restore(); }
  });
  it('gives up on a later read that never answers, and says the tiles are old', async () => {
    start();
    await screen.findByRole('heading', { name: 'Email' });
    const silent = silentRead();
    try {
      fireEvent.click(refresh());
      await waitFor(() => expect(reading()).toBe(true));
      await silent.giveUp();
      await screen.findByText(readFailed);
      expect(reading()).toBe(false);
      expect(screen.getByRole('heading', { name: 'Email' })).toBeDefined();
    } finally { silent.restore(); }
  });
  it.each([
    ['/api/health/charge-failures', 'Loading failed charges…', 'Unable to load the failed charges.'],
    ['/api/health/effect-failures', 'Loading invoice effects…', 'Invoice effects could not be loaded.'],
    ['/api/health/backups', 'Loading backup actions…', 'Unable to check backup actions.'],
  ])('gives up on a read of %s that never answers, and offers it again', async (path, loading, failed) => {
    const failing = tiles().map(tile => tile.id === 'last_charge_run' || tile.id === 'invoice_effects' ? { ...tile, status: 'error' as const } : tile);
    GET.mockImplementation(async (read: string) => ok(read === '/api/health' ? { data: { generatedAt: checkedAt, tiles: failing } }
      : read === '/api/health/backups' ? { data: { available: true, configured: true, pruningHeld: false, revision: 1, manual: null } }
      : { data: [] }));
    const silent = silentRead(path);
    try {
      start();
      await screen.findByText(loading);
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      expect(silent.timeout).toHaveBeenCalledWith(15_000);
      await silent.giveUp();
      const alert = within((await screen.findByText(failed)).closest('[role="alert"]') as HTMLElement);
      silent.restore();
      const reads = () => GET.mock.calls.filter(([read]) => read === path).length, before = reads();
      fireEvent.click(alert.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(screen.queryByText(failed)).toBeNull());
      expect(reads()).toBe(before + 1);
    } finally { silent.restore(); }
  });
  describe('keyboard focus on the failed read\'s retry', () => {
    // A browser drops the focus to the body when the focused button turns off. jsdom keeps it there, and ignores blur()
    // on a button that is off, so the button is turned on for the blur.
    const dropFocus = () => {
      const button = document.activeElement as HTMLButtonElement;
      act(() => { button.disabled = false; button.blur(); button.disabled = true; });
      expect(document.activeElement).toBe(document.body);
    };
    /** The page with a failed background read, then the retry pressed and its read left to be answered. */
    async function pressRetry() {
      start();
      await screen.findByRole('heading', { name: 'Email' });
      const served = GET.getMockImplementation() as (path: string) => Promise<unknown>;
      GET.mockImplementation(async (path: string) => path === '/api/health' ? Promise.reject(new Error('offline')) : served(path));
      fireEvent.click(refresh());
      await screen.findByText(readFailed);
      let answer!: (works: boolean) => Promise<void>;
      GET.mockImplementation((path: string) => path !== '/api/health' ? served(path) : new Promise((resolve, reject) => {
        answer = works => act(async () => { if (works) resolve(await served(path)); else reject(new Error('offline')); });
      }));
      const retry = retryRead() as HTMLButtonElement;
      act(() => retry.focus());
      fireEvent.click(retry);
      await waitFor(() => expect(retry.disabled).toBe(true));
      return { answer: (works: boolean) => answer(works) };
    }
    it('gets the focus back when the read fails again, without scrolling the page', async () => {
      const read = await pressRetry();
      dropFocus();
      const focus = vi.spyOn(HTMLElement.prototype, 'focus');
      try {
        await read.answer(false);
        await waitFor(() => expect(document.activeElement).toBe(retryRead()));
        expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
      } finally { focus.mockRestore(); }
    });
    it('moves it to Refresh when the read works, without scrolling the page', async () => {
      const read = await pressRetry();
      dropFocus();
      const focus = vi.spyOn(HTMLElement.prototype, 'focus');
      try {
        await read.answer(true);
        await waitFor(() => expect(screen.queryByText(readFailed)).toBeNull());
        expect(document.activeElement).toBe(refresh());
        expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
      } finally { focus.mockRestore(); }
    });
    it.each([true, false])('leaves the focus alone after a press elsewhere (read works: %s)', async (works) => {
      const read = await pressRetry();
      dropFocus();
      fireEvent.pointerDown(screen.getByRole('heading', { name: 'Email' }));
      await read.answer(works);
      await waitFor(() => expect(reading()).toBe(false));
      expect(document.activeElement).toBe(document.body);
    });
  });
  it.each(['coach', 'front_desk', 'member'] as const)('does not request health for %s', (role) => {
    bootstrap(role === 'member' ? [] : [role]); start();
    expect(screen.getByRole('alert').textContent).toContain('do not have permission');
    expect(api.GET).not.toHaveBeenCalled();
  });
  it('uses separate query caches when the resolved gym changes', async () => {
    const view = start();
    await screen.findByRole('heading', { name: 'Email' });
    bootstrap(['owner'], 'gym-b');
    view.rerender(<QueryClientProvider client={view.client}><HealthPage/></QueryClientProvider>);
    await waitFor(() => expect(healthCalls()).toBe(2));
    expect(view.client.getQueryData(['health', 'gym-a'])).toBeDefined();
    await waitFor(() => expect(view.client.getQueryData(['health', 'gym-b'])).toBeDefined());
  });
});

const uuid = (n: number) => `0198a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const report = (n: number, day: string, failures: { number: number | null; cause: string }[]) =>
  ({ runId: uuid(n), day, reportedAt: day + 'T12:00:00.000Z', failures: failures.map((failure, index) => ({ invoiceId: uuid(n * 10 + index), ...failure })) });
const failuresRegion = () => screen.findByRole('region', { name: 'Failed charges' });
const dismissed = (...ids: string[]) => ok({ data: { dismissed: ids } });
describe('local test install', () => {
  it('says what a test install holds back, and what ends it', async () => {
    bootstrap(['owner'], 'gym-a', true); start();
    const notice = await screen.findByTestId('test-install-notice');
    expect(notice.textContent).toContain('Test install');
    expect(notice.textContent).toContain('Stripe takes test-mode keys only, and billing, member emails and member texts stay off.');
    expect(notice.textContent).toContain('Set up a Cloudflare Tunnel or router ports');
  });
  it('says nothing with the flag off', async () => {
    start();
    await screen.findByRole('heading', { name: 'System health' });
    expect(screen.queryByTestId('test-install-notice')).toBeNull();
  });
});
describe('disk sizes', () => {
  const tile = (backupStaging: { totalBytes: number; availableBytes: number } | null, sameFilesystem = false,
    uploads = { totalBytes: 20_000_000_000, availableBytes: 10_000_000_000 }) => healthTileSchema.parse({
    id: 'disk', status: 'warning', checkedAt, message: 'Free space checked.',
    details: { uploads, backupStaging, sameFilesystem },
  });
  it('shows each volume with its own figures and hides unconfigured staging', () => {
    const view = render(<HealthTiles tiles={[tile({ totalBytes: 8_000_000_000, availableBytes: 500_000_000 })]}/>);
    for (const [label, value] of [['Uploads volume capacity', '20 GB'], ['Uploads volume available', '10 GB'],
      ['Backup staging volume capacity', '8 GB'], ['Backup staging volume available', '500 MB']]) {
      expect(screen.getByText(label!).parentElement!.querySelector('dd')!.textContent).toBe(value);
    }
    expect(document.body.textContent).not.toContain('[object Object]');
    expect(document.body.textContent).not.toContain('health/status:');
    view.rerender(<HealthTiles tiles={[tile(null)]}/>);
    expect(screen.queryByText('Backup staging volume capacity')).toBeNull();
    expect(screen.queryByText('Unknown')).toBeNull();
  });
  it('shows one pair of rows for a shared filesystem instead of the same figures under two names', () => {
    render(<HealthTiles tiles={[tile({ totalBytes: 20_000_000_000, availableBytes: 10_000_000_000 }, true)]}/>);
    for (const [label, value] of [['Uploads and backup staging volume capacity', '20 GB'],
      ['Uploads and backup staging volume available', '10 GB']]) {
      expect(screen.getByText(label!).parentElement!.querySelector('dd')!.textContent).toBe(value);
    }
    for (const separate of ['Uploads volume capacity', 'Uploads volume available',
      'Backup staging volume capacity', 'Backup staging volume available']) expect(screen.queryByText(separate)).toBeNull();
    expect(document.body.textContent).not.toContain('[object Object]');
    expect(document.body.textContent).not.toContain('health/status:');
  });
  it('shows the lower free figure and its total for a shared filesystem', () => {
    // A quota on the same device can leave staging with less free space than uploads, so the one pair of rows follows it.
    render(<HealthTiles tiles={[tile({ totalBytes: 999, availableBytes: 500 }, true, { totalBytes: 1000, availableBytes: 800 })]}/>);
    for (const [label, value] of [['Uploads and backup staging volume capacity', '999 B'],
      ['Uploads and backup staging volume available', '500 B']]) {
      expect(screen.getByText(label!).parentElement!.querySelector('dd')!.textContent).toBe(value);
    }
  });
  it('shows one pair of rows with the uploads capacity when shared free space ties', () => {
    const { container } = render(<HealthTiles tiles={[tile({ totalBytes: 999, availableBytes: 500 }, true, { totalBytes: 1000, availableBytes: 500 })]}/>);
    for (const [label, value] of [['Uploads and backup staging volume capacity', '1 kB'],
      ['Uploads and backup staging volume available', '500 B']]) {
      expect(screen.getByText(label!).parentElement!.querySelector('dd')!.textContent).toBe(value);
    }
    expect(container.querySelectorAll('dt')).toHaveLength(2);
  });
  it('moves to the next unit instead of showing 1,000 of one', () => {
    expect(bytesLabel(999)).toBe('999 B');
    expect(bytesLabel(999_950)).toBe('1 MB');
    expect(bytesLabel(999_600_000)).toBe('1 GB');
    expect(bytesLabel(12_345_678_901)).toBe('12.3 GB');
  });
});
describe('durations', () => {
  it('shows the largest whole units, rounded down, with the singular for one', () => {
    for (const [seconds, text] of [[2926, '48 minutes'], [30, 'less than a minute'], [60, '1 minute'], [3600, '1 hour'],
      [11_100, '3 hours 5 minutes'], [86_400, '1 day'], [190_000, '2 days'], [1234 * 86_400, '1,234 days']] as const) expect(durationLabel(seconds)).toBe(text);
  });
  it('reads in Portuguese with the gym\'s number format', async () => {
    await loadLanguage('pt-BR', 'BR');
    try {
      expect(durationLabel(11_100)).toBe('3 horas 5 minutos');
      expect(durationLabel(86_400)).toBe('1 dia');
      expect(durationLabel(1234 * 86_400)).toBe('1.234 dias');
      expect(bytesLabel(12_345_678_901)).toBe('12,3 GB');
    } finally { await loadLanguage('en'); }
  });
});
it('formats numeric detail values in English grouping', () => {
  render(<HealthTiles tiles={[{ id: 'invoice_effects', status: 'error', checkedAt,
    message: 'Invoice work needs attention', details: { exhausted: 12345.5 } }]} />);
  expect(screen.getByText('Exhausted effects').parentElement!.querySelector('dd')!.textContent).toBe('12,345.5');
});

it('shows an old failed-job timestamp in the gym timezone while keeping the problem status', () => {
  const oldest = '2026-08-01T00:30:00Z';
  render(<HealthTiles timezone="America/Vancouver" tiles={[healthTileSchema.parse({ id: 'failed_jobs', status: 'error', checkedAt,
    message: '2 background jobs failed.', details: { failed: 2, pending: 1, running: 0, oldestFailureAt: oldest, failedVersion: 'digest-of-two' } })]}/>);
  expect(screen.getByText('Problem detected')).toBeDefined();
  // The version is for Acknowledge failed jobs, not a row to read.
  expect(screen.queryByText('digest-of-two')).toBeNull();
  expect(screen.queryByText(/field\.failedVersion/)).toBeNull();
  const value = screen.getByText('Oldest failure').parentElement!.querySelector('time')!;
  expect(value.getAttribute('datetime')).toBe(oldest);
  expect(value.textContent).toContain('Jul 31, 2026');
  expect(screen.queryByText('Unknown')).toBeNull();
});
it('leaves out the oldest failure row when no failed jobs remain', () => {
  render(<HealthTiles tiles={[healthTileSchema.parse({ id: 'failed_jobs', status: 'healthy', checkedAt,
    message: 'No background jobs failed.', details: { failed: 0, pending: 1, running: 0, oldestFailureAt: null, failedVersion: 'none' } })]}/>);
  expect(screen.getByText('Healthy')).toBeDefined();
  expect(screen.queryByText('Oldest failure')).toBeNull();
  expect(screen.queryByText('Unknown')).toBeNull();
});
describe('charge failure reports on the charge-run tile', () => {
  const reports = () => [report(1, '2026-10-24', [{ number: 41, cause: 'needs_reconciliation' }, { number: null, cause: 'unexpected' }]),
    report(2, '2026-10-26', [{ number: 52, cause: 'unexpected' }])];
  it('lists each report with its invoices and causes under the tile, and nothing without reports', async () => {
    serve(reports); start();
    const region = within(await failuresRegion());
    expect(region.getByText('Charge run of Oct 24, 2026')).toBeDefined();
    expect(region.getByText('Charge run of Oct 26, 2026')).toBeDefined();
    expect(region.getByText('Invoice #41')).toBeDefined();
    expect(region.getByText('Invoice #52')).toBeDefined();
    expect(region.getByText('Invoice not numbered yet')).toBeDefined();
    expect(region.getByText("Waiting for the payment provider's answer")).toBeDefined();
    expect(region.getAllByText('Unexpected error')).toHaveLength(2);
    expect(document.body.textContent).not.toContain('health/status:');
    // The list sits inside the charge-run tile and nowhere else.
    expect(document.getElementById('health-last_charge_run')!.closest('section, article, div')!.contains(await failuresRegion())).toBe(true);
    expect(document.querySelectorAll('[aria-label="Failed charges"]')).toHaveLength(1);
    expect(GET).toHaveBeenCalledWith('/api/health/charge-failures', expect.objectContaining({ cache: 'no-store' }));
  });
  const listCalls = () => GET.mock.calls.filter(([path]) => path === '/api/health/charge-failures').length;
  it('shows no list, and never reads or polls it, while the tile reports no failures', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      serve(); start();
      await screen.findByRole('heading', { name: 'Last charge run' });
      // The tiles poll every minute; the list would too if it were enabled.
      await vi.advanceTimersByTimeAsync(130_000);
      await waitFor(() => expect(healthCalls()).toBeGreaterThanOrEqual(3));
      expect(listCalls()).toBe(0);
      expect(screen.queryByRole('region', { name: 'Failed charges' })).toBeNull();
      expect(screen.queryByRole('button', { name: /Dismiss/ })).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it('reads the list while the tile reports failures and shows nothing when no report is open', async () => {
    GET.mockImplementation(async (path: string) => ok(path === '/api/health/charge-failures' ? { data: [] } : { data: { generatedAt: checkedAt, tiles: tiles(true) } }));
    start();
    await waitFor(() => expect(listCalls()).toBe(1));
    expect(screen.queryByRole('region', { name: 'Failed charges' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Dismiss/ })).toBeNull();
  });
  it('dismisses one report without confirmation and reads the tiles and the list again', async () => {
    let open = reports(); serve(() => open);
    POST.mockImplementation(async () => { open = open.slice(1); return dismissed(uuid(10), uuid(11)); });
    start();
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss the failed charges of the run of Oct 24, 2026' }));
    await waitFor(() => expect(screen.queryByText('Charge run of Oct 24, 2026')).toBeNull());
    expect(POST).toHaveBeenCalledOnce();
    expect(POST).toHaveBeenCalledWith('/api/health/charge-failures/dismiss', { body: { runId: uuid(1) } });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Charge run of Oct 26, 2026')).toBeDefined();
    expect(healthCalls()).toBe(2);
  });
  it('dismisses every report only after a confirmation, and cancel dismisses nothing', async () => {
    let open = reports(); serve(() => open);
    POST.mockImplementation(async () => { open = []; return dismissed(uuid(10), uuid(11), uuid(20)); });
    start();
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss all' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Dismiss all failed charges?' })).toBeDefined();
    expect(POST).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(POST).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss all' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Dismiss all' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Failed charges' })).toBeNull());
    expect(POST).toHaveBeenCalledOnce();
    expect(POST).toHaveBeenCalledWith('/api/health/charge-failures/dismiss', { body: { runIds: [uuid(1), uuid(2)] } });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(healthCalls()).toBe(2);
  });
  it('refreshes the captured reports on confirmation and retry when one ages out of the list', async () => {
    let open = reports(); serve(() => open);
    POST.mockResolvedValueOnce({ response: new Response(null, { status: 500 }), data: undefined } as never)
      .mockImplementation(async () => { open = []; return dismissed(uuid(20)); });
    start();
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss all' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismiss all' }));
    await within(dialog).findByRole('alert');
    open = reports().slice(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismiss all' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(POST.mock.calls.map(call => (call[1] as { body: { runIds: string[] } }).body.runIds))
      .toEqual([[uuid(1), uuid(2)], [uuid(2)]]);
  });
  describe('with more reports than one request may name', () => {
    const many = () => Array.from({ length: maxDismissedChargeRuns * 2 + 1 }, (_, index) => report(index + 1, '2026-10-24', [{ number: index + 1, cause: 'unexpected' }]));
    const runIdsOf = (call: unknown[]) => (call[1] as { body: { runIds: string[] } }).body.runIds;
    const confirmAll = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Dismiss all' }));
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Dismiss all' }));
    };
    it('sends Dismiss all in order, in batches of at most that many, and clears the list', async () => {
      let open = many(); serve(() => open);
      POST.mockImplementation(async () => { const sent = POST.mock.calls.length; if (sent === 3) open = []; return dismissed(uuid(sent)); });
      start();
      await confirmAll();
      await waitFor(() => expect(screen.queryByRole('region', { name: 'Failed charges' })).toBeNull());
      expect(POST.mock.calls.map(call => runIdsOf(call).length)).toEqual([maxDismissedChargeRuns, maxDismissedChargeRuns, 1]);
      // Together the batches name every report on screen once, in list order.
      expect(POST.mock.calls.flatMap(runIdsOf)).toEqual(many().map(entry => entry.runId));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(healthCalls()).toBe(2);
    });
    it('stops at a failed batch, keeps what the earlier batches dismissed, and says so', async () => {
      let open = many(); serve(() => open);
      POST.mockImplementationOnce(async () => { open = open.slice(maxDismissedChargeRuns); return dismissed(uuid(1)); })
        .mockResolvedValue({ response: new Response(null, { status: 500 }), data: undefined } as never);
      start();
      await confirmAll();
      expect((await within(await screen.findByRole('dialog')).findByRole('alert')).textContent).toContain('Unable to dismiss');
      expect(POST).toHaveBeenCalledTimes(2);
      // The list is read again, so the reports the first batch dismissed are gone from it.
      await waitFor(() => expect(screen.getAllByText('Charge run of Oct 24, 2026')).toHaveLength(maxDismissedChargeRuns + 1));
    });
  });
  it('keeps the reports and says so when a dismissal fails, in the dialog and beside a single report', async () => {
    serve(reports);
    POST.mockResolvedValue({ response: new Response(null, { status: 500 }), data: undefined } as never);
    start();
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss the failed charges of the run of Oct 26, 2026' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Unable to dismiss');
    expect(screen.getByText('Charge run of Oct 26, 2026')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss all' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('alert')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismiss all' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Unable to dismiss');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(screen.getByText('Charge run of Oct 24, 2026')).toBeDefined();
  });
  it.each(['Cancel', 'Close'])('clears a failed Dismiss all when the dialog is closed with %s', async (closer) => {
    serve(reports);
    POST.mockResolvedValue({ response: new Response(null, { status: 500 }), data: undefined } as never);
    start();
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss all' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Dismiss all' }));
    expect((await within(screen.getByRole('dialog')).findByRole('alert')).textContent).toContain('Unable to dismiss');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: closer }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // The error belonged to the dialog: it neither stays under the list nor comes back when the dialog reopens.
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss all' }));
    expect(within(await screen.findByRole('dialog')).queryByRole('alert')).toBeNull();
  });
  it('forgets an open Dismiss all when the tile stops reporting failures', async () => {
    let open = reports(); serve(() => open);
    const view = start();
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss all' }));
    await screen.findByRole('dialog');
    // Dismissed elsewhere: the tile turns quiet and the list goes, with its dialog.
    open = [];
    await view.client.invalidateQueries({ queryKey: ['health', 'gym-a'] });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Failed charges' })).toBeNull());
    // A later report brings the list back without the old confirmation and its run IDs.
    open = [reports()[1]!];
    await view.client.invalidateQueries({ queryKey: ['health', 'gym-a'] });
    await screen.findByText('Charge run of Oct 26, 2026');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(POST).not.toHaveBeenCalled();
  });
  it('dismisses only the reports on screen when the dialog opened, not one that arrived while it was open', async () => {
    let open = [reports()[0]!]; serve(() => open);
    POST.mockImplementation(async () => ok({ data: { dismissed: [uuid(10)] } }));
    const view = start();
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss all' }));
    const dialog = await screen.findByRole('dialog');
    open = reports();
    await view.client.invalidateQueries({ queryKey: ['health', 'gym-a', 'charge-failures'] });
    await screen.findByText('Charge run of Oct 26, 2026');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismiss all' }));
    await waitFor(() => expect(POST).toHaveBeenCalledOnce());
    expect(POST).toHaveBeenCalledWith('/api/health/charge-failures/dismiss', { body: { runIds: [uuid(1)] } });
  });
  it('reads the list again when the page is refreshed', async () => {
    let open = [reports()[0]!]; serve(() => open); start();
    await screen.findByText('Charge run of Oct 24, 2026');
    open = [reports()[1]!];
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('Charge run of Oct 26, 2026');
    expect(screen.queryByText('Charge run of Oct 24, 2026')).toBeNull();
  });
  it('says when the reports cannot be loaded and still shows every tile', async () => {
    GET.mockImplementation(async (path: string) => {
      if (path === '/api/health/charge-failures') throw new Error('private SQL password');
      return ok({ data: { generatedAt: checkedAt, tiles: tiles(true) } });
    });
    start();
    expect((await screen.findByText(/Unable to load the failed charges/)).textContent).not.toContain('private SQL');
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(healthTileIds.length);
  });
  it('keeps the reports when their read fails while held, and dismisses nothing until a read works', async () => {
    serve(reports); const view = start();
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss all' }));
    const dialog = within(await screen.findByRole('dialog'));
    const answer = GET.getMockImplementation() as (path: string) => Promise<unknown>;
    GET.mockImplementation(async (path: string) => {
      if (path === '/api/health/charge-failures') throw new Error('private SQL password');
      return answer(path);
    });
    await act(() => view.client.invalidateQueries({ queryKey: ['health', 'gym-a', 'charge-failures'] }));
    // With the dialog open, it says so, offers the retry and drops its confirmation.
    expect(await dialog.findByText("The failed charges couldn't be loaded again")).toBeDefined();
    expect(dialog.queryByRole('button', { name: 'Dismiss all' })).toBeNull();
    expect(dialog.getByRole('button', { name: 'Try again' })).toBeDefined();
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    const region = within(screen.getByRole('region', { name: 'Failed charges' }));
    expect(region.getByText('Invoice #41')).toBeDefined();
    expect(region.getByText('Charge run of Oct 26, 2026')).toBeDefined();
    expect(region.getByText("The failed charges couldn't be loaded again")).toBeDefined();
    expect(region.queryByRole('button', { name: /Dismiss/ })).toBeNull();
    expect(screen.queryByText(/Unable to load the failed charges/)).toBeNull();
    expect(document.body.textContent).not.toContain('private SQL');
    GET.mockImplementation(answer);
    fireEvent.click(region.getByRole('button', { name: 'Try again' }));
    expect(await region.findByRole('button', { name: 'Dismiss all' })).toBeDefined();
    expect(region.getAllByRole('button', { name: /Dismiss the failed charges/ })).toHaveLength(2);
    expect(region.queryByText("The failed charges couldn't be loaded again")).toBeNull();
    expect(POST).not.toHaveBeenCalled();
  });
  it('keeps each gym\'s reports under its own query key', async () => {
    serve(reports); const view = start();
    await failuresRegion();
    expect(view.client.getQueryData(['health', 'gym-a', 'charge-failures'])).toHaveLength(2);
    expect(view.client.getQueryData(['health', 'gym-b', 'charge-failures'])).toBeUndefined();
  });
});
