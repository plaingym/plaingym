// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, RouterContextProvider } from '@tanstack/react-router';
import type { StaffRole } from '@plaingym/shared';
import type { StaffPrivateBooking } from '@plaingym/shared/contracts';
import { visibleAdminNavigation } from '../../../app/admin-shell.js';
import { createAppRouter } from '../../../app/router.js';
import { ApiError } from '../../../lib/api.js';
import { createRegistries } from '../../../lib/registries.js';
import { cancelPreview, privateLessonsClient, type PrivateLessonsClient } from './api.js';
import { PrivateLessonsWorkspace } from './page.js';
import { registration } from './registrations.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const id = (n: number) => `0194a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const now = new Date('2027-03-08T12:00:00Z');
const hours = (count: number) => count * 3_600_000;
function booking(n: number, extra: Partial<StaffPrivateBooking> = {}): StaffPrivateBooking {
  const startsAt = extra.startsAt ?? new Date(now.getTime() + hours(48)).toISOString();
  return { id: id(n), memberId: id(100 + n), memberFirstName: 'Robin', memberLastName: 'Lee' + n, instructorId: id(200), instructorDisplayName: 'Ana Coach',
    lessonTypeId: id(300), lessonTypeName: 'One-to-one', startsAt, endsAt: new Date(Date.parse(startsAt) + hours(1)).toISOString(),
    status: 'confirmed', payment: 'credit', amountCents: 8000, currency: 'USD', invoiceId: null, holdExpiresAt: null,
    cutoffAt: new Date(Date.parse(startsAt) - hours(24)).toISOString(), cancelReturned: null, revision: 1, lateCancelKeeps: true,
    invoiceStatus: null, cancelledAt: null, cancelledByKind: null, creditExpired: false, creditExpiresAt: null, creditWithheld: false, ...extra };
}
const instructor = (n: number, displayName: string) => ({ id: id(n), staffProfileId: id(400 + n), displayName, active: true, revision: 1 });
function fixture(rows: StaffPrivateBooking[], instructors = [instructor(200, 'Ana Coach')]) {
  const client = {
    list: vi.fn(async () => ({ rows, total: rows.length, more: false })),
    instructors: vi.fn(async () => instructors),
    mark: vi.fn(async (row: StaffPrivateBooking, status: 'attended' | 'no_show') => ({ ...row, status, revision: row.revision + 1 })),
    cancel: vi.fn(async (row: StaffPrivateBooking) => ({ booking: { ...row, status: 'cancelled' as const, cancelReturned: true }, outcome: 'returned' as const })),
  };
  return client as unknown as PrivateLessonsClient & typeof client;
}
function mount(client: PrivateLessonsClient, roles: readonly StaffRole[] = ['owner'], at = now, staffProfileId: string | null = null) {
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>
    <PrivateLessonsWorkspace timezone="UTC" roles={roles} staffProfileId={staffProfileId} client={client} now={() => at} />
  </QueryClientProvider>);
}
const item = (name: string) => screen.getByText('Student: ' + name).closest('li') as HTMLElement;

describe('private lessons list', () => {
  it('lists the range\'s lessons and narrows them to one instructor', async () => {
    const client = fixture([booking(1), booking(2, { instructorId: id(201), instructorDisplayName: 'Sam Coach', memberFirstName: 'Kim' })]);
    mount(client);
    expect(await screen.findByText('Student: Robin Lee1')).toBeDefined();
    expect(screen.getByText('One-to-one with Sam Coach')).toBeDefined();
    const [from, to] = client.list.mock.calls[0]! as unknown as [string, string];
    expect([from, to]).toEqual(['2027-03-08T00:00:00.000Z', '2027-03-15T00:00:00.000Z']);
    await userEvent.selectOptions(screen.getByLabelText('Instructor'), 'Sam Coach');
    expect(screen.queryByText('Student: Robin Lee1')).toBeNull();
    expect(screen.getByText('Student: Kim Lee2')).toBeDefined();
  });
  it('says how each lesson is paid, and keeps a row\'s Cancel small', async () => {
    mount(fixture([booking(1, { payment: 'invoice', invoiceId: id(500), invoiceStatus: 'paid' }), booking(2)]));
    // Worded to stay true once the invoice is paid or cancelled, not as an instruction to pay.
    expect(await screen.findByText('By invoice, at the gym')).toBeDefined();
    expect(screen.queryByText('Invoice')).toBeNull();
    expect(screen.getByText('Paid with a credit')).toBeDefined();
    const cancel = within(item('Robin Lee1')).getByRole('button', { name: 'Cancel the lesson for Robin Lee1' });
    // The row wraps its buttons instead of stacking each at full width.
    expect(cancel.parentElement!.classList).not.toContain('flex-col');
    expect(cancel.classList).toContain('px-3');
  });
  it('offers every instructor in the filter, also one with no lesson in the range', async () => {
    const client = fixture([booking(1)], [instructor(200, 'Ana Coach'), instructor(202, 'Lee Idle')]);
    mount(client);
    await screen.findByText('Student: Robin Lee1');
    await waitFor(() => expect(within(screen.getByLabelText('Instructor')).getByRole('option', { name: 'Lee Idle' })).toBeDefined());
    await userEvent.selectOptions(screen.getByLabelText('Instructor'), 'Lee Idle');
    expect(screen.queryByText('Student: Robin Lee1')).toBeNull();
    // Without the instructors (private lessons off), the range's own instructors are still offered.
    cleanup();
    const off = fixture([booking(1)]);
    off.instructors.mockRejectedValue(new ApiError(404, 'not_found', []));
    mount(off);
    await screen.findByText('Student: Robin Lee1');
    expect(within(screen.getByLabelText('Instructor')).getByRole('option', { name: 'Ana Coach' })).toBeDefined();
  });
  it('offers a coach without booking rights only their own instructor', async () => {
    const instructors = [instructor(200, 'Ana Coach'), instructor(201, 'Sam Coach')];
    mount(fixture([booking(1)], instructors), ['coach'], now, instructors[0]!.staffProfileId);
    await screen.findByText('Student: Robin Lee1');
    await waitFor(() => expect(within(screen.getByLabelText('Instructor')).getAllByRole('option').map(option => option.textContent))
      .toEqual(['All instructors', 'Ana Coach']));
    cleanup();
    // With booking rights, every instructor is offered.
    mount(fixture([booking(1)], instructors), ['front_desk'], now, instructors[0]!.staffProfileId);
    await screen.findByText('Student: Robin Lee1');
    await waitFor(() => expect(within(screen.getByLabelText('Instructor')).getByRole('option', { name: 'Sam Coach' })).toBeDefined());
  });
  it('reads at most ten pages and says when the server has more', async () => {
    const pages = (total: number) => vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const offset = Number(new URL(String(input), 'http://localhost').searchParams.get('offset'));
      const data = Array.from({ length: Math.min(100, total - offset) }, (_, n) => booking(offset + n + 1));
      return new Response(JSON.stringify({ data, pagination: { limit: 100, offset, total } }), { headers: { 'Content-Type': 'application/json' } });
    });
    const full = pages(1001);
    const answer = await privateLessonsClient.list('2027-03-08T00:00:00.000Z', '2027-03-15T00:00:00.000Z');
    expect([answer.rows.length, answer.more, full.mock.calls.length]).toEqual([1000, true, 10]);
    full.mockRestore();
    pages(1000);
    expect((await privateLessonsClient.list('2027-03-08T00:00:00.000Z', '2027-03-15T00:00:00.000Z')).more).toBe(false);
  });
  it('says when a range has more lessons than it shows', async () => {
    const rows = [booking(1), booking(2)];
    const client = fixture(rows);
    client.list.mockResolvedValue({ rows, total: 1001, more: true });
    mount(client);
    expect(await screen.findByText('More lessons aren\'t shown; narrow the dates.')).toBeDefined();
    cleanup();
    mount(fixture([booking(1)]));
    await screen.findByText('Student: Robin Lee1');
    expect(screen.queryByText(/More lessons aren't shown/)).toBeNull();
  });
  it('refuses a range longer than the server reads, and shows an empty range', async () => {
    mount(fixture([]));
    expect(await screen.findByText('No private lessons in these dates')).toBeDefined();
    await userEvent.clear(screen.getByLabelText('To'));
    await userEvent.type(screen.getByLabelText('To'), '2027-12-31');
    expect(screen.getByText(/at most 92 days later/)).toBeDefined();
  });
  it('marks only a started lesson, attended or no-show', async () => {
    const started = booking(1, { startsAt: new Date(now.getTime() - hours(0.5)).toISOString() }), later = booking(2);
    const client = fixture([started, later]);
    mount(client);
    await screen.findByText('Student: Robin Lee1');
    expect(within(item('Robin Lee2')).queryByRole('button', { name: /attended/ })).toBeNull();
    await userEvent.click(within(item('Robin Lee1')).getByRole('button', { name: 'Mark Robin Lee1 attended' }));
    expect(client.mark).toHaveBeenCalledWith(started, 'attended');
    expect(await screen.findByText('Saved: Attended.')).toBeDefined();
    client.mark.mockRejectedValueOnce(new ApiError(409, 'conflict', ['not_started']));
    await userEvent.click(within(item('Robin Lee1')).getByRole('button', { name: 'Mark Robin Lee1 no-show' }));
    expect(await screen.findByText('This lesson hasn\'t started yet.')).toBeDefined();
  });
  it('says the list couldn\'t be loaded again after a mark whose read fails, and offers no mark or cancel until it loads', async () => {
    const started = booking(1, { startsAt: new Date(now.getTime() - hours(0.5)).toISOString() });
    const client = fixture([started]);
    mount(client);
    await screen.findByText('Student: Robin Lee1');
    client.mark.mockRejectedValueOnce(new ApiError(409, 'conflict', ['revision_conflict']));
    client.list.mockRejectedValueOnce(new Error('offline'));
    await userEvent.click(within(item('Robin Lee1')).getByRole('button', { name: 'Mark Robin Lee1 attended' }));
    await screen.findByText("The list couldn't be loaded again");
    expect(screen.getByText('This booking changed since it was loaded. Check it in the list, then try again.')).toBeDefined();
    expect(screen.queryByText(/It has been reloaded/)).toBeNull();
    expect(screen.getByText('Student: Robin Lee1')).toBeDefined();
    for (const name of ['Mark Robin Lee1 attended', 'Mark Robin Lee1 no-show', 'Cancel the lesson for Robin Lee1'])
      expect(within(item('Robin Lee1')).queryByRole('button', { name })).toBeNull();
    await userEvent.click(within(screen.getByText("The list couldn't be loaded again").closest('[role="alert"]') as HTMLElement)
      .getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText("The list couldn't be loaded again")).toBeNull());
    // The mark and the read now work.
    await userEvent.click(await screen.findByRole('button', { name: 'Mark Robin Lee1 attended' }));
    expect(await screen.findByText('Saved: Attended.')).toBeDefined();
    expect(screen.queryByText("The list couldn't be loaded again")).toBeNull();
  });
  it('offers cancel only to staff who may book, and shows the outcome before confirming', async () => {
    const client = fixture([booking(1)]);
    mount(client, ['coach']);
    await screen.findByText('Student: Robin Lee1');
    expect(screen.queryByRole('button', { name: /Cancel the lesson/ })).toBeNull();
    cleanup();
    mount(client, ['front_desk'], new Date(now.getTime() + hours(30)));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel the lesson for Robin Lee1' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/The credit stays used/)).toBeDefined();
    await userEvent.click(within(dialog).getByRole('radio', { name: /The gym cancelled/ }));
    expect(within(dialog).getByText('The credit will be returned.')).toBeDefined();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel the lesson' }));
    expect(client.cancel).toHaveBeenCalledWith(booking(1), 'gym');
    expect(await screen.findByText('Lesson cancelled. The credit is returned.')).toBeDefined();
    // Once for each mount, and again after the cancellation.
    await waitFor(() => expect(client.list).toHaveBeenCalledTimes(3));
  });
  it('explains a refused cancellation in the dialog', async () => {
    const client = fixture([booking(1)]);
    client.cancel.mockRejectedValueOnce(new ApiError(409, 'conflict', ['ended']));
    mount(client);
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel the lesson for Robin Lee1' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel the lesson' }));
    expect(await within(screen.getByRole('dialog')).findByText('This lesson has already ended.')).toBeDefined();
  });
  it('says when the credit had expired and wasn\'t returned', async () => {
    const client = fixture([booking(1)]);
    client.cancel.mockResolvedValueOnce({ booking: { ...booking(1), status: 'cancelled', cancelReturned: false }, outcome: 'expired' } as never);
    mount(client);
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel the lesson for Robin Lee1' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel the lesson' }));
    expect(await screen.findByText('Lesson cancelled. The credit had expired, so it wasn\'t returned.')).toBeDefined();
  });
  it('previews each outcome from the booking\'s own rules and its invoice', () => {
    const late = new Date(now.getTime() + hours(30));
    expect(cancelPreview(booking(1), 'staff', now)).toBe('returned');
    expect(cancelPreview(booking(1, { payment: 'invoice', invoiceStatus: 'open' }), 'staff', now)).toBe('voided');
    expect(cancelPreview(booking(1, { payment: 'invoice', invoiceStatus: 'paid' }), 'staff', now)).toBe('refunded');
    expect(cancelPreview(booking(1, { payment: 'invoice', invoiceStatus: 'open' }), 'staff', late)).toBe('kept_owed');
    expect(cancelPreview(booking(1, { payment: 'checkout', invoiceStatus: 'paid' }), 'staff', late)).toBe('kept_paid');
    expect(cancelPreview(booking(1, { lateCancelKeeps: false }), 'staff', late)).toBe('returned');
    expect(cancelPreview(booking(1), 'gym', late)).toBe('returned');
    expect(cancelPreview(booking(1), 'staff', new Date(now.getTime() + hours(49)))).toBeNull();
  });
  it('shows what a past cancellation did', async () => {
    mount(fixture([booking(1, { status: 'cancelled', cancelReturned: false, cancelledByKind: 'staff', payment: 'invoice', invoiceStatus: 'open' }),
      booking(2, { status: 'cancelled', cancelReturned: true, cancelledByKind: 'gym', payment: 'invoice', invoiceStatus: 'refunded' })]));
    expect(await screen.findByText('The invoice is still owed.')).toBeDefined();
    expect(screen.getByText('Cancelled by the gym')).toBeDefined();
    expect(screen.getByText('Any payment for it comes back.')).toBeDefined();
  });
  it('previews an expired credit by the lot\'s expiry at the time of asking, and a refunded pack\'s credit as staying used', () => {
    // The list loaded before the lot expired; the dialog asks later.
    const expiring = booking(1, { creditExpiresAt: new Date(now.getTime() + hours(1)).toISOString() });
    expect(cancelPreview(expiring, 'staff', now)).toBe('returned');
    expect(cancelPreview(expiring, 'staff', new Date(now.getTime() + hours(1)))).toBe('expired');
    // A refunded pack keeps the credit before its lot's expiry is looked at, as the server answers.
    const refunded = booking(2, { creditWithheld: true, creditExpired: true, creditExpiresAt: new Date(now.getTime() - hours(1)).toISOString() });
    expect(cancelPreview(refunded, 'staff', now)).toBe('withheld');
    expect(cancelPreview(refunded, 'gym', now)).toBe('withheld');
    expect(cancelPreview(refunded, 'staff', new Date(now.getTime() + hours(30)))).toBe('kept_credit');
  });
  it('shows a refunded pack\'s credit as staying used in the dialog', async () => {
    mount(fixture([booking(1, { creditWithheld: true, creditExpired: true, creditExpiresAt: new Date(now.getTime() - hours(1)).toISOString() })]));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel the lesson for Robin Lee1' }));
    expect(within(screen.getByRole('dialog')).getByText('The credit stays used: its pack was refunded.')).toBeDefined();
    expect(within(screen.getByRole('dialog')).getByRole('status').textContent).not.toMatch(/expired/);
  });
  it('previews an expired credit, and reads it as expired after a reload', async () => {
    const expired = booking(1, { creditExpired: true, creditExpiresAt: new Date(now.getTime() - hours(1)).toISOString() });
    expect(cancelPreview(expired, 'staff', now)).toBe('expired');
    // The gym's cancellation grants a fresh credit in its place.
    expect(cancelPreview(expired, 'gym', now)).toBe('returned');
    // After the cutoff with a late cancellation keeping it, the credit stays used either way.
    expect(cancelPreview(expired, 'staff', new Date(now.getTime() + hours(30)))).toBe('kept_credit');
    const client = fixture([expired]);
    client.cancel.mockResolvedValueOnce({ booking: { ...expired, status: 'cancelled', cancelReturned: false }, outcome: 'expired' } as never);
    mount(client);
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel the lesson for Robin Lee1' }));
    expect(within(screen.getByRole('dialog')).getByText('The credit\'s pack has expired, so the credit won\'t be returned.')).toBeDefined();
    cleanup();
    mount(fixture([booking(1, { status: 'cancelled', cancelReturned: false, cancelledByKind: 'staff', creditExpired: true }),
      booking(2, { status: 'cancelled', cancelReturned: false, cancelledByKind: 'staff' })]));
    expect(await within(await waitFor(() => item('Robin Lee1'))).findByText('The credit had expired, so it wasn\'t returned.')).toBeDefined();
    expect(within(item('Robin Lee2')).getByText('The credit stays used.')).toBeDefined();
  });
  it('says a cash-paid lesson\'s payment comes back, not that it is refunded in full', async () => {
    const cash = booking(1, { payment: 'invoice', invoiceStatus: 'paid', invoiceId: id(500) });
    const client = fixture([cash]);
    client.cancel.mockResolvedValueOnce({ booking: { ...cash, status: 'cancelled', cancelReturned: true }, outcome: 'refunded' } as never);
    mount(client);
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel the lesson for Robin Lee1' }));
    expect(within(screen.getByRole('dialog')).getByText('Any payment for it will come back.')).toBeDefined();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel the lesson' }));
    expect(await screen.findByText('Lesson cancelled. Any payment for it comes back.')).toBeDefined();
    expect(screen.queryByText(/refunded in full/)).toBeNull();
  });
  it('links to booking for desk staff while private lessons are on', async () => {
    const view = (roles: readonly StaffRole[], lessonsOn: boolean) => render(<RouterContextProvider router={createAppRouter(createMemoryHistory())}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>
        <PrivateLessonsWorkspace timezone="UTC" roles={roles} client={fixture([booking(1)])} now={() => now} lessonsOn={lessonsOn} />
      </QueryClientProvider></RouterContextProvider>);
    for (const [roles, lessonsOn, linked] of [[['front_desk'], true, true], [['front_desk'], false, false], [['coach'], true, false]] as const) {
      view(roles, lessonsOn);
      await screen.findByText('Student: Robin Lee1');
      expect(screen.queryByRole('link', { name: 'Book a private lesson' })?.getAttribute('href') ?? null).toBe(linked ? '/admin/privates/book' : null);
      cleanup();
    }
  });
  it('is listed for every staff role that teaches, and the portal page only with private lessons on', () => {
    const registries = createRegistries();
    for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const)
      expect(visibleAdminNavigation(registries.adminNav.all(), { userId: id(1), displayName: 'Staff', roles: [role], member: false }, [])
        .some(entry => entry.id === 'adminNav.privates'), role).toBe(true);
    expect(registration.portalNav?.[0]).toMatchObject({ moduleId: 'privates', permission: { kind: 'member', capability: 'bookings.self' }, href: '/portal/privates' });
  });
});
