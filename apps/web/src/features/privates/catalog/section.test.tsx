// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PrivateInstructor, PrivateLessonType, ShellBootstrap, StaffProfile, TaxRate } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../../app/context.js';
import { createShellServices } from '../../../app/services.js';
import { ApiError } from '../../../lib/api.js';
import { createRegistries } from '../../../lib/registries.js';
import { privatesCatalogClient, type PrivatesCatalogClient } from './api.js';
import { PrivatesCatalogSection, PrivatesCatalogSettings } from './section.js';

const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const profile = (n: number, displayName: string): StaffProfile => ({ id: id(n), userId: null, memberId: null, displayName, bio: null,
  photoUrl: null, rank: null, isPublic: false, revision: 1 } as unknown as StaffProfile);
const ana: PrivateInstructor = { id: id(11), staffProfileId: id(1), displayName: 'Ana', active: true, revision: 2 };
const sam: PrivateInstructor = { id: id(12), staffProfileId: id(2), displayName: 'Sam', active: true, revision: 1 };
const type: PrivateLessonType = { id: id(20), name: 'One-to-one', description: 'An hour on the mat', durationMinutes: 60, active: true,
  taxRateIds: [], currency: 'CAD', revision: 3, instructors: [{ instructorId: ana.id, displayName: 'Ana', amountCents: 8000 },
    { instructorId: sam.id, displayName: 'Sam', amountCents: 9050 }] };
const archived: PrivateLessonType = { ...type, id: id(21), name: 'Old type', active: false, instructors: [] };
const tax = { id: id(30), name: 'GST', rateMillionths: 50_000, inclusive: false, active: true, createdAt: '2026-11-01T00:00:00Z', revision: 1 } as TaxRate;
function client(overrides: Partial<Record<'types' | 'instructors' | 'profiles', unknown[]>> = {}) {
  return { ...privatesCatalogClient,
    types: vi.fn(async () => overrides.types ?? [type, archived]),
    instructors: vi.fn(async () => overrides.instructors ?? [ana, sam]),
    profiles: vi.fn(async () => overrides.profiles ?? [profile(1, 'Ana'), profile(2, 'Sam'), profile(3, 'Jordan')]),
    taxes: vi.fn(async () => [tax]),
    call: vi.fn(async () => ({ data: {} })),
  } as unknown as PrivatesCatalogClient;
}
function start(api: PrivatesCatalogClient) {
  const bootstrap: ShellBootstrap = { gym: { id: id(9), name: 'Gym', timezone: 'America/Vancouver', currency: 'CAD', enabledModules: ['privates'] },
    session: { userId: id(8), displayName: 'Owner', roles: ['owner'], member: false }, login: { password: true, magicLink: false } };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={cache}><ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
    <PrivatesCatalogSettings client={api}/></ShellServicesContext.Provider></QueryClientProvider>);
}
const submit = () => fireEvent.submit(screen.getByRole('button', { name: 'Save' }).closest('form')!);
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('is a settings section for owners and admins, listed only while private lessons are on', () => {
  const sections = createRegistries().settingsSections;
  const section = sections.all().find(entry => entry.id === 'settingsSections.privates.catalog');
  expect(section).toMatchObject({ enabled: true, moduleId: 'privates', labelKey: 'privates/catalog:title',
    permission: { kind: 'staff', capability: 'privates.manage' }, component: PrivatesCatalogSection });
  expect(sections.forModules(new Set()).some(entry => entry.id === section!.id)).toBe(false);
  expect(sections.forModules(new Set(['privates'])).some(entry => entry.id === section!.id)).toBe(true);
});

it('lists active types with each instructor\'s price, and archived ones on request', async () => {
  start(client());
  const card = (await screen.findByRole('heading', { name: 'One-to-one' })).closest('li')!;
  expect(within(card).getByText(/60 minutes/)).toBeDefined();
  expect(within(card).getByText('Instructors: 2')).toBeDefined();
  expect(within(card).getByText(/\$80\.00$/)).toBeDefined();
  expect(within(card).getByText(/\$90\.50$/)).toBeDefined();
  expect(screen.queryByRole('heading', { name: 'Old type' })).toBeNull();
  fireEvent.click(screen.getByLabelText('Show archived'));
  expect(screen.getByRole('heading', { name: 'Old type' })).toBeDefined();
});

it('creates a type with two instructors and their prices in the gym\'s currency', async () => {
  const api = client(); start(api);
  fireEvent.click(await screen.findByRole('button', { name: 'New lesson type' }));
  const dialog = screen.getByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Half hour' } });
  fireEvent.change(within(dialog).getByLabelText('Length in minutes'), { target: { value: '30' } });
  fireEvent.click(within(dialog).getByLabelText('Ana teaches this type'));
  fireEvent.click(within(dialog).getByLabelText('Sam teaches this type'));
  fireEvent.change(within(dialog).getByLabelText('Price for Ana (CAD)'), { target: { value: '45' } });
  fireEvent.change(within(dialog).getByLabelText('Price for Sam (CAD)'), { target: { value: '50.25' } });
  fireEvent.click(within(dialog).getByLabelText('GST'));
  submit();
  await waitFor(() => expect(api.call).toHaveBeenCalledWith('createLessonType', { name: 'Half hour', description: null, durationMinutes: 30,
    taxRateIds: [tax.id], active: true, instructors: [{ instructorId: ana.id, amountCents: 4500 }, { instructorId: sam.id, amountCents: 5025 }] }));
});

it('refuses a length off the 15-minute step before sending anything', async () => {
  const api = client(); start(api);
  fireEvent.click(await screen.findByRole('button', { name: 'New lesson type' }));
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Odd' } });
  fireEvent.change(screen.getByLabelText('Length in minutes'), { target: { value: '50' } });
  submit();
  expect(await screen.findByText('Check the name, length and prices.')).toBeDefined();
  expect(api.call).not.toHaveBeenCalled();
});

it('edits a type: removing an instructor sends the list without them, and a stale save asks to reload', async () => {
  const api = client(); start(api);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit One-to-one' }));
  expect((screen.getByLabelText('Price for Sam (CAD)') as HTMLInputElement).value).toBe('90.50');
  fireEvent.click(screen.getByLabelText('Sam teaches this type'));
  expect(screen.queryByLabelText('Price for Sam (CAD)')).toBeNull();
  vi.mocked(api.call).mockRejectedValueOnce(new ApiError(409, 'conflict', ['revision_conflict']));
  submit();
  await waitFor(() => expect(api.call).toHaveBeenCalledWith('updateLessonType', expect.objectContaining({ revision: 3,
    instructors: [{ instructorId: ana.id, amountCents: 8000 }] }), { lessonTypeId: type.id }));
  expect(await screen.findByText(/Someone else changed this since you opened it/)).toBeDefined();
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  expect(api.types).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Close and reload' }));
  // The edit was never saved, so the dialog asks before dropping it.
  fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
  await waitFor(() => expect(api.types).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('shows an inactive tax rate refusal', async () => {
  const api = client(); start(api);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit One-to-one' }));
  vi.mocked(api.call).mockRejectedValueOnce(new ApiError(409, 'conflict', ['tax_rate_inactive']));
  submit();
  expect(await screen.findByText('Tax rate is inactive')).toBeDefined();
});

it('an instructor who stopped teaching is offered only on types they already teach', async () => {
  const api = client({ instructors: [ana, { ...sam, active: false }] }); start(api);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit One-to-one' }));
  expect(screen.getByLabelText(/Sam teaches this type · doesn't teach privates/)).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(await screen.findByRole('button', { name: 'New lesson type' }));
  expect(screen.queryByLabelText(/Sam teaches this type/)).toBeNull();
});

it('marks staff as teaching privates: the first mark sends no revision, later ones the instructor\'s', async () => {
  const api = client(); start(api);
  const marks = await screen.findByRole('region', { name: 'Who teaches privates' });
  const jordan = within(marks).getByLabelText('Jordan teaches privates') as HTMLInputElement;
  expect(jordan.checked).toBe(false);
  expect((within(marks).getByLabelText('Ana teaches privates') as HTMLInputElement).checked).toBe(true);
  fireEvent.click(jordan);
  await waitFor(() => expect(api.call).toHaveBeenCalledWith('setInstructor', { active: true }, { staffProfileId: id(3) }));
  await screen.findByText('Saved.');
  fireEvent.click(within(marks).getByLabelText('Ana teaches privates'));
  await waitFor(() => expect(api.call).toHaveBeenCalledWith('setInstructor', { active: false, revision: 2 }, { staffProfileId: id(1) }));
  vi.mocked(api.call).mockRejectedValueOnce(new ApiError(409, 'conflict', ['revision_conflict']));
  fireEvent.click(within(marks).getByLabelText('Sam teaches privates'));
  expect(await screen.findByText('Someone else changed this. The list has been reloaded.')).toBeDefined();
  expect(vi.mocked(api.instructors).mock.calls.length).toBeGreaterThan(1);
});
