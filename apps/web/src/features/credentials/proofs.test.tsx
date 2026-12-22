// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { StaffRole } from '@plaingym/shared';
import type { CredentialHolderResponse, CredentialProofInstallRetention, CredentialRecord, CredentialType, ShellBootstrap } from '@plaingym/shared/contracts';
import { bootstrapKey, ShellServicesContext } from '../../app/context.js';
import { createShellServices } from '../../app/services.js';
import { ApiError } from '../../lib/api.js';
import type { CredentialClient } from './api.js';
import { HolderCredentials } from './holder-panel.js';
import ProofRetentionPanel from './options/retention.type.js';
import type { ProofClient } from './proofs.js';

const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const createdAt = '2026-03-01T15:00:00Z';
function credentialType(overrides: Partial<CredentialType> = {}): CredentialType {
  return { id: id(10), name: 'Governing body membership', holders: 'members', hasNumber: true, expires: true, validityMonths: 12, restricted: false,
    allowsProof: true, allowsSelfSubmission: false, proofRetention: 'keep', reminderDays: [], remindOnDay: false, warn: false,
    requiredToCheckIn: false, checkInGraceDays: 14, checkInRequiredSince: null, requiredForPromotion: false, requiredToCoach: 'off',
    classTagIds: [], archivedAt: null, createdAt, revision: 1, inUse: false, ...overrides };
}
function credentialRecord(overrides: Partial<CredentialRecord> = {}): CredentialRecord {
  return { id: id(20), typeId: id(10), memberId: id(2), staffProfileId: null, number: 'M-100', issuedOn: '2025-04-01', expiresOn: '2027-03-31',
    provider: null, reference: null, status: 'current', state: 'current', hasProof: false, submittedBy: null, verifiedBy: id(6),
    verifiedByName: 'Robin Owner', verifiedAt: '2025-04-02T15:00:00Z', rejectionReason: null, createdAt, revision: 1, ...overrides };
}
function bootstrap(role: StaffRole): ShellBootstrap {
  return { gym: { id: id(1), name: 'Academy', timezone: 'America/New_York', currency: 'USD', enabledModules: [] },
    session: { userId: id(6), displayName: 'Test User', roles: [role], member: false }, login: { password: true, magicLink: false } } as ShellBootstrap;
}
function client(credentials: CredentialHolderResponse['data']['credentials'], saved = credentialRecord({ id: id(30), revision: 1 })) {
  return { holder: vi.fn(async () => ({ holder: { kind: 'member', id: id(2), name: 'Sam Member', staffProfileId: null }, today: '2026-03-09', credentials })),
    addRecord: vi.fn(async () => saved), updateRecord: vi.fn(async () => ({ ...saved, revision: saved.revision + 1 })) } as unknown as CredentialClient;
}
function proofs(install: CredentialProofInstallRetention = 'keep', overrides: Partial<ProofClient> = {}) {
  return { options: vi.fn(async () => ({ install, maxBytes: 10 * 1024 * 1024, contentTypes: ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'] })),
    updateType: vi.fn(async (type: CredentialType) => type), remove: vi.fn(async (record: CredentialRecord) => ({ ...record, hasProof: false })),
    upload: vi.fn(async (record: CredentialRecord) => ({ ...record, hasProof: true })), ...overrides } as unknown as ProofClient;
}
function view(role: StaffRole, children: ReactNode) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cache.setQueryData(bootstrapKey, bootstrap(role));
  return render(<QueryClientProvider client={cache}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap(role))}>{children}</ShellServicesContext.Provider>
  </QueryClientProvider>);
}
const pdf = (size = 1024) => new File([new Uint8Array(size)], 'card.pdf', { type: 'application/pdf' });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('proof files on credential records', () => {
  it('attaches a card when recording, then shows a link that opens it through the staff route', async () => {
    const user = userEvent.setup(), type = credentialType(), files = proofs();
    const services = client([{ type, state: 'missing', record: null, history: [] }]);
    view('front_desk', <HolderCredentials holder={{ memberId: id(2) }} client={services} proofs={files}/>);
    await user.click(await screen.findByRole('button', { name: `Add ${type.name}` }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Expires on'), '2027-03-31');
    await user.upload(await within(dialog).findByLabelText('Proof file (optional)'), pdf());
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(files.upload).toHaveBeenCalledWith(expect.objectContaining({ id: id(30), revision: 1 }), expect.any(File), 'proof.pdf'));
    expect(services.addRecord).toHaveBeenCalledOnce();
    expect(await screen.findByText('Credential saved.')).toBeDefined();
    cleanup();
    const shown = client([{ type, state: 'current', record: credentialRecord({ hasProof: true }), history: [credentialRecord({ hasProof: true })] }]);
    view('coach', <HolderCredentials holder={{ memberId: id(2) }} client={shown} proofs={files}/>);
    const link = await screen.findByRole('link', { name: 'Open proof file' });
    expect(link.getAttribute('href')).toBe(`/api/credentials/proofs/${id(20)}`);
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it.each([
    [400, 'file_type', 'Choose a PNG, JPEG or WebP photo, or a PDF.'],
    [429, 'busy', 'The server is busy with other files. Wait a moment, then try again.'],
    [400, 'too_slow', 'The file was arriving too slowly, so the upload was stopped. Try again on a faster connection, or send a smaller file.'],
  ])('keeps the record when its file is refused, and says why (%s %s)', async (status, reason, message) => {
    const user = userEvent.setup(), type = credentialType();
    const files = proofs('keep', { upload: vi.fn(async () => { throw new ApiError(status, 'request_failed', [reason]); }) });
    view('owner', <HolderCredentials holder={{ memberId: id(2) }} client={client([{ type, state: 'missing', record: null, history: [] }])} proofs={files}/>);
    await user.click(await screen.findByRole('button', { name: `Add ${type.name}` }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Expires on'), '2027-03-31');
    await user.upload(await within(dialog).findByLabelText('Proof file (optional)'), pdf());
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Record saved, but not its proof file: ' + message)).toBeDefined();
  });

  it('refuses a file over 10 MB before sending it', async () => {
    const user = userEvent.setup(), type = credentialType(), files = proofs(), services = client([{ type, state: 'missing', record: null, history: [] }]);
    view('owner', <HolderCredentials holder={{ memberId: id(2) }} client={services} proofs={files}/>);
    await user.click(await screen.findByRole('button', { name: `Add ${type.name}` }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Expires on'), '2027-03-31');
    await user.upload(await within(dialog).findByLabelText('Proof file (optional)'), pdf(10 * 1024 * 1024 + 1));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('The file is larger than 10 MB.')).toBeDefined();
    expect(services.addRecord).not.toHaveBeenCalled();
    expect(files.upload).not.toHaveBeenCalled();
  });

  it('offers no file under delete on approval, or under the forced mode, and removes a kept file on request', async () => {
    const user = userEvent.setup();
    const deleting = credentialType({ proofRetention: 'delete_on_approval' });
    view('owner', <HolderCredentials holder={{ memberId: id(2) }} client={client([{ type: deleting, state: 'missing', record: null, history: [] }])} proofs={proofs()}/>);
    await user.click(await screen.findByRole('button', { name: `Add ${deleting.name}` }));
    let dialog = await screen.findByRole('dialog');
    await within(dialog).findByLabelText('Expires on');
    await waitFor(() => expect(within(dialog).queryByLabelText('Proof file (optional)')).toBeNull());
    cleanup();
    const kept = credentialRecord({ hasProof: true }), files = proofs('always-delete-on-approval');
    const services = client([{ type: credentialType(), state: 'current', record: kept, history: [kept] }], kept);
    view('owner', <HolderCredentials holder={{ memberId: id(2) }} client={services} proofs={files}/>);
    await user.click(await screen.findByRole('button', { name: 'Edit Governing body membership' }));
    dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText('Replace the proof file (optional)')).toBeNull();
    await user.click(await within(dialog).findByLabelText('Remove the proof file'));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(files.remove).toHaveBeenCalledWith(expect.objectContaining({ id: id(20), revision: 2 })));
  });
});

describe('the type editor\'s proof files panel', () => {
  it('saves whether a type takes files and what happens to them', async () => {
    const user = userEvent.setup(), files = proofs(), saved = vi.fn(), type = credentialType({ allowsProof: false });
    view('owner', <ProofRetentionPanel type={type} client={{} as CredentialClient} saved={saved} proofs={files}/>);
    await user.click(await screen.findByLabelText('Staff can attach a photo or PDF of the card or certificate'));
    await user.click(screen.getByLabelText(/Delete the file/));
    await user.click(screen.getByRole('button', { name: 'Save proof files' }));
    await waitFor(() => expect(files.updateType).toHaveBeenCalledWith(type, { allowsProof: true, proofRetention: 'delete_on_approval' }));
    expect(saved).toHaveBeenCalledOnce();
  });

  it('starts a new type from the install\'s choice and warns before deleting approved records\' files', async () => {
    const user = userEvent.setup();
    view('owner', <ProofRetentionPanel type={credentialType({ allowsProof: false })} client={{} as CredentialClient} saved={vi.fn()} proofs={proofs('delete-on-approval')}/>);
    await user.click(await screen.findByLabelText('Staff can attach a photo or PDF of the card or certificate'));
    expect((screen.getByLabelText(/Delete the file/) as HTMLInputElement).checked).toBe(true);
    cleanup();
    // A type that stopped taking files keeps its own choice when it takes them again.
    view('owner', <ProofRetentionPanel type={credentialType({ allowsProof: false, proofRetention: 'delete_on_approval' })} client={{} as CredentialClient}
      saved={vi.fn()} proofs={proofs()}/>);
    await user.click(await screen.findByLabelText('Staff can attach a photo or PDF of the card or certificate'));
    expect((screen.getByLabelText(/Delete the file/) as HTMLInputElement).checked).toBe(true);
    cleanup();
    view('owner', <ProofRetentionPanel type={credentialType({ inUse: true })} client={{} as CredentialClient} saved={vi.fn()} proofs={proofs()}/>);
    await user.click(await screen.findByLabelText(/Delete the file/));
    expect(screen.getByText('Saving deletes the files this type\'s approved records still hold.')).toBeDefined();
  });

  it('says the files records already hold stay when a type in use stops taking files', async () => {
    const user = userEvent.setup(), files = proofs(), type = credentialType({ inUse: true });
    const stay = 'Turning files off deletes none. Files this type\'s records already hold stay until removed from their record or deleted the usual way, such as by a renewal or the holder\'s erasure.';
    view('owner', <ProofRetentionPanel type={type} client={{} as CredentialClient} saved={vi.fn()} proofs={files}/>);
    const allows = await screen.findByLabelText('Staff can attach a photo or PDF of the card or certificate');
    expect(screen.queryByText(stay)).toBeNull();
    await user.click(allows);
    expect(screen.getByText(stay)).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Save proof files' }));
    await waitFor(() => expect(files.updateType).toHaveBeenCalledWith(type, { allowsProof: false, proofRetention: 'keep' }));
    cleanup();
    // A type no record uses has no files to keep.
    view('owner', <ProofRetentionPanel type={credentialType({ allowsProof: false })} client={{} as CredentialClient} saved={vi.fn()} proofs={proofs()}/>);
    await screen.findByLabelText('Staff can attach a photo or PDF of the card or certificate');
    expect(screen.queryByText(stay)).toBeNull();
  });

  it('shows the forced mode as fixed, and a restricted type as taking no file', async () => {
    const user = userEvent.setup(), files = proofs('always-delete-on-approval'), type = credentialType();
    view('owner', <ProofRetentionPanel type={type} client={{} as CredentialClient} saved={vi.fn()} proofs={files}/>);
    expect(await screen.findByText('This install deletes every proof file once its record is approved, so this can\'t change.')).toBeDefined();
    const keep = screen.getByLabelText(/Keep the file/) as HTMLInputElement, remove = screen.getByLabelText(/Delete the file/) as HTMLInputElement;
    expect([keep.disabled, remove.disabled, remove.checked]).toEqual([true, true, true]);
    await user.click(screen.getByRole('button', { name: 'Save proof files' }));
    await waitFor(() => expect(files.updateType).toHaveBeenCalledWith(type, { allowsProof: true, proofRetention: 'delete_on_approval' }));
    cleanup();
    view('owner', <ProofRetentionPanel type={credentialType({ restricted: true, allowsProof: false, hasNumber: false })} client={{} as CredentialClient}
      saved={vi.fn()} proofs={files}/>);
    expect(screen.getByText('A restricted type never takes a file.')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Save proof files' })).toBeNull();
  });
});
