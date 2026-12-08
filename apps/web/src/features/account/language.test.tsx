// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AccountSummary } from '@plaingym/shared/contracts';
import type { AccountClient } from './client.js';

const gym = vi.hoisted(() => ({ current: { language: 'en', languageSwitcher: undefined as boolean | undefined } }));
/** The language the server answered the page in. */
const answered = vi.hoisted(() => ({ current: undefined as string | undefined }));
vi.mock('../../app/context.js', () => ({ useBootstrap: () => ({ data: { gym: gym.current, language: answered.current } }) }));
const { LanguageSelect, StaffLanguageChoice, VisitorLanguageChoice, languageAddress, openInAnsweredLanguage } = await import('./language.js');

afterEach(() => { cleanup(); vi.restoreAllMocks(); gym.current = { language: 'en', languageSwitcher: undefined }; answered.current = undefined; });
const page = (search = '', hash = '') => ({ pathname: '/portal/schedule', search, hash, assign: vi.fn(), reload: vi.fn() });
const options = () => (screen.getByRole('combobox') as HTMLSelectElement).options;
const summary: AccountSummary = { email: 'owner@example.test', password: true, googleLinked: false, roles: ['owner'], households: [],
  pendingEmail: null, emailChange: 'available', emailChangeProof: 'password', language: null };
function staff(account: AccountSummary, changeLanguage: AccountClient['changeLanguage'] = vi.fn(async (language: string | null) => ({ language }))) {
  const client = { summary: vi.fn(async () => account), requestEmailChange: vi.fn(), changePassword: vi.fn(), changeLanguage } as AccountClient, location = page('?lang=en');
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <StaffLanguageChoice userId="019ab4f0-0000-7000-8000-000000000001" client={client} location={location} /></QueryClientProvider>);
  return { client, location };
}

describe('the language choices', () => {
  it('offers the gym\'s default, naming its language, then every shipped pack in its own name', () => {
    gym.current = { language: 'pt-BR', languageSwitcher: undefined };
    const change = vi.fn();
    render(<LanguageSelect label="Language" value={null} onChange={change} />);
    expect([...options()].map(option => [option.value, option.text, option.lang])).toEqual([
      ['', 'Gym default (Português (Brasil))', ''], ['en', 'English', 'en'], ['pt-BR', 'Português (Brasil)', 'pt-BR']]);
    fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'en' } });
    fireEvent.change(screen.getByLabelText('Language'), { target: { value: '' } });
    expect(change.mock.calls).toEqual([['en'], [null]]);
  });

  it('names a stored tag no pack has, and shows it chosen', () => {
    render(<LanguageSelect label="Language" value="xx-YY" onChange={vi.fn()} />);
    // Its text is only the tag, so it claims no language of its own.
    expect([...options()].map(option => [option.value, option.text, option.lang])).toEqual([
      ['', 'Gym default (English)', ''], ['xx-YY', 'xx-YY', ''], ['en', 'English', 'en'], ['pt-BR', 'Português (Brasil)', 'pt-BR']]);
    expect((screen.getByLabelText('Language') as HTMLSelectElement).value).toBe('xx-YY');
  });

  it('loads a signed-in destination as a new page only when it is answered in another language than this one', () => {
    const location = { replace: vi.fn() };
    expect(openInAnsweredLanguage(undefined, '/portal', location)).toBe(false);
    expect(openInAnsweredLanguage('en', '/portal', location)).toBe(false);
    expect(openInAnsweredLanguage('pt-BR', '/portal', location)).toBe(true);
    expect(location.replace.mock.calls).toEqual([['/portal']]);
  });

  it('builds the page\'s address with a visitor\'s choice, or without one', () => {
    expect(languageAddress(page('?view=week&lang=en', '#today'), 'pt-BR')).toBe('/portal/schedule?view=week&lang=pt-BR#today');
    expect(languageAddress(page('?lang=pt-BR&view=week'))).toBe('/portal/schedule?view=week');
    expect(languageAddress(page('?lang=pt-BR'))).toBe('/portal/schedule');
  });
});

describe('a visitor\'s switcher', () => {
  it('reloads the page with the chosen language for the server to keep, and offers no gym default', () => {
    const location = page('?next=1');
    render(<VisitorLanguageChoice location={location} />);
    expect([...options()].map(option => option.value)).toEqual(['en', 'pt-BR']);
    expect((screen.getByLabelText('Language') as HTMLSelectElement).value).toBe('en');
    fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'pt-BR' } });
    expect(location.assign).toHaveBeenCalledWith('/portal/schedule?next=1&lang=pt-BR');
    expect((screen.getByLabelText('Language') as HTMLSelectElement).disabled).toBe(true);
  });

  it('marks only the sign-in page\'s choice as one to keep after signing in, under both cookie names, for an hour', () => {
    const written = vi.spyOn(document, 'cookie', 'set');
    render(<VisitorLanguageChoice location={page()} />);
    fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'pt-BR' } });
    expect(written).not.toHaveBeenCalled();
    cleanup();
    const location = page();
    render(<VisitorLanguageChoice location={location} signIn />);
    fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'pt-BR' } });
    expect(written.mock.calls).toEqual([['lang_choice=pt-BR; Path=/; Max-Age=3600; SameSite=Lax'],
      ['__Host-lang_choice=pt-BR; Path=/; Max-Age=3600; SameSite=Lax; Secure']]);
    // The mark is in place before the page leaves.
    expect(written.mock.invocationCallOrder[1]!).toBeLessThan(location.assign.mock.invocationCallOrder[0]!);
  });

  it('is gone while the gym has the switcher off', () => {
    gym.current = { language: 'en', languageSwitcher: false };
    const { container } = render(<VisitorLanguageChoice location={page()} />);
    expect(container.innerHTML).toBe('');
  });
});

describe('a staff user\'s own language in the account menu', () => {
  it('saves only their own choice, then reloads the admin without the switcher\'s address', async () => {
    const { client, location } = staff(summary);
    const select = await screen.findByLabelText('Language') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(screen.getByText('Only you see the admin in this language.')).toBeDefined();
    fireEvent.change(select, { target: { value: 'pt-BR' } });
    await waitFor(() => expect(location.assign).toHaveBeenCalledWith('/portal/schedule'));
    expect(client.changeLanguage).toHaveBeenCalledWith('pt-BR');
    expect(select.disabled).toBe(true);
  });

  it('shows a saved tag no pack has, and writes nothing until another is chosen', async () => {
    const { client } = staff({ ...summary, language: 'xx-YY' });
    const select = await screen.findByLabelText('Language') as HTMLSelectElement;
    expect([select.value, select.selectedOptions[0]!.text]).toEqual(['xx-YY', 'xx-YY']);
    fireEvent.change(select, { target: { value: 'xx-YY' } });
    expect(client.changeLanguage).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(client.changeLanguage).toHaveBeenCalledExactlyOnceWith(null));
  });

  it('says when the save failed and stays on the page', async () => {
    const { location } = staff({ ...summary, language: 'pt-BR' }, vi.fn(async () => { throw new Error('offline'); }));
    const select = await screen.findByLabelText('Language') as HTMLSelectElement;
    expect(select.value).toBe('pt-BR');
    fireEvent.change(select, { target: { value: '' } });
    expect((await screen.findByRole('alert')).textContent).toBe('The language wasn\'t saved. Try again.');
    expect(location.assign).not.toHaveBeenCalled();
    expect(location.reload).not.toHaveBeenCalled();
  });

  it.each([
    ['saved', 'pt-BR', 'pt-BR'],
    ['dropped for the gym\'s default', '', null],
  ])('shows the choice the browser keeps while none is saved as its own option, so it can be %s', async (_, value, language) => {
    answered.current = 'pt-BR';
    const { client, location } = staff(summary);
    const select = await screen.findByLabelText('Language') as HTMLSelectElement;
    expect([...select.options].map(option => [option.text, option.lang])).toEqual([['Gym default (English)', ''],
      ['Português (this browser)', ''], ['English', 'en'], ['Português (Brasil)', 'pt-BR']]);
    expect(select.selectedOptions[0]!.text).toBe('Português (this browser)');
    fireEvent.change(select, { target: { value } });
    await waitFor(() => expect(location.assign).toHaveBeenCalledWith('/portal/schedule'));
    expect(client.changeLanguage).toHaveBeenCalledExactlyOnceWith(language);
    expect(select.value).toBe(value);
    // The new page is answered with the saved language, or the gym's, the browser's choice gone.
    cleanup();
    answered.current = language ?? 'en';
    staff({ ...summary, language });
    const next = await screen.findByLabelText('Language') as HTMLSelectElement;
    expect([next.value, next.options.length]).toEqual([value, 3]);
  });

  it.each([
    ['the gym\'s own language', 'pt-BR', 'pt-BR', null, ''],
    ['English, for a gym in a language no pack has', 'xx-YY', 'en', null, ''],
    ['a saved language, whatever the page was asked for in', 'en', 'pt-BR', 'en', 'en'],
  ])('reads no kept choice in %s', async (_, language, page, saved, chosen) => {
    gym.current = { language, languageSwitcher: undefined };
    answered.current = page;
    staff({ ...summary, language: saved });
    expect((await screen.findByLabelText('Language') as HTMLSelectElement).value).toBe(chosen);
  });

  it('shows nothing for a login without staff roles here', async () => {
    const without: Partial<AccountSummary> = { ...summary, roles: [] };
    delete without.language;
    const { client } = staff(without as AccountSummary);
    await waitFor(() => expect(client.summary).toHaveBeenCalled());
    expect(screen.queryByLabelText('Language')).toBeNull();
  });
});
