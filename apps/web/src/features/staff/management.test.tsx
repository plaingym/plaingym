// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SharedCredential, SharedCredentials, StaffProfile } from '@plaingym/shared/contracts';
import { StaffManagement } from './management.js';
import { StaffRequestError, type OpenedNotes, type StaffClient } from './client.js';
import { resizeStaffPhoto } from './photo.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ShellServicesContext } from '../../app/context.js';
import { createShellServices, type ShellBootstrap } from '../../app/services.js';
import { stubWarnings, warning } from '../credentials/warnings.test-helper.js';
vi.mock('./photo.js', () => ({ resizeStaffPhoto: vi.fn() }));

const profile: StaffProfile = { id: '01900000-0000-7000-8000-000000000001', userId: '01900000-0000-7000-8000-000000000002', memberId: null, displayName: 'Alex Coach', bio: 'Coach bio', rank: 'Level 2', photoKey: null, isPublic: false, revision: 7, createdAt: '2026-10-22T12:00:00Z' };
function services(): StaffClient {
  return { profiles: vi.fn().mockResolvedValue({ data: [profile], pagination: { limit: 25, offset: 0, total: 1 } }),
    people: vi.fn().mockResolvedValue({ data: [{ id: profile.userId!, displayName: 'Alex Coach', email: 'alex@example.test' }], total: 1 }),
    person: vi.fn().mockResolvedValue({ id: profile.userId!, displayName: 'Alex Coach', email: 'alex@example.test' }),
    roles: vi.fn().mockResolvedValue({ data: [{ id: 'coach-role', userId: profile.userId, displayName: 'Alex Coach', role: 'coach', revision: 2, createdAt: profile.createdAt }, { id: 'owner-role', userId: 'owner', displayName: 'Morgan Owner', role: 'owner', revision: 1, createdAt: profile.createdAt }], pagination: { limit: 25, offset: 0, total: 2 } }),
    createProfile: vi.fn().mockResolvedValue(profile), updateProfile: vi.fn().mockResolvedValue(profile),
    invite: vi.fn().mockResolvedValue({ delivery: 'print', staffRole: { id: 'new-role', userId: 'new-user', role: 'coach', revision: 1, createdAt: profile.createdAt }, invitationUrl: 'https://gym.example.test/staff-invitation#private-token' }),
    grantRole: vi.fn().mockResolvedValue(undefined), changeRole: vi.fn().mockResolvedValue(undefined), revokeRole: vi.fn().mockResolvedValue(undefined), resetPassword: vi.fn().mockResolvedValue(undefined), uploadPhoto: vi.fn().mockResolvedValue(profile), opensStaffNotes: vi.fn().mockResolvedValue({ linked: false, others: false }),
    sharedCredentials: vi.fn().mockResolvedValue(null) };
}
// The warnings tests stub `fetch`; a failed one must not leave the stub to the tests after it.
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it.each(['owner', 'admin'] as const)('shows admin role changes and revocation only to an owner: %s', async actorRole => {
  const service = services();
  vi.mocked(service.roles).mockResolvedValue({ data: [{ id: 'peer-admin', userId: profile.userId!, displayName: 'Peer Admin',
    role: 'admin', revision: 1, createdAt: profile.createdAt }], pagination: { limit: 25, offset: 0, total: 1 } });
  render(<StaffManagement roles={[actorRole]} passwordEnabled services={service}/>);
  await screen.findByText('Peer Admin');
  expect(Boolean(screen.queryByRole('button', { name: 'Change role' }))).toBe(actorRole === 'owner');
  expect(Boolean(screen.queryByRole('button', { name: 'Revoke access' }))).toBe(actorRole === 'owner');
});
it('names the owner independently of profile search and grants access by an explicit person selection at 360 px', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  const service = services(), user = userEvent.setup();
  render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await screen.findByText('Morgan Owner');
  expect(document.body.textContent).not.toContain(profile.userId);
  const grant = screen.getByRole('button', { name: 'Grant role' });
  expect((grant as HTMLButtonElement).disabled).toBe(true);
  await user.type(screen.getByLabelText('Find an account by name or email'), 'Alex Coach');
  await user.click(await screen.findByRole('button', { name: 'Alex Coach alex@example.test' }));
  await user.type(screen.getByLabelText('Find an account by name or email'), '{Enter}');
  expect(service.grantRole).not.toHaveBeenCalled();
  await user.click(grant);
  await waitFor(() => expect(service.grantRole).toHaveBeenCalledWith(profile.userId, 'coach'));
  expect(service.people).toHaveBeenCalledWith('account', 'Alex Coach', 0);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Grant role' }) as HTMLButtonElement).disabled).toBe(true));
  expect(screen.queryByRole('button', { name: 'Clear selection' })).toBeNull();
});
it('labels a profile link that no longer resolves instead of a placeholder', async () => {
  const service = services(), user = userEvent.setup();
  vi.mocked(service.person).mockResolvedValue(null);
  render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await user.click(await screen.findByRole('button', { name: 'Edit Alex Coach' }));
  expect(await within(screen.getByRole('dialog')).findByText(/Linked person unavailable/)).toBeDefined();
});
it('shows the profile section, such as its credentials, only for a saved profile', async () => {
  const service = services(), user = userEvent.setup();
  render(<StaffManagement roles={['owner']} passwordEnabled services={service} profileSection={({ staffProfileId }) => <p>Section for {staffProfileId}</p>}/>);
  await user.click(await screen.findByRole('button', { name: 'Edit Alex Coach' }));
  expect(within(screen.getByRole('dialog')).getByText('Section for ' + profile.id)).toBeDefined();
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  await user.click(screen.getByRole('button', { name: 'Add profile' }));
  expect(within(screen.getByRole('dialog')).queryByText(/Section for/)).toBeNull();
});
it('searches profile links by person and preserves an existing link until explicitly cleared', async () => {
  const service = services(), user = userEvent.setup();
  render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await user.click(await screen.findByRole('button', { name: 'Edit Alex Coach' }));
  const dialog = within(screen.getByRole('dialog'));
  await dialog.findByRole('button', { name: 'Clear selection' });
  await user.type(dialog.getByLabelText('Find a member to link (optional)'), 'Casey Phone');
  await waitFor(() => expect(service.people).toHaveBeenCalledWith('member', 'Casey Phone', 0));
  await user.click(dialog.getByRole('button', { name: 'Save profile' }));
  await waitFor(() => expect(service.updateProfile).toHaveBeenCalledWith(profile.id, expect.objectContaining({ userId: profile.userId, memberId: null })));
  await user.click(await screen.findByRole('button', { name: 'Edit Alex Coach' }));
  await user.click(await within(screen.getByRole('dialog')).findByRole('button', { name: 'Clear selection' }));
  await user.click(screen.getByRole('button', { name: 'Save profile' }));
  await waitFor(() => expect(service.updateProfile).toHaveBeenLastCalledWith(profile.id, expect.objectContaining({ userId: null })));
});
it('says when clearing or changing the linked member opens the staff notes about them, and waits for the check to save', async () => {
  const linked: StaffProfile = { ...profile, memberId: '01900000-0000-7000-8000-000000000008' }, other = '01900000-0000-7000-8000-000000000009';
  const service = services(), user = userEvent.setup();
  vi.mocked(service.profiles).mockResolvedValue({ data: [linked], pagination: { limit: 25, offset: 0, total: 1 } });
  vi.mocked(service.person).mockImplementation(async (kind, id) => ({ id, displayName: kind === 'member' ? 'Alex Member' : 'Alex Coach', email: null }));
  vi.mocked(service.people).mockImplementation(async kind => ({ data: kind === 'member' ? [{ id: linked.memberId!, displayName: 'Alex Member', email: null }, { id: other, displayName: 'Sam Member', email: null }] : [], total: 2 }));
  render(<StaffManagement roles={['owner']} passwordEnabled timezone="America/Los_Angeles" services={service}/>);
  await user.click(await screen.findByRole('button', { name: 'Edit Alex Coach' }));
  const dialog = within(screen.getByRole('dialog')), save = () => dialog.getByRole<HTMLButtonElement>('button', { name: 'Save profile' });
  await dialog.findByRole('button', { name: 'Sam Member' });
  expect(service.opensStaffNotes).not.toHaveBeenCalled();
  const links = { userId: linked.userId, memberId: linked.memberId }, answer = Promise.withResolvers<OpenedNotes>();
  vi.mocked(service.opensStaffNotes).mockReturnValueOnce(answer.promise);
  await user.click(dialog.getAllByRole('button', { name: 'Clear selection' })[0]!);
  expect(service.opensStaffNotes).toHaveBeenLastCalledWith(links, { ...links, memberId: null }, 'America/Los_Angeles');
  expect(save().disabled).toBe(true);
  answer.resolve({ linked: true, others: false });
  expect(await dialog.findByText(/they can open those notes/)).toBeDefined();
  expect(dialog.queryByText(/must be the account's own person/)).toBeNull();
  expect(save().disabled).toBe(false);
  // Choosing the member again takes the warning back; another member is checked anew, and a failed check says so.
  await user.click(dialog.getByRole('button', { name: 'Alex Member' }));
  expect(dialog.queryByText(/they can open those notes/)).toBeNull();
  vi.mocked(service.opensStaffNotes).mockRejectedValueOnce(new Error('offline'));
  await user.click(dialog.getByRole('button', { name: 'Sam Member' }));
  expect(service.opensStaffNotes).toHaveBeenLastCalledWith(links, { ...links, memberId: other }, 'America/Los_Angeles');
  expect(await dialog.findByText(/couldn't check whether this change/)).toBeDefined();
  await user.click(save());
  await waitFor(() => expect(service.updateProfile).toHaveBeenCalledWith(linked.id, expect.objectContaining({ memberId: other })));
  // The next form starts from the saved links.
  vi.mocked(service.opensStaffNotes).mockClear();
  await user.click(await screen.findByRole('button', { name: 'Edit Alex Coach' }));
  expect(screen.queryByText(/open the staff notes/)).toBeNull();
  expect(service.opensStaffNotes).not.toHaveBeenCalled();
});
it('says when the chosen member must be the account\'s own person, in a new profile and beside what a move opens', async () => {
  const member = '01900000-0000-7000-8000-000000000008', service = services(), user = userEvent.setup();
  vi.mocked(service.people).mockImplementation(async kind => ({ data: [{ id: kind === 'member' ? member : profile.userId!, displayName: kind === 'member' ? 'Sam Member' : 'Alex Coach', email: null }], total: 1 }));
  render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await user.click(await screen.findByRole('button', { name: 'Add profile' }));
  let dialog = within(screen.getByRole('dialog'));
  await user.click(await dialog.findByRole('button', { name: 'Sam Member' }));
  expect(service.opensStaffNotes).not.toHaveBeenCalled();
  vi.mocked(service.opensStaffNotes).mockResolvedValue({ linked: false, others: true });
  await user.click(dialog.getByRole('button', { name: 'Alex Coach' }));
  expect(service.opensStaffNotes).toHaveBeenLastCalledWith({ userId: null, memberId: null }, { userId: profile.userId, memberId: member }, 'UTC');
  expect(await dialog.findByText(/must be the account's own person/)).toBeDefined();
  expect(dialog.queryByText(/they can open those notes/)).toBeNull();
  await user.click(dialog.getByRole('button', { name: 'Cancel' }));
  vi.mocked(service.opensStaffNotes).mockResolvedValue({ linked: true, others: true });
  await user.click(screen.getByRole('button', { name: 'Edit Alex Coach' }));
  dialog = within(screen.getByRole('dialog'));
  await user.click(await dialog.findByRole('button', { name: 'Sam Member' }));
  expect(await dialog.findByText(/must be the account's own person/)).toBeDefined();
  expect(dialog.getByText(/they can open those notes/)).toBeDefined();
});
describe('credentials of a type members and staff hold, when the linked member changes', () => {
  const linked: StaffProfile = { ...profile, userId: null, memberId: '01900000-0000-7000-8000-000000000008' };
  const record = (last: string, typeName: string, more: Partial<SharedCredential> = {}): SharedCredential => ({ id: '01900000-0000-7000-8000-0000000000' + last, typeName,
    issuedOn: '2026-01-10', expiresOn: '2029-01-09', expires: true, status: 'current', state: 'current', ...more });
  const firstAid = record('21', 'First aid'), old = record('22', 'First aid', { issuedOn: '2023-01-10', expiresOn: '2026-01-09', state: 'expired' }),
    license = record('23', 'Coaching license', { issuedOn: null, expires: false, status: 'revoked', state: null });
  const checkbox = (name: RegExp) => screen.getByRole<HTMLInputElement>('checkbox', { name });
  const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save profile' });
  async function unlinking(shared: SharedCredentials | null) {
    const service = services(), user = userEvent.setup();
    vi.mocked(service.profiles).mockResolvedValue({ data: [linked], pagination: { limit: 25, offset: 0, total: 1 } });
    vi.mocked(service.updateProfile).mockResolvedValue({ ...linked, memberId: null, revision: 8 });
    vi.mocked(service.sharedCredentials).mockResolvedValue(shared);
    render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
    await user.click(await screen.findByRole('button', { name: 'Edit Alex Coach' }));
    const clear = await within(screen.getByRole('dialog')).findByRole('button', { name: 'Clear selection' });
    expect(service.sharedCredentials).not.toHaveBeenCalled();
    return { service, user, clear };
  }
  it('lists each with its type, dates and status, starts with what moves by default and sends what is picked', async () => {
    const { service, user, clear } = await unlinking({ records: [firstAid, old, license], movesByDefault: true });
    expect(screen.queryByRole('group', { name: 'Credentials to move to this profile' })).toBeNull();
    await user.click(clear);
    const list = within(await screen.findByRole('group', { name: 'Credentials to move to this profile' }));
    expect(list.getAllByRole<HTMLInputElement>('checkbox').map((box) => box.checked)).toEqual([true, true, true]);
    expect(list.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'First aid Current Issued: Jan 10, 2026 · Expires: Jan 9, 2029', 'First aid Expired Issued: Jan 10, 2023 · Expired: Jan 9, 2026', 'Coaching license Revoked Doesn\'t expire']);
    await user.click(checkbox(/First aid Current/));
    await user.click(save());
    await waitFor(() => expect(service.updateProfile).toHaveBeenCalledWith(linked.id, expect.objectContaining({ memberId: null, revision: 7,
      credentials: { move: [old.id, license.id], keep: [firstAid.id] } })));
    expect(service.sharedCredentials).toHaveBeenCalledExactlyOnceWith(linked.id);
  });
  it('starts with none picked while another profile stays linked', async () => {
    const { service, user, clear } = await unlinking({ records: [firstAid, old], movesByDefault: false });
    await user.click(clear);
    await user.click(await screen.findByRole('checkbox', { name: /First aid Current/ }));
    expect(checkbox(/First aid Expired/).checked).toBe(false);
    await user.click(save());
    await waitFor(() => expect(service.updateProfile).toHaveBeenCalledWith(linked.id, expect.objectContaining({ credentials: { move: [firstAid.id], keep: [old.id] } })));
  });
  it('asks nothing without such a record, or for someone who may not see them', async () => {
    const { service, user, clear } = await unlinking({ records: [], movesByDefault: true });
    await user.click(clear);
    await waitFor(() => expect(save().disabled).toBe(false));
    expect(screen.queryByRole('group', { name: 'Credentials to move to this profile' })).toBeNull();
    await user.click(save());
    // Naming none lets the server refuse if one was added since.
    await waitFor(() => expect(service.updateProfile).toHaveBeenCalledWith(linked.id, expect.objectContaining({ credentials: { move: [], keep: [] } })));
    cleanup();
    const hidden = await unlinking(null);
    await hidden.user.click(hidden.clear);
    await waitFor(() => expect(save().disabled).toBe(false));
    await hidden.user.click(save());
    await waitFor(() => expect(hidden.service.updateProfile).toHaveBeenCalled());
    expect(vi.mocked(hidden.service.updateProfile).mock.lastCall![1]).not.toHaveProperty('credentials');
  });
  it('waits for the list to save, and offers to read it again when it fails', async () => {
    const { service, user, clear } = await unlinking(null), answer = Promise.withResolvers<SharedCredentials | null>();
    vi.mocked(service.sharedCredentials).mockReturnValueOnce(answer.promise);
    await user.click(clear);
    expect(save().disabled).toBe(true);
    answer.reject(new Error('offline'));
    expect(await screen.findByText(/credentials couldn't load/)).toBeDefined();
    expect(save().disabled).toBe(true);
    vi.mocked(service.sharedCredentials).mockResolvedValueOnce({ records: [firstAid], movesByDefault: true });
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('checkbox', { name: /First aid/ })).toBeDefined();
    expect(screen.queryByText(/credentials couldn't load/)).toBeNull();
    expect(save().disabled).toBe(false);
  });
  it('shows the list again when the save is refused because it changed, keeping the picks and the form', async () => {
    const { service, user, clear } = await unlinking({ records: [firstAid, old], movesByDefault: true });
    await user.click(clear);
    await user.click(await screen.findByRole('checkbox', { name: /First aid Current/ }));
    await user.type(screen.getByLabelText('Rank'), ' plus');
    vi.mocked(service.updateProfile).mockRejectedValueOnce(new StaffRequestError(409, ['credentials_changed']));
    vi.mocked(service.sharedCredentials).mockResolvedValue({ records: [license, firstAid], movesByDefault: true });
    await user.click(save());
    const refusal = async () => (await screen.findByText(/nothing was saved. Check them/)).closest('[role="alert"]');
    expect(await refusal()).toBe(document.activeElement);
    // Refused again, the same message takes the focus again.
    vi.mocked(service.updateProfile).mockRejectedValueOnce(new StaffRequestError(409, ['credentials_changed']));
    await waitFor(() => expect(save().disabled).toBe(false));
    await user.click(save());
    await waitFor(async () => expect(await refusal()).toBe(document.activeElement));
    expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: /Coaching license/ })).checked).toBe(true);
    expect(checkbox(/First aid Current/).checked).toBe(false);
    expect(screen.queryByText(/Reload staff before saving/)).toBeNull();
    await user.click(save());
    await waitFor(() => expect(service.updateProfile).toHaveBeenLastCalledWith(linked.id, expect.objectContaining({ rank: 'Level 2 plus', credentials: { move: [license.id], keep: [firstAid.id] } })));
  });
  it('takes the question back with the change, and starts over the next time', async () => {
    const { service, user, clear } = await unlinking({ records: [firstAid], movesByDefault: true });
    vi.mocked(service.people).mockImplementation(async (kind) => ({ data: kind === 'member' ? [{ id: linked.memberId!, displayName: 'Alex Member', email: null }] : [], total: 1 }));
    await user.click(clear);
    await user.click(await screen.findByRole('checkbox', { name: /First aid/ }));
    const dialog = within(screen.getByRole('dialog'));
    await user.type(dialog.getByLabelText('Find a member to link (optional)'), 'Alex');
    await user.click(await dialog.findByRole('button', { name: 'Alex Member' }));
    expect(screen.queryByRole('checkbox', { name: /First aid/ })).toBeNull();
    await user.click(dialog.getAllByRole('button', { name: 'Clear selection' })[0]!);
    expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: /First aid/ })).checked).toBe(true);
    expect(service.sharedCredentials).toHaveBeenCalledTimes(2);
  });
});
it('denies coaches without fetching staff data', () => {
  const service = services(); render(<StaffManagement roles={['coach']} passwordEnabled services={service}/>);
  expect(screen.getByRole('alert').textContent).toContain('Only owners and admins'); expect(service.profiles).not.toHaveBeenCalled();
});
it('keeps a pending invitation\'s buttons disabled and the list filtered while the search is typed in', async () => {
  const service = services(), user = userEvent.setup();
  const other = { ...profile, id: '01900000-0000-7000-8000-000000000009', displayName: 'Blair Coach' };
  vi.mocked(service.profiles).mockImplementation(async (_offset, search) => {
    const data = [profile, other].filter((item) => item.displayName.toLowerCase().includes(search.toLowerCase()));
    return { data, pagination: { limit: 25, offset: 0, total: data.length } };
  });
  let answer!: () => void;
  vi.mocked(service.invite).mockReturnValue(new Promise((resolve) => {
    answer = () => resolve({ delivery: 'print', staffRole: { id: 'new-role', userId: 'new-user', role: 'coach', revision: 1, createdAt: profile.createdAt }, invitationUrl: 'https://gym.example.test/staff-invitation#private-token' });
  }));
  render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await screen.findByRole('button', { name: 'Edit Blair Coach' });
  await user.type(screen.getByLabelText('Email address'), 'coach@example.test');
  const invite = screen.getByRole('button', { name: 'Invite staff' });
  const disabled = () => [invite, screen.getByRole('button', { name: 'Reload staff' })].map((button) => button.matches(':disabled'));
  await user.click(invite);
  expect(disabled()).toEqual([true, true]);
  const rolesBefore = vi.mocked(service.roles).mock.calls.length;
  await user.type(screen.getByLabelText('Search profiles'), 'Blair');
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Edit Alex Coach' })).toBeNull());
  expect(screen.getByRole('button', { name: 'Edit Blair Coach' })).toBeDefined();
  expect(disabled()).toEqual([true, true]);
  // Typing sends one search once it pauses, and reads no roles.
  expect(vi.mocked(service.profiles).mock.calls.map(([, search]) => search)).toEqual(['', 'Blair']);
  expect(service.roles).toHaveBeenCalledTimes(rolesBefore);
  answer();
  await screen.findByLabelText('Invitation link');
  await waitFor(() => expect(invite.matches(':disabled')).toBe(false));
  // The read after the invitation asks for what the search box holds now.
  expect(vi.mocked(service.profiles).mock.lastCall).toEqual([0, 'Blair']);
  expect(screen.queryByRole('button', { name: 'Edit Alex Coach' })).toBeNull();
});
it('keeps the empty list\'s message until the cleared search has been read', async () => {
  const service = services(), user = userEvent.setup();
  vi.mocked(service.profiles).mockImplementation(async (_offset, search) => search
    ? { data: [], pagination: { limit: 25, offset: 0, total: 0 } }
    : { data: [profile], pagination: { limit: 25, offset: 0, total: 1 } });
  render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await screen.findByRole('button', { name: 'Edit Alex Coach' });
  await user.type(screen.getByLabelText('Search profiles'), 'zzz');
  await screen.findByText('No staff profiles found');
  await user.clear(screen.getByLabelText('Search profiles'));
  // The list on screen is still the search's, so it isn't called a gym without profiles.
  expect(screen.getByText('No staff profiles found')).toBeDefined();
  expect(screen.queryByText('No staff profiles yet')).toBeNull();
  await screen.findByRole('button', { name: 'Edit Alex Coach' });
});
it('puts the staff access help right after its heading', async () => {
  render(<StaffManagement roles={['owner']} passwordEnabled services={services()}/>);
  const help = await screen.findByRole('button', { name: 'More about Staff access' });
  expect(help.parentElement?.previousElementSibling).toBe(screen.getByRole('heading', { name: 'Staff access' }));
});
it('shows and dismisses a printed invitation without persisting it', async () => {
  const service = services(), user = userEvent.setup(); render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await screen.findByRole('button', { name: 'Edit Alex Coach' }); await user.type(screen.getByLabelText('Email address'), 'coach@example.test');
  await user.click(screen.getByRole('button', { name: 'Invite staff' }));
  const field = await screen.findByLabelText('Invitation link') as HTMLInputElement;
  expect(field.value).toBe('https://gym.example.test/staff-invitation#private-token');
  expect(service.invite).toHaveBeenCalledWith({ email: 'coach@example.test', role: 'coach', delivery: 'print' });
  await user.click(screen.getByRole('button', { name: 'Dismiss link' })); expect(screen.queryByLabelText('Invitation link')).toBeNull();
});
it('says why an address that already has a login is refused, and keeps the plain conflict message otherwise', async () => {
  const service = services(), user = userEvent.setup(); render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  vi.mocked(service.invite).mockRejectedValueOnce(new StaffRequestError(409, ['existing_login'])).mockRejectedValueOnce(new StaffRequestError(409));
  await screen.findByRole('button', { name: 'Edit Alex Coach' }); await user.type(screen.getByLabelText('Email address'), 'member@example.test');
  await user.click(screen.getByRole('button', { name: 'Invite staff' }));
  await screen.findByText("This address already has a login here, so it can't be invited as staff. Use another address.");
  await user.click(await screen.findByRole('button', { name: 'Invite staff' }));
  await screen.findByText('This record changed. Reload staff before saving again.');
  expect(screen.queryByText(/already has a login/)).toBeNull();
});
it('keeps the send generation while retrying an emailed invitation and picks a new one to resend it', async () => {
  const service = services(), user = userEvent.setup(), staffRole = { id: 'new-role', userId: 'new-user', role: 'coach' as const, revision: 1, createdAt: profile.createdAt };
  vi.mocked(service.invite).mockRejectedValueOnce(new Error('Network')).mockResolvedValue({ delivery: 'email', staffRole });
  render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await screen.findByRole('button', { name: 'Edit Alex Coach' }); await user.type(screen.getByLabelText('Email address'), 'coach@example.test');
  await user.selectOptions(screen.getByLabelText('Delivery'), 'email');
  const generations = () => vi.mocked(service.invite).mock.calls.map(([input]) => input.delivery === 'email' ? input.sendGeneration : null);
  await user.click(screen.getByRole('button', { name: 'Invite staff' }));
  await waitFor(() => expect(generations()).toHaveLength(1));
  await user.click(await screen.findByRole('button', { name: 'Invite staff' }));
  await waitFor(() => expect(generations()).toHaveLength(2));
  expect(generations()[1]).toBe(generations()[0]);
  await user.selectOptions(screen.getByLabelText('Delivery'), 'email');
  await user.clear(screen.getByLabelText('Email address')); await user.type(screen.getByLabelText('Email address'), 'coach@example.test');
  await user.click(await screen.findByRole('button', { name: 'Invite staff' }));
  await waitFor(() => expect(generations()).toHaveLength(3));
  expect(generations()[2]).not.toBe(generations()[1]);
});
it('submits the profile revision and keeps a stale edit for review with a conflict message', async () => {
  const service = services(), user = userEvent.setup(); vi.mocked(service.updateProfile).mockRejectedValue(new StaffRequestError(409));
  render(<StaffManagement roles={['admin']} passwordEnabled services={service}/>); await screen.findByRole('button', { name: 'Edit Alex Coach' });
  await user.click(screen.getByRole('button', { name: 'Edit Alex Coach' })); const name = screen.getByLabelText('Display name');
  await user.clear(name); await user.type(name, 'Alex Updated'); await user.click(screen.getByRole('button', { name: 'Save profile' }));
  await screen.findByText('This record changed. Reload staff before saving again.');
  expect(service.updateProfile).toHaveBeenCalledWith(profile.id, expect.objectContaining({ revision: 7, displayName: 'Alex Updated', bio: 'Coach bio' }));
  expect((screen.getByLabelText('Display name') as HTMLInputElement).value).toBe('Alex Updated');
});
it('requires confirmation before revocation and sends its revision', async () => {
  const service = services(), user = userEvent.setup(); render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await screen.findByRole('button', { name: 'Edit Alex Coach' }); await user.click(screen.getByRole('button', { name: 'Revoke access' }));
  expect(service.revokeRole).not.toHaveBeenCalled(); await user.click(screen.getByRole('button', { name: 'Confirm revoke' }));
  await waitFor(() => expect(service.revokeRole).toHaveBeenCalledWith('coach-role', 2));
});
it('uses the existing password reset endpoint and clears password input after failure', async () => {
  const service = services(), user = userEvent.setup(); vi.mocked(service.resetPassword).mockRejectedValue(new Error('private database details'));
  render(<StaffManagement roles={['admin']} passwordEnabled services={service}/>); await screen.findByRole('button', { name: 'Edit Alex Coach' });
  expect(screen.getAllByRole('button', { name: 'Reset password' })).toHaveLength(1);
  const password = screen.getByLabelText('New password'); await user.type(password, 'new-safe-password'); await user.click(screen.getByRole('button', { name: 'Reset password' }));
  await screen.findByText(/Unable to save or load staff/); expect((password as HTMLInputElement).value).toBe('');
  expect(service.resetPassword).toHaveBeenCalledWith(profile.userId, 'new-safe-password'); expect(document.body.textContent).not.toContain('private database details');
});
it('hides password resets when password login is disabled', async () => {
  render(<StaffManagement roles={['owner']} passwordEnabled={false} services={services()}/>); await screen.findByRole('button', { name: 'Edit Alex Coach' });
  expect(screen.queryByLabelText('New password')).toBeNull();
});
it('saves a profile before uploading its resized photo and retains the saved identity after upload failure', async () => {
  const service = services(), user = userEvent.setup(), photo = new File(['photo'], 'photo.jpg', { type: 'image/jpeg' });
  vi.mocked(resizeStaffPhoto).mockResolvedValue(photo);
  vi.mocked(service.uploadPhoto).mockRejectedValueOnce(new StaffRequestError(503));
  render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await screen.findByRole('button', { name: 'Edit Alex Coach' }); await user.click(screen.getByRole('button', { name: 'Add profile' }));
  await user.type(screen.getByLabelText('Display name'), 'New coach');
  await user.upload(screen.getByLabelText('Profile photo'), photo);
  await user.click(screen.getByRole('button', { name: 'Save profile' }));
  await screen.findByText(/Unable to save or load staff/);
  expect(service.createProfile).toHaveBeenCalledOnce();
  expect(vi.mocked(service.createProfile).mock.calls[0]![0]).not.toHaveProperty('photoKey');
  expect(service.uploadPhoto).toHaveBeenCalledWith(profile.id, profile.revision, photo);
  await user.click(screen.getByRole('button', { name: 'Save profile' }));
  await screen.findByText('Staff changes saved.');
  expect(service.createProfile).toHaveBeenCalledOnce();
  expect(service.updateProfile).toHaveBeenCalledWith(profile.id, expect.objectContaining({ revision: profile.revision }));
});
it('previews by profile ID and clears photos through a revisioned profile update', async () => {
  const service = services(), user = userEvent.setup();
  vi.mocked(service.profiles).mockResolvedValue({ data: [{ ...profile, photoKey: 'private/storage/key' }], pagination: { limit: 25, offset: 0, total: 1 } });
  render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await screen.findByRole('button', { name: 'Edit Alex Coach' }); await user.click(screen.getByRole('button', { name: 'Edit Alex Coach' }));
  expect(screen.getByRole('img').getAttribute('src')).toBe(`/api/staff/profiles/${profile.id}/photo`);
  await user.click(screen.getByLabelText('Remove photo')); await user.click(screen.getByRole('button', { name: 'Save profile' }));
  await waitFor(() => expect(service.updateProfile).toHaveBeenCalledWith(profile.id, expect.objectContaining({ revision: 7, photoKey: null })));
});

it('reuses a lost invitation after remount and offers a deliberate resend when its outcome is uncertain', async () => {
  sessionStorage.clear();
  const service = services(), user = userEvent.setup(), staffRole = { id: 'new-role', userId: 'new-user', role: 'coach' as const, revision: 1, createdAt: profile.createdAt };
  vi.mocked(service.invite).mockRejectedValueOnce(new Error('Reply lost'))
    .mockResolvedValueOnce({ delivery: 'email', staffRole, outcome: 'unknown' }).mockResolvedValue({ delivery: 'email', staffRole });
  let view = render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  const fill = async () => {
    await screen.findByRole('button', { name: 'Edit Alex Coach' });
    await user.type(screen.getByLabelText('Email address'), 'reload@example.test');
    await user.selectOptions(screen.getByLabelText('Delivery'), 'email');
    await user.click(screen.getByRole('button', { name: 'Invite staff' }));
  };
  await fill(); await screen.findByText(/Unable to save or load staff/);
  view.unmount(); view = render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await fill();
  expect((await screen.findByRole('status')).textContent).toContain('may have been delivered');
  const generations = () => vi.mocked(service.invite).mock.calls.map(([input]) => input.delivery === 'email' ? input.sendGeneration : null);
  expect(generations()[1]).toBe(generations()[0]);
  await user.click(screen.getByRole('button', { name: 'Send again' }));
  await waitFor(() => expect(generations()).toHaveLength(3));
  expect(generations()[2]).not.toBe(generations()[1]);
  await waitFor(() => expect(screen.queryByText(/may have been delivered/)).toBeNull());
  view.unmount(); sessionStorage.clear();
});

it('shows a later failure after an uncertain invitation', async () => {
  sessionStorage.clear();
  const service = services(), user = userEvent.setup(), staffRole = { id: 'new-role', userId: 'new-user', role: 'coach' as const, revision: 1, createdAt: profile.createdAt };
  vi.mocked(service.invite).mockResolvedValue({ delivery: 'email', staffRole, outcome: 'unknown' });
  const view = render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await screen.findByRole('button', { name: 'Edit Alex Coach' });
  await user.type(screen.getByLabelText('Email address'), 'later@example.test');
  await user.selectOptions(screen.getByLabelText('Delivery'), 'email');
  await user.click(screen.getByRole('button', { name: 'Invite staff' }));
  expect((await screen.findByRole('status')).textContent).toContain('may have been delivered');
  vi.mocked(service.profiles).mockRejectedValueOnce(new Error('Down'));
  await user.click(screen.getByRole('button', { name: 'Reload staff' }));
  await screen.findByText(/Unable to save or load staff/);
  expect(screen.queryByText(/may have been delivered/)).toBeNull();
  view.unmount(); sessionStorage.clear();
});
it('badges each listed profile with its credential warnings from one read, and none without the app around it', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  const second: StaffProfile = { ...profile, id: '01900000-0000-7000-8000-000000000009', userId: null, displayName: 'Sam Coach' };
  const service = services();
  vi.mocked(service.profiles).mockResolvedValue({ data: [profile, second], pagination: { limit: 25, offset: 0, total: 2 } });
  const { requests } = stubWarnings([warning('staff', second.id, { typeName: 'First aid', state: 'expired', expiresOn: '2026-02-01' })]);
  const bootstrap: ShellBootstrap = { gym: { id: '01900000-0000-7000-8000-000000000003', name: 'Gym', timezone: 'UTC', currency: 'USD', enabledModules: [] },
    session: { userId: 'owner', displayName: 'Morgan Owner', roles: ['owner'], member: false }, login: { password: true, magicLink: false } };
  const view = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <StaffManagement roles={['owner']} passwordEnabled services={service}/></ShellServicesContext.Provider></QueryClientProvider>);
  const badge = await screen.findByText('First aid: expired Feb 1, 2026');
  expect(badge.closest('li')?.textContent).toContain('Sam Coach');
  expect(screen.getAllByText(/First aid/)).toHaveLength(1);
  expect(requests).toEqual([{ memberIds: [], staffProfileIds: [profile.id, second.id].sort() }]);
  view.unmount(); vi.unstubAllGlobals();
  // Without the app's query client (as in the tests above) the page renders without warnings.
  render(<StaffManagement roles={['owner']} passwordEnabled services={service}/>);
  await screen.findByText('Sam Coach');
  expect(screen.queryByText(/First aid/)).toBeNull();
});
it('reads the credential warnings again after a save that links or unlinks a member, and only then', async () => {
  const linked: StaffProfile = { ...profile, userId: null, memberId: '01900000-0000-7000-8000-000000000008' };
  const service = services(), user = userEvent.setup();
  vi.mocked(service.profiles).mockResolvedValue({ data: [linked], pagination: { limit: 25, offset: 0, total: 1 } });
  vi.mocked(service.updateProfile).mockResolvedValueOnce({ ...linked, revision: 8 }).mockResolvedValueOnce({ ...linked, memberId: null, revision: 9 });
  const { requests } = stubWarnings([warning('staff', profile.id, { typeName: 'First aid' })]);
  const bootstrap: ShellBootstrap = { gym: { id: '01900000-0000-7000-8000-000000000003', name: 'Gym', timezone: 'UTC', currency: 'USD', enabledModules: [] },
    session: { userId: 'owner', displayName: 'Morgan Owner', roles: ['owner'], member: false }, login: { password: true, magicLink: false } };
  const view = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <StaffManagement roles={['owner']} passwordEnabled services={service}/></ShellServicesContext.Provider></QueryClientProvider>);
  await screen.findByText('First aid: missing');
  expect(requests).toHaveLength(1);
  // A save that keeps the link reads nothing again.
  await user.click(screen.getByRole('button', { name: 'Edit Alex Coach' }));
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save profile' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(requests).toHaveLength(1);
  // Unlinking the member changes which types apply: the cached warnings are read again at once.
  await user.click(screen.getByRole('button', { name: 'Edit Alex Coach' }));
  await user.click(await within(screen.getByRole('dialog')).findByRole('button', { name: 'Clear selection' }));
  await user.click(screen.getByRole('button', { name: 'Save profile' }));
  await waitFor(() => expect(service.updateProfile).toHaveBeenLastCalledWith(linked.id, expect.objectContaining({ memberId: null })));
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[1]).toEqual({ memberIds: [], staffProfileIds: [linked.id] });
  view.unmount(); vi.unstubAllGlobals();
});
