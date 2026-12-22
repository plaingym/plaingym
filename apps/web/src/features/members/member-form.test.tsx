// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Member } from '@plaingym/shared/contracts';
import { MemberForm } from './member-form.js';
import { memberRequest } from './api.js';
import { useBootstrap } from '../../app/context.js';
import { ApiError } from '../../lib/api.js';
import { loadLanguage } from '../../lib/i18n.js';

vi.mock('./api.js', () => ({ memberRequest: vi.fn() }));
vi.mock('../../app/context.js', () => ({ useBootstrap: vi.fn() }));
/** The gym's country code (none: the gym has not set one) and timezone as the shell bootstrap carries them. */
function gymCountry(country?: string, timezone = 'UTC') {
  vi.mocked(useBootstrap).mockReturnValue({ data: { gym: { timezone, ...(country ? { country } : {}) } } } as unknown as ReturnType<typeof useBootstrap>);
}
const homeId = '019ab4f0-0000-7000-8000-000000000001', memberId = '019ab4f0-0000-7000-8000-000000000002';
const member: Member = { id: memberId, householdId: homeId, firstName: 'Alex', lastName: 'Smith', email: null, phone: null, photoKey: null,
  sms: { phoneValid: false, phoneE164: null, notices: null, announcements: null },
  dateOfBirth: null, status: 'active', emergencyContacts: [], emailOptOut: false, emailDeliverable: true, anonymizedAt: null, revision: 1, createdAt: '2026-10-22T12:00:00Z' };
const hint = "Needed for the household's payer to sign waivers and give text consent for a member under 18.";
function view(component: React.ReactNode) {
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{component}</QueryClientProvider>);
}
const describedBy = (input: HTMLElement) => (input.getAttribute('aria-describedby') ?? '').split(' ').map(id => document.getElementById(id)?.textContent ?? '').join(' ');
beforeEach(() => { vi.mocked(memberRequest).mockResolvedValue({ data: member }); gymCountry('CA'); });
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); });

it('explains a new member\'s date of birth in a help popover', () => {
  view(<MemberForm householdId={homeId}/>);
  expect(screen.queryByText(hint)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'More about Date of birth' }));
  expect(screen.getByText(hint)).toBeDefined();
});
it('explains an existing member\'s date of birth in a help popover', () => {
  view(<MemberForm member={{ ...member, dateOfBirth: '2010-05-05' }} householdId={homeId}/>);
  fireEvent.click(screen.getByRole('button', { name: 'More about Date of birth' }));
  expect(screen.getByText(hint)).toBeDefined();
});
const noGymCountry = "Set the gym's country code in Settings → Gym details to preselect it here.";
it('creates a member with the gym\'s country code joined to the typed phone', async () => {
  view(<MemberForm householdId={homeId}/>);
  fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'New' } });
  fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Person' } });
  fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '604 555 0123' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create member' }));
  await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), '/api/members', 'POST', expect.objectContaining({ phone: '+1 604 555 0123' })));
  expect(screen.queryByText(noGymCountry)).toBeNull();
});
it('sends no phone when only another field of a member with a stored phone changes', async () => {
  view(<MemberForm member={{ ...member, phone: '(604) 555-0123' }} householdId={homeId}/>);
  expect((screen.getByLabelText('Phone') as HTMLInputElement).value).toBe('(604) 555-0123');
  fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Alexandra' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(memberRequest).toHaveBeenCalled());
  const body = vi.mocked(memberRequest).mock.calls[0]![3] as Record<string, unknown>;
  expect(body).toMatchObject({ firstName: 'Alexandra' });
  expect(body).not.toHaveProperty('phone');
});
it.each([
  [403, 'own_birth_date', 'This member may be you, so only an owner or admin can record a birth date under 18.'],
  [403, 'opens_own_notes', 'This change would open staff notes that may be about you, so only an owner or admin can make it.'],
  [400, 'member_login_birth_date', 'This member has their own portal login, which needs a date of birth showing they are at least 18. Revoke that login under Portal access first.'],
])('explains a refused save: %s %s', async (status, reason, message) => {
  vi.mocked(memberRequest).mockRejectedValue(new ApiError(status, 'refused', [reason]));
  view(<MemberForm member={member} householdId={homeId}/>);
  fireEvent.change(screen.getByLabelText('Date of birth'), { target: { value: '2016-05-01' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect((await screen.findByRole('alert')).textContent).toBe(message);
});
it('says where to set the gym\'s country code when the gym has none', () => {
  gymCountry();
  view(<MemberForm householdId={homeId}/>);
  expect(screen.getByText(noGymCountry)).toBeDefined();
  expect((screen.getByRole('combobox', { name: 'Country code' }) as HTMLSelectElement).value).toBe('');
});
it('drops a country chosen with an empty phone after creating a member', async () => {
  view(<MemberForm householdId={homeId}/>);
  const country = screen.getByRole('combobox', { name: 'Country code' }) as HTMLSelectElement;
  fireEvent.change(country, { target: { value: 'GB' } });
  fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'First' } });
  fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Person' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create member' }));
  await waitFor(() => expect(memberRequest).toHaveBeenCalledTimes(1));
  expect(country.value).toBe('CA');
  fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Second' } });
  fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Person' } });
  fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '604 555 0123' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create member' }));
  await waitFor(() => expect(memberRequest).toHaveBeenCalledTimes(2));
  expect(vi.mocked(memberRequest).mock.calls[1]![3]).toMatchObject({ phone: '+1 604 555 0123' });
});
it('still saves a changed date of birth', async () => {
  view(<MemberForm member={member} householdId={homeId}/>);
  fireEvent.change(screen.getByLabelText('Date of birth'), { target: { value: '2010-05-05' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), '/api/members/' + memberId, 'PATCH', expect.objectContaining({ dateOfBirth: '2010-05-05' })));
});
const refusedBirthDate = 'Check the date of birth: use a date from 1900 up to today.';
// At 10:30 UTC both gyms are on another date than UTC: one a day ahead, one a day behind.
const gymDates = [
  { timezone: 'Pacific/Kiritimati', today: '2026-10-30', tomorrow: '2026-10-31' },
  { timezone: 'Pacific/Pago_Pago', today: '2026-10-28', tomorrow: '2026-10-29' },
];
function atGym(timezone: string) { vi.setSystemTime(new Date('2026-10-29T10:30:00Z')); gymCountry('CA', timezone); }
it.each(gymDates.flatMap(dates => ['Create member', 'Save'].map(button => ({ ...dates, button }))))(
  'refuses tomorrow in $timezone under the field and saves today ($button)', async ({ timezone, today, tomorrow, button }) => {
    atGym(timezone);
    view(<MemberForm {...(button === 'Save' ? { member } : {})} householdId={homeId}/>);
    fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'New' } });
    fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Person' } });
    const born = screen.getByLabelText('Date of birth');
    fireEvent.change(born, { target: { value: tomorrow } });
    fireEvent.click(screen.getByRole('button', { name: button }));
    expect(screen.getByRole('alert').textContent).toBe(refusedBirthDate);
    expect(born.getAttribute('aria-invalid')).toBe('true');
    expect(describedBy(born)).toBe(refusedBirthDate);
    expect(memberRequest).not.toHaveBeenCalled();
    fireEvent.change(born, { target: { value: today } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: button }));
    await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.any(String), expect.objectContaining({ dateOfBirth: today })));
  });
it.each(gymDates)('edits another field of a member with a stored future date of birth in $timezone', async ({ timezone }) => {
  atGym(timezone);
  view(<MemberForm member={{ ...member, dateOfBirth: '2102-05-05' }} householdId={homeId}/>);
  fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Renamed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), '/api/members/' + memberId, 'PATCH', { firstName: 'Renamed', revision: 1 }));
  expect(screen.queryByRole('alert')).toBeNull();
});
it.each(['Create member', 'Save'])('refuses a date of birth before 1900 under the field and sends nothing (%s)', async button => {
  view(<MemberForm {...(button === 'Save' ? { member } : {})} householdId={homeId}/>);
  fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'New' } });
  fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Person' } });
  const born = screen.getByLabelText('Date of birth');
  fireEvent.change(born, { target: { value: '1899-12-31' } });
  fireEvent.click(screen.getByRole('button', { name: button }));
  expect(screen.getByRole('alert').textContent).toBe(refusedBirthDate);
  expect(born.getAttribute('aria-invalid')).toBe('true');
  expect(describedBy(born)).toBe(refusedBirthDate);
  expect(document.activeElement).toBe(born);
  expect(memberRequest).not.toHaveBeenCalled();
  fireEvent.change(born, { target: { value: '1900-01-01' } });
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: button }));
  await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.any(String), expect.objectContaining({ dateOfBirth: '1900-01-01' })));
});
it('edits another field of a member with a stored year 12, sending no date of birth', async () => {
  view(<MemberForm member={{ ...member, dateOfBirth: '0012-05-05' }} householdId={homeId}/>);
  expect((screen.getByLabelText('Date of birth') as HTMLInputElement).value).toBe('0012-05-05');
  fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Alexandra' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(memberRequest).toHaveBeenCalled());
  expect(vi.mocked(memberRequest).mock.calls[0]![3]).toEqual({ firstName: 'Alexandra', revision: 1 });
  expect(screen.queryByRole('alert')).toBeNull();
});
it('lets staff set an existing member\'s language, and back to the gym\'s', async () => {
  view(<MemberForm member={member} householdId={homeId}/>);
  const select = screen.getByLabelText('Language') as HTMLSelectElement;
  expect(select.value).toBe('');
  fireEvent.change(select, { target: { value: 'pt-BR' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), '/api/members/' + memberId, 'PATCH', { language: 'pt-BR', revision: 1 }));
  cleanup(); vi.mocked(memberRequest).mockClear();
  view(<MemberForm member={{ ...member, language: 'pt-BR' }} householdId={homeId}/>);
  fireEvent.change(screen.getByLabelText('Language'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), '/api/members/' + memberId, 'PATCH', { language: null, revision: 1 }));
});
it.each([
  ['en', 'Language', 'Gym default; notices in Português (Brasil), chosen on a public form'],
  ['pt-BR', 'Idioma', 'Padrão da academia; avisos em Português (Brasil), idioma escolhido em um formulário público'],
])('names the language a converted lead chose on the default option, in %s', async (page, label, named) => {
  try {
    await loadLanguage(page);
    view(<MemberForm member={{ ...member, leadLanguage: 'pt-BR' }} householdId={homeId}/>);
    const select = screen.getByLabelText(label) as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(select.options[0]!.textContent).toBe(named);
    cleanup();
    // With a language saved, clearing it still falls back to the lead's, so the default option keeps naming it.
    view(<MemberForm member={{ ...member, language: 'en', leadLanguage: 'pt-BR' }} householdId={homeId}/>);
    const saved = screen.getByLabelText(label) as HTMLSelectElement;
    expect(saved.value).toBe('en');
    expect(saved.options[0]!.textContent).toBe(named);
  } finally { await loadLanguage('en'); }
});
it('keeps each field\'s label and control at the top of its cell, beside the taller phone field too', () => {
  view(<MemberForm member={member} householdId={homeId}/>);
  for (const name of ['First name', 'Last name', 'Email']) expect(screen.getByLabelText(name).closest('label')?.classList).toContain('content-start');
});
it('leaves the language out of a new member, who follows the gym\'s', async () => {
  view(<MemberForm householdId={homeId}/>);
  expect(screen.queryByLabelText('Language')).toBeNull();
  fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'New' } });
  fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Person' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create member' }));
  await waitFor(() => expect(memberRequest).toHaveBeenCalledWith(expect.anything(), '/api/members', 'POST', expect.not.objectContaining({ language: expect.anything() })));
});
