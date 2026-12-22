// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type { Member } from '@plaingym/shared/contracts';
import { ApiError } from '../../lib/api.js';
import { AnnouncementOptOut } from './announcement-opt-out.js';

const request = vi.hoisted(() => vi.fn());
vi.mock('./api.js', () => ({ memberRequest: request }));

afterEach(() => { cleanup(); request.mockReset(); });
const member = { id: '00000000-0000-7000-8000-000000000001', firstName: 'Ada', lastName: 'Lovelace', revision: 4 } as Member;
const held = (household: boolean, elsewhere: boolean): Member => ({ ...member, announcementOptOut: { household, elsewhere } });
/** The profile's own read, so a save's reload changes what the panel shows. */
function Profile({ read, manage }: { read: () => Member; manage: boolean }) {
  const query = useQuery({ queryKey: ['members', 'profile'], queryFn: async () => read() });
  return query.data ? <AnnouncementOptOut member={query.data} manage={manage}/> : <p>Loading</p>;
}
async function view(read: () => Member, manage = true) {
  const shown = render(<QueryClientProvider client={new QueryClient()}><Profile read={read} manage={manage}/></QueryClientProvider>);
  await waitFor(() => expect(screen.queryByText('Loading')).toBeNull());
  return shown;
}
const own = /this member, or someone in their household with the same address, opted out/;
const elsewhere = /held back: someone outside this household has the same address/;

it('shows nothing while no opt-out holds the address back', async () => {
  expect((await view(() => held(false, false))).container.textContent).toBe('');
  cleanup();
  expect((await view(() => member)).container.textContent).toBe('');
});

it('clears the opt-out only once staff confirm the person asked, with the member\'s revision', async () => {
  let current = held(true, false);
  request.mockImplementation(async () => { current = { ...held(false, false), revision: 5 }; return { data: current }; });
  await view(() => current);
  expect(screen.getByText(own)).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Clear the opt-out' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Clear the announcement opt-out?' }));
  const submit = dialog.getByRole<HTMLButtonElement>('button', { name: 'Clear the opt-out' });
  expect(submit.disabled).toBe(true);
  fireEvent.submit(submit.closest('form')!);
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('checkbox', { name: 'This person asked to get announcements again' }));
  fireEvent.click(submit);
  const status = await screen.findByText('Announcement opt-out cleared.');
  expect(request.mock.calls.map(call => call.slice(1))).toEqual([[`/api/members/${member.id}/announcement-opt-out/clear`, 'POST', { revision: 4 }]]);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText(own)).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(status));
});

it('says the address stays held back when another household opted out too', async () => {
  let current = held(true, true);
  request.mockImplementation(async () => { current = { ...held(false, true), revision: 5 }; return { data: current }; });
  await view(() => current);
  expect(screen.getByText(/so it stays held back after you clear this one/)).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Clear the opt-out' }));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.click(dialog.getByRole('checkbox'));
  fireEvent.click(dialog.getByRole('button', { name: 'Clear the opt-out' }));
  expect(await screen.findByText('Announcement opt-out cleared.')).toBeDefined();
  expect(screen.getByText(elsewhere)).toBeDefined();
  expect(screen.queryByRole('button')).toBeNull();
});

it('keeps the dialog open with the reason when the member changed meanwhile', async () => {
  request.mockRejectedValue(new ApiError(409, 'conflict'));
  await view(() => held(true, false));
  fireEvent.click(screen.getByRole('button', { name: 'Clear the opt-out' }));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.click(dialog.getByRole('checkbox'));
  fireEvent.click(dialog.getByRole('button', { name: 'Clear the opt-out' }));
  expect((await dialog.findByRole('alert')).textContent).toContain('These details changed.');
  expect(screen.getByText(own)).toBeDefined();
});

it.each([[true, own], [false, elsewhere]] as const)('gives no button to staff who can\'t edit members, or for another household\'s opt-out (own: %s)', async (household, line) => {
  await view(() => held(household, !household), !household);
  expect(screen.getByText(line)).toBeDefined();
  expect(screen.queryByRole('button')).toBeNull();
});
