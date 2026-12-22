// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { StaffRole } from '@plaingym/shared';
import { portalCredentialContracts, type CredentialRecord, type CredentialType, type OwnCredential, type OwnCredentialRecord,
  type OwnCredentials, type ShellBootstrap } from '@plaingym/shared/contracts';
import { bootstrapKey, ShellServicesContext } from '../../app/context.js';
import { createShellServices } from '../../app/services.js';
import { ApiError } from '../../lib/api.js';
import type { CredentialClient } from './api.js';
import type { SubmissionClient } from './submissions.js';

const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const createdAt = '2026-03-01T15:00:00Z';

const call = vi.hoisted(() => vi.fn());
const scope = vi.hoisted(() => ({ key: ['portal', 'gym', 'user', 'household', 'home'], ready: true, moving: false, refreshing: false, settling: false,
  own: <T,>(answer: T) => answer, run: <T,>(operation: () => Promise<T>) => operation(), call }));
vi.mock('../portal/household/api.js', async original => ({ ...await original<object>(), usePortalScope: () => scope,
  usePortalHouseholdKey: () => scope.key,
  householdTransport: (_household: string, fetcher: typeof fetch) => (path: string, init: RequestInit) => fetcher(path, init) }));
vi.mock('@tanstack/react-router', async original => ({ ...await original<object>(),
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a> }));
const { PortalCredentialsPage } = await import('./portal-page.js');
const { OwnCredentialsPanel } = await import('./account-panel.js');
const { CredentialReviewPage, CredentialsToReviewLink } = await import('./review.js');
const { CredentialsSettings } = await import('./settings.js');
const { HolderCredentials } = await import('./holder-panel.js');
const { default: SubmissionPanel } = await import('./options/submission.type.js');

function ownType(overrides: Partial<OwnCredential['type']> = {}): OwnCredential['type'] {
  return { id: id(10), name: 'Governing body membership', restricted: false, hasNumber: true, expires: true, validityMonths: 12,
    allowsProof: true, allowsSelfSubmission: true, archived: false, ...overrides };
}
function ownRecord(overrides: Partial<OwnCredentialRecord> = {}): OwnCredentialRecord {
  return { id: id(20), typeId: id(10), number: 'M-100', issuedOn: '2025-04-01', expiresOn: '2026-03-31', status: 'current', state: 'expiring',
    hasProof: false, rejectionReason: null, verifiedAt: '2025-04-02T15:00:00Z', createdAt, ...overrides };
}
function credentialType(overrides: Partial<CredentialType> = {}): CredentialType {
  return { id: id(10), name: 'Governing body membership', holders: 'members', hasNumber: true, expires: true, validityMonths: 12, restricted: false,
    allowsProof: true, allowsSelfSubmission: true, proofRetention: 'keep', reminderDays: [], remindOnDay: false, warn: false,
    requiredToCheckIn: false, checkInGraceDays: 14, checkInRequiredSince: null, requiredForPromotion: false, requiredToCoach: 'off',
    classTagIds: [], archivedAt: null, createdAt, revision: 1, inUse: false, ...overrides };
}
function credentialRecord(overrides: Partial<CredentialRecord> = {}): CredentialRecord {
  return { id: id(30), typeId: id(10), memberId: id(2), staffProfileId: null, number: 'M-200', issuedOn: '2026-03-01', expiresOn: '2027-02-28',
    provider: null, reference: null, status: 'pending', state: null, hasProof: true, submittedBy: id(7), verifiedBy: null,
    verifiedByName: null, verifiedAt: null, rejectionReason: null, createdAt, revision: 1, ...overrides } as CredentialRecord;
}
function bootstrap(role: StaffRole): ShellBootstrap {
  return { gym: { id: id(1), name: 'Academy', timezone: 'America/New_York', currency: 'USD', enabledModules: [] },
    session: { userId: id(6), displayName: 'Test User', roles: [role], member: false }, login: { password: true, magicLink: false } } as ShellBootstrap;
}
function view(role: StaffRole, children: ReactNode) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cache.setQueryData(bootstrapKey, bootstrap(role));
  return render(<QueryClientProvider client={cache}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap(role))}>{children}</ShellServicesContext.Provider>
  </QueryClientProvider>);
}
function portal(children: ReactNode) {
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>);
}
function submissions(overrides: Partial<SubmissionClient> = {}) {
  return { own: vi.fn(), submitOwn: vi.fn(async () => ownRecord({ id: id(40), status: 'pending', state: null })), list: vi.fn(),
    approve: vi.fn(async (record: CredentialRecord) => ({ ...record, status: 'current', revision: 2 })),
    reject: vi.fn(async (record: CredentialRecord) => ({ ...record, status: 'rejected', revision: 2 })),
    updateType: vi.fn(async (type: CredentialType, allows: boolean) => ({ ...type, allowsSelfSubmission: allows, revision: 2 })),
    ...overrides } as unknown as SubmissionClient;
}
const pdf = () => new File([new Uint8Array(1024)], 'card.pdf', { type: 'application/pdf' });
afterEach(() => { cleanup(); call.mockReset(); });

describe('the portal Credentials page', () => {
  it('lets the payer send a renewal in for a child, with its card, and lists the earlier record as history', async () => {
    const user = userEvent.setup();
    const answer = { data: { today: '2026-03-09', members: [
      { id: id(2), name: 'Alex Rivera', manageable: true, credentials: [{ type: ownType(), state: 'expiring', record: ownRecord(),
        history: [ownRecord(), ownRecord({ id: id(21), status: 'rejected', state: null, rejectionReason: 'Photo is blurry' })], waiting: false, heldOnProfile: false, canSubmit: true }] },
      { id: id(3), name: 'Kim Rivera', manageable: true, credentials: [{ type: ownType(), state: 'missing', record: null, history: [], waiting: false, heldOnProfile: false, canSubmit: true }] },
      { id: id(4), name: 'Pat Rivera', manageable: false, credentials: [] },
    ] }, householdId: 'home' };
    call.mockResolvedValue(answer);
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ data: ownRecord({ id: id(40), status: 'pending', state: null }), householdId: id(9) }),
      { status: 201, headers: { 'Content-Type': 'application/json' } }));
    portal(<PortalCredentialsPage fetcher={fetcher as unknown as typeof fetch}/>);
    expect(await screen.findByRole('heading', { name: 'Alex Rivera' })).toBeDefined();
    // A member nothing applies to isn't listed.
    expect(screen.queryByRole('heading', { name: 'Pat Rivera' })).toBeNull();
    expect(call).toHaveBeenCalledWith(portalCredentialContracts.credentials);
    await user.click(screen.getAllByText('Earlier records')[0]!);
    expect(screen.getByText('Not approved: Photo is blurry')).toBeDefined();

    await user.click(screen.getByRole('button', { name: 'Send in Governing body membership (Kim Rivera)' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('For Kim Rivera')).toBeDefined();
    await user.type(within(dialog).getByLabelText('Number'), 'K-7');
    await user.type(within(dialog).getByLabelText('Issue date (optional)'), '2026-03-01');
    // The type's validity suggests the expiry date.
    expect((within(dialog).getByLabelText('Expiry date') as HTMLInputElement).value).toBe('2027-02-28');
    await user.click(within(dialog).getByRole('button', { name: 'Send' }));
    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', 'Add a photo or PDF of the card or certificate.');
    expect(fetcher).not.toHaveBeenCalled();
    await user.upload(within(dialog).getByLabelText('Photo or PDF of the card or certificate'), pdf());
    await user.click(within(dialog).getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Sent in. Staff will check it and you\'ll get an email.')).toBeDefined();
    const [path, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect([path, init.method]).toEqual([portalCredentialContracts.submit.path, 'POST']);
    const form = init.body as FormData;
    expect(Object.fromEntries([...form.entries()].map(([name, value]) => [name, typeof value === 'string' ? value : 'file']))).toEqual({
      memberId: id(3), typeId: id(10), number: 'K-7', issuedOn: '2026-03-01', expiresOn: '2027-02-28', file: 'file' });
  });

  it('shows the server\'s refusal in words and offers nothing for a type not taking submissions', async () => {
    const user = userEvent.setup();
    call.mockResolvedValue({ data: { today: '2026-03-09', members: [{ id: id(2), name: 'Alex Rivera', manageable: true, credentials: [
      { type: ownType(), state: 'missing', record: null, history: [], waiting: false, heldOnProfile: false, canSubmit: true },
      { type: ownType({ id: id(11), name: 'First aid', allowsSelfSubmission: false }), state: 'missing', record: null, history: [], waiting: false, heldOnProfile: false, canSubmit: false },
    ] }] }, householdId: 'home' });
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: { code: 'conflict', details: { reason: ['pending'] } } }),
      { status: 409, headers: { 'Content-Type': 'application/json' } }));
    portal(<PortalCredentialsPage fetcher={fetcher as unknown as typeof fetch}/>);
    expect(await screen.findByRole('heading', { name: 'First aid' })).toBeDefined();
    expect(screen.getAllByRole('button', { name: /Send in/ })).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Send in Governing body membership' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Expiry date'), '2027-02-28');
    await user.upload(within(dialog).getByLabelText('Photo or PDF of the card or certificate'), pdf());
    await user.click(within(dialog).getByRole('button', { name: 'Send' }));
    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', 'One of these is already waiting for review.');
    // Too many large files at once: the form stays filled in and says to try again.
    fetcher.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'rate_limited', details: { reason: ['busy'] } } }),
      { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } }));
    await user.click(within(dialog).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('The server is busy with other files. Wait a moment, then try again.'));
    fetcher.mockResolvedValue(new Response(JSON.stringify({ error: { code: 'invalid_request', details: { reason: ['too_slow'] } } }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }));
    await user.click(within(dialog).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toContain('The file was arriving too slowly'));
    expect((within(dialog).getByLabelText('Expiry date') as HTMLInputElement).value).toBe('2027-02-28');
  });

  it('opens the renewal form a reminder links to, clears its query so a reload does not reopen it, and opens nothing for a type not taking submissions', async () => {
    const answer = { data: { today: '2026-03-09', members: [
      { id: id(2), name: 'Alex Rivera', manageable: true, credentials: [{ type: ownType(), state: 'expiring', record: ownRecord(), history: [], waiting: false, heldOnProfile: false, canSubmit: true }] },
      { id: id(3), name: 'Kim Rivera', manageable: true, credentials: [{ type: ownType(), state: 'expiring', record: ownRecord(), history: [], waiting: false, heldOnProfile: false, canSubmit: true },
        { type: ownType({ id: id(11), name: 'First aid', allowsSelfSubmission: false }), state: 'expiring', record: ownRecord({ typeId: id(11) }),
          history: [], waiting: false, heldOnProfile: false, canSubmit: false }] },
    ] }, householdId: 'home' };
    call.mockResolvedValue(answer);
    try {
      window.history.replaceState(null, '', `/portal/credentials?member=${id(3)}&type=${id(10)}&keep=1`);
      portal(<PortalCredentialsPage/>);
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText('For Kim Rivera')).toBeDefined();
      expect(window.location.pathname).toBe('/portal/credentials');
      expect(window.location.search).toBe('?keep=1');
      // A reload (fresh mount at the replaced address) must not reopen the renewal form.
      cleanup();
      portal(<PortalCredentialsPage/>);
      expect(await screen.findByRole('heading', { name: 'First aid' })).toBeDefined();
      expect(screen.queryByRole('dialog')).toBeNull();
      cleanup();
      window.history.replaceState(null, '', `/portal/credentials?member=${id(3)}&type=${id(11)}`);
      portal(<PortalCredentialsPage/>);
      expect(await screen.findByRole('heading', { name: 'First aid' })).toBeDefined();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(window.location.search).toBe('');
    } finally { window.history.replaceState(null, '', '/'); }
  });

  it('says so when nothing applies to the household', async () => {
    call.mockResolvedValue({ data: { today: '2026-03-09', members: [{ id: id(2), name: 'Alex Rivera', manageable: true, credentials: [] }] }, householdId: 'home' });
    portal(<PortalCredentialsPage/>);
    expect(await screen.findByText('Nothing on file.')).toBeDefined();
  });

  it('shows a type a linked staff profile holds as held, without Send, and says nothing of the staff record', async () => {
    call.mockResolvedValue({ data: { today: '2026-03-09', members: [{ id: id(2), name: 'Alex Rivera', manageable: true, credentials: [
      { type: ownType({ id: id(10), name: 'Coaching licence' }), state: 'current', record: null, history: [], waiting: false, heldOnProfile: true, canSubmit: false },
      { type: ownType({ id: id(11), name: 'First aid' }), state: 'missing', record: null, history: [], waiting: false, heldOnProfile: false, canSubmit: true },
    ] }] }, householdId: 'home' });
    portal(<PortalCredentialsPage/>);
    expect(await screen.findByRole('heading', { name: 'Coaching licence' })).toBeDefined();
    expect(screen.getByText('On file with the gym already.')).toBeDefined();
    expect(screen.getAllByText('None on file.')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /Coaching licence/ })).toBeNull();
    expect(screen.getByRole('button', { name: /First aid/ })).toBeDefined();
  });

  it('says the gym has a type on file beside the member\'s own current record only when that is why no renewal is offered', async () => {
    const own = (typeId: string) => ownRecord({ typeId, state: 'current', expiresOn: '2027-03-01' });
    const held = (n: number, name: string, fields: Partial<OwnCredential>, type: Partial<OwnCredential['type']> = {}): OwnCredential => ({ type: ownType({ id: id(n), name, ...type }),
      state: 'current', record: own(id(n)), history: [own(id(n))], waiting: false, heldOnProfile: true, canSubmit: false, ...fields });
    call.mockResolvedValue({ data: { today: '2026-03-09', members: [{ id: id(2), name: 'Alex Rivera', manageable: true, credentials: [
      held(10, 'Coaching licence', {}), held(11, 'First aid', { canSubmit: true }), held(12, 'Safeguarding', { waiting: true }),
      held(13, 'Membership card', {}, { allowsSelfSubmission: false }),
    ] }] }, householdId: 'home' });
    portal(<PortalCredentialsPage/>);
    const heading = await screen.findByRole('heading', { name: 'Coaching licence' });
    const message = screen.getByText('On file with the gym already.');
    expect(heading.parentElement!.parentElement!.contains(message)).toBe(true);
    expect(screen.queryByRole('button', { name: /Coaching licence/ })).toBeNull();
    expect(screen.getByRole('button', { name: /First aid/ })).toBeDefined();
  });

  it('keeps Send for a type a linked staff profile holds only as expiring, and opens the form a reminder links to', async () => {
    call.mockResolvedValue({ data: { today: '2026-03-09', members: [{ id: id(2), name: 'Alex Rivera', manageable: true, credentials: [
      { type: ownType({ id: id(10), name: 'Coaching licence' }), state: 'expiring', record: null, history: [], waiting: false, heldOnProfile: true, canSubmit: true },
    ] }] }, householdId: 'home' });
    try {
      window.history.replaceState(null, '', `/portal/credentials?member=${id(2)}&type=${id(10)}`);
      portal(<PortalCredentialsPage/>);
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByText('For Alex Rivera')).toBeDefined();
      expect(screen.getByText('On file with the gym already.')).toBeDefined();
    } finally { window.history.replaceState(null, '', '/'); }
  });

  it('shows a type waiting on a linked staff profile as waiting with no Send, with or without an earlier member record', async () => {
    const user = userEvent.setup();
    const expired = ownRecord({ id: id(24), typeId: id(12), number: 'OLD-SG', expiresOn: '2026-01-15', state: 'expired' });
    const pendingOwn = ownRecord({ id: id(25), typeId: id(13), number: 'OWN-P', status: 'pending', state: 'pending', verifiedAt: null });
    call.mockResolvedValue({ data: { today: '2026-03-09', members: [{ id: id(2), name: 'Alex Rivera', manageable: true, credentials: [
      { type: ownType({ id: id(10), name: 'Coaching licence' }), state: 'pending', record: null, history: [], waiting: true, heldOnProfile: false, canSubmit: false },
      { type: ownType({ id: id(11), name: 'First aid' }), state: 'expiring', record: ownRecord({ typeId: id(11), number: 'FA-1' }),
        history: [ownRecord({ typeId: id(11), number: 'FA-1' })], waiting: true, heldOnProfile: false, canSubmit: false },
      { type: ownType({ id: id(12), name: 'Safeguarding' }), state: 'pending', record: null, history: [expired], waiting: true, heldOnProfile: false, canSubmit: false },
      { type: ownType({ id: id(13), name: 'Membership card' }), state: 'pending', record: pendingOwn, history: [pendingOwn], waiting: true, heldOnProfile: false, canSubmit: false },
    ] }] }, householdId: 'home' });
    try {
      // A reminder link for the waiting type does not open the form.
      window.history.replaceState(null, '', `/portal/credentials?member=${id(2)}&type=${id(10)}`);
      portal(<PortalCredentialsPage/>);
      expect(await screen.findByRole('heading', { name: 'Coaching licence' })).toBeDefined();
      expect(screen.queryByRole('dialog')).toBeNull();
      // Every waiting credential shows the waiting message once, never "None on file." and never a Send button.
      expect(screen.getAllByText('Waiting for review')).toHaveLength(3);
      expect(screen.getAllByText('Expiring')).toHaveLength(1);
      expect(screen.getAllByText('Sent in, waiting for review.')).toHaveLength(4);
      expect(screen.queryByText('None on file.')).toBeNull();
      expect(screen.queryByRole('button', { name: /Send in/ })).toBeNull();
      // The expiring record stays shown beside the waiting notice, and the earlier expired record stays in history.
      expect(screen.getByText('FA-1')).toBeDefined();
      await user.click(screen.getByText('Earlier records'));
      expect(screen.getByText('OLD-SG')).toBeDefined();
    } finally { window.history.replaceState(null, '', '/'); }
  });
});

describe('a staff user\'s own credentials on their account page', () => {
  it('shows a restricted credential as status and dates only, and sends an open one in', async () => {
    const user = userEvent.setup(), client = submissions({ own: vi.fn(async (): Promise<OwnCredentials> => ({ today: '2026-03-09',
      holder: { staffProfileId: id(5), memberId: null, name: 'Casey Coach' }, credentials: [
        { type: ownType({ id: id(12), name: 'Background check', restricted: true, hasNumber: false, allowsProof: false, allowsSelfSubmission: false }),
          state: 'current', record: ownRecord({ id: id(22), typeId: id(12), number: null, state: 'current', expiresOn: '2027-01-01' }), history: [], waiting: false, heldOnProfile: false, canSubmit: false },
        { type: ownType({ name: 'Coaching certificate', allowsProof: false }), state: 'missing', record: null, history: [], waiting: false, heldOnProfile: false, canSubmit: true },
      ] })) });
    view('coach', <OwnCredentialsPanel userId={id(6)} client={client}/>);
    expect(await screen.findByRole('heading', { name: 'Background check' })).toBeDefined();
    expect(screen.getByText('Restricted')).toBeDefined();
    expect(screen.queryByText('Number')).toBeNull();
    expect(screen.queryByRole('button', { name: /Background check/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Send in Coaching certificate' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText('Photo or PDF of the card or certificate')).toBeNull();
    await user.type(within(dialog).getByLabelText('Expiry date'), '2027-02-28');
    await user.click(within(dialog).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(client.submitOwn).toHaveBeenCalledWith({ typeId: id(10), number: '', issuedOn: '', expiresOn: '2027-02-28', file: null }));
    expect(await screen.findByText('Sent in. Staff will check it and you\'ll get an email.')).toBeDefined();
  });

  it('opens the renewal form a reminder links to, clears its query so a reload does not reopen it, and hides a number or date the type no longer takes', async () => {
    const client = submissions({ own: vi.fn(async (): Promise<OwnCredentials> => ({ today: '2026-03-09',
      holder: { staffProfileId: id(5), memberId: null, name: 'Casey Coach' }, credentials: [
        { type: ownType({ name: 'Coaching certificate' }), state: 'expiring', record: ownRecord(), history: [], waiting: false, heldOnProfile: false, canSubmit: true },
        { type: ownType({ id: id(11), name: 'First aid', hasNumber: false, expires: false, validityMonths: null, allowsSelfSubmission: false }),
          state: 'current', record: ownRecord({ id: id(23), typeId: id(11), number: 'FA-9', expiresOn: '2020-01-31', state: 'current' }),
          history: [], waiting: false, heldOnProfile: false, canSubmit: false },
      ] })) });
    try {
      window.history.replaceState(null, '', `/admin/account?type=${id(10)}`);
      view('coach', <OwnCredentialsPanel userId={id(6)} client={client}/>);
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByLabelText('Expiry date')).toBeDefined();
      expect(window.location.pathname).toBe('/admin/account');
      expect(window.location.search).toBe('');
      expect(screen.queryByText('FA-9')).toBeNull();
      expect(screen.queryByText(/2020/)).toBeNull();
      expect(screen.getByText('Doesn\'t expire')).toBeDefined();
      // A reload (fresh mount at the replaced address) must not reopen the renewal form.
      cleanup();
      view('coach', <OwnCredentialsPanel userId={id(6)} client={client}/>);
      expect(await screen.findByRole('heading', { name: 'Coaching certificate' })).toBeDefined();
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally { window.history.replaceState(null, '', '/'); }
  });

  it('keeps a reminder link\'s query while the credentials could not be read, so a reload still opens the form', async () => {
    const client = submissions({ own: vi.fn(async (): Promise<OwnCredentials> => { throw new Error('offline'); }) });
    try {
      window.history.replaceState(null, '', `/admin/account?type=${id(10)}`);
      view('coach', <OwnCredentialsPanel userId={id(6)} client={client}/>);
      await waitFor(() => expect(client.own).toHaveBeenCalled());
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(window.location.search).toBe(`?type=${id(10)}`);
    } finally { window.history.replaceState(null, '', '/'); }
  });

  it('shows nothing to staff the gym keeps no credential for', async () => {
    const client = submissions({ own: vi.fn(async () => ({ today: '2026-03-09', holder: null, credentials: [] })) });
    const { container } = view('owner', <OwnCredentialsPanel userId={id(6)} client={client}/>);
    await waitFor(() => expect(client.own).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });
});

describe('reviewing what holders send in', () => {
  const waiting = credentialRecord();
  const list = () => vi.fn(async () => ({ data: [{ record: waiting, typeName: 'Governing body membership',
    holder: { kind: 'member' as const, id: id(2), name: 'Sam Member', staffProfileId: null } }], more: false }));

  it('approves one from the list', async () => {
    const user = userEvent.setup(), client = submissions({ list: list() });
    view('front_desk', <CredentialReviewPage client={client}/>);
    expect(await screen.findByText('M-200')).toBeDefined();
    expect(screen.getByRole('link', { name: 'Open proof file' }).getAttribute('href')).toBe(`/api/credentials/proofs/${id(30)}`);
    await user.click(screen.getByRole('button', { name: 'Approve Governing body membership for Sam Member' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(client.approve).toHaveBeenCalledWith(waiting));
    expect(await screen.findByText('Approved. The holder gets an email.')).toBeDefined();
  });

  it('rejects only with a reason, and says when someone else reviewed it first', async () => {
    const user = userEvent.setup();
    const client = submissions({ list: list(), reject: vi.fn(async () => { throw new ApiError(409, 'conflict', ['not_pending']); }) });
    view('admin', <CredentialReviewPage client={client}/>);
    await user.click(await screen.findByRole('button', { name: 'Reject Governing body membership for Sam Member' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Reject' }));
    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', 'Give a reason.');
    expect(client.reject).not.toHaveBeenCalled();
    await user.type(within(dialog).getByLabelText('Reason'), 'The card has expired');
    await user.click(within(dialog).getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(client.reject).toHaveBeenCalledWith(waiting, 'The card has expired'));
    expect(await within(dialog).findByText('Someone else reviewed or changed this meanwhile. Close and look again.')).toBeDefined();
  });

  it('says how to fix a submission whose expiry date no longer fits its type, and lets staff approve after', async () => {
    const user = userEvent.setup();
    for (const [reason, message] of [['expiry_required', 'This type now needs an expiry date. Add one in Sam Member\'s credentials, then approve.'],
      ['no_expiry', 'This type no longer expires. Clear the expiry date in Sam Member\'s credentials, then approve.']] as const) {
      const client = submissions({ list: list(), approve: vi.fn(async () => { throw new ApiError(409, 'conflict', [reason]); }) });
      view('owner', <CredentialReviewPage client={client}/>);
      await user.click(await screen.findByRole('button', { name: 'Approve Governing body membership for Sam Member' }));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
      expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', message);
      // Not a stale review: the button stays, so staff can approve once the date is fixed.
      expect((within(dialog).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false);
      cleanup();
    }
  });

  it('says an owner or admin has to approve one the reviewer holds or sent in', async () => {
    const user = userEvent.setup();
    const client = submissions({ list: list(), approve: vi.fn(async () => { throw new ApiError(403, 'forbidden', ['own_credential']); }) });
    view('front_desk', <CredentialReviewPage client={client}/>);
    await user.click(await screen.findByRole('button', { name: 'Approve Governing body membership for Sam Member' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent',
      'This credential is yours, your household\'s, or one you sent in, so an owner or admin has to check it.');
  });

  it('shows a coach the list without review actions', async () => {
    view('coach', <CredentialReviewPage client={submissions({ list: list() })}/>);
    expect(await screen.findByText('M-200')).toBeDefined();
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull();
  });

  it('offers approve and reject on the member\'s credentials too', async () => {
    const user = userEvent.setup(), client = submissions();
    const holder = { holder: vi.fn(async () => ({ holder: { kind: 'member', id: id(2), name: 'Sam Member', staffProfileId: null }, today: '2026-03-09',
      credentials: [{ type: credentialType(), state: 'missing', record: null, history: [waiting] }] })) } as unknown as CredentialClient;
    view('owner', <HolderCredentials holder={{ memberId: id(2) }} client={holder} submissions={client}/>);
    expect(await screen.findByText('Sent in, waiting for review.')).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Approve Governing body membership for Sam Member' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(client.approve).toHaveBeenCalledWith(waiting));
  });

  it('lets staff clear an expiry date a submission kept from before its type stopped expiring', async () => {
    const user = userEvent.setup(), lifetime = credentialType({ expires: false, validityMonths: null, allowsProof: false });
    const current = credentialRecord({ id: id(31), status: 'current', state: 'current', expiresOn: null, submittedBy: null, hasProof: false });
    const updateRecord = vi.fn(async () => ({ ...waiting, expiresOn: null, revision: 2 }));
    const holder = { holder: vi.fn(async () => ({ holder: { kind: 'member', id: id(2), name: 'Sam Member', staffProfileId: null }, today: '2026-03-09',
      credentials: [{ type: lifetime, state: 'current', record: current, history: [waiting, current] }] })), updateRecord } as unknown as CredentialClient;
    view('owner', <HolderCredentials holder={{ memberId: id(2) }} client={holder} submissions={submissions()}/>);
    await user.click(await screen.findByRole('button', { name: 'Edit Governing body membership sent in for Sam Member' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('This type no longer expires. Clear the date to remove it.')).toBeDefined();
    await user.clear(within(dialog).getByLabelText('Expires on'));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updateRecord).toHaveBeenCalledWith(waiting, { number: 'M-200', issuedOn: '2026-03-01', expiresOn: null,
      provider: null, reference: null }));
  });

  it('links Settings → Credentials to the review list while one waits, even with no type taking submissions', async () => {
    const types = { types: vi.fn(async () => [credentialType({ allowsSelfSubmission: false })]),
      settings: vi.fn(async () => ({ dashboardTile: false, staffDigest: false, revision: 0 })) } as unknown as CredentialClient;
    view('owner', <CredentialsSettings client={types} submissions={submissions({ list: list() })}/>);
    expect(await screen.findByRole('link', { name: 'Review credentials sent in' })).toHaveProperty('href', expect.stringContaining('/admin/credentials/review'));
    cleanup();
    const none = submissions({ list: vi.fn(async () => ({ data: [], more: false })) });
    view('owner', <CredentialsSettings client={types} submissions={none}/>);
    expect(await screen.findByText('Governing body membership')).toBeDefined();
    await waitFor(() => expect(none.list).toHaveBeenCalled());
    await new Promise<void>(resolve => { setTimeout(resolve); });
    expect(screen.queryByRole('link', { name: 'Review credentials sent in' })).toBeNull();
  });

  it('counts what waits for anyone who reads credentials, and shows nothing with none waiting', async () => {
    view('front_desk', <CredentialsToReviewLink client={submissions({ list: list() })}/>);
    expect(await screen.findByRole('link', { name: 'Credentials to review (1)' })).toHaveProperty('href', expect.stringContaining('/admin/credentials/review'));
    cleanup();
    const item = (await list()()).data[0]!;
    const many = vi.fn(async () => ({ data: Array.from({ length: 200 }, (_, index) => ({ ...item, record: credentialRecord({ id: id(100 + index) }) })), more: true }));
    view('coach', <CredentialsToReviewLink client={submissions({ list: many })}/>);
    expect(await screen.findByRole('link', { name: 'Credentials to review (200+)' })).toBeDefined();
    cleanup();
    const none = submissions({ list: vi.fn(async () => ({ data: [], more: false })) });
    const { container } = view('front_desk', <CredentialsToReviewLink client={none}/>);
    await waitFor(() => expect(none.list).toHaveBeenCalled());
    await new Promise<void>(resolve => { setTimeout(resolve); });
    expect(container.textContent).toBe('');
  });

  it('turns submissions on for a type, and explains why a restricted type takes none', async () => {
    const user = userEvent.setup(), client = submissions(), saved = vi.fn(), type = credentialType({ allowsSelfSubmission: false });
    view('owner', <SubmissionPanel type={type} client={{} as CredentialClient} saved={saved} submissions={client}/>);
    await user.click(screen.getByLabelText('Members and staff can send in their own, with its number and dates'));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(client.updateType).toHaveBeenCalledWith(type, true));
    expect(saved).toHaveBeenCalledOnce();
    cleanup();
    view('owner', <SubmissionPanel type={credentialType({ restricted: true })} client={{} as CredentialClient} saved={vi.fn()} submissions={client}/>);
    expect(screen.getByText('A restricted type is never sent in by its holder.')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('notes a kept expiry date on the review list when its type no longer expires', async () => {
    const lifetime = credentialType({ expires: false, validityMonths: null });
    const types = { types: vi.fn(async () => [lifetime]) } as unknown as CredentialClient;
    view('admin', <CredentialReviewPage client={submissions({ list: list() })} types={types}/>);
    expect(await screen.findByText('This type no longer expires. The date must be cleared in the holder\'s credentials before approval.')).toBeDefined();
    expect(screen.getByText('Feb 28, 2027')).toBeDefined();
  });

  it('tells staff when rejecting or revoking a submission deletes its sent file', async () => {
    const user = userEvent.setup();
    view('admin', <CredentialReviewPage client={submissions({ list: list() })}/>);
    await user.click(await screen.findByRole('button', { name: 'Reject Governing body membership for Sam Member' }));
    let dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('The sent file is deleted.')).toBeDefined();
    cleanup();

    const noFileList = vi.fn(async () => ({ data: [{ record: credentialRecord({ hasProof: false }), typeName: 'Governing body membership',
      holder: { kind: 'member' as const, id: id(2), name: 'Sam Member', staffProfileId: null } }], more: false }));
    view('admin', <CredentialReviewPage client={submissions({ list: noFileList })}/>);
    await user.click(await screen.findByRole('button', { name: 'Reject Governing body membership for Sam Member' }));
    dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText('The sent file is deleted.')).toBeNull();
    cleanup();

    const type = credentialType();
    const current = credentialRecord({ id: id(31), status: 'current', state: 'current', hasProof: true });
    const holder = { holder: vi.fn(async () => ({ holder: { kind: 'member', id: id(2), name: 'Sam Member', staffProfileId: null }, today: '2026-03-09',
      credentials: [{ type, state: 'current', record: current, history: [waiting, current] }] })) } as unknown as CredentialClient;
    view('owner', <HolderCredentials holder={{ memberId: id(2) }} client={holder} submissions={submissions()}/>);
    await user.click(await screen.findByRole('button', { name: 'Revoke Governing body membership' }));
    dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText('The sent file is deleted.')).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    const pendingOnly = { holder: vi.fn(async () => ({ holder: { kind: 'member', id: id(2), name: 'Sam Member', staffProfileId: null }, today: '2026-03-09',
      credentials: [{ type, state: 'pending', record: waiting, history: [waiting] }] })) } as unknown as CredentialClient;
    cleanup();
    view('owner', <HolderCredentials holder={{ memberId: id(2) }} client={pendingOnly} submissions={submissions()}/>);
    await user.click(await screen.findByRole('button', { name: 'Revoke Governing body membership' }));
    dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('The sent file is deleted.')).toBeDefined();
  });
});
