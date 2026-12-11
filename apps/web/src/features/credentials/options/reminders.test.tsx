// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CredentialSettings, CredentialType } from '@plaingym/shared/contracts';
import type { CredentialClient } from '../api.js';
import CredentialDigestPanel from './digest.gym.js';
import CredentialRemindersPanel from './reminders.type.js';

const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
function credentialType(overrides: Partial<CredentialType> = {}): CredentialType {
  return { id: id(10), name: 'Governing body membership', holders: 'members', hasNumber: true, expires: true, validityMonths: 12,
    restricted: false, allowsProof: false, allowsSelfSubmission: false, proofRetention: 'keep', reminderDays: [30, 7], remindOnDay: false,
    warn: false, requiredToCheckIn: false, checkInGraceDays: 14, checkInRequiredSince: null, requiredForPromotion: false,
    requiredToCoach: 'off', classTagIds: [], archivedAt: null, createdAt: '2026-03-01T15:00:00Z', revision: 1, inUse: false, ...overrides };
}
const client = {} as CredentialClient;
function respond(data: unknown, status = 200) {
  const fetch = vi.fn(async (_path: string, _init?: RequestInit) => new Response(JSON.stringify(status === 200 ? { data }
    : { error: { code: 'conflict', message: 'Conflict', details: { reason: ['revision_conflict'] } } }),
  { status, headers: { 'Content-Type': 'application/json' } }));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const sent = (fetch: ReturnType<typeof respond>) => fetch.mock.calls.map(([path, init]) => [path, init?.method, JSON.parse(String(init?.body))]);
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('a type\'s reminder panel', () => {
  it('saves the days largest first and the reminder on the day', async () => {
    const user = userEvent.setup(), saved = vi.fn();
    const fetch = respond(credentialType({ reminderDays: [60, 14, 7], remindOnDay: true, revision: 2 }));
    render(<CredentialRemindersPanel type={credentialType()} client={client} saved={saved}/>);
    const days = screen.getByLabelText('Days before expiry');
    expect((days as HTMLInputElement).value).toBe('30, 7');
    await user.clear(days);
    await user.type(days, '14, 60 7');
    await user.click(screen.getByLabelText('Also remind on the day it expires'));
    await user.click(screen.getByRole('button', { name: 'Save reminders' }));
    expect(await screen.findByText('Reminders saved')).toBeDefined();
    expect(sent(fetch)).toEqual([[`/api/credentials/types/${id(10)}/reminders`, 'PATCH', { revision: 1, reminderDays: [60, 14, 7], remindOnDay: true }]]);
    expect(saved).toHaveBeenCalledOnce();
    // A second save sends the revision the first one returned.
    await user.click(screen.getByRole('button', { name: 'Save reminders' }));
    expect(sent(fetch)[1]![2]).toMatchObject({ revision: 2 });
  });

  it('refuses days it can\'t send without asking the server, and explains a stale type', async () => {
    const user = userEvent.setup(), fetch = respond(null, 409);
    render(<CredentialRemindersPanel type={credentialType()} client={client} saved={vi.fn()}/>);
    const days = screen.getByLabelText('Days before expiry');
    for (const value of ['0', '400', '7, 7', 'soon', '1 2 3 4 5 6']) {
      await user.clear(days);
      await user.type(days, value);
      await user.click(screen.getByRole('button', { name: 'Save reminders' }));
      expect((await screen.findByRole('alert')).textContent).toBe('Use up to five different whole numbers from 1 to 365.');
    }
    expect(fetch).not.toHaveBeenCalled();
    await user.clear(days);
    await user.click(screen.getByRole('button', { name: 'Save reminders' }));
    expect(fetch).toHaveBeenCalledOnce();
    expect((await screen.findByRole('alert')).textContent).not.toBe('Use up to five different whole numbers from 1 to 365.');
  });

  it('shows a reloaded type someone else changed, so a save never sends its newer revision with older values', async () => {
    const user = userEvent.setup(), fetch = respond(credentialType({ reminderDays: [14], remindOnDay: true, revision: 4 }));
    const view = render(<CredentialRemindersPanel type={credentialType()} client={client} saved={vi.fn()}/>);
    view.rerender(<CredentialRemindersPanel type={credentialType({ reminderDays: [14], remindOnDay: true, revision: 3 })} client={client}
      saved={vi.fn()}/>);
    expect((screen.getByLabelText('Days before expiry') as HTMLInputElement).value).toBe('14');
    expect((screen.getByLabelText('Also remind on the day it expires') as HTMLInputElement).checked).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Save reminders' }));
    expect(await screen.findByText('Reminders saved')).toBeDefined();
    expect(sent(fetch)).toEqual([[`/api/credentials/types/${id(10)}/reminders`, 'PATCH', { revision: 3, reminderDays: [14], remindOnDay: true }]]);
  });

  it('shows why a restricted type and a type that never expires have no reminders', () => {
    render(<CredentialRemindersPanel type={credentialType({ restricted: true, hasNumber: false })} client={client} saved={vi.fn()}/>);
    expect(screen.getByText('Restricted types are in no email, so they have no reminders.')).toBeDefined();
    expect(screen.queryByRole('button')).toBeNull();
    cleanup();
    render(<CredentialRemindersPanel type={credentialType({ expires: false })} client={client} saved={vi.fn()}/>);
    expect(screen.getByText('This type doesn\'t expire, so it has no reminders.')).toBeDefined();
  });
});

describe('the weekly digest panel', () => {
  it('turns the digest on with the settings\' revision', async () => {
    const user = userEvent.setup(), saved = vi.fn();
    const settings: CredentialSettings = { dashboardTile: false, staffDigest: false, revision: 0 };
    const fetch = respond({ dashboardTile: false, staffDigest: true, revision: 1 });
    render(<CredentialDigestPanel settings={settings} types={[]} client={client} saved={saved}/>);
    const toggle = screen.getByLabelText('Send the weekly staff digest') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    await user.click(toggle);
    expect(await screen.findByText('Digest setting saved')).toBeDefined();
    expect(sent(fetch)).toEqual([['/api/credentials/settings/digest', 'PATCH', { revision: 0, staffDigest: true }]]);
    expect(toggle.checked).toBe(true);
    expect(saved).toHaveBeenCalledOnce();
  });

  it('reloads the setting after a conflict, so the next save sends the newer revision', async () => {
    const user = userEvent.setup(), saved = vi.fn();
    const settings: CredentialSettings = { dashboardTile: false, staffDigest: false, revision: 1 };
    respond(null, 409);
    const view = render(<CredentialDigestPanel settings={settings} types={[]} client={client} saved={saved}/>);
    await user.click(screen.getByLabelText('Send the weekly staff digest'));
    expect((await screen.findByRole('alert')).textContent).toBe('Someone else changed the digest setting meanwhile. It now shows their choice.');
    expect(saved).toHaveBeenCalledOnce();
    // The section's reload brings the other admin's choice and revision.
    view.rerender(<CredentialDigestPanel settings={{ ...settings, staffDigest: true, revision: 2 }} types={[]} client={client} saved={saved}/>);
    const toggle = screen.getByLabelText('Send the weekly staff digest') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    const fetch = respond({ dashboardTile: false, staffDigest: false, revision: 3 });
    await user.click(toggle);
    expect(await screen.findByText('Digest setting saved')).toBeDefined();
    expect(sent(fetch)).toEqual([['/api/credentials/settings/digest', 'PATCH', { revision: 2, staffDigest: false }]]);
  });
});
