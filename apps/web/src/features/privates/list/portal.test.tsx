// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import type { HouseholdPrivateBooking as PrivateBooking } from '@plaingym/shared/contracts';
import { ApiError } from '../../../lib/api.js';
import { portalTestCache, stubHouseholdLists } from '../../portal/household/test-cache.test-helper.js';
import { PortalPrivatesPage, type PortalPrivatesClient } from './portal.js';

vi.mock('../../../app/context.js', () => ({ useBootstrap: () => ({ data: { gym: { id: 'gym', timezone: 'UTC' }, session: { userId: 'user' } }, isPending: false, isError: false }) }));
beforeEach(() => { stubHouseholdLists(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const id = (n: number) => `0194a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const now = new Date('2027-03-08T12:00:00Z');
const hours = (count: number) => count * 3_600_000;
function booking(n: number, startsIn: number, extra: Partial<PrivateBooking> = {}): PrivateBooking {
  const startsAt = new Date(now.getTime() + hours(startsIn));
  return { id: id(n), memberId: id(100), memberFirstName: 'Robin', memberLastName: 'Lee', instructorId: id(200), instructorDisplayName: 'Ana Coach',
    lessonTypeId: id(300), lessonTypeName: 'Lesson ' + n, startsAt: startsAt.toISOString(), endsAt: new Date(startsAt.getTime() + hours(1)).toISOString(),
    status: 'confirmed', payment: 'credit', amountCents: 8000, currency: 'USD', invoiceId: null, holdExpiresAt: null,
    cutoffAt: new Date(startsAt.getTime() - hours(24)).toISOString(), cancelReturned: null, revision: 1, creditExpired: false, ...extra };
}
function mount(rows: PrivateBooking[], more = false) {
  const client = {
    list: vi.fn(async () => ({ rows, more })),
    cancel: vi.fn(async (_scope: unknown, bookingId: string) => ({ booking: { ...rows.find(row => row.id === bookingId)!, status: 'cancelled' as const, cancelReturned: true }, outcome: 'returned' as const })),
  };
  const cache = portalTestCache('gym', 'user', 'household', { defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={cache}><PortalPrivatesPage client={client as unknown as PortalPrivatesClient} now={() => now} /></QueryClientProvider>);
  return client;
}
const card = (name: string) => screen.getByText(new RegExp(name + ' with')).closest('li') as HTMLElement;

describe('portal private lessons', () => {
  it('lists upcoming and past lessons, with cancel only before each cutoff', async () => {
    mount([booking(1, 48), booking(2, 10), booking(3, -48, { status: 'attended' }),
      booking(4, 72, { status: 'cancelled', cancelReturned: false, payment: 'invoice' })]);
    const section = async (name: string) => (await screen.findByRole('heading', { name })).closest('section') as HTMLElement;
    const upcoming = await section('Upcoming'), past = await section('Past');
    expect(within(upcoming).getAllByText(/ with Ana Coach/).map(node => node.textContent)).toEqual(['Lesson 2 with Ana Coach', 'Lesson 1 with Ana Coach']);
    expect(within(past).getAllByText(/ with Ana Coach/).map(node => node.textContent).sort()).toEqual(['Lesson 3 with Ana Coach', 'Lesson 4 with Ana Coach']);
    expect(within(card('Lesson 1')).getByRole('button', { name: 'Cancel the lesson for Robin' })).toBeDefined();
    expect(within(card('Lesson 2')).queryByRole('button')).toBeNull();
    expect(within(card('Lesson 2')).getByText(/cutoff has passed/)).toBeDefined();
    expect(within(card('Lesson 3')).queryByRole('button')).toBeNull();
    expect(within(card('Lesson 4')).getByText('The cancellation came after the cutoff, so nothing was returned.')).toBeDefined();
  });
  it('cancels with the outcome, and explains a refusal', async () => {
    const client = mount([booking(1, 48), booking(2, 30, { payment: 'invoice' })]);
    await userEvent.click(await within(await screen.findByText(/Lesson 2 with/).then(node => node.closest('li') as HTMLElement)).findByRole('button', { name: /Cancel/ }));
    expect(within(screen.getByRole('dialog')).getByText('Nothing will be owed, and any payment for it will come back.')).toBeDefined();
    client.cancel.mockRejectedValueOnce(new ApiError(409, 'conflict', ['past_cutoff']));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel the lesson' }));
    expect(await within(screen.getByRole('dialog')).findByText(/cutoff has passed/)).toBeDefined();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Keep the lesson' }));
    await userEvent.click(within(card('Lesson 1')).getByRole('button', { name: /Cancel/ }));
    expect(within(screen.getByRole('dialog')).getByText('Your credit will come back.')).toBeDefined();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel the lesson' }));
    expect(client.cancel).toHaveBeenLastCalledWith(expect.anything(), id(1));
    expect(await screen.findByText('Lesson cancelled. Your credit is back.')).toBeDefined();
  });
  it('says when the credit had expired, and words a lesson another household paid for without its payment', async () => {
    const blank = { payment: null, amountCents: null, currency: null, creditExpired: null };
    const client = mount([booking(1, 48), booking(2, 30, blank), booking(3, -48, { status: 'cancelled', cancelReturned: true, ...blank }),
      booking(4, -72, { status: 'cancelled', cancelReturned: false })]);
    expect(within(await screen.findByText(/Lesson 3 with/).then(node => node.closest('li') as HTMLElement))
      .getByText('The credit or payment for it was returned.')).toBeDefined();
    // A credit kept may have had an expired or refunded pack, so it doesn't blame the cutoff.
    expect(within(card('Lesson 4')).getByText('The credit for it wasn\'t returned.')).toBeDefined();
    await userEvent.click(within(card('Lesson 2')).getByRole('button', { name: /Cancel/ }));
    expect(within(screen.getByRole('dialog')).getByText('The credit or payment for it will be returned.')).toBeDefined();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Keep the lesson' }));
    client.cancel.mockResolvedValueOnce({ booking: { ...booking(1, 48), status: 'cancelled', cancelReturned: false }, outcome: 'expired' } as never);
    await userEvent.click(within(card('Lesson 1')).getByRole('button', { name: /Cancel/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel the lesson' }));
    expect(await screen.findByText('Lesson cancelled. The credit had expired, so it wasn\'t returned.')).toBeDefined();
    // Another household's lesson: the answer says only `cancelled`, and the screen reads what the booking recorded.
    client.cancel.mockResolvedValueOnce({ booking: { ...booking(2, 30, blank), status: 'cancelled', cancelReturned: true }, outcome: 'cancelled' } as never);
    await userEvent.click(within(card('Lesson 2')).getByRole('button', { name: /Cancel/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel the lesson' }));
    expect(await screen.findByText('Lesson cancelled. The credit or payment for it was returned.')).toBeDefined();
  });
  it('words a kept or expired cancellation of another household\'s lesson without its payment', async () => {
    const blank = { payment: null, amountCents: null, currency: null, creditExpired: null };
    const client = mount([booking(1, 48, blank), booking(2, -72, { status: 'cancelled', cancelReturned: false, ...blank })]);
    expect(within(await screen.findByText(/Lesson 2 with/).then(node => node.closest('li') as HTMLElement))
      .getByText('The credit or payment for it wasn\'t returned.')).toBeDefined();
    client.cancel.mockResolvedValueOnce({ booking: { ...booking(1, 48, blank), status: 'cancelled', cancelReturned: false }, outcome: 'cancelled' } as never);
    await userEvent.click(within(card('Lesson 1')).getByRole('button', { name: /Cancel/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel the lesson' }));
    expect(await screen.findByText('Lesson cancelled. The credit or payment for it wasn\'t returned.')).toBeDefined();
  });
  it('previews a credit whose pack has expired, and reads it as expired once cancelled', async () => {
    mount([booking(1, 48, { creditExpired: true }), booking(2, -72, { status: 'cancelled', cancelReturned: false, creditExpired: true })]);
    expect(within(await screen.findByText(/Lesson 2 with/).then(node => node.closest('li') as HTMLElement))
      .getByText('The credit had expired, so it wasn\'t returned.')).toBeDefined();
    await userEvent.click(within(card('Lesson 1')).getByRole('button', { name: /Cancel/ }));
    expect(within(screen.getByRole('dialog')).getByText('The credit\'s pack has expired, so the credit won\'t come back.')).toBeDefined();
  });
  it('says a cash-paid lesson\'s payment comes back, not that it is refunded in full', async () => {
    const cash = booking(1, 48, { payment: 'invoice' });
    const client = mount([cash]);
    client.cancel.mockResolvedValueOnce({ booking: { ...cash, status: 'cancelled', cancelReturned: true }, outcome: 'refunded' } as never);
    await userEvent.click(await within(await screen.findByText(/Lesson 1 with/).then(node => node.closest('li') as HTMLElement)).findByRole('button', { name: /Cancel/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel the lesson' }));
    expect(await screen.findByText('Lesson cancelled. Any payment for it comes back.')).toBeDefined();
    expect(screen.queryByText(/refunded in full/)).toBeNull();
  });
  it('says when older lessons aren\'t shown', async () => {
    mount([booking(1, 48)], true);
    expect(await screen.findByText('Older private lessons aren\'t shown.')).toBeDefined();
  });
});
