// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Member } from '@plaingym/shared/contracts';
import { LeaderboardHiddenControl, StaffLeaderboardHidden } from './leaderboard.js';

const request = vi.hoisted(() => vi.fn());
vi.mock('./api.js', () => ({ memberRequest: request }));

afterEach(() => { cleanup(); request.mockReset(); });
const member = { id: '00000000-0000-7000-8000-000000000001', firstName: 'Ada', lastName: 'Lovelace', leaderboardHidden: false, revision: 4 } as Member;
function renderStaff(record: Member) {
  return render(<QueryClientProvider client={new QueryClient()}><StaffLeaderboardHidden member={record} /></QueryClientProvider>);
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

it('reads an absent flag as shown', () => {
  const record: Partial<Member> = { ...member };
  delete record.leaderboardHidden;
  renderStaff(record as Member);
  expect(screen.getByText('Ada Lovelace can appear on the gym\'s check-in leaderboard.')).toBeDefined();
  expect(screen.getByRole('button', { name: 'Hide from the leaderboard' })).toBeDefined();
});

it('says when a change could not be saved', async () => {
  const onChange = vi.fn().mockRejectedValue(new Error('conflict'));
  render(<LeaderboardHiddenControl hidden={false} onChange={onChange} />);
  expect(screen.getByText(/^Your first name and last initial can appear/)).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Hide from the leaderboard' }));
  expect(await screen.findByRole('alert')).toBeDefined();
  expect(onChange).toHaveBeenCalledWith(true);
});
