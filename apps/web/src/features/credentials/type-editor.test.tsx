// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CredentialType, ShellBootstrap } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../app/context.js';
import { createShellServices } from '../../app/services.js';
import { ApiError } from '../../lib/api.js';
import type { CredentialClient } from './api.js';
import { CredentialTypeEditor } from './type-editor.js';

const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const bootstrap = { gym: { id: id(1), name: 'Academy', timezone: 'America/New_York', currency: 'USD', enabledModules: [] },
  session: { userId: id(6), displayName: 'Owner', roles: ['owner'], member: false }, login: { password: true, magicLink: false } } as unknown as ShellBootstrap;
const cache = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
function app(client: QueryClient, node: ReactNode) {
  return <QueryClientProvider client={client}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>{node}</ShellServicesContext.Provider>
  </QueryClientProvider>;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const type: CredentialType = { id: id(10), name: 'Governing body membership', holders: 'members', hasNumber: true, expires: true, validityMonths: 12,
  restricted: false, allowsProof: false, allowsSelfSubmission: false, proofRetention: 'keep', reminderDays: [], remindOnDay: false, warn: false,
  requiredToCheckIn: false, checkInGraceDays: 14, checkInRequiredSince: null, requiredForPromotion: false, requiredToCoach: 'off',
  classTagIds: [], archivedAt: null, createdAt: '2026-03-01T15:00:00Z', revision: 4, inUse: false };

describe('the credential type editor', () => {
  const editor = (record: CredentialType) => <CredentialTypeEditor record={record} canRestrict client={{} as CredentialClient}
    close={vi.fn()} saved={vi.fn()} changed={vi.fn()}/>;
  const warn = () => screen.getByRole('checkbox', { name: 'Warn staff' }) as HTMLInputElement;
  const required = () => screen.getByRole('checkbox', { name: 'Required to check in' }) as HTMLInputElement;
  const grace = () => screen.getByRole('spinbutton', { name: 'Grace period (days)' }) as HTMLInputElement;

  it('shows another admin\'s change in its option panels once the types reload, and saves with it', async () => {
    const user = userEvent.setup(), client = cache(), calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ data: { ...type, warn: false, requiredToCheckIn: true, checkInGraceDays: 7, revision: 6 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    const view = render(app(client, editor(type)));
    expect(warn().checked).toBe(false);
    expect(required().checked).toBe(false);
    expect(grace().value).toBe('14');
    // Another admin turned warnings and the check-in requirement on; the section reloads its types.
    view.rerender(app(client, editor({ ...type, warn: true, requiredToCheckIn: true, checkInGraceDays: 7, revision: 5 })));
    expect(warn().checked).toBe(true);
    expect(required().checked).toBe(true);
    expect(grace().value).toBe('7');
    expect((screen.getByRole('button', { name: 'Save warnings' }) as HTMLButtonElement).disabled).toBe(true);
    // A save now starts from what the other admin saved, with its revision.
    await user.click(warn());
    await user.click(screen.getByRole('button', { name: 'Save warnings' }));
    expect(await screen.findByText('Warnings saved.')).toBeDefined();
    expect(calls).toEqual([{ url: `/api/credentials/types/${type.id}/warn`, body: { revision: 5, warn: false } }]);
  });

  it('starts from the saved values after a save, so a later reload still shows another admin\'s change', async () => {
    const user = userEvent.setup(), client = cache();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: { ...type, checkInGraceDays: 7, revision: 5 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } })));
    const view = render(app(client, editor(type)));
    await user.clear(grace());
    await user.type(grace(), '007');
    await user.click(screen.getByRole('button', { name: 'Save check-in requirement' }));
    expect(await screen.findByText('Check-in requirement saved.')).toBeDefined();
    expect(grace().value).toBe('7');
    // The section reloads the saved type, then another admin changes the grace period.
    view.rerender(app(client, editor({ ...type, checkInGraceDays: 7, revision: 5 })));
    view.rerender(app(client, editor({ ...type, checkInGraceDays: 30, revision: 6 })));
    expect(grace().value).toBe('30');
  });

  /** Answers every panel save with `status`, and records what was sent. */
  function answer(status: number, data: CredentialType = type) {
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/credentials/proof-options')) return Response.json({ data: { install: 'keep', maxBytes: 10_485_760, contentTypes: ['application/pdf'] } });
      sent.push(JSON.parse(String(init?.body)));
      return Response.json(status === 200 ? { data } : { error: { code: 'conflict', message: 'Conflict', details: { reason: ['revision_conflict'] } } }, { status });
    }));
    return sent;
  }

  it('keeps an edit in progress when the types reload, and moves it on when another panel\'s values changed', async () => {
    const user = userEvent.setup(), client = cache(), sent = answer(200, { ...type, warn: true, checkInGraceDays: 30, revision: 6 });
    const view = render(app(client, editor(type)));
    await user.clear(grace());
    await user.type(grace(), '30');
    view.rerender(app(client, editor({ ...type, warn: true, revision: 5 })));
    expect(grace().value).toBe('30');
    expect(warn().checked).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Save check-in requirement' }));
    expect(await screen.findByText('Check-in requirement saved.')).toBeDefined();
    expect(sent).toEqual([{ revision: 5, requiredToCheckIn: false, checkInGraceDays: 30 }]);
  });

  it('answers a conflict when a reload changed the values under an edit, rather than reverting them', async () => {
    const user = userEvent.setup(), client = cache(), sent = answer(409);
    const view = render(app(client, editor(type)));
    await user.click(required());
    // Another admin saved a grace period while this one was turning the requirement on.
    view.rerender(app(client, editor({ ...type, checkInGraceDays: 7, revision: 5 })));
    await user.click(screen.getByRole('button', { name: 'Save check-in requirement' }));
    expect(sent).toEqual([{ revision: 4, requiredToCheckIn: true, checkInGraceDays: 14 }]);
    expect((await screen.findByRole('alert')).textContent).toBe('Someone else changed this type. Close it and open it again.');
  });

  it('follows a reload in every panel and in the core fields', async () => {
    const client = cache();
    answer(200);
    const view = render(app(client, editor(type)));
    const proofs = 'Staff can attach a photo or PDF of the card or certificate';
    expect(await screen.findByRole('checkbox', { name: proofs })).toBeDefined();
    view.rerender(app(client, editor({ ...type, name: 'First aid', holders: 'both', hasNumber: false, validityMonths: 36, reminderDays: [14],
      remindOnDay: true, requiredForPromotion: true, requiredToCoach: 'all', allowsProof: true, proofRetention: 'delete_on_approval',
      allowsSelfSubmission: true, revision: 5 })));
    const value = (name: string) => (screen.getByLabelText(name) as HTMLInputElement | HTMLSelectElement).value;
    const checked = (name: string) => (screen.getByRole('checkbox', { name }) as HTMLInputElement).checked;
    expect(value('Name')).toBe('First aid');
    expect(value('Who holds it')).toBe('both');
    expect(checked('Has a number')).toBe(false);
    expect(value('Usually valid for (months)')).toBe('36');
    expect(value('Days before expiry')).toBe('14');
    expect(checked('Also remind on the day it expires')).toBe(true);
    expect(checked('Required for promotion')).toBe(true);
    expect(value('Required to coach')).toBe('all');
    expect(checked(proofs)).toBe(true);
    expect((screen.getByRole('radio', { name: /Delete/ }) as HTMLInputElement).checked).toBe(true);
    expect(checked('Members and staff can send in their own, with its number and dates')).toBe(true);
  });

  it.each([
    ['submission', 'Members and staff can send in their own, with its number and dates', 'Save', 'Saved.', { allowsSelfSubmission: true }],
    ['proof files', 'Staff can attach a photo or PDF of the card or certificate', 'Save proof files', 'Proof file options saved.', { allowsProof: true }],
    ['check-in', 'Required to check in', 'Save check-in requirement', 'Check-in requirement saved.', { requiredToCheckIn: true }],
    ['warnings', 'Warn staff', 'Save warnings', 'Warnings saved.', { warn: true }],
    ['requirements', 'Required for promotion', 'Save requirements', 'Requirements saved.', { requiredForPromotion: true }],
    ['reminders', 'Also remind on the day it expires', 'Save reminders', 'Reminders saved', { remindOnDay: true }],
  ])('asks nothing about discarding when the dialog closes after saving the %s panel', async (_panel, option, button, done, change) => {
    const user = userEvent.setup(), client = cache(), close = vi.fn(), stored = { ...type, ...change, revision: 5 };
    answer(200, stored);
    const open = (record: CredentialType) => <CredentialTypeEditor record={record} canRestrict client={{} as CredentialClient}
      close={close} saved={vi.fn()} changed={vi.fn()}/>;
    const view = render(app(client, open(type)));
    const box = await screen.findByRole('checkbox', { name: option });
    await user.click(box);
    // A panel's save sits in its own form, or in the editor beside it; "Save" alone is on several panels.
    await user.click(within(box.closest('form') ?? document.body).getByRole('button', { name: button }));
    expect(await screen.findByText(done)).toBeDefined();
    // The section reloads the saved type.
    view.rerender(app(client, open(stored)));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Discard your unsaved changes?')).toBeNull();
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    ['another admin changed the core fields', { validityMonths: 24, revision: 5 }, 4],
    ['only an option panel was saved', { warn: true, revision: 5 }, 5],
  ])('saves the core fields with the revision their edit holds when %s', async (_case, reloaded, revision) => {
    const user = userEvent.setup(), client = cache();
    answer(200);
    const updateType = vi.fn(async () => { if (revision === 4) throw new ApiError(409, 'conflict', ['revision_conflict']); return type; });
    const core = (record: CredentialType) => <CredentialTypeEditor record={record} canRestrict client={{ updateType } as unknown as CredentialClient}
      close={vi.fn()} saved={vi.fn()} changed={vi.fn()}/>;
    const view = render(app(client, core(type)));
    await user.type(screen.getByLabelText('Name'), ' card');
    view.rerender(app(client, core({ ...type, ...reloaded })));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Governing body membership card');
    // The core fields' Save comes first; an option panel has one of the same name.
    await user.click(screen.getAllByRole('button', { name: 'Save' })[0]!);
    expect(updateType).toHaveBeenCalledWith(expect.objectContaining({ id: type.id, revision }),
      { name: 'Governing body membership card', holders: 'members', hasNumber: true, expires: true, validityMonths: 12 });
    if (revision === 4) expect(await screen.findByText(/Someone else changed/)).toBeDefined();
  });
});
