// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createWebRegistries } from '@plaingym/shared';
import { rankReadSchema, type Member, type Rank, type RankSystem, type Program, type PromotionEligibility, type Promotion } from '@plaingym/shared/contracts';
import { ApiError } from '../../lib/api.js';
import { ShellServicesContext } from '../../app/context.js';
import { createShellServices, type ShellBootstrap } from '../../app/services.js';
import { stubWarnings, warning } from '../credentials/warnings.test-helper.js';
import { CredentialRequirementError } from '../credentials/requirements.api.js';
import type { RanksClient } from './api.js';
import { Criteria, RanksWorkspace } from './page.js';
import { RankEditor } from './rank-editor.js';
import { MemberRanksPanel, MemberRanksTab } from './member-tab.js';
import { registration } from './registrations.js';

it('groups criterion counts while preserving numeric progress attributes', () => {
  render(<Criteria criteria={[{ labelKey: 'ranks/ranks:classes', current: 1200, target: 2400 }]}/>);
  expect(screen.getByText('1,200 / 2,400')).toBeDefined();
  const progress = screen.getByRole('progressbar') as HTMLProgressElement;
  expect(progress.value).toBe(1200);
  expect(progress.max).toBe(2400);
});

const id = (value: number) => '019a0af0-9c00-7000-8000-' + String(value).padStart(12, '0');
const gymId = id(1), memberId = id(5), secondMemberId = id(6), createdAt = '2026-09-01T12:00:00.000Z';
const system: RankSystem = { id: id(2), gymId, name: 'Adult progression', installedPackId: null, revision: 1, createdAt };
const program: Program = { id: id(3), gymId, name: 'Adults', rankSystemId: system.id, revision: 1, active: true, createdAt };
const rank: Rank = { id: id(4), gymId, name: 'Foundation', rankSystemId: system.id, position: 0, color: '#ffffff',
  subRanks: [{ id: 'tip', name: 'Tip' }], criteria: [{ providerId: 'classes-since-promotion', config: { target: 10 } },
    { providerId: 'skills', config: { target: 2 } }], revision: 3, createdAt };
const eligibility: PromotionEligibility[] = [memberId, secondMemberId].map((memberId, subRank) => ({ memberId,
  program: { id: program.id, rankSystemId: system.id }, rank: { id: rank.id, rankSystemId: system.id },
  rankSystemId: system.id, subRank, eligible: true, criteria: [{ providerId: 'classes-since-promotion', labelKey: 'ranks/ranks:classes', current: 11, target: 10, met: true }] }));
function member(memberId: string, firstName: string): Member {
  return { id: memberId, householdId: id(9), firstName, lastName: 'Student', email: null, phone: null, photoKey: null,
    sms: { phoneValid: false, phoneE164: null, notices: null, announcements: null },
    dateOfBirth: null, status: 'active', emergencyContacts: [], emailOptOut: false, anonymizedAt: null, revision: 1, createdAt, emailDeliverable: true };
}
function makeClient() {
  return { systems: vi.fn(async () => [system]), programs: vi.fn(async () => [program]), ranks: vi.fn(async () => [rank]),
    eligibility: vi.fn(async () => eligibility), members: vi.fn(async () => [member(memberId, 'Ada'), member(secondMemberId, 'Bo')]),
    history: vi.fn(async (): Promise<Promotion[]> => []), call: vi.fn(async () => ({ data: {} })) as unknown as RanksClient['call'],
  } satisfies RanksClient;
}
// The screens read credential warnings for the gym the shell names; with none on, the read finds nothing.
const shell: ShellBootstrap = { gym: { id: gymId, name: 'Gym', currency: 'USD', timezone: 'UTC', enabledModules: [] },
  session: { userId: id(8), displayName: 'Staff', roles: ['owner'], member: false }, login: { password: true, magicLink: false } };
function start(view: React.ReactNode) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return { cache, ...render(<QueryClientProvider client={cache}>
    <ShellServicesContext.Provider value={createShellServices(async () => shell)}>{view}</ShellServicesContext.Provider></QueryClientProvider>) };
}
afterEach(cleanup);

describe('rank management', () => {
  it.each(['Cancel', 'Close dialog'])('asks before discarding a renamed rank through %s, including after a conflicting refetch', label => {
    const cancel = vi.fn(), save = vi.fn(async () => {});
    const props = { rankSystemId: system.id, nextPosition: 1, busy: false, create: save, update: save, cancel };
    const view = render(<RankEditor {...props} rank={rank}/>);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Our foundation' } });
    view.rerender(<RankEditor {...props} rank={{ ...rank, name: 'Another save', revision: 4 }}/>);
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(screen.getByText('Discard your unsaved changes?')).toBeDefined();
    expect(cancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Our foundation');
    fireEvent.click(screen.getByRole('button', { name: label }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(cancel).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
  });
  it('asks through the dialog guard from Cancel without dispatching a synthetic cancel event', () => {
    const cancel = vi.fn(), save = vi.fn(async () => {});
    render(<RankEditor rank={rank} rankSystemId={system.id} nextPosition={1} busy={false} create={save} update={save} cancel={cancel}/>);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Our foundation' } });
    const dialog = screen.getByRole('dialog'), dispatch = vi.spyOn(dialog, 'dispatchEvent');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Discard your unsaved changes?')).toBeDefined();
    expect(cancel).not.toHaveBeenCalled();
    expect(dispatch.mock.calls.some(([event]) => (event as Event).type === 'cancel')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Our foundation');
  });
  it('edits names, belt colors and sub-ranks, preserving module criteria and stable sub-rank IDs', async () => {
    const save = vi.fn(async () => {});
    render(<RankEditor rank={rank} rankSystemId={system.id} nextPosition={1} busy={false} create={save} update={save} cancel={() => {}}/>);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Our foundation' } });
    fireEvent.change(screen.getByLabelText('Belt color'), { target: { value: '#123abc' } });
    fireEvent.change(screen.getByLabelText('Sub-rank 1'), { target: { value: 'Degree' } });
    fireEvent.change(screen.getByLabelText('Order (use an unused position)'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ name: 'Our foundation', color: '#123abc', position: 5,
      subRanks: [{ id: 'tip', name: 'Degree' }] })));
    expect(save.mock.calls[0]).toEqual([{ name: 'Our foundation', color: '#123abc', position: 5, subRanks: [{ id: 'tip', name: 'Degree' }] }]);
  });
  it('sends only the renamed field through the update client after reading extended stored entries', async () => {
    const stored = { ...rank, subRanks: rank.subRanks.map(item => ({ ...item, future: true })),
      criteria: rank.criteria.map(item => ({ ...item, future: true })) };
    const client = makeClient(); client.ranks.mockResolvedValue([rankReadSchema.parse(stored)]);
    start(<RanksWorkspace gymId={gymId} configure promote={false} client={client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Foundation' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Edit rank' }));
    await waitFor(() => expect(client.call).toHaveBeenCalledWith('updateRank', { revision: 3, name: 'Renamed' }, rank.id));
  });
  it('omits reverted edits and does not submit a revision-only update', async () => {
    const save = vi.fn(async () => {}), cancel = vi.fn();
    render(<RankEditor rank={{ ...rank, color: '#ABCDEF' }} rankSystemId={system.id} nextPosition={1} busy={false} create={save} update={save} cancel={cancel}/>);
    fireEvent.change(screen.getByLabelText('Sub-rank 1'), { target: { value: 'Draft' } });
    fireEvent.change(screen.getByLabelText('Sub-rank 1'), { target: { value: 'Tip' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Edit rank' }));
    expect(save).not.toHaveBeenCalled(); expect(cancel).toHaveBeenCalledOnce();
  });
  it('sends an edited criteria array, keeping module entries, and allows clearing it', async () => {
    const save = vi.fn(async () => {});
    render(<RankEditor rank={rank} rankSystemId={system.id} nextPosition={1} busy={false} create={save} update={save} cancel={() => {}}/>);
    fireEvent.change(screen.getByLabelText('Classes since promotion'), { target: { value: '' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Edit rank' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ criteria: [{ providerId: 'skills', config: { target: 2 } }] }));
  });
  it('lets the position be cleared and retyped, sending it as a number', async () => {
    const save = vi.fn(async () => {});
    render(<RankEditor rank={rank} rankSystemId={system.id} nextPosition={1} busy={false} create={save} update={save} cancel={() => {}}/>);
    const position = screen.getByLabelText('Order (use an unused position)') as HTMLInputElement;
    fireEvent.change(position, { target: { value: '' } });
    expect(position.value).toBe('');
    fireEvent.change(position, { target: { value: '4' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Edit rank' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ position: 4 }));
  });
  it('still sends the complete definition when creating a rank', async () => {
    const save = vi.fn(async () => {});
    render(<RankEditor rankSystemId={system.id} nextPosition={1} busy={false} create={save} update={save} cancel={() => {}}/>);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New' } });
    fireEvent.submit(screen.getByRole('form', { name: 'Add rank' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ rankSystemId: system.id, name: 'New', position: 1, color: '#ffffff', subRanks: [], criteria: [] }));
  });
  it('bulk promotes mixed base ranks and sub-ranks with the correct shared system', async () => {
    const client = makeClient(); start(<RanksWorkspace gymId={gymId} configure promote client={client}/>);
    await screen.findByText('Ada Student — Ready (Sub-rank 0)');
    expect(screen.getAllByRole('progressbar')).toHaveLength(2);
    fireEvent.click(screen.getByLabelText('Ada Student — Ready (Sub-rank 0)'));
    fireEvent.click(screen.getByLabelText('Bo Student — Ready (Sub-rank 1)'));
    fireEvent.change(screen.getByLabelText('Promotion date and time'), { target: { value: '2026-10-22T12:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Promote selected (2)' }));
    await waitFor(() => expect(client.call).toHaveBeenCalledTimes(2));
    expect(client.call).toHaveBeenCalledWith('bulkPromote', expect.objectContaining({ memberIds: [memberId], subRank: 0, rankSystemId: system.id, rankId: rank.id, programId: program.id }));
    expect(client.call).toHaveBeenCalledWith('bulkPromote', expect.objectContaining({ memberIds: [secondMemberId], subRank: 1 }));
  });
  it('says when the selected target rank has no criteria and keeps its members selectable', async () => {
    const client = makeClient(); client.ranks.mockResolvedValue([{ ...rank, criteria: [] }]);
    start(<RanksWorkspace gymId={gymId} configure={false} promote client={client}/>);
    await screen.findByText('This rank has no promotion criteria, so everyone who can receive it is listed as ready. Add criteria in its rank settings to list only members who meet them.');
    const ada = await screen.findByLabelText('Ada Student — Ready (Sub-rank 0)') as HTMLInputElement;
    expect(ada.disabled).toBe(false);
    fireEvent.click(ada);
    expect(screen.getByRole('button', { name: 'Promote selected (1)' })).toBeDefined();
  });
  it('omits the no-criteria notice for a rank that has criteria', async () => {
    const client = makeClient(); start(<RanksWorkspace gymId={gymId} configure={false} promote client={client}/>);
    await screen.findByText('Ada Student — Ready (Sub-rank 0)');
    expect(screen.queryByText('This rank has no promotion criteria, so everyone who can receive it is listed as ready. Add criteria in its rank settings to list only members who meet them.')).toBeNull();
  });
  it('keeps settings and promotions hidden from front desk while rendering rank definitions', async () => {
    const client = makeClient(); start(<RanksWorkspace gymId={gymId} configure={false} promote={false} client={client}/>);
    await screen.findByText('0. Foundation');
    expect(screen.queryByRole('heading', { name: 'Configure ranks' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Ready for promotion' })).toBeNull();
    expect(client.eligibility).not.toHaveBeenCalled(); expect(client.members).not.toHaveBeenCalled();
  });
  it("says the ranks couldn't be loaded again after a save whose read fails, and clears on a working retry", async () => {
    const client = makeClient();
    start(<RanksWorkspace gymId={gymId} configure promote={false} client={client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Foundation' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Edited' } });
    client.ranks.mockRejectedValue(new Error('offline'));
    fireEvent.submit(screen.getByRole('form', { name: 'Edit rank' }));
    await screen.findByText("Saved, but the ranks couldn't be loaded again");
    expect(screen.getByText('Saved.')).toBeDefined();
    expect(screen.getByText(/Foundation/)).toBeDefined();
    client.ranks.mockResolvedValue([{ ...rank, name: 'Edited', revision: 4 }]);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText(/Edited/);
    expect(screen.queryByText("Saved, but the ranks couldn't be loaded again")).toBeNull();
  });
  it('sends the read revision and keeps the editor open on a conflict', async () => {
    const client = makeClient(); vi.mocked(client.call).mockRejectedValue(new ApiError(409, 'conflict'));
    start(<RanksWorkspace gymId={gymId} configure promote={false} client={client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Foundation' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Edited' } });
    const editor = screen.getByRole('form', { name: 'Edit rank' });
    fireEvent.submit(editor);
    await waitFor(() => expect(client.call).toHaveBeenCalledWith('updateRank', expect.objectContaining({ revision: 3, name: 'Edited' }), rank.id));
    await screen.findByText(/The record changed or the change conflicts/);
    expect(screen.getByRole('dialog', { name: 'Edit rank' })).toBeDefined();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: rank.name } });
    fireEvent.submit(editor);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByText(/The record changed or the change conflicts/)).toBeNull();
    expect(client.call).toHaveBeenCalledTimes(1);
  });
  it('registers a real member tab and renders promotion history with its rank system', async () => {
    const registries = createWebRegistries([registration]);
    expect(registries.memberTabs.all()[0]).toMatchObject({ enabled: true, component: MemberRanksTab });
    const client = makeClient(); client.history.mockResolvedValue([{ id: id(10), gymId, memberId, programId: program.id, rankId: rank.id,
      rankSystemId: system.id, subRank: 1, promotedAt: createdAt, promotedBy: null, notes: 'Excellent work', certificateNumber: 'REG-2026-0412', revision: 1, createdAt }]);
    start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote={false} client={client}/>);
    await screen.findByText('Adults — Foundation Tip');
    expect(screen.getByText('Rank system: Adult progression').closest('li')?.getAttribute('data-rank-system')).toBe(system.id);
    expect(screen.getByText('REG-2026-0412')).toBeDefined();
    expect(screen.getByText('Excellent work')).toBeDefined();
    expect(screen.queryByRole('button', { name: /Edit/ })).toBeNull();
    expect(client.history).toHaveBeenCalledWith(memberId);
    expect(client.eligibility).not.toHaveBeenCalled();
  });
  it('badges lapsed credentials on the ready list from one read and in the promotion form, and still promotes, at 360 px', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
    const { requests } = stubWarnings([warning('member', secondMemberId, { typeName: 'Governing body membership', state: 'expired', expiresOn: '2026-01-31' }),
      warning('member', memberId, { typeName: 'Safeguarding course', state: 'missing' })]);
    try {
      const client = makeClient(), ready = start(<RanksWorkspace gymId={gymId} configure promote client={client}/>);
      const badge = await screen.findByText('Governing body membership: expired Jan 31, 2026');
      expect(badge.closest('li')?.textContent).toContain('Bo Student');
      expect(badge.parentElement?.className).toContain('flex-wrap');
      expect(screen.getByText('Safeguarding course: missing').closest('li')?.textContent).toContain('Ada Student');
      expect(requests).toEqual([{ memberIds: [memberId, secondMemberId].sort(), staffProfileIds: [] }]);
      ready.unmount();
      start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={client}/>);
      const form = (await screen.findByRole('heading', { name: 'Record promotion' })).closest('form')!;
      expect(await within(form).findByText('Safeguarding course: missing')).toBeDefined();
      fireEvent.change(screen.getByLabelText('Promotion date and time'), { target: { value: '2026-10-22T12:00' } });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Record promotion' }).hasAttribute('disabled')).toBe(false));
      fireEvent.click(screen.getByRole('button', { name: 'Record promotion' }));
      await waitFor(() => expect(client.call).toHaveBeenCalledWith('promote', expect.objectContaining({ memberId })));
    } finally { vi.unstubAllGlobals(); }
  });
  it('records a single promotion from the member profile with the selected sub-rank and optional certificate number', async () => {
    const client = makeClient(); start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={client}/>);
    await screen.findByText('No promotions recorded yet.');
    fireEvent.change(screen.getByLabelText('Sub-rank'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Promotion date and time'), { target: { value: '2026-10-22T12:00' } });
    fireEvent.change(screen.getByLabelText('Certificate number'), { target: { value: 'USJ-2026-100' } });
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'Coach reviewed' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Record promotion' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Record promotion' }));
    await waitFor(() => expect(client.call).toHaveBeenCalledWith('promote', expect.objectContaining({ memberId, rankSystemId: system.id, subRank: 1,
      certificateNumber: 'USJ-2026-100', notes: 'Coach reviewed' })));
    expect((screen.getByLabelText('Certificate number') as HTMLInputElement).value).toBe('');
  });
  it('edits a recorded promotion certificate number inline at 360 px and desktop', async () => {
    const entry: Promotion = { id: id(10), gymId, memberId, programId: program.id, rankId: rank.id,
      rankSystemId: system.id, subRank: 0, promotedAt: createdAt, promotedBy: null, notes: 'Initial note',
      certificateNumber: 'CERT-' + '9'.repeat(95), revision: 1, createdAt };
    const originalWidth = window.innerWidth;
    try {
      for (const width of [360, 1280]) {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
        const client = makeClient();
        client.history.mockResolvedValue([entry]);
        const view = start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={client}/>);
        const displayed = await screen.findByText(entry.certificateNumber!);
        expect(displayed.parentElement?.className).toContain('wrap-anywhere');
        fireEvent.click(screen.getByRole('button', { name: 'Edit Adults — Foundation' }));
        const historyItem = screen.getByText('Adults — Foundation').closest('li')!;
        const numberField = within(historyItem).getByLabelText('Certificate number') as HTMLInputElement;
        expect(numberField.value).toBe(entry.certificateNumber);
        fireEvent.change(numberField, { target: { value: '  USJ-2026-200  ' } });
        fireEvent.change(within(historyItem).getByLabelText('Notes'), { target: { value: 'Updated note' } });
        fireEvent.click(within(historyItem).getByRole('button', { name: 'Save' }));
        await waitFor(() => expect(client.call).toHaveBeenCalledWith('updatePromotion',
          { certificateNumber: 'USJ-2026-200', notes: 'Updated note', revision: 1 }, entry.id));
        expect(await screen.findByText('Saved.')).toBeDefined();
        view.unmount();
      }
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    }
  });

  it('sends only the changed field and read revision when editing, so multi-line notes stay as stored', async () => {
    const entry: Promotion = { id: id(11), gymId, memberId, programId: program.id, rankId: rank.id,
      rankSystemId: system.id, subRank: 0, promotedAt: createdAt, promotedBy: null, notes: 'Panel: A, B\nFee paid',
      certificateNumber: null, revision: 2, createdAt };
    const client = makeClient();
    client.history.mockResolvedValue([entry]);
    start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Adults — Foundation' }));
    const historyItem = screen.getByText('Adults — Foundation').closest('li')!;
    fireEvent.change(within(historyItem).getByLabelText('Certificate number'), { target: { value: 'REG-77' } });
    fireEvent.click(within(historyItem).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(client.call).toHaveBeenCalledWith('updatePromotion', { certificateNumber: 'REG-77', revision: 2 }, entry.id));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Adults — Foundation' }));
    fireEvent.click(within(screen.getByText('Adults — Foundation').closest('li')!).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull());
    expect(vi.mocked(client.call).mock.calls.filter(([operation]) => operation === 'updatePromotion')).toHaveLength(1);
  });

  it('keeps the generic conflict text and Save for a refusal that reloading would not fix', async () => {
    const entry: Promotion = { id: id(14), gymId, memberId, programId: program.id, rankId: rank.id,
      rankSystemId: system.id, subRank: 0, promotedAt: createdAt, promotedBy: null, notes: null,
      certificateNumber: null, revision: 1, createdAt };
    const client = makeClient();
    client.history.mockResolvedValue([entry]);
    vi.mocked(client.call).mockRejectedValueOnce(new ApiError(409, 'conflict'));
    start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Adults — Foundation' }));
    const historyItem = screen.getByText('Adults — Foundation').closest('li')!;
    fireEvent.change(within(historyItem).getByLabelText('Notes'), { target: { value: 'New note' } });
    fireEvent.click(within(historyItem).getByRole('button', { name: 'Save' }));
    expect((await within(historyItem).findByRole('alert')).textContent).toMatch(/The record changed or the change conflicts/);
    expect(within(historyItem).getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false);
    expect(within(historyItem).getByRole('button', { name: 'Cancel' })).toBeDefined();
  });

  it('tells staff to reload on a revision conflict at 360 px and desktop, then reloads the latest revision', async () => {
    const initial: Promotion = { id: id(12), gymId, memberId, programId: program.id, rankId: rank.id,
      rankSystemId: system.id, subRank: 0, promotedAt: createdAt, promotedBy: null, notes: 'Initial note',
      certificateNumber: 'REG-1', revision: 1, createdAt };
    const updated: Promotion = { ...initial, certificateNumber: 'REG-OTHER', revision: 2 };
    const originalWidth = window.innerWidth;
    try {
      for (const width of [360, 1280]) {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
        const client = makeClient();
        client.history.mockResolvedValueOnce([initial]).mockResolvedValue([updated]);
        vi.mocked(client.call).mockRejectedValueOnce(new ApiError(409, 'conflict', ['revision_conflict']));
        const view = start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={client}/>);
        fireEvent.click(await screen.findByRole('button', { name: 'Edit Adults — Foundation' }));
        const historyItem = screen.getByText('Adults — Foundation').closest('li')!;
        fireEvent.change(within(historyItem).getByLabelText('Notes'), { target: { value: 'My concurrent note' } });
        fireEvent.click(within(historyItem).getByRole('button', { name: 'Save' }));
        const alert = await within(historyItem).findByRole('alert');
        expect(alert.textContent).toBe('This promotion changed since you opened it. Reload to review the latest details before saving again.');
        expect(alert.className).toContain('min-w-0');
        expect(within(historyItem).getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true);
        const reloadButton = within(historyItem).getByRole('button', { name: 'Reload' });
        expect(reloadButton.className).toContain('w-full');
        expect(reloadButton.className).toContain('sm:w-auto');
        fireEvent.click(reloadButton);
        expect(await screen.findByText('REG-OTHER')).toBeDefined();
        fireEvent.click(screen.getByRole('button', { name: 'Edit Adults — Foundation' }));
        const reloadedItem = screen.getByText('Adults — Foundation').closest('li')!;
        expect((within(reloadedItem).getByLabelText('Certificate number') as HTMLInputElement).value).toBe('REG-OTHER');
        fireEvent.change(within(reloadedItem).getByLabelText('Notes'), { target: { value: 'Merged note' } });
        fireEvent.click(within(reloadedItem).getByRole('button', { name: 'Save' }));
        await waitFor(() => expect(client.call).toHaveBeenLastCalledWith('updatePromotion', { notes: 'Merged note', revision: 2 }, initial.id));
        view.unmount();
      }
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
    }
  });

  it('sends the revision read when opening edit even after a background refetch', async () => {
    const initial: Promotion = { id: id(13), gymId, memberId, programId: program.id, rankId: rank.id,
      rankSystemId: system.id, subRank: 0, promotedAt: createdAt, promotedBy: null, notes: 'Initial note',
      certificateNumber: 'REG-1', revision: 1, createdAt };
    const newer: Promotion = { ...initial, certificateNumber: 'REG-OTHER', revision: 2 };
    const client = makeClient();
    client.history.mockResolvedValueOnce([initial]).mockResolvedValue([newer]);
    const { cache } = start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Adults — Foundation' }));
    await act(async () => { await cache.invalidateQueries({ queryKey: ['ranks', gymId, 'history', memberId] }); });
    await waitFor(() => expect(client.history).toHaveBeenCalledTimes(2));
    const historyItem = screen.getByText('Adults — Foundation').closest('li')!;
    fireEvent.change(within(historyItem).getByLabelText('Notes'), { target: { value: 'Edited note' } });
    fireEvent.click(within(historyItem).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(client.call).toHaveBeenCalledWith('updatePromotion', { notes: 'Edited note', revision: 1 }, initial.id));
  });

  it('asks for a reason when a required credential refuses the promotion, and records it with the reason', async () => {
    const client = makeClient();
    vi.mocked(client.call).mockRejectedValueOnce(new CredentialRequirementError({ typeNames: ['Mat insurance'], unnamed: false }));
    start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={client}/>);
    await screen.findByText('No promotions recorded yet.');
    fireEvent.change(screen.getByLabelText('Promotion date and time'), { target: { value: '2026-10-22T12:00' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Record promotion' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Record promotion' }));
    expect((await screen.findByRole('alert')).textContent).toBe('This member doesn\'t hold a credential required for promotion: Mat insurance.');
    expect(vi.mocked(client.call).mock.calls[0]![1]).not.toHaveProperty('overrideReason');
    fireEvent.change(screen.getByLabelText('Reason to go ahead anyway'), { target: { value: 'Card renewed at the desk' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record promotion' }));
    await waitFor(() => expect(client.call).toHaveBeenLastCalledWith('promote', expect.objectContaining({ memberId, overrideReason: 'Card renewed at the desk' })));
    expect(await screen.findByText('Saved.')).toBeDefined();
    expect(screen.queryByLabelText('Reason to go ahead anyway')).toBeNull();
  });
  it('drops the refusal once the promotion date changes, and sends no reason for the new date', async () => {
    const client = makeClient();
    vi.mocked(client.call).mockRejectedValueOnce(new CredentialRequirementError({ typeNames: ['Mat insurance'], unnamed: false }));
    start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={client}/>);
    await screen.findByText('No promotions recorded yet.');
    fireEvent.change(screen.getByLabelText('Promotion date and time'), { target: { value: '2026-10-22T12:00' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Record promotion' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Record promotion' }));
    fireEvent.change(await screen.findByLabelText('Reason to go ahead anyway'), { target: { value: 'Card renewed at the desk' } });
    fireEvent.change(screen.getByLabelText('Promotion date and time'), { target: { value: '2026-09-22T12:00' } });
    expect(screen.queryByLabelText('Reason to go ahead anyway')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Record promotion' }));
    await waitFor(() => expect(client.call).toHaveBeenCalledTimes(2));
    expect(vi.mocked(client.call).mock.calls[1]![1]).not.toHaveProperty('overrideReason');
  });
  it('words a refused bulk promotion about several members, naming none', async () => {
    const client = makeClient();
    vi.mocked(client.call).mockRejectedValueOnce(new CredentialRequirementError({ typeNames: ['Mat insurance'], unnamed: true }));
    start(<RanksWorkspace gymId={gymId} configure promote client={client}/>);
    fireEvent.click(await screen.findByLabelText('Ada Student — Ready (Sub-rank 0)'));
    fireEvent.change(screen.getByLabelText('Promotion date and time'), { target: { value: '2026-10-22T12:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Promote selected (1)' }));
    expect(await screen.findByText('Some of these members don\'t hold a credential required for promotion: Mat insurance. '
      + 'Some of these members don\'t meet the gym\'s promotion requirements.')).toBeDefined();
  });
});

describe('a member who holds a rank from another program on the system', () => {
  const white: Rank = { ...rank, id: id(20), name: 'White', position: 0 };
  const blue: Rank = { ...rank, id: id(21), name: 'Blue', position: 1, subRanks: [{ id: 'one', name: 'Stripe 1' }, { id: 'two', name: 'Stripe 2' }] };
  const other: Program = { ...program, id: id(22), name: 'Fundamentals' };
  const held: Promotion = { id: id(23), gymId, memberId, programId: other.id, rankId: blue.id, rankSystemId: system.id,
    subRank: 0, promotedAt: createdAt, promotedBy: null, notes: null, certificateNumber: null, revision: 1, createdAt };
  const warning = 'The member already holds this rank or a higher one. Record it only to correct or add to their history.';
  const select = (label: string) => screen.getByLabelText(label) as HTMLSelectElement;
  const button = () => screen.getByRole('button', { name: 'Record promotion' }) as HTMLButtonElement;
  async function open() {
    const client = makeClient();
    client.programs.mockResolvedValue([program, other]); client.ranks.mockResolvedValue([white, blue]);
    client.history.mockResolvedValue([held]);
    // Nothing is offered below the held rank; blue offers the stripe after the latest one.
    let stripe = 1;
    client.eligibility.mockImplementation(async (...args: unknown[]) => args[1] === blue.id ? [{ ...eligibility[0]!, subRank: stripe }] : []);
    client.call = vi.fn(async () => {
      client.history.mockResolvedValue([{ ...held, id: id(24), programId: program.id, subRank: stripe }, held]);
      stripe += 1;
      return { data: {} };
    }) as unknown as RanksClient['call'];
    const { cache } = start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={client}/>);
    await screen.findByLabelText('Target rank');
    return { client, cache };
  }
  it('drops a chosen sub-rank when its rank is gone on the next read', async () => {
    const { client, cache } = await open();
    fireEvent.change(select('Sub-rank'), { target: { value: '1' } });
    const plain: Rank = { ...white, id: id(25), name: 'Yellow', subRanks: [] };
    client.ranks.mockResolvedValue([plain, blue]);
    await cache.invalidateQueries();
    await waitFor(() => expect(select('Target rank').value).toBe(plain.id));
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('Promotion date and time'), { target: { value: '2026-10-22T12:00' } });
    fireEvent.click(button());
    await screen.findByText('Saved.');
    expect(client.call).toHaveBeenCalledWith('promote', expect.objectContaining({ rankId: plain.id, subRank: 0 }));
  });
  it('says a rank below the held one is already passed, and still lets staff record it', async () => {
    await open();
    expect(select('Target rank').value).toBe(white.id);
    expect(screen.getByText(warning)).toBeDefined();
    await waitFor(() => expect(button().disabled).toBe(false));
  });
  it('starts at the offered sub-rank, records it and moves on to the next one', async () => {
    const { client } = await open();
    fireEvent.change(select('Target rank'), { target: { value: blue.id } });
    await waitFor(() => expect(select('Sub-rank').value).toBe('1'));
    expect(screen.queryByText(warning)).toBeNull();
    // The base rank is the one held.
    fireEvent.change(select('Sub-rank'), { target: { value: '0' } });
    expect(screen.getByText(warning)).toBeDefined();
    fireEvent.change(select('Sub-rank'), { target: { value: '1' } });
    const date = screen.getByLabelText('Promotion date and time') as HTMLInputElement;
    fireEvent.change(date, { target: { value: '2026-10-22T12:00' } });
    fireEvent.click(button());
    await screen.findByText('Saved.');
    expect(client.call).toHaveBeenCalledWith('promote', expect.objectContaining({ rankId: blue.id, subRank: 1 }));
    await waitFor(() => expect(select('Sub-rank').value).toBe('2'));
    expect(date.value).toBe('');
  });
  async function openAfterFailedRead() {
    const opened = await open();
    const answer = opened.client.eligibility.getMockImplementation()!;
    opened.client.eligibility.mockRejectedValue(new Error('Lost'));
    fireEvent.change(select('Target rank'), { target: { value: blue.id } });
    await screen.findByRole('alert');
    return { ...opened, works: () => { opened.client.eligibility.mockImplementation(answer); } };
  }
  it('records nothing after a failed eligibility read until staff retry', async () => {
    const { client, works } = await openAfterFailedRead();
    expect(select('Sub-rank').value).toBe('');
    expect(select('Sub-rank').selectedOptions[0]!.textContent).toBe('Choose a sub-rank');
    expect(button().disabled).toBe(true);
    fireEvent.submit(button().closest('form')!);
    expect(client.call).not.toHaveBeenCalled();
    works();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(select('Sub-rank').value).toBe('1'));
    expect(button().disabled).toBe(false);
  });
  it.each([0, 2])('records after a failed eligibility read once staff choose sub-rank %s', async chosen => {
    const { client } = await openAfterFailedRead();
    fireEvent.change(select('Sub-rank'), { target: { value: String(chosen) } });
    expect(button().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('Promotion date and time'), { target: { value: '2026-10-22T12:00' } });
    fireEvent.click(button());
    await waitFor(() => expect(client.call).toHaveBeenCalledWith('promote', expect.objectContaining({ rankId: blue.id, subRank: chosen })));
  });
  it('still records a rank without sub-ranks after a failed eligibility read', async () => {
    const client = makeClient(); client.ranks.mockResolvedValue([{ ...white, subRanks: [] }]); client.eligibility.mockRejectedValue(new Error('Lost'));
    start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={client}/>);
    await screen.findByRole('alert');
    expect(select('Sub-rank').value).toBe('0');
    expect(button().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('Promotion date and time'), { target: { value: '2026-10-22T12:00' } });
    fireEvent.click(button());
    await waitFor(() => expect(client.call).toHaveBeenCalledWith('promote', expect.objectContaining({ rankId: white.id, subRank: 0 })));
  });
});

it('leaves a rank system without ranks out of the promotion forms', async () => {
  const empty: RankSystem = { ...system, id: id(30), name: 'Youth' };
  const youth: Program = { ...program, id: id(31), name: 'Youth class', rankSystemId: empty.id };
  const client = makeClient();
  client.systems.mockResolvedValue([empty, system]); client.programs.mockResolvedValue([youth, program]);
  client.ranks.mockImplementation(async (...args: unknown[]) => args[0] === system.id ? [rank] : []);
  const tab = start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={client}/>);
  await screen.findByLabelText('Target rank');
  expect(screen.queryByRole('option', { name: 'Youth class' })).toBeNull();
  expect(screen.getByRole('option', { name: 'Adults' })).toBeDefined();
  tab.unmount();
  start(<RanksWorkspace gymId={gymId} configure={false} promote client={client}/>);
  await screen.findByText('No ranks in this rank system');
  expect(screen.queryByRole('heading', { name: 'Ready for promotion' })).toBeNull();
  fireEvent.change(screen.getByLabelText('Rank system'), { target: { value: system.id } });
  expect(await screen.findByRole('heading', { name: 'Ready for promotion' })).toBeDefined();
});

describe('a gym without ranks', () => {
  const unranked: Program = { ...program, name: 'Conditioning', rankSystemId: null };
  function ranklessClient() {
    const client = makeClient();
    client.systems.mockResolvedValue([]); client.programs.mockResolvedValue([unranked]);
    return client;
  }
  it('says ranks are optional and offers no promotion list, keeping its programs and their setup', async () => {
    const client = ranklessClient(); start(<RanksWorkspace gymId={gymId} configure promote client={client}/>);
    await screen.findByText('No rank systems');
    expect(screen.getByText('Ranks are optional. To track promotions, create a rank system or apply a content pack that has one under Configure ranks.')).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'Ready for promotion' })).toBeNull();
    expect(screen.queryByLabelText('Target rank')).toBeNull();
    expect((screen.getByLabelText('Program name') as HTMLInputElement).value).toBe('Conditioning');
    expect(screen.getByLabelText('New rank system')).toBeDefined();
    // Nothing names a member without a promotion list, so the member list isn't read either.
    expect(client.eligibility).not.toHaveBeenCalled(); expect(client.members).not.toHaveBeenCalled();
  });
  it('keeps the program rows in their own element, so the last row is the last form there and one divider sits above New program', async () => {
    start(<RanksWorkspace gymId={gymId} configure promote client={ranklessClient()}/>);
    const rows = (await screen.findByLabelText('Program name')).closest('form')!;
    const newProgram = screen.getByLabelText('New program').closest('form')!;
    // The new-program form is no sibling of a program row, so no last-of-type rule on the rows can be defeated by it.
    expect(rows.parentElement).not.toBe(newProgram.parentElement);
    expect(rows.parentElement!.lastElementChild).toBe(rows);
    expect(rows.className).toContain('last-of-type:border-b-0');
    expect(newProgram.className).toContain('border-t');
  });
  it('tells staff who cannot set ranks up who can', async () => {
    start(<RanksWorkspace gymId={gymId} configure={false} promote client={ranklessClient()}/>);
    await screen.findByText('Ranks are optional. To track promotions, an owner or admin can set up a rank system.');
    expect(screen.queryByRole('heading', { name: 'Ready for promotion' })).toBeNull();
    expect(screen.getByText('Conditioning')).toBeDefined();
  });
  it.each([true, false])('shows one note on a member profile in place of an empty history and form (may promote: %s)', async promote => {
    const client = ranklessClient(); start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote={promote} client={client}/>);
    await screen.findByText('No programs with ranks');
    expect(screen.getByText('Ranks are optional. Promotions can be recorded in a program once it is active and uses a rank system that has ranks.')).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'Promotion history' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Record promotion' })).toBeNull();
    expect(client.eligibility).not.toHaveBeenCalled();
  });
  it('keeps the history of a member promoted before no program used ranks any more', async () => {
    const client = makeClient(); client.programs.mockResolvedValue([{ ...program, rankSystemId: null }]);
    client.history.mockResolvedValue([{ id: id(10), gymId, memberId, programId: program.id, rankId: rank.id,
      rankSystemId: system.id, subRank: 0, promotedAt: createdAt, promotedBy: null, notes: null, certificateNumber: null, revision: 1, createdAt }]);
    start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={client}/>);
    await screen.findByText('Adults — Foundation');
    expect(screen.getByText('No programs with ranks')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Record promotion' })).toBeNull();
  });
});

describe('a background read that fails while the ranks are held', () => {
  async function failRead(cache: QueryClient, queryKey: readonly unknown[]) {
    await act(() => cache.fetchQuery({ queryKey, queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
    // The query cache tells the screen about the failure on the next timer turn.
    await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
    expect(cache.getQueryState(queryKey)?.status).toBe('error');
    expect(cache.getQueryData(queryKey)).toBeDefined();
  }
  it('keeps the rank management screen', async () => {
    const { cache } = start(<RanksWorkspace gymId={gymId} configure={false} promote={false} client={makeClient()}/>);
    const picker = await screen.findByLabelText('Rank system');
    await failRead(cache, ['ranks', gymId, 'systems']);
    expect(screen.getByLabelText('Rank system')).toBe(picker);
    expect(screen.queryByText("Ranks couldn't be loaded. Check your connection and try again.")).toBeNull();
  });
  it('keeps the member profile and its typed notes', async () => {
    const { cache } = start(<MemberRanksPanel timezone="UTC" gymId={gymId} memberId={memberId} promote client={makeClient()}/>);
    const heading = await screen.findByRole('heading', { name: 'Promotion history' });
    fireEvent.change(await screen.findByLabelText('Notes'), { target: { value: 'Coach reviewed' } });
    await failRead(cache, ['ranks', gymId, 'history', memberId]);
    expect(screen.getByRole('heading', { name: 'Promotion history' })).toBe(heading);
    expect((screen.getByLabelText('Notes') as HTMLTextAreaElement).value).toBe('Coach reviewed');
    expect(screen.queryByText("Ranks couldn't be loaded. Check your connection and try again.")).toBeNull();
  });
});
