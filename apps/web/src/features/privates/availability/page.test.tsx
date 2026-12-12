// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PrivateAvailability, PrivateInstructor } from '@plaingym/shared/contracts';
import type { StaffRole } from '@plaingym/shared';
import { visibleAdminNavigation } from '../../../app/admin-shell.js';
import { createRegistries } from '../../../lib/registries.js';
import { ApiError } from '../../../lib/api.js';
import { AvailabilityWorkspace, type AvailabilityCaller } from './page.js';
import type { AvailabilityClient } from './api.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const id = (n: number) => `0194a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const xavier: PrivateInstructor = { id: id(1), staffProfileId: id(101), displayName: 'Xavier', active: true, revision: 1 };
const yolanda: PrivateInstructor = { id: id(2), staffProfileId: id(102), displayName: 'Yolanda', active: true, revision: 1 };
/** The caller's own instructor is Xavier's staff profile; a role without one doesn't teach. */
const asXavier = (role: StaffRole): AvailabilityCaller => ({ staffProfileId: xavier.staffProfileId, roles: [role] });
const asStaff = (role: StaffRole): AvailabilityCaller => ({ staffProfileId: null, roles: [role] });
function availability(instructorId: string): PrivateAvailability {
  const { id: rowId, displayName, active } = instructorId === xavier.id ? xavier : yolanda;
  return { instructor: { id: rowId, displayName, active }, windows: [{ id: id(10), instructorId, weekday: 1, startTime: '09:00', endTime: '12:00', revision: 3 },
    { id: id(11), instructorId, weekday: 1, startTime: '18:00', endTime: '24:00', revision: 1 }],
  timeOff: [{ id: id(20), instructorId, startsAt: '2027-03-20T04:00:00.000Z', endsAt: '2027-03-21T04:00:00.000Z', revision: 1 }] };
}
function fixture(list: PrivateInstructor[] = [xavier, yolanda]) {
  const client = {
    instructors: vi.fn(async () => list),
    read: vi.fn(async (instructorId: string) => availability(instructorId)),
    createWindow: vi.fn(async (instructorId: string, input: { weekday: number; startTime: string; endTime: string }) =>
      ({ id: id(12), instructorId, ...input, revision: 1 })),
    updateWindow: vi.fn(async () => availability(xavier.id).windows[0]!),
    deleteWindow: vi.fn(async () => undefined),
    createTimeOff: vi.fn(async (instructorId: string) => ({ timeOff: { ...availability(instructorId).timeOff[0]!, id: id(21) }, conflicts: [] as string[] })),
    deleteTimeOff: vi.fn(async () => undefined),
  };
  return client as unknown as AvailabilityClient & typeof client;
}
const mount = (client: AvailabilityClient, caller: AvailabilityCaller = asXavier('coach')) =>
  render(<AvailabilityWorkspace timezone="America/New_York" caller={caller} client={client} />);
const monday = () => screen.getByRole('listitem', { name: 'Monday' });

describe('availability screen', () => {
  it('is listed for every staff role while private lessons are on, and not while they are off', () => {
    const entries = createRegistries().adminNav.all();
    for (const role of ['owner', 'admin', 'coach', 'front_desk'] as StaffRole[]) {
      const session = { userId: id(99), displayName: 'Staff', roles: [role], member: false };
      expect(visibleAdminNavigation(entries, session, ['privates']).map(entry => entry.href), role).toContain('/admin/privates/availability');
      expect(visibleAdminNavigation(entries, session, []).map(entry => entry.href), role).not.toContain('/admin/privates/availability');
    }
  });
  it('tells staff who don\'t teach that they don\'t, with nothing to pick', async () => {
    const client = fixture();
    mount(client, asStaff('coach'));
    expect(await screen.findByText("You don't teach private lessons.")).toBeTruthy();
    expect(client.read).not.toHaveBeenCalled();
  });
  it('says no instructors teach yet to a manager when the list is empty', async () => {
    mount(fixture([]), asStaff('owner'));
    expect(await screen.findByText('No instructors teach private lessons yet.')).toBeTruthy();
  });
  it('shows an instructor their own week and time off, with no picker, and adds a window', async () => {
    const user = userEvent.setup(), client = fixture();
    mount(client);
    // The general list names every instructor; a coach is shown only their own.
    expect(client.instructors).toHaveBeenCalledTimes(1);
    await within(await waitFor(monday)).findByRole('button', { name: 'Edit 9:00 AM to 12:00 PM' });
    expect(within(monday()).getByRole('button', { name: 'Edit 6:00 PM to Midnight' })).toBeTruthy();
    expect(within(screen.getByRole('listitem', { name: 'Tuesday' })).getByText('Not available')).toBeTruthy();
    expect(screen.queryByLabelText('Instructor')).toBeNull();
    expect(screen.getByRole('button', { name: /^Delete time off Mar 20, 2027, 12:00 AM to Mar 21, 2027, 12:00 AM$/ })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Add window' }));
    const dialog = await screen.findByRole('dialog');
    await user.selectOptions(within(dialog).getByLabelText('Day'), '3');
    await user.selectOptions(within(dialog).getByLabelText('End'), '24:00');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(client.createWindow).toHaveBeenCalledWith(xavier.id, { weekday: 3, startTime: '09:00', endTime: '24:00' }));
    expect(await screen.findByText('Saved.')).toBeTruthy();
    expect(client.read).toHaveBeenCalledTimes(2);
  });
  it('refuses an end before the start in the dialog and shows an overlap refusal there', async () => {
    const user = userEvent.setup(), client = fixture();
    client.createWindow.mockRejectedValueOnce(new ApiError(409, 'conflict', ['window_overlaps']));
    mount(client);
    await user.click(await screen.findByRole('button', { name: 'Add window' }));
    const dialog = await screen.findByRole('dialog');
    await user.selectOptions(within(dialog).getByLabelText('End'), '08:00');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('The end must be after the start.')).toBeTruthy();
    expect(client.createWindow).not.toHaveBeenCalled();
    await user.selectOptions(within(dialog).getByLabelText('End'), '11:00');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('This window overlaps another window on the same day.')).toBeTruthy();
  });
  it('edits with the revision it read, reloads on a stale one, and deletes after confirming', async () => {
    const user = userEvent.setup(), client = fixture();
    client.updateWindow.mockRejectedValueOnce(new ApiError(409, 'conflict', ['revision_conflict']));
    mount(client);
    await user.click(await screen.findByRole('button', { name: 'Edit 9:00 AM to 12:00 PM' }));
    let dialog = await screen.findByRole('dialog');
    await user.selectOptions(within(dialog).getByLabelText('End'), '13:00');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(client.updateWindow).toHaveBeenCalledWith(id(10), { weekday: 1, startTime: '09:00', endTime: '13:00', revision: 3 }));
    expect(await screen.findByText(/This changed since it was loaded/)).toBeTruthy();
    await waitFor(() => expect(client.read).toHaveBeenCalledTimes(2));
    await user.click(await screen.findByRole('button', { name: 'Edit 9:00 AM to 12:00 PM' }));
    dialog = await screen.findByRole('dialog');
    // Delete has a section of its own above the dialog's action bar, not a place beside Save.
    const remove = within(dialog).getByRole('button', { name: 'Delete' }), bar = dialog.querySelector('[data-dialog-actions]')!;
    expect(bar.contains(remove)).toBe(false);
    expect(within(bar as HTMLElement).getAllByRole('button').map(button => button.textContent)).toEqual(['Save', 'Cancel']);
    expect(remove.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(remove);
    expect(within(dialog).getByText('Monday, 9:00 AM to 12:00 PM. Bookings already made stay booked.')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(client.deleteWindow).toHaveBeenCalledWith(id(10), 3));
  });
  it('reloads when the window was deleted since it was loaded', async () => {
    const user = userEvent.setup(), client = fixture();
    client.updateWindow.mockRejectedValueOnce(new ApiError(404, 'not_found', []));
    mount(client);
    await user.click(await screen.findByRole('button', { name: 'Edit 9:00 AM to 12:00 PM' }));
    const dialog = await screen.findByRole('dialog');
    await user.selectOptions(within(dialog).getByLabelText('End'), '13:00');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/This changed since it was loaded/)).toBeTruthy();
    await waitFor(() => expect(client.read).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('adds a time range off and shows the bookings it overlaps stay', async () => {
    const user = userEvent.setup(), client = fixture();
    client.createTimeOff.mockResolvedValueOnce({ timeOff: availability(xavier.id).timeOff[0]!, conflicts: [id(30), id(31)] });
    mount(client);
    await user.click(await screen.findByRole('button', { name: 'Add time off' }));
    const dialog = await screen.findByRole('dialog');
    await user.clear(within(dialog).getByLabelText('Date'));
    await user.type(within(dialog).getByLabelText('Date'), '2099-03-20');
    await user.click(within(dialog).getByLabelText('Whole day'));
    await user.selectOptions(within(dialog).getByLabelText('Start'), '13:00');
    await user.selectOptions(within(dialog).getByLabelText('End'), '15:30');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(client.createTimeOff).toHaveBeenCalledWith(xavier.id, { date: '2099-03-20', startTime: '13:00', endTime: '15:30' }));
    expect(await screen.findByText('This time off overlaps 2 booked or held lessons. These bookings stay; cancel them from Private lessons if needed.'))
      .toBeTruthy();
  });
  it('lets front desk pick any instructor and only read', async () => {
    const user = userEvent.setup(), client = fixture();
    mount(client, asStaff('front_desk'));
    const picker = await screen.findByLabelText('Instructor');
    expect(await screen.findByText('You can see this instructor\'s availability but not change it.')).toBeTruthy();
    expect(within(await waitFor(monday)).getByText('9:00 AM to 12:00 PM')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add window' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Delete time off/ })).toBeNull();
    await user.selectOptions(picker, yolanda.id);
    await waitFor(() => expect(client.read).toHaveBeenLastCalledWith(yolanda.id, expect.anything()));
  });
  it('lets an admin change any instructor, starting from the first', async () => {
    const user = userEvent.setup(), client = fixture();
    mount(client, asStaff('admin'));
    await user.selectOptions(await screen.findByLabelText('Instructor'), yolanda.id);
    await user.click(await screen.findByRole('button', { name: 'Add window' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(client.createWindow).toHaveBeenCalledWith(yolanda.id, { weekday: 1, startTime: '09:00', endTime: '12:00' }));
  });
  it('opens the caller\'s own instructor first, editable, when they may also read others', async () => {
    const client = fixture([yolanda, xavier]);
    mount(client, asXavier('front_desk'));
    expect(await screen.findByLabelText('Instructor')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Add window' })).toBeTruthy();
    expect(client.read).toHaveBeenCalledWith(xavier.id, expect.anything());
  });
  it('asks before discarding a changed new window, and closes an unchanged one at once', async () => {
    const user = userEvent.setup();
    mount(fixture());
    await user.click(await screen.findByRole('button', { name: 'Add window' }));
    let dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Add window' }));
    dialog = await screen.findByRole('dialog');
    await user.selectOptions(within(dialog).getByLabelText('End'), '13:00');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(await within(dialog).findByText('Discard your unsaved changes?')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
  it('words each reason the server refuses time off, and any other 400 as a save error', async () => {
    const user = userEvent.setup(), client = fixture();
    for (const reason of ['range_skipped', 'ended', 'end_before_start'])
      client.createTimeOff.mockRejectedValueOnce(new ApiError(400, 'invalid_request', [reason]));
    client.createTimeOff.mockRejectedValueOnce(new ApiError(400, 'invalid_request', []));
    mount(client);
    await user.click(await screen.findByRole('button', { name: 'Add time off' }));
    const dialog = await screen.findByRole('dialog');
    for (const message of ['Clocks skip this hour on that date, so the range has no time. Choose other times.',
      'This time off has already ended. Choose a later date or time.', 'The end must be after the start.',
      'The change couldn\'t be saved. Try again.']) {
      await user.click(within(dialog).getByRole('button', { name: 'Save' }));
      expect(await within(dialog).findByText(message)).toBeTruthy();
    }
  });
});
