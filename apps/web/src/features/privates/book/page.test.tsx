// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Member, PrivateBooking, PrivateBookingOptions, PrivateBookingRequest, PrivateOpenTime } from '@plaingym/shared/contracts';
import { adminNavigationGroups, visibleAdminNavigation } from '../../../app/admin-shell.js';
import { ApiError } from '../../../lib/api.js';
import { createRegistries } from '../../../lib/registries.js';
import type { PrivateBookingClient } from './api.js';
import { BookPrivateForm } from './page.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const id = (n: number) => `0194a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const timezone = 'America/New_York';
const startsAt = '2030-03-05T15:00:00.000Z', later = '2030-03-05T16:00:00.000Z';
const member = { id: id(1), firstName: 'Rae', lastName: 'Student' } as Member;
function fixture(credits = 0) {
  const options: PrivateBookingOptions = { memberId: member.id, lessonTypes: [
    { id: id(10), name: 'One-to-one', description: null, durationMinutes: 60, currency: 'USD', credits,
      instructors: [{ instructorId: id(20), displayName: 'Ana Coach', amountCents: 8000 }] },
    { id: id(11), name: 'Unstaffed', description: null, durationMinutes: 30, currency: 'USD', credits: 0, instructors: [] }] };
  const times: PrivateOpenTime[] = [
    { startsAt, instructors: [{ instructorId: id(20), displayName: 'Ana Coach', amountCents: 8000, currency: 'USD' }] },
    { startsAt: later, instructors: [{ instructorId: id(20), displayName: 'Ana Coach', amountCents: 8000, currency: 'USD' }] }];
  const booked = (pay: 'credit' | 'gym'): PrivateBooking => ({ id: id(30), memberId: member.id, memberFirstName: 'Rae', memberLastName: 'Student',
    instructorId: id(20), instructorDisplayName: 'Ana Coach', lessonTypeId: id(10), lessonTypeName: 'One-to-one', startsAt, endsAt: later,
    status: 'confirmed', payment: pay === 'credit' ? 'credit' : 'invoice', amountCents: 8000, currency: 'USD', invoiceId: pay === 'credit' ? null : id(40),
    holdExpiresAt: null, cutoffAt: '2030-03-04T15:00:00.000Z', cancelReturned: null, revision: 1 });
  const client = {
    members: vi.fn(async () => [member]),
    options: vi.fn(async () => options),
    openTimes: vi.fn(async () => times),
    book: vi.fn(async (input: PrivateBookingRequest) => booked(input.pay === 'credit' ? 'credit' : 'gym')),
  };
  return client as PrivateBookingClient & typeof client;
}
async function choose(client: ReturnType<typeof fixture>) {
  render(<BookPrivateForm timezone={timezone} client={client}/>);
  await userEvent.type(screen.getByRole('combobox', { name: 'Member' }), 'Rae');
  await userEvent.click(await screen.findByRole('option', { name: 'Rae Student' }));
  await userEvent.selectOptions(await screen.findByLabelText('Lesson type'), 'One-to-one');
  await userEvent.click(await screen.findByRole('radio', { name: '10:00 AM with Ana Coach, $80.00' }));
}

describe('book a private lesson', () => {
  it('books the chosen time with its instructor at the gym, and offers only lesson types with an instructor', async () => {
    const client = fixture();
    await choose(client);
    expect(screen.queryByRole('option', { name: 'Unstaffed' })).toBeNull();
    expect(screen.getByRole('radio', { name: '11:00 AM with Ana Coach, $80.00' })).toBeDefined();
    expect(screen.queryByRole('radio', { name: /credit/ })).toBeNull();
    expect((screen.getByRole('radio', { name: 'At the gym, with an open invoice' }) as HTMLInputElement).checked).toBe(true);
    expect(client.openTimes).toHaveBeenCalledWith(id(10), expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/));
    await userEvent.click(screen.getByRole('button', { name: 'Book lesson' }));
    expect(await screen.findByRole('status')).toHaveProperty('textContent', expect.stringContaining('Booked One-to-one with Ana Coach on'));
    expect(client.book).toHaveBeenCalledWith({ requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), memberId: member.id, lessonTypeId: id(10),
      instructorId: id(20), startsAt, pay: 'gym' });
    // The open times are read again once the lesson is booked.
    await waitFor(() => expect(client.openTimes).toHaveBeenCalledTimes(2));
  });

  it('pays with a credit when the member has one of the type', async () => {
    const client = fixture(2);
    await choose(client);
    const credit = screen.getByRole('radio', { name: 'With a private lesson credit (2 left)' }) as HTMLInputElement;
    expect(credit.checked).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Book lesson' }));
    await waitFor(() => expect(client.book).toHaveBeenCalledWith(expect.objectContaining({ pay: 'credit' })));
    expect(await screen.findByRole('radio', { name: 'With a private lesson credit (1 left)' })).toBeDefined();
  });

  it('says a time was just taken and reads the open times again', async () => {
    const client = fixture();
    client.book.mockRejectedValueOnce(new ApiError(409, 'private_booking_failed', ['time_taken']));
    await choose(client);
    await userEvent.click(screen.getByRole('button', { name: 'Book lesson' }));
    expect(await screen.findByText('That time was just taken. Pick another.')).toBeDefined();
    await waitFor(() => expect(client.openTimes).toHaveBeenCalledTimes(2));
    expect((screen.getByRole('button', { name: 'Book lesson' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('retries a failed request with the same request ID', async () => {
    const client = fixture();
    client.book.mockRejectedValueOnce(new ApiError(503, 'private_booking_failed'));
    await choose(client);
    await userEvent.click(screen.getByRole('button', { name: 'Book lesson' }));
    expect(await screen.findByText('Something went wrong. Try again.')).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: 'Book lesson' }));
    await waitFor(() => expect(client.book).toHaveBeenCalledTimes(2));
    expect(client.book.mock.calls[1]![0].requestId).toBe(client.book.mock.calls[0]![0].requestId);
  });

  it('has no menu entry of its own, so the menu names private lessons one way', () => {
    const session = { userId: id(99), displayName: 'Staff', roles: ['owner' as const], member: false };
    const entries = visibleAdminNavigation(createRegistries().adminNav.all(), session, ['privates']);
    expect(entries.some(entry => entry.href === '/admin/privates/book')).toBe(false);
    expect(entries.filter(entry => entry.href === '/admin/privates').map(entry => entry.labelKey)).toEqual(['privates/list:title']);
    // It sits with the gym's daily work, on or off.
    const gym = adminNavigationGroups(entries).find(group => group.id === 'gym')!;
    expect(gym.entries.map(entry => entry.href)).toContain('/admin/privates');
  });
});
