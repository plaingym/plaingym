// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { ShellBootstrap } from '../../app/services.js';
import { useBootstrap } from '../../app/context.js';
import { createWebRegistries } from '@plaingym/shared';
import type { ExtensionView } from '../../lib/registries.js';
import { MemberProfile, MemberTabs } from './profile.js';
import { MemberForm } from './member-form.js';
import { MembersPage } from './page.js';
import { HouseholdDetails, HouseholdForm } from './households.js';
import { memberRequest } from './api.js';
import { ApiError } from '../../lib/api.js';
import { instantLabel } from '../../lib/instant.js';
import { loadLanguage } from '../../lib/i18n.js';
import { memberDeleteBlockedReason } from '@plaingym/shared/contracts';
import type { Member } from '@plaingym/shared/contracts';
import type { StaffRole } from '@plaingym/shared';

vi.mock('../../app/context.js', () => ({ useBootstrap: vi.fn() }));
vi.mock('./api.js', () => ({ memberRequest: vi.fn(), resizeMemberPhoto: vi.fn() }));
const { navigate } = vi.hoisted(() => ({ navigate: vi.fn(async () => undefined) }));
vi.mock('@tanstack/react-router', () => ({ Link: ({ children }: { children: ReactNode }) => <a>{children}</a>, useNavigate: () => navigate }));
const homeId = '019ab4f0-0000-7000-8000-000000000001', memberId = '019ab4f0-0000-7000-8000-000000000002';
const member: Member = { id: memberId, householdId: homeId, firstName: 'Alex', lastName: 'Smith', email: null, phone: null, photoKey: null,
  sms: { phoneValid: false, phoneE164: null, notices: null, announcements: null },
  dateOfBirth: null, status: 'active', emergencyContacts: [], emailOptOut: false, emailDeliverable: true, anonymizedAt: null, revision: 1, createdAt: '2026-10-22T12:00:00Z' };
function bootstrap(roles: readonly StaffRole[], country?: string, timezone = 'UTC') {
  const data: ShellBootstrap = { gym: { id: homeId, name: 'Test gym', timezone, currency: 'USD', enabledModules: [], ...(country ? { country } : {}) }, session: { userId: memberId, displayName: 'Test User', roles, member: false }, login: { password: true, magicLink: false } };
  vi.mocked(useBootstrap).mockReturnValue(new QueryObserver(new QueryClient(), { queryKey: ['bootstrap'], initialData: data, queryFn: async () => data }).getCurrentResult());
}
const household = (pinSet = false) => ({ id: homeId, name: 'Smith family', email: null, phone: null, sms: { phoneValid: false, phoneE164: null, notices: null },
  address: {}, pinSet, revision: 1, createdAt: member.createdAt });
function view(component: ReactNode) {
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{component}</QueryClientProvider>);
}
beforeEach(() => {
  bootstrap(['front_desk']);
  vi.mocked(memberRequest).mockImplementation(async (_schema, path) => {
    if (path.endsWith('/medical-notes')) return { data: { id: memberId, medicalNotes: 'Private medical note', revision: 1 } };
    if (path.endsWith('/staff-notes')) return { data: { id: memberId, staffNotes: 'Prefers evening classes.', revision: 1 } };
    if (path.endsWith('/billing-settings')) return { data: { id: homeId, billingDay: 1, familyDiscountBasisPoints: 0, collection: 'automatic', revision: 1 } };
    // The Portal access tab, shown to managers, lists the household's members, logins and invitations.
    if (path.startsWith('/api/members?householdId=')) return { data: [member], pagination: { limit: 100, offset: 0, total: 1 } };
    if (path.includes('/portal-logins') || path.endsWith('/portal-invitations')) return { data: [], pagination: { limit: 20, offset: 0, total: 0 } };
    if (path.includes('/households/')) return { data: household() };
    if (path.endsWith('/tags') || path.startsWith('/api/member-tags')) return { data: [], pagination: { limit: 100, offset: 0, total: 0 } };
    // No credential type warns unless a test says so, so the profile asks for no warnings.
    if (path.startsWith('/api/credentials/types')) return { data: [] };
    if (path === '/api/credentials/submissions') return { data: [], more: false };
    return { data: member };
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('member admin UI', () => {
  it('shows an invalid family percentage beside the field before transport', async () => {
    view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
    const field = await screen.findByLabelText('Family discount (%)');
    fireEvent.change(field, { target: { value: '1e1' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Save billing settings' }).closest('form')!);
    expect(screen.getByRole('alert').textContent).toContain('Enter a percentage from 0 to 100');
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(vi.mocked(memberRequest).mock.calls.some(call => call[2] === 'PATCH')).toBe(false);
  });
  it.each([['12.34', 1234], ['0', 0], ['00', 0], ['.5', 50], [' 10 ', 1000], ['100', 10000]])('saves a household discount of %s percent as %s basis points', async (percent, points) => {
    view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
    fireEvent.change(await screen.findByLabelText('Family discount (%)'), { target: { value: percent } });
    fireEvent.click(screen.getByRole('button', { name: 'Save billing settings' }));
    await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), `/api/households/${homeId}/billing-settings`, 'PATCH', expect.objectContaining({ familyDiscountBasisPoints: points })));
  });
  it('shows the family discount read-only without plan management and saves the stored one with the edited day', async () => {
    const fallback = vi.mocked(memberRequest).getMockImplementation()!;
    vi.mocked(memberRequest).mockImplementation(async (schema, path, method, ...rest) => path.endsWith('/billing-settings')
      ? { data: { id: homeId, billingDay: 1, familyDiscountBasisPoints: 1500, collection: 'automatic', revision: 1 } } : fallback(schema, path, method, ...rest));
    view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing={false}/>);
    const field = await screen.findByLabelText('Family discount (%)') as HTMLInputElement;
    const note = screen.getByText('Only an owner or admin can change the family discount.');
    expect(field.readOnly).toBe(true);
    expect(field.getAttribute('aria-describedby')).toBe(note.id);
    fireEvent.change(screen.getByLabelText('Billing day (1–31)'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save billing settings' }));
    await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), `/api/households/${homeId}/billing-settings`, 'PATCH',
      { revision: 1, billingDay: 5, familyDiscountBasisPoints: 1500, collection: 'automatic' }));
  });
  it.each([360, 1280])('saves pays at the gym with the billing day and discount at %s px', async (width) => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
    const how = await screen.findByRole('combobox', { name: 'How this household pays' }) as HTMLSelectElement;
    expect(how.value).toBe('automatic');
    expect([...how.options].map(option => option.textContent)).toEqual(['Card on file, charged automatically', 'Pays at the gym (cash, check or other)']);
    // The shared select is the 44 px input height and fills its column, so it never widens the page.
    expect(how.className).toMatch(/\bh-11\b/); expect(how.className).toMatch(/\bw-full\b/);
    const help = "The daily billing run won't charge this household. Record each payment on its invoice.";
    expect(screen.queryByText(help)).toBeNull();
    fireEvent.change(how, { target: { value: 'manual' } });
    expect(how.getAttribute('aria-describedby')).toBe(screen.getByText(help).id);
    fireEvent.click(screen.getByRole('button', { name: 'Save billing settings' }));
    await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), `/api/households/${homeId}/billing-settings`, 'PATCH',
      { revision: 1, billingDay: 1, familyDiscountBasisPoints: 0, collection: 'manual' }));
  });
  it('leaves the family discount editable with plan management and shows no managers-only note', async () => {
    view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
    expect((await screen.findByLabelText('Family discount (%)') as HTMLInputElement).readOnly).toBe(false);
    expect(screen.queryByText('Only an owner or admin can change the family discount.')).toBeNull();
  });
  it('places tabs above profile fields and destructive actions in the last section at 360 px', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
    bootstrap(['owner']); view(<MemberProfile memberId={memberId}/>);
    const firstName = await screen.findByLabelText('First name');
    const tabs = screen.getByRole('tablist');
    expect(tabs.compareDocumentPosition(firstName) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Profile', selected: true })).toBeDefined();
    const danger = screen.getByRole('region', { name: 'Erase or delete member data' });
    expect(within(danger).getByRole('button', { name: 'Erase personal data' })).toBeDefined();
    expect(within(danger).getByRole('button', { name: 'Delete member' })).toBeDefined();
    // Each says what becomes of the household's payer login.
    expect(danger.textContent).toMatch(/login that names this member goes, also when it is the household’s payer login/);
    expect(danger.textContent).toMatch(/household’s payer login, it stays for the members who remain/);
    expect(danger.parentElement?.lastElementChild).toBe(danger);
  });
  it('shows a lapsed credential beside the member status, wrapping at 360 px, and nothing once none warns', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
    const base = vi.mocked(memberRequest).getMockImplementation()!;
    let warnings = [{ holder: 'member', holderId: memberId, typeId: homeId, typeName: 'Governing body membership', state: 'expired', expiresOn: '2026-03-01' }];
    vi.mocked(memberRequest).mockImplementation(async (schema, path, method, body, signal) => path === '/api/credentials/warnings'
      ? { data: { today: '2026-03-09', warnings: (body as { memberIds: string[] }).memberIds.includes(memberId) ? warnings : [] } } as never
      : path.startsWith('/api/credentials/types') ? { data: [{ id: homeId, warn: true, archivedAt: null }] } as never
        // With a type listed the profile shows its Credentials tab, which reads the member's records.
        : path.startsWith('/api/credentials/members/') ? { data: { holder: { kind: 'member', id: memberId, name: 'Alex Smith', staffProfileId: null },
          today: '2026-03-09', credentials: [] } } as never
          : base(schema, path, method, body, signal));
    bootstrap(['coach']); const { unmount } = view(<MemberProfile memberId={memberId}/>);
    const badge = await screen.findByText('Governing body membership: expired Mar 1, 2026');
    expect(badge.parentElement?.className).toContain('flex-wrap');
    expect(vi.mocked(memberRequest).mock.calls.filter(([, path]) => path === '/api/credentials/warnings').map(([, , method, body]) => [method, body]))
      .toEqual([['POST', { memberIds: [memberId], staffProfileIds: [] }]]);
    unmount(); warnings = [];
    view(<MemberProfile memberId={memberId}/>);
    expect(await screen.findByRole('heading', { name: 'Alex Smith' })).toBeDefined();
    await waitFor(() => expect(vi.mocked(memberRequest).mock.calls.filter(([, path]) => path === '/api/credentials/warnings')).toHaveLength(2));
    expect(screen.queryByText(/Governing body membership/)).toBeNull();
  });
  it('renders and switches all registered member tabs and supplies the member ID', () => {
    const registries = createWebRegistries<ExtensionView>([{ memberTabs: [
      { id: 'test.one', labelKey: 'members/members:profile', enabled: true, permission: { kind: 'staff', capability: 'members.read' }, component: ({ memberId }) => <p>One {memberId}</p> },
      { id: 'test.two', labelKey: 'members/members:tags', enabled: true, permission: { kind: 'staff', capability: 'members.read' }, component: ({ memberId }) => <p>Two {memberId}</p> },
      { id: 'test.secret', labelKey: 'members/members:medicalNotes', enabled: true, permission: { kind: 'staff', capability: 'medical.read' }, component: () => <p>Secret tab</p> },
      { id: 'test.module', moduleId: 'website', labelKey: 'members/members:photo', enabled: true, permission: { kind: 'staff', capability: 'members.read' }, component: () => <p>Disabled module</p> },
    ] }]);
    view(<MemberTabs memberId={memberId} roles={['front_desk']} enabledModules={new Set()} registries={registries}/>);
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(screen.getByRole('tabpanel').textContent).toContain('One ' + memberId);
    fireEvent.click(screen.getByRole('tab', { name: 'Tags' }));
    expect(screen.getByRole('tabpanel').textContent).toContain('Two ' + memberId);
    expect(screen.queryByText('Secret tab')).toBeNull(); expect(screen.queryByText('Disabled module')).toBeNull();
  });
  it('keeps the tabs in one strip that scrolls on its own, with the open tab inside it', () => {
    const registries = createWebRegistries<ExtensionView>([{ memberTabs: ['one', 'two'].map((name) => ({ id: 'memberTabs.' + name, labelKey: 'members/members:' + (name === 'one' ? 'profile' : 'tags'), enabled: true,
      permission: { kind: 'staff' as const, capability: 'members.read' as const }, component: () => <p>Tab {name}</p> })) }]);
    // A 360 px strip whose second tab starts past its edge: jsdom lays nothing out, so the boxes are given.
    const box = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const at = this.id === 'tab-memberTabs.two' ? { left: 400, right: 500 } : this.id === 'tab-memberTabs.one' ? { left: 0, right: 100 } : { left: 0, right: 360 };
      return at as DOMRect;
    });
    try {
      view(<MemberTabs memberId={memberId} roles={['front_desk']} enabledModules={new Set()} registries={registries}/>);
      const strip = screen.getByRole('tablist');
      expect(strip.className.split(/\s+/)).toEqual(expect.arrayContaining(['overflow-x-auto', 'lg:flex-wrap']));
      expect(strip.className.split(/\s+/)).not.toContain('flex-wrap');
      expect(strip.scrollLeft).toBe(0);
      fireEvent.click(screen.getByRole('tab', { name: 'Tags' }));
      expect(strip.scrollLeft).toBe(140);
    } finally { box.mockRestore(); }
  });
  it('opens the tab a link names in the URL hash, and ignores an unknown or malformed one', () => {
    const registries = createWebRegistries<ExtensionView>([{ memberTabs: ['one', 'two'].map((name) => ({ id: 'memberTabs.' + name, labelKey: 'members/members:' + (name === 'one' ? 'profile' : 'tags'), enabled: true,
      permission: { kind: 'staff' as const, capability: 'members.read' as const }, component: () => <p>Tab {name}</p> })) }]);
    const open = (hash: string) => { window.location.hash = hash; cleanup(); view(<MemberTabs memberId={memberId} roles={['front_desk']} enabledModules={new Set()} registries={registries}/>); };
    try {
      open('#memberTabs.two'); expect(screen.getByRole('tab', { name: 'Tags', selected: true })).toBeDefined();
      window.history.replaceState(null, '', '#memberTabs.one');
      fireEvent(window, new HashChangeEvent('hashchange'));
      expect(screen.getByRole('tab', { name: 'Profile', selected: true })).toBeDefined();
      window.history.replaceState(null, '', '#memberTabs.two');
      fireEvent(window, new HashChangeEvent('hashchange'));
      expect(screen.getByRole('tab', { name: 'Tags', selected: true })).toBeDefined();
      // An in-page anchor that names no tab, such as the skip link, keeps the open tab.
      window.history.replaceState(null, '', '#main-content');
      fireEvent(window, new HashChangeEvent('hashchange'));
      expect(screen.getByRole('tab', { name: 'Tags', selected: true })).toBeDefined();
      open('#memberTabs.missing'); expect(screen.getByRole('tab', { name: 'Profile', selected: true })).toBeDefined();
      open('#%'); expect(screen.getByRole('tab', { name: 'Profile', selected: true })).toBeDefined();
    } finally { window.location.hash = ''; }
  });
  it('front desk never requests or renders medical notes', async () => {
    view(<MemberProfile memberId={memberId}/>);
    await screen.findByRole('heading', { name: 'Alex Smith' });
    expect(screen.queryByText('Medical notes')).toBeNull();
    expect(vi.mocked(memberRequest).mock.calls.some((call) => call[1].endsWith('/medical-notes'))).toBe(false);
  });
  it('coaches can read medical notes but cannot edit them or billing', async () => {
    bootstrap(['coach']); view(<MemberProfile memberId={memberId}/>);
    await screen.findByText('Private medical note');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(vi.mocked(memberRequest).mock.calls.some((call) => call[1].includes('billing-settings'))).toBe(false);
  });
  it('shows coaches the staff notes read-only, the age beside the birth date and the birthday mark on the gym\'s day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 05:30 UTC on 13 December is still the 12th in Chicago: the member's birthday there.
      vi.setSystemTime(new Date('2026-12-13T05:30:00Z')); bootstrap(['coach'], undefined, 'America/Chicago');
      const fallback = vi.mocked(memberRequest).getMockImplementation()!;
      vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => path === '/api/members/' + memberId
        ? { data: { ...member, dateOfBirth: '1990-12-12' } } : fallback(schema, path, ...rest));
      view(<MemberProfile memberId={memberId}/>);
      await screen.findByText('Prefers evening classes.');
      expect(screen.getByRole('heading', { name: 'Notes' })).toBeTruthy();
      expect(screen.getByText('Birthday today: turns 36')).toBeTruthy();
      expect((await screen.findByText('Date of birth', { selector: 'dt' })).nextElementSibling!.textContent).toContain('Age 36');
      expect(screen.queryByRole('textbox')).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it('shows no birthday mark on another day, and the age in the editor for member editors', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 06:00 UTC on 13 December is the 13th in Chicago: the day after the birthday.
      vi.setSystemTime(new Date('2026-12-13T06:00:00Z')); bootstrap(['front_desk'], undefined, 'America/Chicago');
      const fallback = vi.mocked(memberRequest).getMockImplementation()!;
      vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => path === '/api/members/' + memberId
        ? { data: { ...member, dateOfBirth: '1990-12-12' } } : fallback(schema, path, ...rest));
      view(<MemberProfile memberId={memberId}/>);
      await screen.findByRole('heading', { name: 'Alex Smith' });
      expect(await screen.findByText('Age 36')).toBeTruthy();
      expect(screen.queryByText(/Birthday today/)).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it.each([['coach'], ['front_desk']] as const)('tells a %s the notes on their own member are hidden from them, with no error and no field', async (role) => {
    bootstrap([role]);
    const fallback = vi.mocked(memberRequest).getMockImplementation()!;
    vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => {
      if (path.endsWith('/staff-notes')) throw new ApiError(403, 'request_failed', ['own_staff_notes']);
      return fallback(schema, path, ...rest);
    });
    view(<MemberProfile memberId={memberId}/>);
    const note = await screen.findByText(/^This member is you, or may be you, and notes are hidden from the person they are about\./);
    expect(within(note.closest('section')!).getByRole('heading', { name: 'Notes' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Notes' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('lets member editors save the staff notes with their revision', async () => {
    view(<MemberProfile memberId={memberId}/>);
    const notes = await screen.findByRole('textbox', { name: 'Notes' });
    expect((notes as HTMLTextAreaElement).value).toBe('Prefers evening classes.');
    expect(notes.getAttribute('maxlength')).toBe('5000');
    fireEvent.change(notes, { target: { value: 'Moved to the morning class.' } });
    fireEvent.click(within(screen.getByRole('heading', { name: 'Notes' }).closest('section')!).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), `/api/members/${memberId}/staff-notes`, 'PATCH',
      { revision: 1, staffNotes: 'Moved to the morning class.' }));
  });
  it.each([
    ['en', 'Language', 'Gym default (English)', 'Gym default; notices in Português (Brasil), chosen on a public form'],
    ['pt-BR', 'Idioma', 'Padrão da academia (English)', 'Padrão da academia; avisos em Português (Brasil), idioma escolhido em um formulário público'],
  ])('shows a view-only role the member\'s language, or the gym default, in %s', async (page, label, gymDefault, fromTrial) => {
    const fallback = vi.mocked(memberRequest).getMockImplementation()!;
    const shown = async (language: string | null, leadLanguage: string | null = null) => {
      vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => path === '/api/members/' + memberId ? { data: { ...member, language, leadLanguage } } : fallback(schema, path, ...rest));
      view(<MemberProfile memberId={memberId}/>);
      return (await screen.findByText(label, { selector: 'dt' })).nextElementSibling!;
    };
    try {
      await loadLanguage(page);
      // A coach reads members but doesn't edit them, so the profile has no form.
      bootstrap(['coach']);
      const own = await shown('pt-BR');
      expect(own.textContent).toBe('Português (Brasil)');
      expect(own.querySelector('[lang="pt-BR"]')).not.toBeNull();
      expect(screen.queryByRole('combobox', { name: label })).toBeNull();
      cleanup();
      expect((await shown(null)).textContent).toBe(gymDefault);
      cleanup();
      // Notices go out in the language their lead chose on a public form while none is saved.
      expect((await shown(null, 'pt-BR')).textContent).toBe(fromTrial);
      cleanup();
      expect((await shown('en', 'pt-BR')).textContent).toBe('English');
    } finally { await loadLanguage('en'); }
  });
  it.each([
    ['en', undefined, 'Date of birth', 'Jan 1, 2012', 'Dec 31, 2012'],
    ['pt-BR', 'BR', 'Data de nascimento', '1 de jan. de 2012', '31 de dez. de 2012'],
  ])('shows a view-only role the date of birth as a date in %s, on its own day', async (page, region, label, first, last) => {
    const fallback = vi.mocked(memberRequest).getMockImplementation()!;
    const shown = async (dateOfBirth: string | null) => {
      vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => path === '/api/members/' + memberId ? { data: { ...member, dateOfBirth } } : fallback(schema, path, ...rest));
      view(<MemberProfile memberId={memberId}/>);
      const value = (await screen.findByText(label, { selector: 'dt' })).nextElementSibling!.textContent;
      cleanup();
      return value;
    };
    try {
      await loadLanguage(page, region);
      // A gym west of UTC: formatting the date as an instant in the gym's zone would show the day before.
      bootstrap(['coach'], undefined, 'America/Los_Angeles');
      // The age follows the date, after a separator.
      expect((await shown('2012-01-01'))?.split(' · ')[0]).toBe(first);
      expect((await shown('2012-12-31'))?.split(' · ')[0]).toBe(last);
      expect(await shown(null)).toBe('—');
    } finally { await loadLanguage('en'); }
  });
  it('submits member changes with the revision and validates emergency contacts', async () => {
    view(<MemberForm member={member} householdId={homeId}/>);
    expect(screen.queryByText(/Membership changes reset this status/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More about Status' }));
    expect(screen.getByText(/Membership changes reset this status/)).toBeDefined();
    fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Changed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add emergency contact' }));
    fireEvent.change(screen.getByLabelText('Contact name'), { target: { value: 'Guardian' } });
    fireEvent.change(screen.getByLabelText('Contact phone'), { target: { value: '555-0123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), '/api/members/' + memberId, 'PATCH', expect.objectContaining({ revision: 1, firstName: 'Changed', emergencyContacts: [{ name: 'Guardian', phone: '555-0123', relationship: null, email: null }] })));
  });
  it('never carries a member draft to another cached member with the same revision', async () => {
    bootstrap(['owner']);
    const other = { ...member, id: '019ab4f0-0000-7000-8000-000000000003', firstName: 'Blair', lastName: 'Jones' };
    const fallback = vi.mocked(memberRequest).getMockImplementation()!;
    vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => path === '/api/members/' + other.id ? { data: other } : fallback(schema, path, ...rest));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(<QueryClientProvider client={client}><MemberProfile memberId={memberId}/></QueryClientProvider>);
    fireEvent.change(await screen.findByLabelText('First name'), { target: { value: 'Draft' } });
    rerender(<QueryClientProvider client={client}><MemberProfile memberId={other.id}/></QueryClientProvider>);
    await screen.findByRole('heading', { name: 'Blair Jones' });
    expect((screen.getByLabelText('First name') as HTMLInputElement).value).toBe('Blair');
  });
  it('keeps the profile and a typed name when a background read of the member fails', async () => {
    bootstrap(['owner']);
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={cache}><MemberProfile memberId={memberId}/></QueryClientProvider>);
    const first = await screen.findByLabelText('First name');
    fireEvent.change(first, { target: { value: 'Alexa' } });
    const key = ['members', homeId, memberId];
    await waitFor(() => expect(cache.getQueryState(key)?.status).toBe('success'));
    await act(() => cache.fetchQuery({ queryKey: key, queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
    // The query cache tells the screen about the failure on the next timer turn.
    await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
    expect(cache.getQueryState(key)?.status).toBe('error');
    expect(cache.getQueryData(key)).toBeDefined();
    expect(screen.getByLabelText('First name')).toBe(first);
    expect((first as HTMLInputElement).value).toBe('Alexa');
    expect(screen.queryByText("These details couldn't be loaded. Check your connection and try again.")).toBeNull();
  });
  it('keeps unsaved edits when another save advances the revision, and refuses to overwrite a changed field', async () => {
    const { rerender } = view(<MemberForm member={member} householdId={homeId}/>);
    fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Draft' } });
    // A photo or medical-note save advances the shared revision without touching the profile fields.
    rerender(<QueryClientProvider client={new QueryClient()}><MemberForm member={{ ...member, revision: 2, photoKey: 'photo' }} householdId={homeId}/></QueryClientProvider>);
    expect((screen.getByLabelText('First name') as HTMLInputElement).value).toBe('Draft');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), '/api/members/' + memberId, 'PATCH', { revision: 2, firstName: 'Draft' }));
    vi.mocked(memberRequest).mockClear();
    fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Second draft' } });
    rerender(<QueryClientProvider client={new QueryClient()}><MemberForm member={{ ...member, revision: 3, firstName: 'Changed elsewhere' }} householdId={homeId}/></QueryClientProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('alert');
    expect(memberRequest).not.toHaveBeenCalled();
  });
  it('says no PIN is set and offers no Clear PIN without one', async () => {
    view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
    expect(await screen.findByText('No PIN is set.')).toBeDefined();
    expect(screen.queryByText('A PIN is set.')).toBeNull();
    expect(screen.getByLabelText('New household PIN (4–8 digits)')).toBeDefined();
    expect((screen.getByRole('button', { name: 'Clear PIN' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('says a PIN is set, labels the field for a new one, and confirms a save that shares another household\'s PIN', async () => {
    const fallback = vi.mocked(memberRequest).getMockImplementation()!;
    vi.mocked(memberRequest).mockImplementation(async (schema, path, method, ...rest) => path === `/api/households/${homeId}/pin` && method === 'PUT'
      ? { data: household(true), sharedPin: true }
      : path.includes('/households/') && !path.endsWith('/billing-settings') && !path.includes('/portal-') ? { data: household(true) } : fallback(schema, path, method, ...rest));
    view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
    expect(await screen.findByText('A PIN is set.')).toBeDefined();
    expect(screen.queryByText('No PIN is set.')).toBeNull();
    expect((screen.getByRole('button', { name: 'Clear PIN' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('New PIN (4–8 digits)'), { target: { value: '1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set PIN' }));
    expect(await screen.findByText('PIN saved.')).toBeDefined();
    expect(screen.getByText('Another household uses this PIN. Members with similar names may not be able to check in.').dataset.variant).toBe('warning');
    expect(memberRequest).toHaveBeenCalledWith(expect.anything(), `/api/households/${homeId}/pin`, 'PUT', { revision: 1, pin: '1234' });
  });
  it('confirms a cleared PIN without a shared-PIN warning', async () => {
    const fallback = vi.mocked(memberRequest).getMockImplementation()!;
    vi.mocked(memberRequest).mockImplementation(async (schema, path, method, ...rest) => path === `/api/households/${homeId}/pin` && method === 'PUT'
      ? { data: household(false), sharedPin: false }
      : path.includes('/households/') && !path.endsWith('/billing-settings') && !path.includes('/portal-') ? { data: household(true) } : fallback(schema, path, method, ...rest));
    view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Clear PIN' }));
    expect(await screen.findByText('PIN cleared.')).toBeDefined();
    expect(screen.queryByText(/Another household uses this PIN/)).toBeNull();
    expect(memberRequest).toHaveBeenCalledWith(expect.anything(), `/api/households/${homeId}/pin`, 'PUT', { revision: 1, pin: null });
  });
  describe('the kiosk\'s wrong-PIN lock', () => {
    // Far ahead, so the notice never ends during a case that doesn't wait for it.
    const lockPath = `/api/households/${homeId}/pin-lock`, until = '2099-01-15T18:45:00Z';
    const notice = /Name-and-PIN check-in is locked until/;
    /** The household with a PIN and the lock read answering `lock` (a throw for a failed read). */
    type Lock = { data: { lockedUntil: string | null } };
    const answer = (lock: () => Lock | Promise<Lock>, pinSet = true) => {
      const fallback = vi.mocked(memberRequest).getMockImplementation()!;
      vi.mocked(memberRequest).mockImplementation(async (schema, path, method, ...rest) => path === lockPath ? lock()
        : path === `${lockPath}/clear` ? { data: household(pinSet) }
        : path === `/api/households/${homeId}/pin` ? { data: household(pinSet), sharedPin: false }
        : path.includes('/households/') && !path.endsWith('/billing-settings') && !path.includes('/portal-') ? { data: household(pinSet) } : fallback(schema, path, method, ...rest));
    };
    it('shows a lock in force with its end and clears it with the household\'s revision', async () => {
      let lockedUntil: string | null = until;
      answer(() => ({ data: { lockedUntil } }));
      view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
      const shown = await screen.findByText(notice);
      expect(shown.textContent).toBe(`Name-and-PIN check-in is locked until ${instantLabel(until, 'UTC')} after five wrong PINs. Members can still check in with their QR code or at the front desk.`);
      expect(shown.closest('[data-variant]')?.getAttribute('data-variant')).toBe('warning');
      lockedUntil = null;
      fireEvent.click(screen.getByRole('button', { name: 'Clear lock' }));
      expect((await screen.findByText('Lock cleared.')).getAttribute('role')).toBe('status');
      expect(memberRequest).toHaveBeenCalledWith(expect.anything(), `${lockPath}/clear`, 'POST', { revision: 1 });
      await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
      expect(screen.queryByRole('button', { name: 'Clear lock' })).toBeNull();
    });
    const reads = () => vi.mocked(memberRequest).mock.calls.filter((call) => call[1] === lockPath).length;
    it('drops the notice at the lock\'s end, without a reload, and keeps it gone when the lock read answers none', async () => {
      const soon = new Date(Date.now() + 1000).toISOString();
      let lockedUntil: string | null = soon;
      answer(() => ({ data: { lockedUntil } }));
      view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
      expect(await screen.findByText(notice)).toBeDefined();
      const before = reads();
      lockedUntil = null;
      await waitFor(() => expect(screen.queryByText(notice)).toBeNull(), { timeout: 3000 });
      await waitFor(() => expect(reads()).toBe(before + 1));
      expect(screen.queryByRole('button', { name: 'Clear lock' })).toBeNull();
      expect(screen.getByText('A PIN is set.')).toBeDefined();
    });
    it('shows a lock again that the server still answers after this device\'s clock says it ended, and reads it after 2 seconds and then every 30 seconds', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        // The server's clock is behind this device's: every read answers the same end, one second ahead of when the panel opened.
        const soon = new Date(Date.now() + 1000).toISOString();
        let gate: Promise<void> = Promise.resolve();
        answer(async () => { await gate; return { data: { lockedUntil: soon } }; });
        view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
        expect(await screen.findByText(notice)).toBeDefined();
        const before = reads();
        // Hold the re-read, so the hidden notice can be seen.
        let open = () => {};
        gate = new Promise((resolve) => { open = resolve; });
        await waitFor(() => expect(screen.queryByText(notice)).toBeNull(), { timeout: 3000 });
        expect(screen.queryByRole('button', { name: 'Clear lock' })).toBeNull();
        await waitFor(() => expect(reads()).toBe(before + 1));
        open();
        expect(await screen.findByText(notice)).toBeDefined();
        expect(screen.getByRole('button', { name: 'Clear lock' })).toBeDefined();
        expect(reads()).toBe(before + 1);
        await vi.advanceTimersByTimeAsync(2_000);
        await waitFor(() => expect(reads()).toBe(before + 2));
        await vi.advanceTimersByTimeAsync(27_000);
        expect(reads()).toBe(before + 2);
        await vi.advanceTimersByTimeAsync(3_000);
        await waitFor(() => expect(reads()).toBe(before + 3));
        expect(screen.getByText(notice)).toBeDefined();
      } finally { vi.useRealTimers(); }
    });
    it.each([['after', 1000], ['before', 90_000]])('keeps the notice and Clear lock shown through a recheck %s the lock\'s end, while it is in flight and when it fails', async (side, remaining) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const lockedUntil = new Date(Date.now() + remaining).toISOString();
        let gate: Promise<void> = Promise.resolve();
        answer(async () => { await gate; return { data: { lockedUntil } }; });
        view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
        expect(await screen.findByText(notice)).toBeDefined();
        if (side === 'after') {
          // The read at the end hides the notice until it answers; the rechecks start after that.
          const first = reads();
          await vi.advanceTimersByTimeAsync(remaining);
          await waitFor(() => expect(reads()).toBe(first + 1));
          expect(await screen.findByText(notice)).toBeDefined();
        }
        const delay = side === 'after' ? 2_000 : 30_000, before = reads();
        let fail = () => {};
        gate = new Promise((_, reject) => { fail = () => reject(new ApiError(500, 'internal')); });
        await vi.advanceTimersByTimeAsync(delay);
        await waitFor(() => expect(reads()).toBe(before + 1));
        expect(screen.getByText(notice)).toBeDefined();
        expect(screen.getByRole('button', { name: 'Clear lock' })).toBeDefined();
        await act(async () => { fail(); await vi.advanceTimersByTimeAsync(100); });
        expect(screen.getByText(notice)).toBeDefined();
        expect(screen.getByRole('button', { name: 'Clear lock' })).toBeDefined();
        // A failed read doesn't stop the rechecks, and the next one is held and answered the same way.
        let open = () => {};
        gate = new Promise((resolve) => { open = resolve; });
        await vi.advanceTimersByTimeAsync(30_000);
        await waitFor(() => expect(reads()).toBe(before + 2));
        expect(screen.getByText(notice)).toBeDefined();
        await act(async () => { open(); await vi.advanceTimersByTimeAsync(100); });
        expect(screen.getByText(notice)).toBeDefined();
        expect(screen.getByRole('button', { name: 'Clear lock' })).toBeDefined();
      } finally { vi.useRealTimers(); }
    });
    // The read at this device's end is 1 second after opening, the next 2 seconds later and then 30 seconds after that.
    it.each([[1.5, 3_000, 2], [10, 33_000, 3]])('drops the notice, with this device\'s clock %s seconds ahead, at the first read after the server lifts the lock', async (ahead, gone, rechecks) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        // The end is 1 second away by this device's clock; the server holds the lock for `ahead` seconds more.
        const start = Date.now(), lockedUntil = new Date(start + 1000).toISOString();
        answer(() => ({ data: { lockedUntil: Date.now() < start + 1000 + ahead * 1000 ? lockedUntil : null } }));
        view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
        expect(await screen.findByText(notice)).toBeDefined();
        const before = reads();
        await vi.advanceTimersByTimeAsync(start + gone - 500 - Date.now());
        await waitFor(() => expect(reads()).toBe(before + rechecks - 1));
        expect(await screen.findByText(notice)).toBeDefined();
        await vi.advanceTimersByTimeAsync(start + gone + 500 - Date.now());
        await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
        expect(screen.queryByRole('button', { name: 'Clear lock' })).toBeNull();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(reads()).toBe(before + rechecks);
      } finally { vi.useRealTimers(); }
    });
    // The end follows the 30-second mark by 1 second (no recheck before it) or by 3 seconds (a recheck, then the end).
    // Reads are counted at `check`, halfway between the 30-second mark and the end.
    it.each([[31_000, 0, 30_500], [33_000, 1, 31_500]])('reads a lock ending %i ms away %i time(s) in the first 30 seconds, and once more at its end', async (remaining, rechecks, check) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        // Timed from the first read, so a slow first render doesn't use up the margin before the end.
        let first: number | undefined;
        answer(() => { first ??= Date.now(); return { data: { lockedUntil: new Date(first + remaining).toISOString() } }; });
        view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
        expect(await screen.findByText(notice)).toBeDefined();
        const before = reads(), start = first!;
        await act(async () => { await vi.advanceTimersByTimeAsync(start + check - Date.now()); });
        expect(reads()).toBe(before + rechecks);
        await act(async () => { await vi.advanceTimersByTimeAsync(start + remaining + 100 - Date.now()); });
        await waitFor(() => expect(reads()).toBe(before + rechecks + 1));
        expect(await screen.findByText(notice)).toBeDefined();
        expect(reads()).toBe(before + rechecks + 1);
      } finally { vi.useRealTimers(); }
    });
    it('shows the notice on a read that lands after this device\'s clock is set back', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const lockedUntil = new Date(Date.now() + 1000).toISOString();
        answer(() => ({ data: { lockedUntil } }));
        view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
        expect(await screen.findByText(notice)).toBeDefined();
        const before = reads();
        await vi.advanceTimersByTimeAsync(1000);
        await waitFor(() => expect(reads()).toBe(before + 1));
        expect(await screen.findByText(notice)).toBeDefined();
        vi.setSystemTime(Date.now() - 600_000);
        await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
        expect(reads()).toBe(before + 2);
        expect(screen.getByText(notice)).toBeDefined();
        expect(screen.getByRole('button', { name: 'Clear lock' })).toBeDefined();
      } finally { vi.useRealTimers(); }
    });
    it.each([['after', 1000, 2_000], ['before', 90_000, 30_000]])('replaces a read that never answers with the next recheck %s the lock\'s end', async (side, remaining, delay) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const lockedUntil = new Date(Date.now() + remaining).toISOString();
        let current = (): Lock | Promise<Lock> => ({ data: { lockedUntil } });
        answer(() => current());
        view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
        expect(await screen.findByText(notice)).toBeDefined();
        if (side === 'after') {
          const first = reads();
          await vi.advanceTimersByTimeAsync(remaining);
          await waitFor(() => expect(reads()).toBe(first + 1));
          expect(await screen.findByText(notice)).toBeDefined();
        }
        const before = reads();
        current = () => new Promise<Lock>(() => {});
        await vi.advanceTimersByTimeAsync(delay);
        await waitFor(() => expect(reads()).toBe(before + 1));
        current = () => ({ data: { lockedUntil: null } });
        await vi.advanceTimersByTimeAsync(30_000);
        await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
        expect(reads()).toBe(before + 2);
      } finally { vi.useRealTimers(); }
    });
    it('drops the notice within 30 seconds of the lock\'s end with this device\'s clock 60 seconds behind', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        // The server lifts the lock in 5 seconds; this device's clock puts that end 65 seconds away.
        const start = Date.now(), lockedUntil = new Date(start + 65_000).toISOString();
        answer(() => ({ data: { lockedUntil: Date.now() < start + 5_000 ? lockedUntil : null } }));
        view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
        expect(await screen.findByText(notice)).toBeDefined();
        await vi.advanceTimersByTimeAsync(start + 35_000 - Date.now());
        await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
        expect(screen.queryByRole('button', { name: 'Clear lock' })).toBeNull();
      } finally { vi.useRealTimers(); }
    });
    it('shows no notice without a lock in force, and the PIN form works', async () => {
      answer(() => ({ data: { lockedUntil: null } }));
      view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
      expect(await screen.findByText('A PIN is set.')).toBeDefined();
      await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), lockPath, 'GET', undefined, expect.anything()));
      expect(screen.queryByText(notice)).toBeNull();
      fireEvent.change(screen.getByLabelText('New PIN (4–8 digits)'), { target: { value: '1234' } });
      fireEvent.click(screen.getByRole('button', { name: 'Set PIN' }));
      expect(await screen.findByText('PIN saved.')).toBeDefined();
    });
    it('reads no lock for a household without a PIN', async () => {
      answer(() => ({ data: { lockedUntil: until } }), false);
      view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
      expect(await screen.findByText('No PIN is set.')).toBeDefined();
      expect(screen.queryByText(notice)).toBeNull();
      expect(vi.mocked(memberRequest).mock.calls.some((call) => call[1] === lockPath)).toBe(false);
    });
    it('shows no notice when the lock read fails, and never blocks the PIN form', async () => {
      answer(() => { throw new ApiError(500, 'internal'); });
      view(<HouseholdDetails householdId={homeId} gymId={homeId} pricing/>);
      expect(await screen.findByText('A PIN is set.')).toBeDefined();
      await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), lockPath, 'GET', undefined, expect.anything()));
      expect(screen.queryByText(notice)).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Clear PIN' }));
      expect(await screen.findByText('PIN cleared.')).toBeDefined();
    });
  });
  it('creates a household with the gym\'s country code joined to the typed phone', async () => {
    bootstrap(['admin'], 'CA');
    view(<HouseholdForm/>);
    fireEvent.change(screen.getByLabelText('Household name'), { target: { value: 'New family' } });
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '604 555 0123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create household' }));
    await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), '/api/households', 'POST', expect.objectContaining({ phone: '+1 604 555 0123' })));
    expect(screen.queryByText(/Settings → Gym details/)).toBeNull();
  });
  it('says where to set the gym\'s country code under the household phone when the gym has none', () => {
    bootstrap(['admin']);
    view(<HouseholdForm/>);
    expect(screen.getByText("Set the gym's country code in Settings → Gym details to preselect it here.")).toBeDefined();
  });
  it('creates a household with empty optional address fields omitted', async () => {
    view(<HouseholdForm/>);
    fireEvent.change(screen.getByLabelText('Household name'), { target: { value: 'New family' } });
    fireEvent.change(screen.getByLabelText('Country code (two letters)'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create household' }));
    await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), '/api/households', 'POST', expect.objectContaining({ name: 'New family', address: {} })));
  });

  it("says the member couldn't be loaded again after a save whose read fails, and clears on a working retry", async () => {
    bootstrap(['admin']); view(<MemberProfile memberId={memberId}/>);
    const fallback = vi.mocked(memberRequest).getMockImplementation()!;
    let readsFail = false;
    vi.mocked(memberRequest).mockImplementation(async (schema, path, method, ...rest) => {
      if (readsFail && path === '/api/members/' + memberId && method === 'GET') throw new ApiError(500, 'failed');
      return fallback(schema, path, method, ...rest);
    });
    const notes = await screen.findByLabelText('Medical notes');
    fireEvent.change(notes, { target: { value: 'Asthma' } });
    readsFail = true;
    fireEvent.submit(notes.closest('form')!);
    await screen.findByText("Saved, but this member couldn't be loaded again");
    readsFail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText("Saved, but this member couldn't be loaded again")).toBeNull());
  });
  it("doesn't claim a save when Refresh fails, or when a save's read works but another member read fails", async () => {
    bootstrap(['admin']); view(<MemberProfile memberId={memberId}/>);
    const fallback = vi.mocked(memberRequest).getMockImplementation()!;
    let memberFails = false, otherFails = false, failedReads = 0;
    vi.mocked(memberRequest).mockImplementation(async (schema, path, method, ...rest) => {
      if (memberFails && path === '/api/members/' + memberId && method === 'GET') { failedReads += 1; throw new ApiError(500, 'failed'); }
      if (otherFails && path.startsWith('/api/members/' + memberId + '/') && method === 'GET') throw new ApiError(500, 'failed');
      return fallback(schema, path, method, ...rest);
    });
    const notes = await screen.findByLabelText('Medical notes');
    memberFails = true;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(failedReads).toBeGreaterThan(0));
    expect(screen.queryByText("Saved, but this member couldn't be loaded again")).toBeNull();
    memberFails = false; otherFails = true;
    fireEvent.change(notes, { target: { value: 'Asthma' } });
    fireEvent.submit(notes.closest('form')!);
    await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('/api/members/' + memberId), 'PATCH', expect.anything()));
    expect(screen.queryByText("Saved, but this member couldn't be loaded again")).toBeNull();
  });
  it('clears the profile\'s notice when a later read works without a retry', async () => {
    bootstrap(['admin']);
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={cache}><MemberProfile memberId={memberId}/></QueryClientProvider>);
    const fallback = vi.mocked(memberRequest).getMockImplementation()!;
    let readsFail = false;
    vi.mocked(memberRequest).mockImplementation(async (schema, path, method, ...rest) => {
      if (readsFail && path === '/api/members/' + memberId && method === 'GET') throw new ApiError(500, 'failed');
      return fallback(schema, path, method, ...rest);
    });
    const notes = await screen.findByLabelText('Medical notes');
    fireEvent.change(notes, { target: { value: 'Asthma' } });
    readsFail = true;
    fireEvent.submit(notes.closest('form')!);
    await screen.findByText("Saved, but this member couldn't be loaded again");
    readsFail = false;
    await act(() => cache.refetchQueries({ queryKey: ['members', homeId, memberId] }));
    await waitFor(() => expect(screen.queryByText("Saved, but this member couldn't be loaded again")).toBeNull());
  });
  describe('the member list after a save', () => {
    const notice = "Saved, but this page couldn't be loaded again";
    async function saveTag(failure: ApiError) {
      bootstrap(['admin']);
      const fallback = vi.mocked(memberRequest).getMockImplementation()!;
      const reads = { fail: false };
      vi.mocked(memberRequest).mockImplementation(async (schema, path, method, ...rest) => {
        if (path.startsWith('/api/members?')) {
          if (reads.fail) throw failure;
          return { data: [member], pagination: { limit: 50, offset: 0, total: 1 } };
        }
        return fallback(schema, path, method, ...rest);
      });
      const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(<QueryClientProvider client={cache}><MembersPage/></QueryClientProvider>);
      await screen.findByText('1–1 of 1 member');
      expect(screen.queryByText(notice)).toBeNull();
      fireEvent.change(screen.getByLabelText('Tag name'), { target: { value: 'Competitor' } });
      reads.fail = true;
      fireEvent.submit(screen.getByRole('button', { name: 'Create tag' }).closest('form')!);
      await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), '/api/member-tags', 'POST', expect.anything()));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Create tag' }).hasAttribute('disabled')).toBe(false));
      return { cache, reads };
    }
    it("says the list couldn't be loaded again, and clears on a working retry", async () => {
      const { reads } = await saveTag(new ApiError(500, 'failed'));
      await screen.findByText(notice);
      reads.fail = false;
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
    });
    it('clears when a later read works, and stays quiet about a failed read that follows no save', async () => {
      const { cache, reads } = await saveTag(new ApiError(500, 'failed'));
      await screen.findByText(notice);
      reads.fail = false;
      await act(() => cache.refetchQueries({ queryKey: ['members', homeId, 'roster'] }));
      await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
      reads.fail = true;
      await act(() => cache.refetchQueries({ queryKey: ['members', homeId, 'roster'] }));
      await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
      expect(screen.queryByText(notice)).toBeNull();
    });
    it('claims no failed load for a record that is gone', async () => {
      await saveTag(new ApiError(404, 'not_found'));
      expect(screen.queryByText(notice)).toBeNull();
    });
    it('adds no notice above the list that never loaded, which says so itself', async () => {
      bootstrap(['admin']);
      const fallback = vi.mocked(memberRequest).getMockImplementation()!;
      vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => {
        if (path.startsWith('/api/members?')) throw new ApiError(500, 'failed');
        return fallback(schema, path, ...rest);
      });
      view(<MembersPage/>);
      await screen.findByRole('alert');
      const reads = () => vi.mocked(memberRequest).mock.calls.filter(([, path]) => path.startsWith('/api/members?')).length, before = reads();
      fireEvent.change(screen.getByLabelText('Tag name'), { target: { value: 'Competitor' } });
      fireEvent.submit(screen.getByRole('button', { name: 'Create tag' }).closest('form')!);
      await waitFor(() => expect(reads()).toBe(before + 1));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Create tag' }).hasAttribute('disabled')).toBe(false));
      await screen.findByRole('alert');
      expect(screen.queryByText(notice)).toBeNull();
    });
    it('says so for tags that never loaded, which show no error of their own', async () => {
      bootstrap(['admin']);
      const fallback = vi.mocked(memberRequest).getMockImplementation()!;
      vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => {
        if (path.startsWith('/api/member-tags?')) throw new ApiError(500, 'failed');
        if (path.startsWith('/api/members?')) return { data: [member], pagination: { limit: 50, offset: 0, total: 1 } };
        return fallback(schema, path, ...rest);
      });
      view(<MembersPage/>);
      await screen.findByText('1–1 of 1 member');
      fireEvent.change(screen.getByLabelText('Tag name'), { target: { value: 'Competitor' } });
      fireEvent.submit(screen.getByRole('button', { name: 'Create tag' }).closest('form')!);
      await screen.findByText(notice);
    });
  });
  it.each([
    ['a tag no pack has', 'xx-gone', null],
    // A saved tag outranks the lead's choice, so their messages follow the gym.
    ['a tag no pack has over a lead\'s choice', 'xx-gone', 'pt-BR'],
    ['a lead\'s tag no pack has', null, 'xx-gone'],
  ])('shows the gym default for %s', async (_name, language, leadLanguage) => {
    const fallback = vi.mocked(memberRequest).getMockImplementation()!;
    vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => path === '/api/members/' + memberId
      ? { data: { ...member, language, leadLanguage } } : fallback(schema, path, ...rest));
    bootstrap(['coach']);
    view(<MemberProfile memberId={memberId}/>);
    const value = (await screen.findByText('Language', { selector: 'dt' })).nextElementSibling!;
    expect(value.textContent).toBe('Gym default (English)');
    expect(value.querySelector('[lang]')).toBeNull();
  });
  it('lets managers delete a member only after typing their name, then returns to the member list', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } }), invalidate = vi.spyOn(client, 'invalidateQueries');
    bootstrap(['admin']); render(<QueryClientProvider client={client}><MemberProfile memberId={memberId}/></QueryClientProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete member' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete this member?' });
    const submit = within(dialog).getByRole('button', { name: 'Delete member' }) as HTMLButtonElement;
    const name = within(dialog).getByLabelText('Type the member’s name, Alex Smith, to confirm.');
    expect(submit.disabled).toBe(true);
    fireEvent.change(name, { target: { value: 'Alex Smit' } }); expect(submit.disabled).toBe(true);
    fireEvent.change(name, { target: { value: '  alex   SMITH ' } }); expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), '/api/members/' + memberId, 'DELETE', { revision: 1 }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/admin/members' }));
    // Its cached credential warnings, and a linked coach's, are read again.
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['credentials', homeId] }));
  });
  it('guards Cancel after a manager types a member deletion confirmation', async () => {
    bootstrap(['admin']); view(<MemberProfile memberId={memberId}/>);
    const open = await screen.findByRole('button', { name: 'Delete member' });
    const title = 'Delete this member?';
    fireEvent.click(open);
    let dialog = within(screen.getByRole('dialog', { name: title }));
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: title })).toBeNull();

    fireEvent.click(open);
    dialog = within(screen.getByRole('dialog', { name: title }));
    const name = dialog.getByRole<HTMLInputElement>('textbox');
    const cancel = dialog.getByRole('button', { name: 'Cancel' });
    expect(cancel.getAttribute('type')).toBe('button');
    fireEvent.change(name, { target: { value: 'Alex Smit' } });
    fireEvent.click(cancel);
    const prompt = dialog.getByText('Discard your unsaved changes?');
    fireEvent.click(dialog.getByRole('button', { name: 'Keep editing' }));
    expect(prompt.isConnected).toBe(false);
    expect(name.value).toBe('Alex Smit');
    expect(dialog.getByRole<HTMLButtonElement>('button', { name: 'Delete member' }).disabled).toBe(true);

    fireEvent.click(cancel);
    fireEvent.click(dialog.getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByRole('dialog', { name: title })).toBeNull();
    expect(vi.mocked(memberRequest).mock.calls.some(call => call[2] === 'DELETE')).toBe(false);

    fireEvent.click(open);
    dialog = within(screen.getByRole('dialog', { name: title }));
    expect(dialog.getByRole<HTMLInputElement>('textbox').value).toBe('');
  });
  it.each([
    ['en', /Use this only when/, 'credential records and their proof files'],
    ['pt-BR', /Use só quando/, 'registros de credenciais deste aluno e seus comprovantes'],
  ])('names credential records in the %s erasure warning only when the gym has a credential type', async (language, opening, named) => {
    const base = vi.mocked(memberRequest).getMockImplementation()!;
    const warning = async (types: unknown[]) => {
      vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => path.startsWith('/api/credentials/types') ? { data: types } as never
        : path.startsWith('/api/credentials/members/') ? { data: { holder: { kind: 'member', id: memberId, name: 'Alex Smith', staffProfileId: null }, today: '2026-03-09', credentials: [] } } as never
          : base(schema, path, ...rest));
      view(<MemberProfile memberId={memberId}/>);
      await screen.findByText(opening);
      await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('/api/credentials/types'), 'GET', undefined, expect.anything()));
      // Let the answer reach the cache, so a "not named" check can't pass before the types have loaded.
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      return screen.getByText(opening).textContent!;
    };
    try {
      await loadLanguage(language);
      bootstrap(['owner']);
      expect(await warning([])).not.toContain(named);
      expect(screen.getByText(opening).textContent).not.toContain(named);
      cleanup();
      // An archived type still counts: its records are still there to erase.
      await warning([{ id: homeId, warn: false, archivedAt: '2026-03-01T00:00:00Z' }]);
      await waitFor(() => expect(screen.getByText(opening).textContent).toContain(named));
    } finally { await loadLanguage('en'); }
  });
  it('says to try again when an erasure finds the member busy', async () => {
    bootstrap(['owner']);
    const loaded = vi.mocked(memberRequest).getMockImplementation()!;
    vi.mocked(memberRequest).mockImplementation(async (schema, path, method, ...rest) => {
      if (path.endsWith('/anonymize')) throw new ApiError(409, 'conflict', ['member_busy']);
      return loaded(schema, path, method, ...rest);
    });
    view(<MemberProfile memberId={memberId}/>);
    const confirm = await screen.findByRole<HTMLInputElement>('checkbox', { name: /permanently erases/ });
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    fireEvent.click(screen.getByRole('button', { name: 'Erase personal data' }));
    expect((await screen.findByRole('alert')).textContent).toContain('nothing was changed. Try again in a moment.');
  });
  it('keeps erasing off while the credential types are pending or after their read fails, then names what goes', async () => {
    bootstrap(['owner']);
    const loaded = vi.mocked(memberRequest).getMockImplementation()!;
    let types = Promise.withResolvers<{ data: unknown[] }>();
    vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => path.startsWith('/api/credentials/types') ? await types.promise as never
      : path.startsWith('/api/credentials/members/') ? { data: { holder: { kind: 'member', id: memberId, name: 'Alex Smith', staffProfileId: null }, today: '2026-03-09', credentials: [] } } as never
        : loaded(schema, path, ...rest));
    view(<MemberProfile memberId={memberId}/>);
    const erase = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Erase personal data' });
    const confirm = () => screen.getByRole<HTMLInputElement>('checkbox', { name: /permanently erases/ });
    await screen.findByRole('button', { name: 'Erase personal data' });
    expect(confirm().disabled).toBe(true);
    expect(erase().disabled).toBe(true);
    types.reject(new ApiError(500, 'internal_error'));
    expect((await screen.findByText(/credential types couldn’t load/)).closest('[role="alert"]')).not.toBeNull();
    expect(confirm().disabled).toBe(true);
    expect(erase().disabled).toBe(true);
    types = Promise.withResolvers();
    types.resolve({ data: [{ id: homeId, warn: false, archivedAt: null }] });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(confirm().disabled).toBe(false));
    expect(screen.queryByText(/credential types couldn’t load/)).toBeNull();
    expect(screen.getByRole('checkbox', { name: /signed waivers, credential records and proof files/ })).toBe(confirm());
    fireEvent.click(confirm());
    expect(erase().disabled).toBe(false);
  });
  it('asks for the erasure to be confirmed again when the gym gains its first credential type', async () => {
    bootstrap(['owner']);
    const loaded = vi.mocked(memberRequest).getMockImplementation()!;
    let types: unknown[] = [];
    vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => path.startsWith('/api/credentials/types') ? { data: types } as never
      : path.startsWith('/api/credentials/members/') ? { data: { holder: { kind: 'member', id: memberId, name: 'Alex Smith', staffProfileId: null }, today: '2026-03-09', credentials: [] } } as never
        : loaded(schema, path, ...rest));
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={cache}><MemberProfile memberId={memberId}/></QueryClientProvider>);
    const confirm = await screen.findByRole<HTMLInputElement>('checkbox', { name: /permanently erases/ });
    const erase = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Erase personal data' });
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    expect(erase().disabled).toBe(false);
    types = [{ id: homeId, warn: false, archivedAt: null }];
    await act(() => cache.refetchQueries({ queryKey: ['credentials', homeId, 'types'] }));
    await screen.findByRole('checkbox', { name: /credential records and proof files/ });
    expect(confirm.checked).toBe(false);
    expect(erase().disabled).toBe(true);
  });
  it('keeps the delete confirmation open while pending and explains a refusal for billing records', async () => {
    bootstrap(['owner']);
    const loaded = vi.mocked(memberRequest).getMockImplementation()!;
    const response = Promise.withResolvers<void>();
    vi.mocked(memberRequest).mockImplementation(async (schema, path, method, ...rest) => {
      if (method === 'DELETE') {
        await response.promise;
        throw new ApiError(409, 'conflict', [memberDeleteBlockedReason]);
      }
      return loaded(schema, path, method, ...rest);
    });
    view(<MemberProfile memberId={memberId}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete member' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete this member?' });
    const controls = within(dialog);
    const name = controls.getByRole<HTMLInputElement>('textbox');
    const submit = controls.getByRole<HTMLButtonElement>('button', { name: 'Delete member' });
    const cancel = controls.getByRole<HTMLButtonElement>('button', { name: 'Cancel' });
    const close = controls.getByRole<HTMLButtonElement>('button', { name: 'Close dialog' });
    fireEvent.change(name, { target: { value: 'Alex Smith' } });
    fireEvent.click(submit);

    fireEvent(dialog, new Event('cancel', { cancelable: true })); // Escape triggers the native dialog cancel event.
    vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue({ left: 100, right: 500, top: 100, bottom: 500 } as DOMRect);
    // Use MouseEvent so jsdom supplies coordinates for the pointerdown.
    fireEvent(dialog, new MouseEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10 }));
    fireEvent.click(dialog, { clientX: 10, clientY: 10 });
    fireEvent.click(close);
    expect(screen.getByRole('dialog', { name: 'Delete this member?' })).toBe(dialog);
    expect(controls.queryByText('Discard your unsaved changes?')).toBeNull();
    expect(close.disabled).toBe(true);
    expect(cancel.disabled).toBe(true);
    expect(submit.disabled).toBe(true);
    expect(name.value).toBe('Alex Smith');
    expect(vi.mocked(memberRequest).mock.calls.filter(call => call[2] === 'DELETE')).toHaveLength(1);

    response.resolve();
    expect((await controls.findByRole('alert')).textContent).toContain('This member has billing records');
    expect(screen.getByRole('dialog', { name: 'Delete this member?' })).toBe(dialog);
    expect(name.value).toBe('Alex Smith');
    expect(submit.disabled).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(cancel);
    expect(controls.getByText('Discard your unsaved changes?')).toBeDefined();
  });
  it('offers no delete to front desk or coaches', async () => {
    for (const role of ['front_desk', 'coach'] as const) {
      bootstrap([role]); view(<MemberProfile memberId={memberId}/>);
      await screen.findByText('Alex Smith');
      expect(screen.queryByRole('button', { name: 'Delete member' })).toBeNull();
      cleanup();
    }
  });
  it('groups the member list range and total', async () => {
    const fallback = vi.mocked(memberRequest).getMockImplementation()!;
    vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => path.startsWith('/api/members?')
      ? { data: [member], pagination: { limit: 50, offset: 0, total: 2400 } } : fallback(schema, path, ...rest));
    view(<MembersPage/>);
    expect(await screen.findByText('1–1 of 2,400 members')).toBeDefined();
  });
  it('links front desk to the credentials waiting for review, and shows nothing with none waiting', async () => {
    const fallback = vi.mocked(memberRequest).getMockImplementation()!, waiting = { count: 1 };
    vi.mocked(memberRequest).mockImplementation(async (schema, path, ...rest) => {
      if (path.startsWith('/api/members?')) return { data: [member], pagination: { limit: 50, offset: 0, total: 1 } };
      if (path === '/api/credentials/submissions') return { data: Array.from({ length: waiting.count }, (_, index) => ({ id: String(index) })), more: false };
      return fallback(schema, path, ...rest);
    });
    view(<MembersPage/>);
    expect(await screen.findByText('Credentials to review (1)')).toBeDefined();
    cleanup();
    waiting.count = 0;
    view(<MembersPage/>);
    await screen.findByText('1–1 of 1 member');
    await waitFor(() => expect(vi.mocked(memberRequest).mock.calls.filter(([, path]) => path === '/api/credentials/submissions')).toHaveLength(2));
    await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
    expect(screen.queryByText(/Credentials to review/)).toBeNull();
  });
});

describe('the login an erasure may leave behind', () => {
  const erasedAt = '2026-11-02T10:00:00.000Z', otherMember = '019ab4f0-0000-7000-8000-000000000003';
  const login = (values: { scope?: 'payer' | 'member'; memberId?: string | null; createdAt?: string } = {}) => ({ id: '019ab4f0-0000-7000-8000-000000000004',
    householdId: homeId, userId: '019ab4f0-0000-7000-8000-000000000005', scope: 'payer' as const, memberId: null, createdAt: '2026-11-01T09:00:00.000Z', ...values });
  const said = /payer login with nobody chosen as its user/;
  const usersPath = `/api/households/${homeId}/users?limit=100`;
  const reads = () => vi.mocked(memberRequest).mock.calls.filter(([, path]) => path === usersPath).length;
  /** The server after `erased` (or before it), with these logins left on the household. */
  function install(logins: ReturnType<typeof login>[], { erased = true, failing = false }: { erased?: boolean; failing?: boolean } = {}) {
    const state = { erased, failing, logins };
    const fallback = vi.mocked(memberRequest).getMockImplementation()!;
    vi.mocked(memberRequest).mockImplementation(async (schema, path, method, ...rest) => {
      if (path === '/api/members/' + memberId + '/anonymize') { state.erased = true; return { data: member }; }
      if (path === '/api/members/' + memberId) return { data: state.erased ? { ...member, firstName: 'Anonymized', lastName: 'Member', anonymizedAt: erasedAt } : member };
      if (path === usersPath) {
        if (state.failing) throw new ApiError(500, 'internal_error');
        return { data: state.logins, pagination: { limit: 100, offset: 0, total: state.logins.length } };
      }
      if (path.includes('/portal-logins')) return { data: state.logins.map(row => ({ ...row, email: 'parent@example.invalid' })), pagination: { limit: 20, offset: 0, total: state.logins.length } };
      if (method === 'DELETE' && path.startsWith(`/api/households/${homeId}/users/`)) { state.logins = []; return { data: null }; }
      return fallback(schema, path, method, ...rest);
    });
    return state;
  }
  const settled = () => act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
  afterEach(() => { window.location.hash = ''; });

  it.each(['owner', 'front_desk'] as const)('tells %s of a payer login that names nobody, until it is revoked under Portal access', async (role) => {
    bootstrap([role]);
    install([login()]);
    view(<MemberProfile memberId={memberId}/>);
    const notice = (await screen.findByText(said)).closest<HTMLElement>('[role="status"]')!;
    // Only the erasure itself brings the notice into view: opening the profile later leaves focus and scroll alone.
    await settled();
    expect(document.activeElement).not.toBe(notice);
    const link = within(notice).getByRole('link', { name: 'Open Portal access' });
    expect(link.getAttribute('href')).toBe('#memberTabs.portal-access');
    fireEvent.click(link);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Portal access' }).getAttribute('aria-selected')).toBe('true'));
    // The same link brings the tab back after another one was opened, though the address already names it.
    const other = screen.getAllByRole('tab').find(tab => tab.textContent !== 'Portal access')!;
    fireEvent.click(other);
    expect(screen.getByRole('tab', { name: 'Portal access' }).getAttribute('aria-selected')).toBe('false');
    fireEvent.click(link);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Portal access' }).getAttribute('aria-selected')).toBe('true'));
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke access' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke access' }));
    await waitFor(() => expect(screen.queryByText(said)).toBeNull());
  });
  it.each([
    ['the erased member\'s own login went with them, and so did every login of a last member', []],
    ['a payer login names a member who stays', [login({ memberId: otherMember })]],
    ['a member\'s own login names them', [login({ scope: 'member', memberId: otherMember })]],
    ['the payer login was made after the erasure', [login({ createdAt: '2026-11-03T09:00:00.000Z' })]],
  ])('says nothing when %s', async (_why, logins) => {
    bootstrap(['owner']);
    install(logins);
    view(<MemberProfile memberId={memberId}/>);
    await waitFor(() => expect(reads()).toBe(1));
    await settled();
    expect(screen.queryByText(said)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open Portal access' })).toBeNull();
  });
  it('reads no logins for a coach, who can neither erase nor remove one, or for a member who isn\'t erased', async () => {
    for (const [role, erased] of [['coach', true], ['owner', false]] as const) {
      bootstrap([role]);
      install([login()], { erased });
      view(<MemberProfile memberId={memberId}/>);
      await screen.findByText(erased ? 'Anonymized Member' : 'Alex Smith');
      await settled();
      expect(reads()).toBe(0);
      expect(screen.queryByText(said)).toBeNull();
      cleanup();
    }
  });
  it('says so when the logins can\'t be read, and tells once they can', async () => {
    bootstrap(['owner']);
    const state = install([login()], { failing: true });
    view(<MemberProfile memberId={memberId}/>);
    const failure = (await screen.findByText(/Couldn’t check whether this person left a portal login behind/)).closest<HTMLElement>('[role="alert"]')!;
    state.failing = false;
    fireEvent.click(within(failure).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(said)).toBeDefined();
  });
  it('tells as soon as the erasure is done, and reads the Portal access logins again', async () => {
    bootstrap(['owner']);
    const state = install([login(), { ...login({ scope: 'member', memberId }), id: '019ab4f0-0000-7000-8000-000000000006' }], { erased: false });
    view(<MemberProfile memberId={memberId}/>);
    const confirm = await screen.findByRole<HTMLInputElement>('checkbox', { name: /permanently erases/ });
    await waitFor(() => expect(confirm.disabled).toBe(false));
    const listed = () => vi.mocked(memberRequest).mock.calls.filter(([, path]) => path.includes('/portal-logins')).length;
    await waitFor(() => expect(listed()).toBe(1));
    expect(screen.queryByText(said)).toBeNull();
    state.logins = [login()];
    fireEvent.click(confirm);
    fireEvent.click(screen.getByRole('button', { name: 'Erase personal data' }));
    const notice = (await screen.findByText(said)).closest<HTMLElement>('[role="status"]')!;
    await waitFor(() => expect(document.activeElement).toBe(notice));
    await waitFor(() => expect(listed()).toBe(2));
  });
});
