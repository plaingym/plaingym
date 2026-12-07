// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { DemoPage } from './landing.js';
import { loadLanguage } from '../../lib/i18n.js';
import { instantLabel } from '../../lib/instant.js';
import { qrDataUrl } from '../../lib/qr.js';

const context = vi.hoisted(() => ({ mode: undefined as 'disabled' | 'entry' | 'sandbox' | 'showcase' | undefined, join: true, login: vi.fn(), pending: false, error: false,
  members: [] as { id: string; name: string }[], ranks: true }));
// The flavour switch has its own tests (`flavours.test.tsx`); here the gym's flavour has ranks, or (a fixture flavour) none.
vi.mock('./flavours.js', async (original) => ({ ...await original<typeof import('./flavours.js')>(), useDemoRanks: () => context.ranks,
  SwitchGymType: () => null }));
vi.mock('./notice.js', async (original) => ({ ...await original<typeof import('./notice.js')>(), useDemoMode: () => context.mode, useDemoJoin: () => context.join,
  useDemoExpiry: () => context.mode === 'sandbox' ? '2099-11-15T16:12:00.000Z' : undefined,
  useDemoLogin: () => ({ login: context.login, pending: context.pending, error: context.error }), useDemoMenu: () => ({ data: { members: context.members, website: false, privates: false } }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); context.join = true; context.login.mockReset(); context.pending = false; context.error = false; context.members = []; context.ranks = true; });

it.each(['disabled', undefined] as const)('shows a neutral sign-in route in %s mode', (mode) => {
  context.mode = mode;
  render(<DemoPage />);
  expect(screen.getByRole('heading', { level: 1, name: 'PlainGym demo' })).toBeDefined();
  expect(screen.getByRole('link', { name: 'Go to sign in' }).getAttribute('href')).toBe('/login');
  expect(screen.queryByRole('heading', { name: 'Owner' })).toBeNull();
  expect(screen.queryByText(/Start your own sample gym/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try the demo' })).toBeNull();
});
it('starts a sandbox with one-click roles, the test-card join walkthrough and the kiosk', () => {
  context.mode = 'sandbox';
  render(<DemoPage />);
  expect(screen.getByRole('heading', { level: 1, name: 'Your demo gym' })).toBeDefined();
  for (const role of ['owner', 'coach', 'student']) fireEvent.click(screen.getByRole('button', { name: `Sign in as ${role}` }));
  expect(context.login.mock.calls).toEqual([['owner'], ['coach'], ['student']]);
  expect(screen.getByText(/Alex Student's bookings, waitlist/)).toBeDefined();
  expect(screen.getByText(/QR code and paid invoices/)).toBeDefined();
  expect(screen.queryByText(/when this demo has/)).toBeNull();
  expect(screen.queryByText(/no test payments/)).toBeNull();
  expect(screen.getByRole('link', { name: 'Open the join page' }).getAttribute('href')).toBe('/join');
  expect(screen.getByText('4242 4242 4242 4242')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Open the demo outbox' }));
  expect(context.login).toHaveBeenLastCalledWith('owner', '/admin/outbox');
  expect(screen.getByRole('link', { name: 'Open the kiosk' }).getAttribute('href')).toBe('/kiosk');
  expect(screen.queryByRole('link', { name: 'Go to sign in' })).toBeNull();
  // The kiosk's sample household is shown on the kiosk's own search, not here; nobody has joined yet.
  expect(document.body.textContent).not.toMatch(/Marcus Rivera|2468/);
  expect(screen.queryByRole('heading', { name: 'Members who joined' })).toBeNull();
  const notice = screen.getByText(/Using it moves that time later/);
  expect(notice.textContent).toContain(instantLabel('2099-11-15T16:12:00.000Z'));
  expect(notice.textContent).toContain('Emails and texts stay in the demo outbox and uploads are disabled.');
  expect(notice).toBe(document.querySelector('main')?.firstElementChild?.lastElementChild);
  expect(notice.textContent).not.toContain('after 24 hours');
});
it('copies the test card without spaces and announces the result', async () => {
  context.mode = 'sandbox';
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  render(<DemoPage />);
  fireEvent.click(screen.getByRole('button', { name: /Copy test card/ }));
  expect(writeText).toHaveBeenCalledWith('4242424242424242');
  expect(await screen.findByText('Test card copied')).toBeDefined();
});
it('keeps the card selectable when clipboard access fails', async () => {
  context.mode = 'sandbox';
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Unavailable')) } });
  render(<DemoPage />);
  fireEvent.click(screen.getByRole('button', { name: /Copy test card/ }));
  expect(await screen.findByText('Select the card number to copy it')).toBeDefined();
  expect(screen.getByText('4242 4242 4242 4242').className).toContain('select-all');
});
it('keeps the showcase start page free of deletion notices', () => {
  context.mode = 'showcase';
  render(<DemoPage />);
  expect(screen.getByRole('heading', { level: 1, name: 'Your demo gym' })).toBeDefined();
  expect(screen.queryByText(/deleted|Inactivity|Expires:/)).toBeNull();
  expect(document.querySelector('[data-demo-deletion]')).toBeNull();
});
it.each(['showcase', 'sandbox'] as const)('offers a private copy on the start page only in the shared demo (%s)', (mode) => {
  context.mode = mode;
  render(<DemoPage />);
  const header = screen.getByRole('heading', { level: 1, name: 'Your demo gym' }).closest('.rounded-xl')!;
  expect(within(header as HTMLElement).queryByRole('button', { name: 'Make my own copy' }) !== null).toBe(mode === 'showcase');
  expect(screen.queryByText('This demo is shared. Make your own copy to change things.') !== null).toBe(mode === 'showcase');
});
it('offers the members who joined by name, as sign-in buttons', () => {
  context.mode = 'sandbox';
  context.members = [{ id: '019a0000-0000-7000-8000-0000000000aa', name: 'Riley Visitor' }, { id: '019a0000-0000-7000-8000-0000000000ab', name: 'Sam Joiner' }];
  render(<DemoPage />);
  expect(screen.getByRole('heading', { name: 'Members who joined' })).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Sign in as Sam Joiner' }));
  expect(context.login).toHaveBeenLastCalledWith({ member: '019a0000-0000-7000-8000-0000000000ab' });
  expect(screen.getByRole('button', { name: 'Sign in as Riley Visitor' })).toBeDefined();
});
it.each(['sandbox', 'showcase'] as const)('offers each gym screen as a link, with a QR code of the same address in a private copy only (%s)', (mode) => {
  context.mode = mode;
  render(<DemoPage />);
  const section = within(screen.getByRole('heading', { level: 2, name: 'Gym screens' }).closest('section')!);
  expect(section.getByText(mode === 'sandbox' ? 'Scan a code with a tablet, or open its link on a TV.'
    : 'Open a link to see a screen. In your own copy, each screen also has a QR code to scan with a tablet.')).toBeDefined();
  const screens = [['Gym display', 'display'], ['Creed or rules', 'creed'], ['Round timer', 'timer']] as const;
  expect(section.getAllByRole('link').map((link) => [link.textContent?.replace('→', ''), link.getAttribute('href')]))
    .toEqual(screens.map(([name, path]) => [name, `/api/demo/screens/${path}`]));
  expect(section.queryAllByRole('img')).toHaveLength(mode === 'sandbox' ? screens.length : 0);
  if (mode === 'sandbox') for (const [name, path] of screens)
    expect(section.getByRole('img', { name: `QR code for ${name}` }).getAttribute('src')).toBe(qrDataUrl(`${window.location.origin}/api/demo/screens/${path}`));
  // Only a private copy's timer can be started from a phone; the shared demo is read-only.
  expect(section.queryByText(/the owner can start the timer from a phone/) !== null).toBe(mode === 'sandbox');
});
it.each([
  ['en', 'Gym screens', ['Gym display', 'Creed or rules', 'Round timer']],
  ['pt-BR', 'Telas da academia', ['Tela da academia', 'Lema ou regras', 'Cronômetro de rounds']],
] as const)('names no discipline on the screen links of a gym of another flavour (%s)', async (language, heading, names) => {
  // A fixture flavour without ranks: not the default.
  context.mode = 'sandbox'; context.ranks = false;
  await loadLanguage(language);
  try {
    render(<DemoPage />);
    const section = within(screen.getByRole('heading', { level: 2, name: heading }).closest('section')!);
    expect(section.getAllByRole('link').map((link) => link.textContent?.replace('→', ''))).toEqual(names);
    expect(section.getByRole('link', { name: new RegExp(names[1]) }).getAttribute('href')).toBe('/api/demo/screens/creed');
    expect(document.body.textContent).not.toMatch(/BJJ|jiu|student creed|lema dos alunos/i);
  } finally { await loadLanguage('en'); }
});
it('asks for the leaderboard picture in the page\'s language, at an address of its own', async () => {
  context.mode = 'sandbox';
  await loadLanguage('pt-BR');
  try {
    render(<DemoPage />);
    const card = document.querySelector('[data-demo-leaderboard]')!;
    expect([...card.querySelectorAll('img[src^="/api/demo/leaderboard-picture/"]')].map((image) => [image.getAttribute('src'), image.getAttribute('srcset')]))
      .toEqual(['light', 'dark'].map((theme) => [`/api/demo/leaderboard-picture/${theme}-1x?language=pt-BR`,
        `/api/demo/leaderboard-picture/${theme}-1x?language=pt-BR 1x, /api/demo/leaderboard-picture/${theme}-2x?language=pt-BR 2x`]));
  } finally { await loadLanguage('en'); }
});
it.each(['sandbox', 'showcase'] as const)('features the leaderboard above the other gym screens, with its podium, link, styles and, in a private copy, code (%s)', (mode) => {
  context.mode = mode;
  render(<DemoPage />);
  const heading = screen.getByRole('heading', { level: 2, name: 'Weekly leaderboard' }), card = heading.closest('[data-demo-leaderboard]')!;
  const section = within(card as HTMLElement);
  // Before the other screens' card.
  const others = screen.getByRole('heading', { level: 2, name: 'Gym screens' });
  expect(heading.compareDocumentPosition(others) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const pictures = section.getAllByRole('img', { name: "The leaderboard's podium, with sample members' avatars" });
  expect(pictures.map((image) => [image.getAttribute('src'), image.getAttribute('srcset'), image.className.includes('dark:hidden')])).toEqual([
    ['/api/demo/leaderboard-picture/light-1x', '/api/demo/leaderboard-picture/light-1x 1x, /api/demo/leaderboard-picture/light-2x 2x', true],
    ['/api/demo/leaderboard-picture/dark-1x', '/api/demo/leaderboard-picture/dark-1x 1x, /api/demo/leaderboard-picture/dark-2x 2x', false]]);
  expect(section.getByText(/Members who opt in show their own photo/)).toBeDefined();
  expect(section.getByRole('link', { name: 'Open the leaderboard' }).getAttribute('href')).toBe('/api/demo/screens/leaderboard');
  expect(section.queryByRole('img', { name: 'QR code for Weekly leaderboard' })?.getAttribute('src'))
    .toBe(mode === 'sandbox' ? qrDataUrl(`${window.location.origin}/api/demo/screens/leaderboard`) : undefined);
  const styles = within(section.getByRole('navigation', { name: 'Try each style' }));
  expect(styles.getAllByRole('link').map((link) => [link.textContent?.replace('→', ''), link.getAttribute('href')])).toEqual(
    [['List', 'list'], ['Podium', 'podium'], ['Pips', 'pips'], ['Week grid', 'week_grid'], ['Race', 'race'], ['Gym pulse', 'pulse']]
      .map(([name, style]) => [name, `/api/demo/screens/leaderboard?style=${style}`]));
  // The student's photo switch; the shared demo can't change it.
  expect(section.getByText(/open Household and choose Stop showing my photo/).textContent?.startsWith('In your own copy')).toBe(mode === 'showcase');
});
it('uses one control style: navigation is a full-width menu link, signing in is a button', () => {
  context.mode = 'sandbox';
  render(<DemoPage />);
  for (const link of screen.getAllByRole('link')) {
    expect(link.className).toContain('w-full');
    expect(link.className).not.toContain('underline');
  }
  for (const name of ['Sign in as owner', 'Open the demo outbox']) expect(screen.getByRole('button', { name }).className).toContain('w-full');
});
it('replaces the join steps when joining is unavailable, keeping student invoices, roles and kiosk', () => {
  context.mode = 'sandbox'; context.join = false;
  render(<DemoPage />);
  expect(screen.getByText("Joining online isn't available in this demo gym right now.")).toBeDefined();
  expect(screen.getByText(/paid invoices/)).toBeDefined();
  expect(screen.queryByText(/join as a new member with a test card/)).toBeNull();
  expect(screen.queryByRole('link', { name: 'Open the join page' })).toBeNull();
  expect(screen.queryByText('4242 4242 4242 4242')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Open the demo outbox' })).toBeNull();
  for (const role of ['owner', 'coach', 'student']) expect(screen.getByRole('button', { name: `Sign in as ${role}` })).toBeDefined();
  expect(screen.getByRole('link', { name: 'Open the kiosk' }).getAttribute('href')).toBe('/kiosk');
});
it('disables the sandbox sign-ins while one is pending, leaving failures to the banner', () => {
  context.mode = 'sandbox'; context.pending = true; context.error = true;
  render(<DemoPage />);
  expect(screen.queryByRole('alert')).toBeNull();
  for (const name of ['Sign in as owner', 'Sign in as coach', 'Sign in as student', 'Open the demo outbox'])
    expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
});
it.each(['sandbox', 'showcase'] as const)('offers the ranks step in a gym with ranks (%s)', (mode) => {
  context.mode = mode;
  render(<DemoPage />);
  expect(screen.getByRole('heading', { name: 'Ranks and promotions' })).toBeDefined();
  expect(screen.queryByRole('heading', { name: 'Class packs and attendance' })).toBeNull();
  expect(screen.getByText(/rank progress/)).toBeDefined();
  expect(screen.getByText('Open the schedule, take attendance, and record promotions.')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Open ranks and promotions' }));
  expect(context.login).toHaveBeenLastCalledWith('owner', '/admin/ranks');
});
it.each(['sandbox', 'showcase'] as const)('offers class packs and attendance in place of the ranks step in a gym without ranks (%s)', (mode) => {
  // A fixture flavour without ranks, as the discovery of a rankless gym answers.
  context.mode = mode; context.ranks = false;
  render(<DemoPage />);
  expect(screen.queryByRole('heading', { name: 'Ranks and promotions' })).toBeNull();
  expect(screen.queryByText(/rank|promotion/i)).toBeNull();
  expect(screen.getByRole('heading', { name: 'Class packs and attendance' })).toBeDefined();
  expect(screen.getByText("Explore Alex Student's bookings, waitlist, attendance, check-in QR code and paid invoices.")).toBeDefined();
  expect(screen.getByText('Open the schedule and take attendance.')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Open plans and class packs' }));
  fireEvent.click(screen.getByRole('button', { name: 'Open attendance reports' }));
  expect(context.login.mock.calls).toEqual([['owner', '/admin/billing/plans'], ['owner', '/admin/reports']]);
  // The step's buttons wait with the other sign-ins.
  cleanup(); context.pending = true;
  render(<DemoPage />);
  for (const name of ['Open plans and class packs', 'Open attendance reports'])
    expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
});
