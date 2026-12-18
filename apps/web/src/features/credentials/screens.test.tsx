// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { StaffRole } from '@plaingym/shared';
import type { CredentialHolderResponse, CredentialRecord, CredentialType, ShellBootstrap } from '@plaingym/shared/contracts';
import { bootstrapKey, ShellServicesContext } from '../../app/context.js';
import { createShellServices } from '../../app/services.js';
import { ApiError } from '../../lib/api.js';
import { createRegistries } from '../../lib/registries.js';
import { MemberTabs } from '../members/profile.js';
import type { CredentialClient } from './api.js';
import { HolderCredentials } from './holder-panel.js';
import { CredentialsTab, StaffProfileCredentials } from './member-tab.js';
import { CredentialsSettings } from './settings.js';
import { suggestedExpiry } from './text.js';

const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const createdAt = '2026-03-01T15:00:00Z';
function credentialType(overrides: Partial<CredentialType> = {}): CredentialType {
  return { id: id(10), name: 'Coaching license', holders: 'both', hasNumber: true, expires: true, validityMonths: 12, restricted: false,
    allowsProof: false, allowsSelfSubmission: false, proofRetention: 'keep', reminderDays: [], remindOnDay: false, warn: false,
    requiredToCheckIn: false, checkInGraceDays: 14, checkInRequiredSince: null, requiredForPromotion: false, requiredToCoach: 'off',
    classTagIds: [], archivedAt: null, createdAt, revision: 1, inUse: false, ...overrides };
}
function credentialRecord(overrides: Partial<CredentialRecord> = {}): CredentialRecord {
  return { id: id(20), typeId: id(10), memberId: id(2), staffProfileId: null, number: 'L-100', issuedOn: '2025-04-01', expiresOn: '2026-03-31',
    provider: 'Regional body', reference: null, status: 'current', state: 'expiring', hasProof: false, submittedBy: null, verifiedBy: id(6),
    verifiedByName: 'Robin Owner', verifiedAt: '2025-04-02T15:00:00Z', rejectionReason: null, createdAt, revision: 1, ...overrides };
}
function bootstrap(role: StaffRole): ShellBootstrap {
  return { gym: { id: id(1), name: 'Academy', timezone: 'America/New_York', currency: 'USD', enabledModules: [] },
    session: { userId: id(6), displayName: 'Test User', roles: [role], member: false }, login: { password: true, magicLink: false } } as ShellBootstrap;
}
function client(overrides: Partial<CredentialClient> = {}) {
  return { types: vi.fn(async () => []), settings: vi.fn(async () => ({ dashboardTile: false, staffDigest: false, revision: 0 })),
    createType: vi.fn(async () => credentialType()), updateType: vi.fn(async () => credentialType()),
    archiveType: vi.fn(async () => credentialType()), restoreType: vi.fn(async () => credentialType()), deleteType: vi.fn(async () => undefined),
    holder: vi.fn(), addRecord: vi.fn(async () => credentialRecord()), updateRecord: vi.fn(async () => credentialRecord()),
    revokeRecord: vi.fn(async () => credentialRecord()), ...overrides } as unknown as CredentialClient;
}
function view(role: StaffRole, children: ReactNode) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cache.setQueryData(bootstrapKey, bootstrap(role));
  return render(<QueryClientProvider client={cache}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap(role))}>{children}</ShellServicesContext.Provider>
  </QueryClientProvider>);
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('suggestedExpiry', () => {
  it('ends the day before the same date months later, on a shorter month\'s last day', () => {
    expect(suggestedExpiry('2026-01-15', 12)).toBe('2027-01-14');
    expect(suggestedExpiry('2026-03-01', 1)).toBe('2026-03-31');
    expect(suggestedExpiry('2026-01-31', 1)).toBe('2026-02-27');
    expect(suggestedExpiry('2026-11-10', 3)).toBe('2027-02-09');
  });
});

describe('Settings → Credentials', () => {
  it('starts empty and adds a restricted type with no number', async () => {
    const user = userEvent.setup();
    const services = client({ types: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([credentialType({ name: 'Background check', restricted: true, hasNumber: false, validityMonths: 36 })]) });
    view('owner', <CredentialsSettings client={services}/>);
    expect(await screen.findByText('No credential types yet')).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Add type' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Background check');
    await user.selectOptions(within(dialog).getByLabelText('Who holds it'), 'both');
    await user.click(within(dialog).getByLabelText('Restricted, for checks such as a background check'));
    expect(within(dialog).queryByLabelText('Has a number')).toBeNull();
    await user.type(within(dialog).getByLabelText('Usually valid for (months)'), '36');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(services.createType).toHaveBeenCalledWith({ name: 'Background check', holders: 'both', hasNumber: false,
      expires: true, validityMonths: 36, restricted: true }));
    expect(await screen.findByText('Credential type saved.')).toBeDefined();
    expect(await screen.findByText('Background check')).toBeDefined();
    expect(screen.getByText('Restricted')).toBeDefined();
    expect(screen.getByText('Members and staff · Expires, usually after 36 months')).toBeDefined();
  });

  it('archives a type in use instead of deleting it, and restores it from the archived list', async () => {
    const user = userEvent.setup();
    const used = credentialType({ inUse: true });
    const services = client({ types: vi.fn().mockResolvedValueOnce([used]).mockResolvedValue([{ ...used, archivedAt: createdAt, revision: 2 }]) });
    view('admin', <CredentialsSettings client={services}/>);
    expect(await screen.findByText('Coaching license')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Delete Coaching license' })).toBeNull();
    expect(screen.getByText('A type with records is archived, not deleted.')).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Archive Coaching license' }));
    await waitFor(() => expect(services.archiveType).toHaveBeenCalledWith(used));
    expect(await screen.findByText('Coaching license archived.')).toBeDefined();
    await waitFor(() => expect(screen.queryByText('Coaching license')).toBeNull());
    await user.click(screen.getByLabelText('Show archived types'));
    await user.click(await screen.findByRole('button', { name: 'Restore Coaching license' }));
    await waitFor(() => expect(services.restoreType).toHaveBeenCalled());
  });

  it('says when another type already has the name', async () => {
    const user = userEvent.setup();
    const services = client({ createType: vi.fn(async () => { throw new ApiError(409, 'conflict', ['name_taken']); }) });
    view('owner', <CredentialsSettings client={services}/>);
    await user.click(await screen.findByRole('button', { name: 'Add type' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'First aid');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('Another credential type already has this name.')).toBeDefined();
  });
});

function holderView(credentials: CredentialHolderResponse['data']['credentials']): CredentialHolderResponse['data'] {
  return { holder: { kind: 'member', id: id(2), name: 'Sam Member', staffProfileId: null }, today: '2026-03-09', credentials };
}

describe('member credentials', () => {
  const license = credentialType(), check = credentialType({ id: id(11), name: 'Background check', restricted: true, hasNumber: false });
  const older = credentialRecord({ id: id(21), issuedOn: '2024-04-01', expiresOn: '2025-03-31', number: 'L-050', state: 'expired',
    verifiedAt: '2024-04-02T15:00:00Z', verifiedByName: null });

  it('shows each state badge, the record details and earlier records as history', async () => {
    const services = client({ holder: vi.fn(async () => holderView([
      { type: license, state: 'expiring', record: credentialRecord(), history: [credentialRecord(), older] },
      { type: check, state: 'missing', record: null, history: [] },
      { type: credentialType({ id: id(12), name: 'First aid' }), state: 'expired', record: older, history: [older] },
    ])) });
    view('owner', <HolderCredentials holder={{ memberId: id(2) }} client={services}/>);
    const items = await screen.findAllByRole('listitem');
    const first = items.find(item => item.textContent?.startsWith('Coaching license'))!;
    expect(within(first).getByText('Expiring')).toBeDefined();
    expect(within(first).getByText('L-100')).toBeDefined();
    expect(within(first).getByText('Mar 31, 2026')).toBeDefined();
    expect(within(first).getByText('Apr 2, 2025, by Robin Owner')).toBeDefined();
    expect(within(first).getByText('History')).toBeDefined();
    expect(within(first).getByText('L-050')).toBeDefined();
    expect(screen.getByText('Missing')).toBeDefined();
    expect(screen.getByText('Restricted')).toBeDefined();
    expect(screen.getAllByText('Expired').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Add Background check' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Renew Coaching license' })).toBeDefined();
  });

  it('hides a number and an expiry date the record kept from before its type stopped taking them', async () => {
    const plain = credentialType({ id: id(13), name: 'Mat safety', hasNumber: false, expires: false, validityMonths: null });
    const kept = credentialRecord({ id: id(22), typeId: id(13), number: 'MS-7', expiresOn: '2020-01-31', state: 'current' });
    view('owner', <HolderCredentials holder={{ memberId: id(2) }} client={client({ holder: vi.fn(async () => holderView([
      { type: plain, state: 'current', record: kept, history: [kept] }])) })}/>);
    const item = (await screen.findAllByRole('listitem')).find(entry => entry.textContent?.startsWith('Mat safety'))!;
    expect(within(item).getByText('Current')).toBeDefined();
    expect(within(item).getByText('Doesn\'t expire')).toBeDefined();
    expect(within(item).queryByText('MS-7')).toBeNull();
    expect(within(item).queryByText('Jan 31, 2020')).toBeNull();
  });

  it('renews as a new record naming the earlier one, with the expiry the type suggests', async () => {
    const user = userEvent.setup();
    const services = client({ holder: vi.fn(async () => holderView([{ type: license, state: 'expiring', record: credentialRecord(), history: [credentialRecord()] }])) });
    view('front_desk', <HolderCredentials holder={{ memberId: id(2) }} client={services}/>);
    await user.click(await screen.findByRole('button', { name: 'Renew Coaching license' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('The renewal is a new record. The earlier one stays in the history.')).toBeDefined();
    await user.type(within(dialog).getByLabelText('Number'), 'L-200');
    await user.type(within(dialog).getByLabelText('Issued on'), '2026-03-15');
    expect((within(dialog).getByLabelText('Expires on') as HTMLInputElement).value).toBe('2027-03-14');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(services.addRecord).toHaveBeenCalledWith({ typeId: license.id, memberId: id(2), renews: id(20), number: 'L-200',
      issuedOn: '2026-03-15', expiresOn: '2027-03-14', provider: null, reference: null }));
    expect(await screen.findByText('Credential saved.')).toBeDefined();
  });

  it('never renews a submission waiting for review: it renews the checked record before it, or adds one', async () => {
    const user = userEvent.setup();
    const pending = credentialRecord({ id: id(22), status: 'pending', state: 'pending', submittedBy: id(7), verifiedBy: null, verifiedByName: null, verifiedAt: null });
    const services = client({ holder: vi.fn(async () => holderView([
      { type: license, state: 'pending', record: pending, history: [pending, older] },
      { type: credentialType({ id: id(12), name: 'First aid' }), state: 'pending', record: pending, history: [pending] },
    ])), addRecord: vi.fn(async () => { throw new ApiError(403, 'forbidden', ['own_credential']); }) });
    view('front_desk', <HolderCredentials holder={{ memberId: id(2) }} client={services}/>);
    expect(await screen.findByRole('button', { name: 'Add First aid' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Renew First aid' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Renew Coaching license' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Expires on'), '2027-03-14');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(services.addRecord).toHaveBeenCalledWith(expect.objectContaining({ typeId: license.id, renews: older.id })));
    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent',
      'This credential is yours, your household\'s, or one you sent in, so an owner or admin has to check it.');
  });

  it('adds a restricted record with no number field, and revokes a record after confirming', async () => {
    const user = userEvent.setup();
    const services = client({ holder: vi.fn(async () => holderView([
      { type: check, state: 'missing', record: null, history: [] },
      { type: license, state: 'current', record: credentialRecord({ state: 'current' }), history: [credentialRecord({ state: 'current' })] },
    ])) });
    view('admin', <HolderCredentials holder={{ memberId: id(2) }} client={services}/>);
    await user.click(await screen.findByRole('button', { name: 'Add Background check' }));
    let dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText('Number')).toBeNull();
    await user.type(within(dialog).getByLabelText('Expires on'), '2029-03-01');
    await user.type(within(dialog).getByLabelText('Provider'), 'Screening service');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(services.addRecord).toHaveBeenCalledWith({ typeId: check.id, memberId: id(2), issuedOn: null, expiresOn: '2029-03-01',
      provider: 'Screening service', reference: null }));
    await user.click(await screen.findByRole('button', { name: 'Revoke Coaching license' }));
    dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(services.revokeRecord).toHaveBeenCalled());
    expect(await screen.findByText('Credential revoked.')).toBeDefined();
  });

  it('shows a coach the records without any action', async () => {
    const services = client({ holder: vi.fn(async () => holderView([{ type: license, state: 'current', record: credentialRecord({ state: 'current' }), history: [] }])) });
    view('coach', <HolderCredentials holder={{ memberId: id(2) }} client={services}/>);
    expect(await screen.findByText('Current')).toBeDefined();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('heads each credential a level under its caller: h3 on the member tab, h4 in the staff profile', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => Response.json(String(input).includes('/api/credentials/types')
      ? { data: [license] } : { data: holderView([{ type: license, state: 'missing', record: null, history: [] }]) })));
    view('coach', <CredentialsTab memberId={id(2)}/>);
    expect(await screen.findByRole('heading', { level: 3, name: 'Coaching license' })).toBeDefined();
    cleanup();
    view('owner', <StaffProfileCredentials staffProfileId={id(3)}/>);
    expect(await screen.findByRole('heading', { level: 4, name: 'Coaching license' })).toBeDefined();
    expect(screen.getByRole('heading', { level: 3, name: 'Credentials' })).toBeDefined();
  });

  it('explains a staff profile linked to a member', async () => {
    const services = client({ holder: vi.fn(async () => ({ ...holderView([]), holder: { kind: 'staff' as const, id: id(3), name: 'Alex Coach', memberId: id(2) } })) });
    view('owner', <HolderCredentials holder={{ staffProfileId: id(3) }} client={services}/>);
    expect(await screen.findByText(/kept on the member's profile/)).toBeDefined();
    expect(services.holder).toHaveBeenCalledWith({ staffProfileId: id(3) }, expect.anything());
  });
});

describe('the member tab', () => {
  it('stays out of the profile until the gym has a credential type', async () => {
    const types: CredentialType[] = [];
    const memberView = holderView([{ type: credentialType(), state: 'missing', record: null, history: [] }]);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/credentials/types')) return Response.json({ data: types });
      if (url.includes('/api/credentials/members/')) return Response.json({ data: memberView });
      return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    }));
    const registries = createRegistries();
    const tabs = (role: StaffRole) => view(role, <MemberTabs memberId={id(2)} roles={[role]} enabledModules={new Set()} overview={<p>Profile content</p>} registries={registries}/>);
    const first = tabs('coach');
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/api/credentials/types'))).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(screen.queryByRole('tab', { name: 'Credentials' })).toBeNull();
    first.unmount();
    types.push(credentialType());
    tabs('coach');
    await userEvent.setup().click(await screen.findByRole('tab', { name: 'Credentials' }));
    expect(await screen.findByText('Coaching license')).toBeDefined();
  });
});
