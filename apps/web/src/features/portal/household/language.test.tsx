// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { portalContracts, type PortalMember } from '@plaingym/shared/contracts';
import { loadLanguage } from '../../../lib/i18n.js';
import type { PortalScope } from './api.js';

const gym = vi.hoisted(() => ({ current: { language: 'en', languageSwitcher: undefined as boolean | undefined } }));
/** The language the server answered the page in. */
const answered = vi.hoisted(() => ({ current: undefined as string | undefined }));
const call = vi.hoisted(() => vi.fn());
vi.mock('../../../app/context.js', () => ({ useBootstrap: () => ({ data: { gym: gym.current, language: answered.current } }) }));
const scope = vi.hoisted(() => ({ key: ['portal', 'gym', 'user', 'household', 'home'], ready: true, moving: false, refreshing: false, settling: false,
  own: <T,>(answer: T) => answer, run: <T,>(operation: () => Promise<T>) => operation(), call }));
vi.mock('./api.js', () => ({ usePortalScope: () => scope }));
const { MemberLanguage, PortalLanguageChoice } = await import('./language.js');

afterEach(() => { cleanup(); call.mockReset(); gym.current = { language: 'en', languageSwitcher: undefined }; answered.current = undefined; });
const page = () => ({ pathname: '/portal/household', search: '?lang=en', hash: '', assign: vi.fn(), reload: vi.fn() });
const member = (overrides: Partial<PortalMember> = {}) => ({ id: '019ab4f0-0000-7000-8000-000000000002', firstName: 'Kim', lastName: 'Rivera', email: null, phone: null,
  dateOfBirth: '2016-06-01', photoKey: null, status: 'active', emergencyContacts: [], language: null, manageable: true, revision: 3,
  sms: { phoneE164: null, notices: null, announcements: null, optedOutAt: null }, ...overrides }) as PortalMember;
const wrap = (node: React.ReactNode, cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })) =>
  render(<QueryClientProvider client={cache}>{node}</QueryClientProvider>);

describe('the portal header\'s language switcher', () => {
  it('saves a signed-in member\'s own language with its revision, then reloads the portal in it', async () => {
    const own = member({ id: '019ab4f0-0000-7000-8000-000000000003', firstName: 'Alex', dateOfBirth: '1990-01-01', language: 'en' }), location = page();
    call.mockImplementation(async (contract: unknown, input?: { language: string | null }) => contract === portalContracts.profile
      ? { data: own, householdId: 'home' } : { data: { ...own, language: input!.language, revision: 4 }, householdId: 'home' });
    wrap(<PortalLanguageChoice memberId={own.id} location={location} />);
    const select = await screen.findByLabelText('Language') as HTMLSelectElement;
    expect(select.value).toBe('en');
    fireEvent.change(select, { target: { value: 'pt-BR' } });
    await waitFor(() => expect(location.assign).toHaveBeenCalledWith('/portal/household'));
    expect(call.mock.calls[1]).toEqual([portalContracts.changeMemberLanguage, { language: 'pt-BR', revision: 3 }, { memberId: own.id }]);
  });

  it.each([
    ['saved', 'pt-BR', 'pt-BR'],
    ['dropped for the gym\'s default', '', null],
  ])('shows the choice the browser keeps for a member with none saved as its own option, so it can be %s', async (_, value, language) => {
    const own = member({ dateOfBirth: '1990-01-01' }), location = page();
    answered.current = 'pt-BR';
    call.mockResolvedValue({ data: own, householdId: 'home' });
    wrap(<PortalLanguageChoice memberId={own.id} location={location} />);
    const select = await screen.findByLabelText('Language') as HTMLSelectElement;
    expect(select.selectedOptions[0]!.text).toBe('Português (this browser)');
    fireEvent.change(select, { target: { value } });
    await waitFor(() => expect(location.assign).toHaveBeenCalledWith('/portal/household'));
    expect(call.mock.calls[1]).toEqual([portalContracts.changeMemberLanguage, { language, revision: 3 }, { memberId: own.id }]);
  });

  it('shows a saved tag no pack has, in the menu and on the household page, and keeps it', async () => {
    const own = member({ dateOfBirth: '1990-01-01', language: 'xx-YY' });
    call.mockResolvedValue({ data: own, householdId: 'home' });
    wrap(<><PortalLanguageChoice memberId={own.id} location={page()} />
      <MemberLanguage member={own} scope={scope as unknown as PortalScope} self={false} pending={false} start={() => true} finish={vi.fn()} /></>);
    for (const label of ['Language', 'Language for Kim Rivera']) {
      const select = await screen.findByLabelText(label) as HTMLSelectElement;
      expect([select.value, select.selectedOptions[0]!.text], label).toEqual(['xx-YY', 'xx-YY']);
      fireEvent.change(select, { target: { value: 'xx-YY' } });
    }
    expect(call.mock.calls.filter(([contract]) => contract === portalContracts.changeMemberLanguage)).toEqual([]);
  });

  it.each([
    ['en', ['Language', 'Language for Kim Rivera'], 'Gym default; notices in Português (Brasil), chosen on a public form', 'Gym default (English)'],
    ['pt-BR', ['Idioma', 'Idioma de Kim Rivera'], 'Padrão da academia; avisos em Português (Brasil), idioma escolhido em um formulário público', 'Padrão da academia (English)'],
  ])('names the language chosen on a public form on the default option, in the menu and on the household page, in %s', async (shown, labels, named, plain) => {
    try {
      await loadLanguage(shown);
      for (const [leadLanguage, option] of [['pt-BR', named], [null, plain]] as const) {
        const own = member({ leadLanguage });
        call.mockResolvedValue({ data: own, householdId: 'home' });
        wrap(<><PortalLanguageChoice memberId={own.id} location={page()} />
          <MemberLanguage member={own} scope={scope as unknown as PortalScope} self={false} pending={false} start={() => true} finish={vi.fn()} /></>);
        for (const label of labels) {
          const select = await screen.findByLabelText(label) as HTMLSelectElement;
          expect([select.value, select.options[0]!.text], label).toEqual(['', option]);
        }
        cleanup();
      }
    } finally { await loadLanguage('en'); }
  });

  it('shows nothing to a child\'s own login, whose language the payer decides', async () => {
    const own = member({ manageable: false });
    call.mockResolvedValue({ data: own, householdId: 'home' });
    const { container } = wrap(<PortalLanguageChoice memberId={own.id} location={page()} />);
    await waitFor(() => expect(call).toHaveBeenCalledWith(portalContracts.profile, undefined, { memberId: own.id }));
    await waitFor(() => expect(container.querySelector('select')).toBeNull());
    expect(screen.queryByLabelText('Language')).toBeNull();
  });

  it('switches like a visitor for a payer who isn\'t on the roster', () => {
    const location = page();
    wrap(<PortalLanguageChoice memberId={null} location={location} />);
    fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'pt-BR' } });
    expect(location.assign).toHaveBeenCalledWith('/portal/household?lang=pt-BR');
    expect(call).not.toHaveBeenCalled();
  });

  it('is gone while the gym has the switcher off', () => {
    gym.current = { language: 'en', languageSwitcher: false };
    const { container } = wrap(<PortalLanguageChoice memberId="019ab4f0-0000-7000-8000-000000000003" location={page()} />);
    expect(container.innerHTML).toBe('');
    expect(call).not.toHaveBeenCalled();
  });
});

describe('a household member\'s language', () => {
  it('lets the payer set a child\'s and reads the household again, without reloading the payer\'s portal', async () => {
    const child = member(), location = page(), cache = new QueryClient(), finish = vi.fn();
    const invalidate = vi.spyOn(cache, 'invalidateQueries');
    call.mockResolvedValue({ data: { ...child, language: 'pt-BR', revision: 4 }, householdId: 'home' });
    wrap(<MemberLanguage member={child} scope={scope as unknown as PortalScope} self={false} pending={false} start={() => true} finish={finish} location={location} />, cache);
    const select = screen.getByLabelText('Language for Kim Rivera') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(select.options[0]!.text).toBe('Gym default (English)');
    fireEvent.change(select, { target: { value: 'pt-BR' } });
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: [...scope.key, 'household'] }));
    expect(call).toHaveBeenCalledWith(portalContracts.changeMemberLanguage, { language: 'pt-BR', revision: 3 }, { memberId: child.id });
    expect(finish).toHaveBeenCalled();
    expect(location.assign).not.toHaveBeenCalled();
    expect(location.reload).not.toHaveBeenCalled();
  });

  it('reloads into an adult\'s own new language, and says when a save failed', async () => {
    const adult = member({ firstName: 'Alex', dateOfBirth: '1990-01-01' }), location = page();
    call.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ data: { ...adult, language: 'pt-BR' }, householdId: 'home' });
    wrap(<MemberLanguage member={adult} scope={scope as unknown as PortalScope} self pending={false} start={() => true} finish={() => undefined} location={location} />);
    fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'pt-BR' } });
    expect((await screen.findByRole('alert')).textContent).toBe('The language wasn\'t saved. Try again.');
    fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'pt-BR' } });
    await waitFor(() => expect(location.assign).toHaveBeenCalledWith('/portal/household'));
  });

  it('waits while another change to the same member is being saved', () => {
    const child = member();
    wrap(<MemberLanguage member={child} scope={scope as unknown as PortalScope} self={false} pending start={() => false} finish={() => undefined} location={page()} />);
    expect((screen.getByLabelText('Language for Kim Rivera') as HTMLSelectElement).disabled).toBe(true);
  });
});
