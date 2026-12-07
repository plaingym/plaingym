// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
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
    cutoffAt: new Date(startsAt.getTime() - hours(24)).toISOString(), cancelReturned: null, revision: 1, creditExpired: false,
    creditExpiresAt: null, creditWithheld: false, ...extra };
}
/** A lesson another household paid for, as the server answers it: no payment, no credit fields, no `cancelReturned`. */
const blank = { payment: null, amountCents: null, currency: null, cancelReturned: null, creditExpired: null, creditExpiresAt: null, creditWithheld: null };
function mount(rows: PrivateBooking[], more = false) {
  const client = {
    list: vi.fn(async () => ({ rows, more })),
    cancel: vi.fn(async (_scope: unknown, bookingId: string) => ({ booking: { ...rows.find(row => row.id === bookingId)!, status: 'cancelled' as const, cancelReturned: true }, outcome: 'returned' as const })),
  };
  const cache = portalTestCache('gym', 'user', 'household', { defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={cache}><PortalPrivatesPage client={client as unknown as PortalPrivatesClient} now={() => now} /></QueryClientProvider>);
  return { ...client, cache, reread: () => act(() => cache.invalidateQueries({ predicate: query => query.queryKey.includes('privates') })) };
}
const unreadTitle = 'The list couldn\'t be loaded again';
const cancelNamed = { name: 'Cancel the lesson for Robin' };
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
  it('says when the credit had expired, and that a credit kept otherwise wasn\'t returned', async () => {
    const client = mount([booking(1, 48), booking(4, -72, { status: 'cancelled', cancelReturned: false }),
      // The lot had expired too, but the server says this cancellation wouldn't have given it back (late, or a refunded pack).
      booking(5, -96, { status: 'cancelled', cancelReturned: false, creditExpired: false, creditExpiresAt: new Date(now.getTime() - hours(200)).toISOString() })]);
    // A credit kept may have had an expired or refunded pack, so it doesn't blame the cutoff.
    expect(within(await screen.findByText(/Lesson 4 with/).then(node => node.closest('li') as HTMLElement))
      .getByText('The credit for it wasn\'t returned.')).toBeDefined();
    expect(within(card('Lesson 5')).getByText('The credit for it wasn\'t returned.')).toBeDefined();
    expect(within(card('Lesson 5')).queryByText(/expired/)).toBeNull();
    client.cancel.mockResolvedValueOnce({ booking: { ...booking(1, 48), status: 'cancelled', cancelReturned: false, creditExpired: true }, outcome: 'expired' } as never);
    await userEvent.click(within(card('Lesson 1')).getByRole('button', { name: /Cancel/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel the lesson' }));
    expect(await screen.findByText('Lesson cancelled. The credit had expired, so it wasn\'t returned.')).toBeDefined();
  });
  it('says only that another household\'s lesson is cancelled', async () => {
    const client = mount([booking(1, 48, blank), booking(2, -72, { status: 'cancelled', ...blank }), booking(3, -48, { status: 'cancelled', ...blank })]);
    const past = await screen.findByText(/Lesson 2 with/).then(node => node.closest('li') as HTMLElement);
    for (const item of [past, card('Lesson 3')]) {
      expect(within(item).getByText('Cancelled')).toBeDefined();
      expect(within(item).queryByText(/credit|payment|returned/)).toBeNull();
    }
    await userEvent.click(within(card('Lesson 1')).getByRole('button', { name: /Cancel/ }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('The lesson will be cancelled.')).toBeDefined();
    expect(within(dialog).queryByText(/credit|payment|returned/)).toBeNull();
    client.cancel.mockResolvedValueOnce({ booking: { ...booking(1, 48, blank), status: 'cancelled' }, outcome: 'cancelled' } as never);
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel the lesson' }));
    expect((await screen.findByRole('status')).textContent).toBe('Lesson cancelled.');
  });
  it('previews a credit whose pack has expired by the time of asking, and reads it as expired once cancelled', async () => {
    mount([booking(1, 48, { creditExpired: false, creditExpiresAt: now.toISOString() }),
      booking(2, -72, { status: 'cancelled', cancelReturned: false, creditExpired: true })]);
    expect(within(await screen.findByText(/Lesson 2 with/).then(node => node.closest('li') as HTMLElement))
      .getByText('The credit had expired, so it wasn\'t returned.')).toBeDefined();
    // The lot expires at the exact instant of asking, though the list read it before.
    await userEvent.click(within(card('Lesson 1')).getByRole('button', { name: /Cancel/ }));
    expect(within(screen.getByRole('dialog')).getByText('The credit\'s pack has expired, so the credit won\'t come back.')).toBeDefined();
  });
  it('previews a refunded pack\'s credit as not coming back, before looking at its expiry', async () => {
    mount([booking(1, 48, { creditWithheld: true, creditExpired: true, creditExpiresAt: new Date(now.getTime() - hours(1)).toISOString() })]);
    await userEvent.click(await within(await screen.findByText(/Lesson 1 with/).then(node => node.closest('li') as HTMLElement)).findByRole('button', { name: /Cancel/ }));
    expect(within(screen.getByRole('dialog')).getByText('The credit\'s pack was refunded, so the credit won\'t come back.')).toBeDefined();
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
  it('hides cancel over a list that couldn\'t be read again, until a read works', async () => {
    const client = mount([booking(1, 48)]), user = userEvent.setup();
    await screen.findByRole('button', cancelNamed);
    expect(screen.queryByText(unreadTitle)).toBeNull();
    client.list.mockRejectedValueOnce(new Error('Offline'));
    await client.reread();
    expect((await screen.findByRole('alert')).textContent).toContain(unreadTitle);
    expect(screen.queryByRole('button', cancelNamed)).toBeNull();
    // The lesson stays on screen, with its cutoff.
    expect(within(card('Lesson 1')).getByText(/^Cancel by /)).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('button', cancelNamed);
    expect(screen.queryByText(unreadTitle)).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText('Upcoming')));
  });
  it('reads the list again after a refused cancellation, keeping the dialog and its error', async () => {
    const client = mount([booking(1, 48)]), user = userEvent.setup();
    await user.click(await screen.findByRole('button', cancelNamed));
    client.cancel.mockRejectedValueOnce(new ApiError(409, 'conflict', ['not_cancellable']));
    client.list.mockResolvedValue({ rows: [booking(1, 48, { status: 'cancelled', cancelReturned: true })], more: false });
    const dialog = within(screen.getByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: 'Cancel the lesson' }));
    const refusal = (await dialog.findByRole('alert')).textContent;
    await waitFor(() => expect(within(card('Lesson 1')).getByText('Cancelled')).toBeDefined());
    expect(client.list).toHaveBeenCalledTimes(2);
    expect(dialog.getByRole('alert').textContent).toBe(refusal);
    await user.click(dialog.getByRole('button', { name: 'Keep the lesson' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', cancelNamed)).toBeNull();
    // The button that opened the dialog is gone, so the focus goes to the lessons.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText('Upcoming')));
  });
  it.each(['answers', 'fails'])('keeps the focus on the lessons when the read after a refused cancellation %s once the dialog is closed', async outcome => {
    const client = mount([booking(1, 48)]), user = userEvent.setup();
    const opener = await screen.findByRole('button', cancelNamed);
    await user.click(opener);
    client.cancel.mockRejectedValueOnce(new ApiError(409, 'conflict', ['not_cancellable']));
    let settle = () => undefined as void;
    client.list.mockImplementationOnce(() => new Promise((resolve, reject) => {
      settle = () => outcome === 'fails' ? reject(new Error('Offline')) : resolve({ rows: [booking(1, 48, { status: 'cancelled', cancelReturned: true })], more: false });
    }));
    const dialog = within(screen.getByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: 'Cancel the lesson' }));
    await dialog.findByRole('alert');
    await user.click(dialog.getByRole('button', { name: 'Keep the lesson' }));
    await waitFor(() => expect(document.activeElement).toBe(opener));
    settle();
    await waitFor(() => expect(screen.queryByRole('button', cancelNamed)).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText('Upcoming')));
  });
  it('says so when the read after a cancellation fails', async () => {
    const client = mount([booking(1, 48)]), user = userEvent.setup();
    await user.click(await screen.findByRole('button', cancelNamed));
    client.list.mockRejectedValueOnce(new Error('Offline'));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel the lesson' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(unreadTitle);
    // The outcome keeps the focus, and the notice comes after it.
    const outcome = screen.getByText('Lesson cancelled. Your credit is back.');
    expect(document.activeElement).toBe(outcome);
    expect(outcome.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('button', cancelNamed)).toBeNull();
    client.list.mockResolvedValue({ rows: [booking(1, 48, { status: 'cancelled', cancelReturned: true })], more: false });
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText(unreadTitle)).toBeNull());
    expect(within(card('Lesson 1')).getByText('Cancelled')).toBeDefined();
  });
  it('holds back an open dialog\'s cancel while the list can\'t be read again', async () => {
    const client = mount([booking(1, 48)]), user = userEvent.setup();
    await user.click(await screen.findByRole('button', cancelNamed));
    const dialog = within(screen.getByRole('dialog'));
    dialog.getByRole('button', { name: 'Cancel the lesson' }).focus();
    client.list.mockRejectedValueOnce(new Error('Offline'));
    await client.reread();
    expect(await dialog.findByText(unreadTitle)).toBeDefined();
    expect(dialog.queryByRole('button', { name: 'Cancel the lesson' })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(dialog.getByRole('button', { name: 'Try again' })));
    await user.click(dialog.getByRole('button', { name: 'Try again' }));
    const confirm = await dialog.findByRole('button', { name: 'Cancel the lesson' });
    await waitFor(() => expect(document.activeElement).toBe(confirm));
    expect(client.cancel).not.toHaveBeenCalled();
    // Closed over an unread list, the focus goes to the lessons: the button that opened the dialog is gone.
    client.list.mockRejectedValueOnce(new Error('Offline'));
    await client.reread();
    await dialog.findByText(unreadTitle);
    await user.click(dialog.getByRole('button', { name: 'Keep the lesson' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText('Upcoming')));
    expect(screen.getByText(unreadTitle)).toBeDefined();
  });
  it('says when older lessons aren\'t shown', async () => {
    mount([booking(1, 48)], true);
    expect(await screen.findByText('Older private lessons aren\'t shown.')).toBeDefined();
  });
});
