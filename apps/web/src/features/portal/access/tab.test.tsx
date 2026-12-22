// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import type { ShellBootstrap } from '../../../app/services.js';
import { useBootstrap } from '../../../app/context.js';
import { PortalAccessTab } from './tab.js';

vi.mock('../../../app/context.js', () => ({ useBootstrap: vi.fn() }));
const homeId = '019ab4f0-0000-7000-8000-000000000001', memberId = '019ab4f0-0000-7000-8000-000000000002', inviteId = '019ab4f0-0000-7000-8000-000000000003';
const person = { id: memberId, householdId: homeId, firstName: 'Alex', lastName: 'Smith', email: null, phone: null, photoKey: null, dateOfBirth: '1990-01-01',
  sms: { phoneValid: false, phoneE164: null, notices: null, announcements: null },
  status: 'active', emergencyContacts: [], emailOptOut: false, emailDeliverable: true, anonymizedAt: null, revision: 1, createdAt: '2026-10-22T12:00:00Z' };
const invitation = { id: inviteId, scope: 'member', memberId, memberName: 'Alex Smith', email: 'alex@example.test', expiresAt: '2026-11-04T12:00:00.000Z' };
const login = { id: inviteId, householdId: homeId, userId: memberId, scope: 'member', memberId, email: 'old-login@example.test', createdAt: person.createdAt };
const currentEmail = 'current@example.test';
const genericError = "We couldn't update portal access. Check the details and try again.";
const refusalHint = "The join couldn't set up a portal login for this address because it belongs to a staff login. Invite the member with another address.";
let loginsFail = false, failReadsAfterRevoke = false, ownLogin = false;
let outstanding: unknown[] = [], fail = false, listFails = false, uncertain = false, memberFails = false;
let memberEmail: string | null, logins: unknown[], refused: boolean, inviteError: { status: number; reason?: string[] } | undefined;
let people: unknown[], peopleFail: boolean, chooseError: { status: number; reason: string } | undefined;
const generations: string[] = [];
const sent: unknown[] = [];
const calls: [string, string][] = [];
function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push([method, path]);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (path === `/api/households/${homeId}/portal-invitations` && method === 'POST') {
      if (inviteError) return json({ error: { code: 'request_failed', ...(inviteError.reason ? { details: { reason: inviteError.reason } } : {}) } }, inviteError.status);
      const body = JSON.parse(String(init?.body)) as { sendGeneration: string; delivery: string };
      sent.push(body);
      if (body.delivery === 'print') return json({ data: { delivery: 'print', invitationUrl: 'https://gym.example.test/invite#token', invitation: { userId: memberId, scope: 'payer', memberId: null, expiresAt: invitation.expiresAt } } });
      generations.push(body.sendGeneration);
      return json({ data: { delivery: 'email', invitation: { userId: memberId, scope: 'member', memberId, expiresAt: invitation.expiresAt }, ...(uncertain ? { outcome: 'unknown' } : {}) } });
    }
    if (path === '/api/members/' + memberId) return memberFails ? json({ error: { code: 'internal' } }, 500) : json({ data: { ...person, email: memberEmail } });
    if (path === `/api/members?householdId=${homeId}&limit=100&offset=0`) return peopleFail ? json({ error: { code: 'internal' } }, 500)
      : json({ data: people, pagination: { limit: 100, offset: 0, total: people.length } });
    if (path === `/api/households/${homeId}/users/${login.id}/member` && method === 'PUT') {
      if (chooseError) return json({ error: { code: 'request_failed', details: { reason: [chooseError.reason] } } }, chooseError.status);
      const body = JSON.parse(String(init?.body)) as { memberId: string | null };
      sent.push(body); logins = logins.map(row => ({ ...row as object, memberId: body.memberId }));
      const { id, householdId, userId, createdAt } = login;
      return json({ data: { id, householdId, userId, scope: 'payer', memberId: body.memberId, createdAt } });
    }
    if (path === `/api/households/${homeId}/users/${login.id}` && method === 'DELETE') {
      if (ownLogin) return json({ error: { code: 'forbidden', details: { reason: ['own_login'] } } }, 403);
      logins = []; loginsFail = failReadsAfterRevoke; return json({ data: null }); }
    if (path.includes('/portal-logins') && loginsFail) return json({ error: { code: 'internal' } }, 500);
    if (path.includes('/portal-logins')) return json({ data: logins, pagination: { limit: 20, offset: 0, total: logins.length },
      ...(refused ? { inviteRefused: { reason: 'staff_identity' } } : {}) });
    if (path === `/api/households/${homeId}/portal-invitations` && method === 'GET') return listFails ? json({ error: { code: 'internal' } }, 500) : json({ data: outstanding });
    if (path === `/api/households/${homeId}/portal-invitations/${inviteId}` && method === 'DELETE') {
      if (fail) return json({ error: { code: 'not_found' } }, 404);
      outstanding = []; return json({ data: null });
    }
    return json({ error: { code: 'not_found' } }, 404);
  }));
}
function start(role: 'owner' | 'front_desk' = 'front_desk') {
  const data: ShellBootstrap = { gym: { id: homeId, name: 'Test gym', timezone: 'UTC', currency: 'USD', enabledModules: [] }, session: { userId: memberId, displayName: 'Test User', roles: [role], member: false }, login: { password: true, magicLink: false } };
  vi.mocked(useBootstrap).mockReturnValue(new QueryObserver(new QueryClient(), { queryKey: ['bootstrap'], initialData: data, queryFn: async () => data }).getCurrentResult());
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { ...render(<QueryClientProvider client={cache}><PortalAccessTab memberId={memberId}/></QueryClientProvider>), cache };
}
beforeEach(() => {
  sessionStorage.clear(); uncertain = false; generations.length = 0; outstanding = [invitation]; fail = false; listFails = false; memberFails = false; calls.length = 0;
  loginsFail = false; failReadsAfterRevoke = false; ownLogin = false; memberEmail = null; logins = []; refused = false; inviteError = undefined;
  people = [person]; peopleFail = false; chooseError = undefined; sent.length = 0; stubFetch();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('portal access tab invitations', () => {
  it('keeps the invite dialog and the typed address when a background read of the member fails', async () => {
    const user = userEvent.setup(); const { cache } = start();
    await user.click(await screen.findByRole('button', { name: 'Invite' }));
    await user.type(within(screen.getByRole('dialog')).getByLabelText('Login email'), 'new@example.test');
    const key = ['members', homeId, memberId];
    await waitFor(() => expect(cache.getQueryState(key)?.status).toBe('success'));
    await act(() => cache.fetchQuery({ queryKey: key, queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
    // The query cache tells the screen about the failure on the next timer turn.
    await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
    expect(cache.getQueryState(key)?.status).toBe('error');
    expect(cache.getQueryData(key)).toBeDefined();
    expect((within(screen.getByRole('dialog')).getByLabelText('Login email') as HTMLInputElement).value).toBe('new@example.test');
    expect(screen.queryByText('Something went wrong. Please try again.')).toBeNull();
  });
  it('lists outstanding invitations with scope, member, address and expiry, and hides the list when there are none', async () => {
    const view = start();
    await screen.findByRole('heading', { name: 'Invitations not yet accepted' });
    expect(screen.getByText('alex@example.test')).toBeDefined();
    expect(screen.getByText(/This member only/).textContent).toContain('Alex Smith');
    expect(screen.getByText('Expires').parentElement?.querySelector('time')?.getAttribute('datetime')).toBe(invitation.expiresAt);
    view.unmount(); outstanding = []; start();
    await screen.findByText('No portal logins yet');
    expect(screen.queryByRole('heading', { name: 'Invitations not yet accepted' })).toBeNull();
  });
  it('still shows the logins and the invite button when the invitation list fails, and retries it', async () => {
    listFails = true; const user = userEvent.setup(); start();
    expect((await screen.findByRole('alert')).textContent).toContain("couldn't load the outstanding invitations");
    expect(screen.getByRole('button', { name: 'Invite' })).toBeDefined();
    listFails = false; await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('alex@example.test');
  });
  it('revokes an invitation after confirmation and refreshes the list', async () => {
    const user = userEvent.setup(); start();
    await user.click(await screen.findByRole('button', { name: 'Revoke invitation' }));
    expect(screen.getByText('Revoke this invitation? Its link will stop working.')).toBeDefined();
    expect(calls.some(([method]) => method === 'DELETE')).toBe(false);
    await user.click(screen.getByRole('dialog').querySelector('button[type=submit]')!);
    await waitFor(() => expect(calls).toContainEqual(['DELETE', `/api/households/${homeId}/portal-invitations/${inviteId}`]));
    await waitFor(() => expect(screen.queryByText('alex@example.test')).toBeNull());
    expect(screen.queryByRole('heading', { name: 'Invitations not yet accepted' })).toBeNull();
  });
  it("says the logins couldn't be loaded again after a revoke whose read fails, hides Revoke on that login, and clears on a working retry", async () => {
    logins = [login]; failReadsAfterRevoke = true; outstanding = [];
    const user = userEvent.setup(); start();
    await user.click(await screen.findByRole('button', { name: 'Revoke access' }));
    await user.click(screen.getByRole('dialog').querySelector('button[type=submit]')!);
    expect(await screen.findByText("Updated, but the logins couldn't be loaded again")).toBeDefined();
    expect(screen.getByText('old-login@example.test')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Revoke access' })).toBeNull();
    loginsFail = false; await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText("Updated, but the logins couldn't be loaded again")).toBeNull());
    expect(screen.queryByText('old-login@example.test')).toBeNull();
  });
  it('says an owner or admin has to remove one\'s own login, and keeps it listed', async () => {
    logins = [login]; ownLogin = true; outstanding = [];
    const user = userEvent.setup(); start();
    await user.click(await screen.findByRole('button', { name: 'Revoke access' }));
    await user.click(screen.getByRole('dialog').querySelector('button[type=submit]')!);
    expect((await screen.findByRole('alert')).textContent).toBe('This is your own portal login. Ask an owner or admin to remove it.');
    expect(screen.getByText('old-login@example.test')).toBeDefined();
  });
  it('keeps the invitation and the dialog, with an error, when revoking fails', async () => {
    fail = true; const user = userEvent.setup(); start();
    await user.click(await screen.findByRole('button', { name: 'Revoke invitation' }));
    await user.click(screen.getByRole('dialog').querySelector('button[type=submit]')!);
    expect((await screen.findByRole('alert')).textContent).toContain("couldn't update portal access");
    expect(screen.getByText('alex@example.test')).toBeDefined();
  });
  it("shows the member read's error with a retry when the first read of the member fails", async () => {
    memberFails = true; const user = userEvent.setup(); start();
    await screen.findByText('Something went wrong. Please try again.');
    expect(calls.some(([, path]) => path.includes('/portal-logins'))).toBe(false);
    memberFails = false; await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('button', { name: 'Invite' });
  });
});

describe('portal access tab invitation guidance', () => {
  it.each([
    [409, ['unrelated', 'already_linked_household'], 'This login already has access to this household. Revoke its current access first to change its role.'],
    [409, ['member_has_login'], 'This member already has a portal login.'],
    [403, ['staff_account'], 'This address belongs to a staff login. Use another address.'],
    [400, ['adult_birth_date_required'], 'Member-only access needs a date of birth showing they are at least 18.'],
    [500, undefined, genericError],
    [409, undefined, genericError],
    [409, ['unknown'], genericError],
  ] as const)('explains invite refusal %s %j', async (status, reason, message) => {
    inviteError = { status, ...(reason === undefined ? {} : { reason: [...reason] }) };
    memberEmail = currentEmail;
    const user = userEvent.setup();
    start();
    await user.click(await screen.findByRole('button', { name: 'Invite' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Invite' }));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
  });
  it.each([['member save', ['members']], ['profile refresh', ['members', homeId]]])('prefills the new address after %s', async (_action, queryKey) => {
    memberEmail = 'before@example.test';
    const user = userEvent.setup(), { cache } = start();
    await screen.findByRole('button', { name: 'Invite' });
    memberEmail = currentEmail;
    await act(async () => { await cache.invalidateQueries({ queryKey }); });
    await user.click(screen.getByRole('button', { name: 'Invite' }));
    expect((screen.getByLabelText('Login email') as HTMLInputElement).value).toBe(currentEmail);
  });
  it('opens an empty email field for a member without an address, with no refusal hint or old-address note', async () => {
    const user = userEvent.setup();
    start();
    await screen.findByText(invitation.email);
    expect(screen.queryByText(refusalHint)).toBeNull();
    expect(screen.queryByText(/current email/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Invite' }));
    expect((screen.getByLabelText('Login email') as HTMLInputElement).value).toBe('');
  });
  it('shows the join refusal hint and opens Invite from it with an empty email field', async () => {
    refused = true;
    memberEmail = currentEmail;
    const user = userEvent.setup();
    start();
    const hint = await screen.findByText(refusalHint);
    await user.click(within(hint.parentElement!).getByRole('button', { name: 'Invite' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Invite' }));
    expect((dialog.getByLabelText('Login email') as HTMLInputElement).value).toBe('');
  });
  it('marks old addresses only for access specific to this member', async () => {
    memberEmail = currentEmail;
    const caseMatch = { ...invitation, id: homeId, email: currentEmail.toUpperCase() };
    const payer = { ...invitation, id: memberId, scope: 'payer', memberId: null, email: 'payer@example.test' };
    const otherMember = { ...invitation, id: '019ab4f0-0000-7000-8000-000000000004', memberId: homeId, email: 'another@example.test' };
    outstanding = [invitation, caseMatch, payer, otherMember];
    logins = [login];
    start();
    const row = (email: string) => within(screen.getByText(email).closest('li')!);
    const note = "Not the member's current email (" + currentEmail + ').';
    await screen.findByText(invitation.email);
    expect(row(invitation.email).getByText(note)).toBeDefined();
    expect(row(login.email).getByText(note)).toBeDefined();
    for (const entry of [caseMatch, payer, otherMember]) expect(row(entry.email).queryByText(note)).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Resend to current email' })).toHaveLength(1);
  });
  it.each([false, true])('confirms before revoking the old invitation and opens Invite only on success (failure %s)', async (fails) => {
    fail = fails;
    memberEmail = currentEmail;
    const user = userEvent.setup();
    start();
    await user.click(await screen.findByRole('button', { name: 'Resend to current email' }));
    const dialog = screen.getByRole('dialog', { name: 'Revoke invitation' });
    expect(calls.some(([method]) => method === 'DELETE')).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Revoke invitation' }));
    if (fails) {
      expect((await screen.findByRole('alert')).textContent).toBe(genericError);
      expect(screen.getByText(invitation.email)).toBeDefined();
      expect(screen.queryByRole('dialog', { name: 'Invite' })).toBeNull();
    } else {
      const next = within(await screen.findByRole('dialog', { name: 'Invite' }));
      expect((next.getByLabelText('Login email') as HTMLInputElement).value).toBe(currentEmail);
      expect((next.getByLabelText('Access') as HTMLSelectElement).value).toBe('member');
      expect(screen.queryByText(invitation.email)).toBeNull();
      expect(calls.filter(([method]) => method === 'POST')).toEqual([]);
    }
    expect(calls).toContainEqual(['DELETE', `/api/households/${homeId}/portal-invitations/${inviteId}`]);
  });
});

describe('whose login a payer login is', () => {
  const payerLogin = { ...login, scope: 'payer', memberId: null, email: 'payer@example.test' };
  const undated = { ...person, id: '019ab4f0-0000-7000-8000-000000000005', firstName: 'Robin', dateOfBirth: null };
  const child = { ...person, id: '019ab4f0-0000-7000-8000-000000000006', firstName: 'Sam', dateOfBirth: '2020-01-01' };
  const erased = { ...person, id: '019ab4f0-0000-7000-8000-000000000007', firstName: 'Erased', anonymizedAt: person.createdAt };
  const field = 'Whose login is this?', choose = 'Choose whose login';
  beforeEach(() => { outstanding = []; logins = [payerLogin]; people = [person, undated, child, erased]; });
  const options = () => within(screen.getByLabelText(field)).getAllByRole('option').map(option => option.textContent);

  it('lets an owner choose an adult or nobody, and shows the choice on the login', async () => {
    const user = userEvent.setup(); start('owner');
    await screen.findByText('Nobody chosen as its user');
    await user.click(screen.getByRole('button', { name: choose }));
    await waitFor(() => expect(options()).toEqual(['Nobody chosen', 'Alex Smith', 'Robin Smith']));
    await user.selectOptions(screen.getByLabelText(field), 'Robin Smith');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Used by Robin Smith');
    await user.click(screen.getByRole('button', { name: choose }));
    expect((screen.getByLabelText(field) as HTMLSelectElement).value).toBe(undated.id);
    await user.selectOptions(screen.getByLabelText(field), 'Nobody chosen');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Nobody chosen as its user');
    expect(sent).toEqual([{ memberId: undated.id }, { memberId: null }]);
  });
  it('keeps a member already chosen on offer after they are recorded as a child', async () => {
    logins = [{ ...payerLogin, memberId: child.id }];
    const user = userEvent.setup(); start('owner');
    await screen.findByText('Used by Sam Smith');
    await user.click(screen.getByRole('button', { name: choose }));
    expect(options()).toEqual(['Nobody chosen', 'Sam Smith', 'Alex Smith', 'Robin Smith']);
    expect((screen.getByLabelText(field) as HTMLSelectElement).value).toBe(child.id);
  });
  it.each([
    [409, 'member_has_login', 'This member already has a portal login.'],
    [400, 'recorded_child', "This member is recorded as under 18, so a payer login can't be theirs."],
  ])('explains refusal %s %s and keeps the dialog', async (status, reason, message) => {
    chooseError = { status, reason };
    const user = userEvent.setup(); start('owner');
    await user.click(await screen.findByRole('button', { name: choose }));
    await waitFor(() => expect(options()).toHaveLength(3));
    await user.selectOptions(screen.getByLabelText(field), 'Alex Smith');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(screen.getByRole('dialog', { name: choose })).toBeDefined();
  });
  it('blocks the choice while the household\'s members can\'t be read, and offers a retry', async () => {
    peopleFail = true; const user = userEvent.setup(); start('owner');
    await user.click(await screen.findByRole('button', { name: choose }));
    expect((await screen.findByRole('alert')).textContent).toContain("couldn't load the household's members");
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    peopleFail = false; await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(options()).toHaveLength(3));
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it('offers the choice on a payer invitation only, naming nobody by default', async () => {
    const user = userEvent.setup(); start('owner');
    const invite = async (pick?: string) => {
      await user.click(await screen.findByRole('button', { name: 'Invite' }));
      expect(screen.queryByLabelText(field)).toBeNull();
      await user.selectOptions(screen.getByLabelText('Access'), 'payer');
      expect((screen.getByLabelText(field) as HTMLSelectElement).value).toBe('');
      if (pick) await user.selectOptions(screen.getByLabelText(field), pick);
      await user.type(screen.getByLabelText('Login email'), 'new@example.test');
      await user.click(screen.getByRole('dialog').querySelector('button[type=submit]')!);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    };
    await screen.findByText('Nobody chosen as its user');
    await invite(); await invite('Robin Smith');
    expect(sent).toEqual([expect.objectContaining({ scope: 'payer', memberId: null }), expect.objectContaining({ scope: 'payer', memberId: undated.id })]);
  });
  it('shows front desk whose login it is without the choice', async () => {
    logins = [{ ...payerLogin, memberId: person.id }];
    const user = userEvent.setup(); start();
    await screen.findByText('Used by Alex Smith');
    expect(screen.queryByRole('button', { name: choose })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Invite' }));
    await user.selectOptions(screen.getByLabelText('Access'), 'payer');
    expect(screen.queryByLabelText(field)).toBeNull();
  });
  it.each([true, undefined])('says when revoking opens the staff notes about its user (%s)', async (hidesStaffNotes) => {
    logins = [{ ...payerLogin, ...(hidesStaffNotes ? { hidesStaffNotes } : {}) }];
    const user = userEvent.setup(); start();
    await user.click(await screen.findByRole('button', { name: 'Revoke access' }));
    const notice = within(screen.getByRole('dialog')).queryByText(/they can open those notes/);
    expect(notice?.textContent.includes('link their staff profile') ?? false).toBe(!!hidesStaffNotes);
  });
});

it('keeps an uncertain invitation in the dialog with a deliberate resend', async () => {
  uncertain = true; const user = userEvent.setup(); start();
  await user.click(await screen.findByRole('button', { name: 'Invite' }));
  await user.type(screen.getByLabelText('Login email'), 'alex@example.test');
  await user.selectOptions(screen.getByLabelText('Invitation delivery'), 'email');
  await user.click(screen.getByRole('dialog').querySelector('button[type=submit]')!);
  expect((await screen.findByRole('status')).textContent).toContain('may have been delivered');
  expect(generations).toHaveLength(1);
  uncertain = false; await user.click(screen.getByRole('button', { name: 'Send again' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(generations).toHaveLength(2); expect(generations[1]).not.toBe(generations[0]);
});

it('drops a stale uncertain warning when the dialog reopens, and replays the same generation', async () => {
  uncertain = true; const user = userEvent.setup(); start();
  const send = async () => {
    await user.click(await screen.findByRole('button', { name: 'Invite' }));
    await user.type(screen.getByLabelText('Login email'), 'alex@example.test');
    await user.selectOptions(screen.getByLabelText('Invitation delivery'), 'email');
  };
  await send(); await user.click(screen.getByRole('dialog').querySelector('button[type=submit]')!);
  await screen.findByRole('status');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  await user.click(screen.getByRole('button', { name: 'Discard changes' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await send();
  expect(screen.queryByText(/may have been delivered/)).toBeNull(); expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
  await user.click(screen.getByRole('dialog').querySelector('button[type=submit]')!);
  await screen.findByRole('status');
  expect(generations).toHaveLength(2); expect(generations[1]).toBe(generations[0]);
});
