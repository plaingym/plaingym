// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Member } from '@plaingym/shared/contracts';
import { LeaderboardChoices, StaffLeaderboardChoices } from './leaderboard.js';

const request = vi.hoisted(() => vi.fn());
vi.mock('./api.js', () => ({ memberRequest: request }));

afterEach(() => { cleanup(); request.mockReset(); });
const member = { id: '00000000-0000-7000-8000-000000000001', firstName: 'Ada', lastName: 'Lovelace', leaderboardHidden: false, leaderboardPhoto: false, revision: 4 } as Member;
function renderStaff(record: Member) {
  return render(<QueryClientProvider client={new QueryClient()}><StaffLeaderboardChoices member={record} /></QueryClientProvider>);
}

it('lets staff hide a member with the member update and its revision', async () => {
  request.mockResolvedValue({ data: { ...member, leaderboardHidden: true, revision: 5 } });
  renderStaff(member);
  expect(screen.getByText('Ada Lovelace can appear on the gym\'s check-in leaderboard.')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Hide from the leaderboard' }));
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  expect(request.mock.calls[0]!.slice(1)).toEqual([`/api/members/${member.id}`, 'PATCH', { leaderboardHidden: true, revision: 4 }]);
});

it('shows a hidden member and puts them back with one tap', async () => {
  request.mockResolvedValue({ data: member });
  renderStaff({ ...member, leaderboardHidden: true });
  expect(screen.getByText('Ada Lovelace is hidden from the gym\'s check-in leaderboard.')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Show on the leaderboard' }));
  await waitFor(() => expect(request.mock.calls[0]![3]).toEqual({ leaderboardHidden: false, revision: 4 }));
});

it('lets staff turn a member\'s photo off', async () => {
  request.mockResolvedValue({ data: member });
  renderStaff({ ...member, leaderboardPhoto: true });
  expect(screen.getByText('Ada Lovelace\'s photo can show on the leaderboard while they have one.')).toBeDefined();
  // The button names the member, so it wraps a long name instead of widening the page.
  expect(screen.getByRole('button', { name: 'Stop showing Ada Lovelace\'s photo' }).matches('[data-name-wrap]')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Stop showing Ada Lovelace\'s photo' }));
  await waitFor(() => expect(request.mock.calls[0]![3]).toEqual({ leaderboardPhoto: false, revision: 4 }));
});

it('offers staff no way to turn a photo on', () => {
  renderStaff(member);
  expect(screen.getByText('Ada Lovelace\'s photo isn\'t shown on the leaderboard.')).toBeDefined();
  expect(screen.queryByRole('button', { name: /photo/ })).toBeNull();
  expect(screen.getAllByRole('button').map(button => button.getAttribute('aria-label') ?? button.textContent))
    .toEqual(['More about Leaderboard', 'Hide from the leaderboard']);
});

it('reads absent flags as shown without a photo', () => {
  const record: Partial<Member> = { ...member };
  delete record.leaderboardHidden; delete record.leaderboardPhoto;
  renderStaff(record as Member);
  expect(screen.getByText('Ada Lovelace can appear on the gym\'s check-in leaderboard.')).toBeDefined();
  expect(screen.getByText('Ada Lovelace\'s photo isn\'t shown on the leaderboard.')).toBeDefined();
  expect(screen.getByRole('button', { name: 'Hide from the leaderboard' })).toBeDefined();
});

it('lets a member opt in to showing their own photo beside the hide switch', async () => {
  const onPhotoChange = vi.fn().mockResolvedValue(undefined), onHiddenChange = vi.fn();
  render(<LeaderboardChoices hidden={false} showPhoto={false} onHiddenChange={onHiddenChange} onPhotoChange={onPhotoChange} />);
  expect(screen.getByRole('button', { name: 'Hide from the leaderboard' })).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Show my photo on the leaderboard' }));
  await waitFor(() => expect(onPhotoChange).toHaveBeenCalledWith(true));
  expect(onHiddenChange).not.toHaveBeenCalled();
});

it('shows another adult\'s choices without switches', () => {
  render(<LeaderboardChoices hidden showPhoto name="Alex Rivera" readOnly onHiddenChange={vi.fn()} onPhotoChange={vi.fn()} />);
  expect(screen.getByText('Alex Rivera is hidden from the gym\'s check-in leaderboard.')).toBeDefined();
  expect(screen.getByText('Alex Rivera\'s photo can show on the leaderboard while they have one.')).toBeDefined();
  expect(screen.getByText('Alex Rivera decides these themselves.')).toBeDefined();
  expect(screen.queryAllByRole('button')).toEqual([]);
});

it('tells a child\'s own login who decides its choices', () => {
  render(<LeaderboardChoices hidden={false} showPhoto={false} readOnly />);
  expect(screen.getByText('Your photo isn\'t shown on the leaderboard; your initials show instead.')).toBeDefined();
  expect(screen.getByText('Your household\'s account holder decides these for you.')).toBeDefined();
  expect(screen.queryAllByRole('button')).toEqual([]);
});

it('says when a change could not be saved', async () => {
  const onHiddenChange = vi.fn().mockRejectedValue(new Error('conflict'));
  render(<LeaderboardChoices hidden={false} onHiddenChange={onHiddenChange} />);
  expect(screen.getByText(/^Your first name and last initial can appear/)).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Hide from the leaderboard' }));
  expect(await screen.findByRole('alert')).toBeDefined();
  expect(onHiddenChange).toHaveBeenCalledWith(true);
});
