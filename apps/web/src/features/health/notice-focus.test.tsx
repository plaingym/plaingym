// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
// A health list that failed keeps its notice while it reads again, and keeps the keyboard focus when a read works.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ShellServicesContext } from '../../app/context.js';
import { api } from '../../lib/api.js';
import { BackupActions } from './backups.js';
import { ChargeFailures } from './charge-failures.js';
import { EffectFailures } from './effect-failures.js';

vi.mock('../../lib/api.js', () => ({ api: { GET: vi.fn(), POST: vi.fn() } }));
const GET = vi.mocked(api.GET) as unknown as ReturnType<typeof vi.fn>;
const uuid = (n: number) => `0198a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ok = (data: unknown) => ({ response: new Response(), data }) as never;
const services = { signInWithPassword: async () => {}, requestMagicLink: async () => {}, signOut: async () => {},
  loadBootstrap: async () => ({ gym: { id: uuid(1), name: 'Gym', timezone: 'UTC', currency: 'USD', enabledModules: [] },
    session: null, login: { password: true, magicLink: false } }) };

const lists = [
  { name: 'charge failures', view: <ChargeFailures gymId="gym-a" reporting/>,
    data: [{ runId: uuid(2), day: '2026-10-24', reportedAt: '2026-10-24T12:00:00.000Z', failures: [{ invoiceId: uuid(3), number: 41, cause: 'unexpected' }] }],
    nothing: [], loadFailed: 'Unable to load the failed charges.', landing: () => screen.getByRole('heading', { name: 'Failed charges' }) },
  { name: 'invoice effects', view: <EffectFailures gymId="gym-a" timezone="UTC" reporting/>,
    data: [{ effectId: uuid(4), invoiceId: uuid(3), number: 42, kind: 'receipt', refund: null, exhaustedAt: '2026-01-01T10:00:00Z' }],
    nothing: [], loadFailed: 'Invoice effects could not be loaded.', landing: () => screen.getByRole('heading', { level: 3 }) },
  { name: 'backup actions', view: <BackupActions gymId="gym-a" owner/>,
    data: { available: true, configured: true, pruningHeld: false, revision: 1, manual: null },
    nothing: { available: false, configured: false, pruningHeld: false, revision: 1, manual: null },
    loadFailed: 'Unable to check backup actions.', landing: () => screen.getByRole('region', { name: /backup/i }) },
];

/** The next read waits until it is answered. */
function heldRead() {
  let answer!: (result: unknown) => void;
  GET.mockImplementationOnce(() => new Promise(resolve => { answer = resolve as (result: unknown) => void; }));
  return async (data?: unknown) => {
    await act(async () => { answer(data === undefined ? { response: new Response(null, { status: 500 }) } : ok({ data })); });
    await settle();
  };
}
const settle = () => act(() => vi.advanceTimersByTimeAsync(10));
/** The lists read again every 60 seconds. */
const poll = () => act(() => vi.advanceTimersByTimeAsync(60_000));
const retry = () => screen.getByRole('button', { name: 'Try again' });
function start(view: React.ReactNode, cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(<QueryClientProvider client={cache}><ShellServicesContext.Provider value={services}>
    <button>Elsewhere</button><section aria-label="Tile">{view}</section>
  </ShellServicesContext.Provider></QueryClientProvider>);
  return cache;
}
const failRead = () => GET.mockResolvedValue({ response: new Response(null, { status: 500 }) } as never);

beforeEach(() => { vi.useFakeTimers(); failRead(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); });

describe.each(lists)('$name after a failed first read', ({ view, data, nothing, loadFailed, landing }) => {
  async function failed() {
    start(view);
    await settle();
    return screen.getByRole('alert');
  }
  it('keeps the same notice while Try again reads, and moves the focus to the list once it works', async () => {
    const alert = await failed(), button = retry();
    act(() => button.focus());
    const answer = heldRead(), reads = GET.mock.calls.length;
    fireEvent.click(button);
    await settle();
    // Off for a screen reader only: a disabled button would drop the focus.
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    expect(GET.mock.calls).toHaveLength(reads + 1);
    expect(screen.getByRole('alert')).toBe(alert);
    expect(screen.getByText(loadFailed)).toBeDefined();
    expect(screen.queryByRole('status')).toBeNull();
    expect(document.activeElement).toBe(button);
    await answer(data);
    expect(screen.queryByText(loadFailed)).toBeNull();
    expect(document.activeElement).toBe(landing());
  });
  it('keeps the notice through a poll that fails, so it is not announced again', async () => {
    const alert = await failed(), answer = heldRead(), reads = GET.mock.calls.length;
    await poll();
    expect(GET.mock.calls).toHaveLength(reads + 1);
    expect(screen.getByRole('alert')).toBe(alert);
    await answer();
    expect(screen.getByRole('alert')).toBe(alert);
    expect(retry().getAttribute('aria-disabled')).toBeNull();
  });
  it('loads afresh, without the old notice, when the page is opened again', async () => {
    const cache = start(view);
    await settle();
    expect(screen.getByRole('alert')).toBeDefined();
    cleanup();
    const answer = heldRead();
    start(view, cache);
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toBeDefined();
    await answer();
    expect(screen.getByRole('alert').textContent).toContain(loadFailed);
  });
  it('leaves the focus where it is when a poll works while it is elsewhere', async () => {
    await failed();
    // The notice held the focus before it moved on.
    act(() => retry().focus());
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
    act(() => elsewhere.focus());
    GET.mockResolvedValue(ok({ data }));
    await poll();
    await settle();
    expect(screen.queryByText(loadFailed)).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });
  it('moves the focus to what held the notice when the read leaves nothing to show', async () => {
    await failed();
    act(() => retry().focus());
    GET.mockResolvedValue(ok({ data: nothing }));
    fireEvent.click(retry());
    await settle();
    expect(screen.queryByText(loadFailed)).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Tile' }));
  });
});

describe.each(lists.slice(0, 2))('$name after a failed reread', ({ view, data, landing }) => {
  it('turns the retry off while it reads, and moves the focus to the list once it works', async () => {
    GET.mockResolvedValue(ok({ data }));
    start(view);
    await settle();
    failRead();
    await poll();
    await settle();
    const alert = screen.getByRole('alert'), button = retry();
    act(() => button.focus());
    const answer = heldRead();
    fireEvent.click(button);
    await settle();
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('alert')).toBe(alert);
    expect(document.activeElement).toBe(button);
    await answer(data);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(landing());
  });
});

const dialogs = [
  { ...lists[0]!, open: 'Dismiss all', confirm: 'Dismiss all' },
  { ...lists[1]!, open: 'Retry', confirm: 'Retry' },
];
describe.each(dialogs)('the $name confirmation after a failed reread', ({ view, data, open, confirm }) => {
  async function dialogOpen() {
    GET.mockResolvedValue(ok({ data }));
    start(view);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: open }));
    return within(screen.getByRole('dialog'));
  }
  async function failAndRetry() {
    failRead();
    await poll();
    await settle();
    const button = retry();
    act(() => button.focus());
    GET.mockResolvedValue(ok({ data }));
    fireEvent.click(button);
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
  }
  it('moves the focus to Cancel when a read removes the notice that held it', async () => {
    const dialog = await dialogOpen();
    await failAndRetry();
    expect(document.activeElement).toBe(dialog.getByRole('button', { name: 'Cancel' }));
  });
  it('keeps the focus in the dialog when Cancel is off because the action is being sent', async () => {
    vi.mocked(api.POST).mockImplementation(() => new Promise(() => {}));
    const dialog = await dialogOpen();
    fireEvent.click(dialog.getByRole('button', { name: confirm }));
    await settle();
    expect((dialog.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
    await failAndRetry();
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
  });
});
