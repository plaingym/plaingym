// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PrivatePack, ShellBootstrap } from '@plaingym/shared/contracts';
import type { StaffRole } from '@plaingym/shared';
import { ShellServicesContext } from '../../../app/context.js';
import { createShellServices } from '../../../app/services.js';
import { ApiError } from '../../../lib/api.js';
import { createRegistries } from '../../../lib/registries.js';
import { createPrivatePacksClient, privatePacksClient, type PrivatePacksClient } from './api.js';
import { PrivatePackEditor } from './editor.js';
import { PrivateCreditsPanel, PrivateCreditsTab } from './member-tab.js';
import { PrivatePacksSettings } from './section.js';

vi.mock('../../billing/invoices/detail.js', () => ({ InvoiceDetails: ({ invoiceId }: { invoiceId: string }) => <p>Opened invoice {invoiceId}</p> }));
const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const createdAt = '2027-03-01T17:00:00Z';
const pack: PrivatePack = { id: id(2), lessonTypeId: id(20), lessonTypeName: 'One-to-one', name: 'Five privates', lessons: 5, amountCents: 35000,
  currency: 'USD', expiryDays: 90, taxRateIds: [], active: true, revision: 3 };
const credits = { data: { memberId: id(3), balances: [{ lessonTypeId: id(20), lessonTypeName: 'One-to-one', balance: 3 }],
  lots: [{ id: id(5), lessonTypeId: id(20), remaining: 3, expiresAt: '2027-05-30T04:00:00Z', createdAt, saleId: id(6), invoiceId: id(9), invoiceNumber: 42 }],
  entries: [{ id: id(7), memberId: id(3), lessonTypeId: id(20), kind: 'use' as const, credits: -1, lotId: id(5), saleId: null, bookingId: id(8),
    expiresAt: null, reason: null, createdBy: null, createdAt, invoiceId: id(9), invoiceNumber: 42 },
  { id: id(15), memberId: id(3), lessonTypeId: id(20), kind: 'remove' as const, credits: -2, lotId: id(5), saleId: null, bookingId: null,
    expiresAt: null, reason: 'Entered twice', createdBy: id(4), createdAt, invoiceId: null, invoiceNumber: null },
  { id: id(12), memberId: id(3), lessonTypeId: id(20), kind: 'reinstate' as const, credits: 4, lotId: id(5), saleId: id(6), bookingId: null,
    expiresAt: null, reason: null, createdBy: null, createdAt, invoiceId: null, invoiceNumber: null },
  { id: id(13), memberId: id(3), lessonTypeId: id(20), kind: 'grant' as const, credits: 1, lotId: null, saleId: null, bookingId: id(14),
    expiresAt: null, reason: null, createdBy: null, createdAt, invoiceId: null, invoiceNumber: null }] },
  pagination: { limit: 25, offset: 0, total: 4 } };
function client() {
  return { ...privatePacksClient, packs: vi.fn(async () => [pack]), taxes: vi.fn(async () => []), credits: vi.fn(async () => credits),
    lessonTypes: vi.fn(async () => [{ id: id(20), name: 'One-to-one', active: true }, { id: id(21), name: 'Old type', active: false }]),
    call: vi.fn(async () => ({ data: { id: id(9) } })) } as unknown as PrivatePacksClient;
}
function start(view: React.ReactNode, role: StaffRole = 'owner', enabledModules: string[] = ['privates']) {
  const bootstrap: ShellBootstrap = { gym: { id: id(1), name: 'Gym', timezone: 'America/New_York', currency: 'USD', enabledModules },
    session: { userId: id(4), displayName: 'Staff', roles: [role], member: false }, login: { password: true, magicLink: false } };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={cache}><ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>{view}</ShellServicesContext.Provider></QueryClientProvider>);
}
const field = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = () => fireEvent.submit(screen.getByRole('button', { name: 'Save' }).closest('form')!);
const panel = (api: PrivatePacksClient, options: { enabled?: boolean; record?: boolean } = {}) => start(<PrivateCreditsPanel gymId={id(1)} memberId={id(3)}
  timezone="America/New_York" enabled={options.enabled ?? true} access={{ record: options.record ?? true, refund: false, links: false }} client={api}/>);
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('registers the pack catalog only while private lessons are on, and the credits tab always', () => {
  const registries = createRegistries();
  expect(registries.settingsSections.forModules(new Set()).some(row => row.id === 'settingsSections.privates.packs')).toBe(false);
  expect(registries.settingsSections.forModules(new Set(['privates'])).find(row => row.id === 'settingsSections.privates.packs'))
    .toMatchObject({ permission: { kind: 'staff', capability: 'privates.manage' } });
  expect(registries.memberTabs.forModules(new Set()).find(row => row.id === 'memberTabs.privates.packs'))
    .toMatchObject({ permission: { kind: 'staff', capability: 'billing.read' } });
});

it('reads the lesson types from the catalog\'s list route, every page of it', async () => {
  const type = (n: number) => ({ id: id(n), name: 'Type ' + n, description: null, durationMinutes: 60, active: n % 2 === 0, taxRateIds: [],
    instructors: [], currency: 'USD', revision: 1 });
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input), 'http://localhost');
    const offset = Number(url.searchParams.get('offset'));
    return Response.json({ data: offset === 0 ? Array.from({ length: 100 }, (_, n) => type(100 + n)) : [type(300)],
      pagination: { limit: 100, offset, total: 101 } });
  });
  const types = await createPrivatePacksClient(fetcher as typeof fetch).lessonTypes();
  expect(types).toHaveLength(101);
  expect(types[100]).toMatchObject({ id: id(300), name: 'Type 300', active: true });
  expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual(['/api/privates/lesson-types?offset=0&limit=100', '/api/privates/lesson-types?offset=100&limit=100']);
});

it('lists packs with their lesson type, and archived ones only when asked', async () => {
  const api = client(); vi.mocked(api.packs).mockResolvedValue([pack, { ...pack, id: id(11), name: 'Old pack', active: false }]);
  start(<PrivatePacksSettings client={api}/>);
  expect(await screen.findByRole('heading', { name: 'Five privates' })).toBeDefined();
  expect(screen.getByText(/One-to-one/)).toBeDefined();
  expect(screen.getByText(/Lessons: 5/)).toBeDefined();
  expect(screen.queryByText('Old pack')).toBeNull();
  fireEvent.click(screen.getByLabelText('Show archived packs'));
  expect(screen.getByText('Old pack')).toBeDefined();
});

it('creates a pack for an active lesson type with exact minor units, lessons and no expiry', async () => {
  const api = client();
  start(<PrivatePacksSettings client={api}/>);
  fireEvent.click(await screen.findByRole('button', { name: 'Create private lesson pack' }));
  const type = await screen.findByRole('combobox', { name: 'Lesson type' });
  expect([...type.querySelectorAll('option')].map(option => option.textContent)).toEqual(['One-to-one']);
  field('Name', 'Ten privates'); field(/Price/, '600.50'); field('Lessons', '10'); submit();
  await waitFor(() => expect(api.call).toHaveBeenCalledWith('createPrivatePack', { lessonTypeId: id(20), name: 'Ten privates', currency: 'USD',
    amountCents: 60050, lessons: 10, expiryDays: null, taxRateIds: [], active: true }));
});

it.each(['0', '51', '1.5'])('refuses %s lessons before calling the API', async value => {
  const api = client();
  start(<PrivatePackEditor currency="USD" taxes={[]} lessonTypes={[{ id: id(20), name: 'One-to-one', active: true }]} client={api} close={vi.fn()} saved={vi.fn()}/>);
  field('Name', 'Pack'); field('Lessons', value); submit();
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('1 to 50 lessons'));
  expect(api.call).not.toHaveBeenCalled();
});

it('keeps an archived pack\'s own lesson type when the lesson type list can\'t be read, and holds a stale revision', async () => {
  const api = client(); vi.mocked(api.call).mockRejectedValue(new ApiError(409, 'conflict', ['revision_conflict']));
  start(<PrivatePackEditor record={pack} currency="USD" taxes={[]} lessonTypes={null} client={api} close={vi.fn()} saved={vi.fn()}/>);
  expect(screen.getByText(/Private lessons must be on/)).toBeDefined();
  expect((screen.getByRole('combobox', { name: 'Lesson type' }) as HTMLSelectElement).value).toBe(pack.lessonTypeId);
  fireEvent.click(screen.getByLabelText('Active')); submit();
  await waitFor(() => expect(api.call).toHaveBeenCalledWith('updatePrivatePack', expect.objectContaining({ active: false, revision: 3,
    lessonTypeId: pack.lessonTypeId }), { packId: pack.id }));
  expect(await screen.findByText(/changed elsewhere/)).toBeDefined();
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
});

it('words an archived lesson type refusal', async () => {
  const api = client(); vi.mocked(api.call).mockRejectedValue(new ApiError(409, 'conflict', ['lesson_type_inactive']));
  start(<PrivatePackEditor record={pack} currency="USD" taxes={[]} lessonTypes={[{ id: id(20), name: 'One-to-one', active: true }]} client={api} close={vi.fn()} saved={vi.fn()}/>);
  submit();
  expect(await screen.findByText(/The lesson type is archived/)).toBeDefined();
});

it('shows a member\'s credits per lesson type, their lots and history, and sells an active pack', async () => {
  const api = client(); vi.mocked(api.packs).mockResolvedValue([pack, { ...pack, id: id(11), name: 'Archived pack', active: false }]);
  panel(api);
  expect(await screen.findByText('One-to-one: 3 left')).toBeDefined();
  expect(screen.getByText('One-to-one · 3 left')).toBeDefined();
  expect(screen.getByText(/Lesson booked · One-to-one · -1/)).toBeDefined();
  expect(screen.getByText(/Refund reversal put back · One-to-one · 4/)).toBeDefined();
  // A credit the gym's cancellation granted belongs to no sale, so it isn't a pack purchase and has no invoice.
  expect(screen.getByText(/New credit for a lesson the gym cancelled · One-to-one · 1/)).toBeDefined();
  expect(screen.queryByText(/Pack purchase/)).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Invoice #42' })).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Sell a pack' }));
  const dialog = await screen.findByRole('dialog', { name: 'Sell a pack' });
  const choice = within(dialog).getByRole('combobox', { name: 'Private lesson pack' });
  expect([...choice.querySelectorAll('option')].map(option => option.textContent)).toEqual(['Five privates · $350.00 · 5 × One-to-one']);
  fireEvent.submit(within(dialog).getByRole('button', { name: 'Sell a pack' }).closest('form')!);
  await waitFor(() => expect(api.call).toHaveBeenCalledWith('sellPrivatePack', { memberId: id(3), dueOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) },
    { packId: pack.id }));
  expect(await screen.findByText('Opened invoice ' + id(9))).toBeDefined();
});

it('lists credits but offers no sale while private lessons are off or without payment access', async () => {
  const api = client();
  panel(api, { enabled: false });
  expect(await screen.findByText('One-to-one: 3 left')).toBeDefined();
  expect(screen.getByText(/Private lessons are off/)).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Sell a pack' })).toBeNull();
  cleanup();
  panel(api, { record: false });
  await screen.findByText('One-to-one: 3 left');
  expect(screen.queryByRole('button', { name: 'Sell a pack' })).toBeNull();
});

const removal = (name: string | RegExp = 'Remove credits: One-to-one · Invoice #42') => screen.findByRole('button', { name });
const send = () => fireEvent.submit(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove credits' }).closest('form')!);

it('removes some of a lot\'s credits with a reason, also while private lessons are off, then shows the result', async () => {
  const api = client();
  panel(api, { enabled: false });
  fireEvent.click(await removal());
  const dialog = screen.getByRole('dialog', { name: 'Remove credits' });
  expect(within(dialog).getByText('One-to-one · 3 left')).toBeDefined();
  expect(within(dialog).getByText('Invoice #42')).toBeDefined();
  expect(within(dialog).getByText(/can't be put back.*refunds no money and sends the member nothing/)).toBeDefined();
  // Out of range, or without a reason, nothing is sent.
  for (const [count, reason] of [['0', 'Entered twice'], ['4', 'Entered twice'], ['1.5', 'Entered twice'], ['2', '  ']] as const) {
    field('Credits to remove', count); field('Reason', reason); send();
    expect((await within(dialog).findByRole('alert')).textContent).toContain('from 1 to 3');
  }
  expect(api.call).not.toHaveBeenCalled();
  field('Credits to remove', '2'); field('Reason', ' Entered twice '); send();
  const status = await screen.findByText('Credits removed.');
  expect(api.call).toHaveBeenCalledExactlyOnceWith('removePrivateCredits', { requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), lotId: id(5), credits: 2,
    reason: 'Entered twice' }, { memberId: id(3) });
  expect(screen.queryByRole('dialog')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(status));
  await waitFor(() => expect(api.credits).toHaveBeenCalledTimes(2));
  expect(screen.getByText(/Removed by staff · One-to-one · -2/)).toBeDefined();
  expect(screen.getByText('Entered twice')).toBeDefined();
});

it('keeps one request ID while the dialog is open, also for changed values, and words what the server refused', async () => {
  const api = client();
  vi.mocked(api.call).mockRejectedValueOnce(new Error('lost')).mockRejectedValueOnce(new ApiError(409, 'conflict', ['request_id_reused']))
    .mockRejectedValueOnce(new ApiError(409, 'conflict', ['insufficient_credits'])).mockRejectedValueOnce(new ApiError(409, 'conflict', ['credits_expired']));
  panel(api);
  fireEvent.click(await removal());
  field('Reason', 'Entered twice'); send();
  expect(await screen.findByText('The request failed. Try again.')).toBeDefined();
  // The lost try may have removed them: the changed one keeps its ID, so the server refuses it rather than removing twice.
  field('Reason', 'Entered twice by mistake'); send();
  expect(await screen.findByText(/An earlier try already removed credits/)).toBeDefined();
  field('Credits to remove', '3'); send();
  expect(await screen.findByText(/Fewer credits are left there now/)).toBeDefined();
  field('Credits to remove', '1'); send();
  expect(await screen.findByText(/These credits have expired/)).toBeDefined();
  const ids = () => vi.mocked(api.call).mock.calls.map(([, input]) => (input as { requestId: string }).requestId);
  expect(ids()).toHaveLength(4);
  expect(new Set(ids()).size).toBe(1);
  // Opened again, the dialog is a new removal.
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(await removal());
  field('Reason', 'Entered twice'); send();
  await screen.findByText('Credits removed.');
  expect(ids()[4]).not.toBe(ids()[0]);
});

it('names a cancelled lesson\'s credit apart from a pack\'s, and offers no removal without payment access', async () => {
  const api = client(), [lot] = credits.data.lots;
  vi.mocked(api.credits).mockResolvedValue({ ...credits, data: { ...credits.data,
    lots: [lot!, { ...lot!, id: id(13), remaining: 1, saleId: null, invoiceId: null, invoiceNumber: null } as never] } });
  panel(api);
  fireEvent.click(await removal('Remove credits: One-to-one · New credit for a lesson the gym cancelled'));
  expect(within(screen.getByRole('dialog')).getByText('New credit for a lesson the gym cancelled')).toBeDefined();
  cleanup();
  panel(api, { record: false });
  await screen.findByText('One-to-one: 3 left');
  expect(screen.queryByRole('button', { name: /^Remove credits/ })).toBeNull();
});

it('denies the tab to a coach', async () => {
  start(<PrivateCreditsTab memberId={id(3)}/>, 'coach');
  expect(await screen.findByText('You do not have access to private lesson credits')).toBeDefined();
});
