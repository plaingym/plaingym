// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import type { PortalPrivateBookingOptions, PrivateBooking, PrivateOpenTime } from '@plaingym/shared/contracts';
import { ApiError } from '../../../../lib/api.js';
import { answer, portalTestCache, stubHouseholdLists } from '../../household/test-cache.test-helper.js';
import type { PortalClient } from '../../schedule/client.js';
import { PortalPrivatesPage, type PortalPrivatesClient } from '../../../privates/list/portal.js';
import type { PortalPrivateBookingClient } from './api.js';
import { PortalPrivateBookingPage } from './page.js';
import { registration } from './registrations.js';

const modules = vi.hoisted(() => ({ value: ['privates'] as string[] }));
vi.mock('../../../../app/context.js', () => ({ useBootstrap: () => ({ data: { gym: { id: 'gym', timezone: 'UTC', enabledModules: modules.value },
  session: { userId: 'user' } }, isPending: false, isError: false }) }));
const id = (n: number) => `0194a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const parent = id(1), child = id(2), typeId = id(3), instructorId = id(4), otherInstructor = id(5);
const startsAt = '2030-01-02T10:00:00.000Z';
const lessonOptions = (credits: number, pay: PortalPrivateBookingOptions['pay'] = ['gym']): PortalPrivateBookingOptions => ({ memberId: child, pay,
  lessonTypes: [{ id: typeId, name: 'One-to-one', description: null, durationMinutes: 60, currency: 'USD', credits,
    instructors: [{ instructorId, displayName: 'Ana Coach', amountCents: 8000 }] }] });
const times: PrivateOpenTime[] = [{ startsAt, instructors: [{ instructorId, displayName: 'Ana Coach', amountCents: 8000, currency: 'USD' },
  { instructorId: otherInstructor, displayName: 'Bo Coach', amountCents: 9000, currency: 'USD' }] }];
const booking = (extra: Partial<PrivateBooking> = {}): PrivateBooking => ({ id: id(9), memberId: child, memberFirstName: 'Casey', memberLastName: 'Parent',
  instructorId, instructorDisplayName: 'Ana Coach', lessonTypeId: typeId, lessonTypeName: 'One-to-one', startsAt, endsAt: '2030-01-02T11:00:00.000Z',
  status: 'confirmed', payment: 'credit', amountCents: 8000, currency: 'USD', invoiceId: null, holdExpiresAt: null,
  cutoffAt: '2030-01-01T10:00:00.000Z', cancelReturned: null, revision: 1, ...extra });

const members = { context: vi.fn(), members: vi.fn() };
const client = { options: vi.fn(), openTimes: vi.fn(), book: vi.fn() };
beforeEach(() => {
  stubHouseholdLists();
  modules.value = ['privates'];
  for (const mock of [...Object.values(members), ...Object.values(client)]) mock.mockReset();
  members.context.mockResolvedValue(answer({ role: 'payer', memberId: parent }));
  members.members.mockResolvedValue(answer([{ id: parent, name: 'Pat Parent' }, { id: child, name: 'Casey Parent' }]));
  client.options.mockImplementation(async (_scope: unknown, memberId: string) => ({ ...lessonOptions(memberId === child ? 2 : 0), memberId }));
  client.openTimes.mockResolvedValue(times);
  client.book.mockResolvedValue({ booking: booking() });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function mount(go = vi.fn()) {
  const cache = portalTestCache('gym', 'user', 'household', { defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={cache}><PortalPrivateBookingPage client={client as unknown as PortalPrivateBookingClient}
    members={members as unknown as PortalClient} go={go} /></QueryClientProvider>);
  return go;
}
const checked = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).checked;
async function chooseLesson(user: ReturnType<typeof userEvent.setup>, member = 'Casey Parent') {
  await user.selectOptions(await screen.findByLabelText('Who is the lesson for?'), member);
  await waitFor(() => expect(client.options).toHaveBeenLastCalledWith(expect.anything(), member === 'Casey Parent' ? child : parent));
  await user.selectOptions(await screen.findByLabelText('Lesson type'), 'One-to-one (60 minutes)');
  await user.click(await screen.findByLabelText(/with Ana Coach/));
}

describe('portal private lesson booking', () => {
  it('a payer books for their child with a credit, the default when one is left', async () => {
    const user = userEvent.setup();
    mount();
    await chooseLesson(user);
    expect(checked('With a private lesson credit (2 left)')).toBe(true);
    expect(checked('At the gym')).toBe(false);
    expect(screen.getByLabelText(/with Bo Coach, \$90\.00/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Book' }));
    await waitFor(() => expect(client.book).toHaveBeenCalledTimes(1));
    expect(client.book.mock.calls[0]![1]).toMatchObject({ memberId: child, lessonTypeId: typeId, instructorId, startsAt, pay: 'credit' });
    expect(await screen.findByText(/Booked: One-to-one with Ana Coach/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'See your private lessons' }).getAttribute('href')).toBe('/portal/privates');
  });

  it('without a credit offers only what the gym allows, and pays at the gym', async () => {
    const user = userEvent.setup();
    client.book.mockResolvedValue({ booking: booking({ payment: 'invoice' }) });
    mount();
    await chooseLesson(user, 'Pat Parent');
    expect(screen.queryByLabelText(/private lesson credit/)).toBeNull();
    expect(screen.queryByLabelText('Online, now')).toBeNull();
    expect(checked('At the gym')).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Book' }));
    expect(await screen.findByText(/Pay at the gym\./)).toBeTruthy();
    expect(client.book.mock.calls[0]![1]).toMatchObject({ memberId: parent, pay: 'gym' });
  });

  it('online goes on to the Checkout', async () => {
    const user = userEvent.setup();
    client.options.mockResolvedValue(lessonOptions(0, ['online', 'gym']));
    client.book.mockResolvedValue({ booking: booking({ status: 'held', payment: 'checkout' }), checkoutUrl: 'https://checkout.example.invalid/c' });
    const go = mount();
    await chooseLesson(user);
    expect(checked('Online, now')).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Book and pay' }));
    await waitFor(() => expect(go).toHaveBeenCalledWith('https://checkout.example.invalid/c'));
    expect(client.book.mock.calls[0]![1]).toMatchObject({ pay: 'online' });
    expect(screen.getByText('Taking you to the payment page…')).toBeTruthy();
    // Back from the Checkout, a page the browser kept in its cache can book again.
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    await waitFor(() => expect(screen.queryByText('Taking you to the payment page…')).toBeNull());
  });

  it('a payment that couldn\'t start is tried again as a new request, and a released booking is never shown as booked', async () => {
    const user = userEvent.setup();
    client.options.mockResolvedValue(lessonOptions(0, ['online', 'gym']));
    client.book.mockRejectedValueOnce(new ApiError(503, 'unavailable', ['checkout_unavailable']))
      .mockResolvedValueOnce({ booking: booking({ status: 'released', payment: 'checkout' }) })
      .mockResolvedValueOnce({ booking: booking({ payment: 'invoice', amountCents: 0 }) });
    mount();
    await chooseLesson(user);
    await user.click(screen.getByRole('button', { name: 'Book and pay' }));
    expect(await screen.findByText('Online payment isn\'t available right now. Try again later.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Book and pay' }));
    await waitFor(() => expect(client.book).toHaveBeenCalledTimes(2));
    expect(client.book.mock.calls[1]![1].requestId).not.toBe(client.book.mock.calls[0]![1].requestId);
    expect(await screen.findByText('Online payment isn\'t available right now. Try again later.')).toBeTruthy();
    expect(screen.queryByText(/Booked:/)).toBeNull();
    // A free lesson booked at the gym has nothing to pay there.
    await user.click(screen.getByLabelText('At the gym'));
    await user.click(screen.getByRole('button', { name: 'Book' }));
    const done = await screen.findByText(/Booked: One-to-one with Ana Coach/);
    expect(done.textContent).not.toMatch(/Pay at the gym/);
  });

  it('a time just taken reloads the times and says so; a retry of the same choice keeps its request ID', async () => {
    const user = userEvent.setup();
    client.book.mockRejectedValueOnce(new ApiError(409, 'conflict', ['time_taken']));
    mount();
    await chooseLesson(user);
    const before = client.openTimes.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Book' }));
    expect(await screen.findByText('That time was just taken. Pick another.')).toBeTruthy();
    await waitFor(() => expect(client.openTimes.mock.calls.length).toBeGreaterThan(before));
    expect((screen.getByRole('button', { name: 'Book' }) as HTMLButtonElement).disabled).toBe(true);
    client.book.mockRejectedValueOnce(new ApiError(503, 'request_failed'));
    await user.click(await screen.findByLabelText(/with Ana Coach/));
    await user.click(screen.getByRole('button', { name: 'Book' }));
    expect(await screen.findByText('Online payment isn\'t available right now. Try again later.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Book' }));
    await waitFor(() => expect(client.book).toHaveBeenCalledTimes(3));
    expect(client.book.mock.calls[2]![1].requestId).toBe(client.book.mock.calls[1]![1].requestId);
  });

  it('with private lessons off shows no booking and calls nothing', async () => {
    modules.value = [];
    mount();
    expect(await screen.findByText('Private lessons can\'t be booked here.')).toBeTruthy();
    expect(client.options).not.toHaveBeenCalled();
  });

  it('is registered only for the private lessons module', () => {
    expect(registration.portalPages).toEqual([expect.objectContaining({ moduleId: 'privates', permission: { kind: 'member', capability: 'bookings.self' } })]);
  });

  it.each(['options', 'times'] as const)('keeps what was chosen when the %s read fails while held, and books nothing until a read works', async part => {
    const user = userEvent.setup(), cache = portalTestCache('gym', 'user', 'household', { defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={cache}><PortalPrivateBookingPage client={client as unknown as PortalPrivateBookingClient}
      members={members as unknown as PortalClient} /></QueryClientProvider>);
    await chooseLesson(user);
    await user.click(screen.getByLabelText('At the gym'));
    const read = part === 'options' ? client.options : client.openTimes;
    read.mockRejectedValueOnce(new ApiError(500, 'request_failed'));
    await act(() => cache.invalidateQueries({ predicate: query => query.queryKey[7] === part }));
    const failed = cache.getQueryCache().findAll().filter(query => query.state.status === 'error');
    expect(failed.map(query => query.queryKey[7])).toEqual([part]);
    expect(failed[0]!.state.data).toBeDefined();
    // The cache tells the page on a later timer.
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 10)));
    expect((screen.getByLabelText('Lesson type') as HTMLSelectElement).value).toBe(typeId);
    expect((screen.getByLabelText(/with Ana Coach/) as HTMLInputElement).checked).toBe(true);
    expect(checked('At the gym')).toBe(true);
    expect(screen.getByText("The lesson times and prices couldn't be loaded again")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Book' })).toBeNull();
    // Submitting the form some other way books nothing either.
    fireEvent.submit(screen.getByLabelText('Date').closest('form')!);
    expect(client.book).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await user.click(await screen.findByRole('button', { name: 'Book' }));
    await waitFor(() => expect(client.book).toHaveBeenCalledTimes(1));
    expect(client.book.mock.calls[0]![1]).toMatchObject({ memberId: child, startsAt, pay: 'gym' });
  });
});

describe('the private lessons list', () => {
  const list = { list: vi.fn(async () => ({ rows: [], more: false })), cancel: vi.fn() };
  function mountList() {
    const cache = portalTestCache('gym', 'user', 'household', { defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={cache}><PortalPrivatesPage client={list as unknown as PortalPrivatesClient} /></QueryClientProvider>);
  }
  it('links to booking while private lessons are on, and not while they are off', async () => {
    mountList();
    expect((await screen.findByRole('link', { name: 'Book a private lesson' })).getAttribute('href')).toBe('/portal/privates/book');
    cleanup();
    modules.value = [];
    mountList();
    await screen.findByRole('heading', { name: 'Private lessons' });
    expect(screen.queryByRole('link', { name: 'Book a private lesson' })).toBeNull();
  });
});
