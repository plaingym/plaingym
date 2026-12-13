// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { onApiError } from '../../lib/api.js';
import { attendanceClient } from './client.js';
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const entry = (n: number) => ({ id: id(n), memberId: id(1), sessionId: id(2), programId: null,
  source: 'coach', occurredAt: '2026-10-22T12:00:00Z', createdAt: '2026-10-22T12:00:00Z' });
afterEach(() => vi.unstubAllGlobals());
describe('attendance HTTP client', () => {
  it('validates the undo ID, posts with the session, and validates the deleted attendance', async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ data: entry(10) }));
    vi.stubGlobal('fetch', fetcher);
    expect(await attendanceClient.undo(id(10))).toEqual(entry(10));
    expect(fetcher).toHaveBeenCalledWith(`/api/attendance/${id(10)}/undo`, expect.objectContaining({ method: 'POST', credentials: 'same-origin', redirect: 'error' }));
    await expect(attendanceClient.undo('invalid')).rejects.toThrow(); expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockResolvedValueOnce(Response.json({ error: 'private detail' }, { status: 404 }));
    await expect(attendanceClient.undo(id(10))).rejects.toThrow('Attendance request failed');
    fetcher.mockResolvedValueOnce(Response.json({ data: { id: id(10) } }));
    await expect(attendanceClient.undo(id(10))).rejects.toThrow();
  });
  it('reads the eligible session roster page and validates the session ID and response', async () => {
    const counts = { booked: 0, waitlisted: 0, checkedIn: 1 };
    const fetcher = vi.fn().mockImplementation(async () => Response.json({ data: [{ displayName: 'River Lee', birthday: false, booking: null, attendance: entry(10) }],
      pagination: { limit: 50, offset: 50, total: 51 }, counts }));
    vi.stubGlobal('fetch', fetcher);
    const read = await attendanceClient.roster(id(2), 50);
    expect(read.counts).toEqual(counts); expect(read.unlisted).toEqual([]);
    // The eligible page, and the first unflagged page, whose total shows nobody is left out.
    const urls = fetcher.mock.calls.map(call => new URL(String(call[0]), 'https://gym.test'));
    expect(urls.map(url => url.pathname)).toEqual([`/api/bookings/sessions/${id(2)}/roster`, `/api/bookings/sessions/${id(2)}/roster`]);
    expect(urls.map(url => Object.fromEntries(url.searchParams))).toEqual([
      { checkInEligible: 'true', limit: '50', offset: '50' }, { limit: '50', offset: '0' }]);
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ credentials: 'same-origin', redirect: 'error' });
    await expect(attendanceClient.roster('../members', 0)).rejects.toThrow(); expect(fetcher).toHaveBeenCalledTimes(2);
    fetcher.mockResolvedValueOnce(Response.json({ data: [], pagination: { limit: 50, offset: 0, total: 0 } }));
    await expect(attendanceClient.roster(id(2), 0)).rejects.toThrow();
  });
  it('adds the active bookings the eligible roster leaves out, booked first and then by place in line', async () => {
    const booking = (n: number, status: 'booked' | 'waitlisted', rank: number | null = null) => ({ id: id(100 + n), memberId: id(n), sessionId: id(2),
      createdAt: '2026-10-22T12:00:00Z', bookedBy: id(n), bookedByKind: 'member', status, waitlistPosition: rank, queueRank: rank, cancelledAt: null });
    const row = (n: number, status: 'booked' | 'waitlisted', rank: number | null = null, attendance: ReturnType<typeof entry> | null = null) =>
      ({ displayName: `Member ${n}`, birthday: false, booking: booking(n, status, rank), attendance: attendance && { ...attendance, memberId: id(n) } });
    // Eligible: 60 booked members on two pages. Everyone: those, a checked-in Cancelled member who is listed, and three
    // bookings held by Cancelled members who haven't checked in, on the unflagged roster's two pages by member ID.
    const eligible = Array.from({ length: 60 }, (_, n) => row(200 + n, 'booked'));
    const cancelled = [row(10, 'waitlisted', 2), row(11, 'booked'), row(12, 'waitlisted', 1)];
    const checkedIn = row(13, 'booked', null, entry(30));
    eligible.push(checkedIn);
    const everyone = [...cancelled, checkedIn, ...eligible.slice(0, 60)];
    const counts = { booked: 61, waitlisted: 0, checkedIn: 1 };
    const fetcher = vi.fn().mockImplementation(async (input: string) => {
      const url = new URL(input, 'https://gym.test'), offset = Number(url.searchParams.get('offset'));
      const rows = url.searchParams.has('checkInEligible') ? eligible : everyone;
      return Response.json({ data: rows.slice(offset, offset + 50), pagination: { limit: 50, offset, total: rows.length }, counts });
    });
    vi.stubGlobal('fetch', fetcher);
    const read = await attendanceClient.roster(id(2), 50);
    expect(read.data).toEqual(eligible.slice(50));
    expect(read.unlisted.map(entry => entry.displayName)).toEqual(['Member 11', 'Member 12', 'Member 10']);
    // The page and the first unflagged page, then the rest of both rosters (the eligible one from its first page).
    const reads = fetcher.mock.calls.map(call => new URL(String(call[0]), 'https://gym.test').search);
    expect(reads.sort()).toEqual(['?checkInEligible=true&limit=50&offset=0', '?checkInEligible=true&limit=50&offset=50',
      '?checkInEligible=true&limit=50&offset=50', '?limit=50&offset=0', '?limit=50&offset=50'].sort());
  });
  it('reads again when a roster changes during its scan, and never lists a listed member as left out', async () => {
    const booking = (n: number) => ({ id: id(100 + n), memberId: id(n), sessionId: id(2), createdAt: '2026-10-22T12:00:00Z',
      bookedBy: id(n), bookedByKind: 'member', status: 'booked', waitlistPosition: null, queueRank: null, cancelledAt: null });
    const row = (n: number) => ({ displayName: `Member ${n}`, birthday: false, booking: booking(n), attendance: null });
    const eligible = Array.from({ length: 60 }, (_, n) => row(200 + n));
    const everyone = [row(10), ...eligible];
    const counts = { booked: 60, waitlisted: 0, checkedIn: 0 };
    // `shift` reads of the eligible roster's second page come back from a reordered roster: one member read twice, one skipped.
    let shift = 0;
    const fetcher = vi.fn().mockImplementation(async (input: string) => {
      const url = new URL(input, 'https://gym.test'), offset = Number(url.searchParams.get('offset'));
      let rows = url.searchParams.has('checkInEligible') ? eligible : everyone;
      if (rows === eligible && offset === 50 && shift > 0) { shift--; rows = [...eligible.slice(0, 51), ...eligible.slice(52)]; rows.push(eligible[49]!); }
      return Response.json({ data: rows.slice(offset, offset + 50), pagination: { limit: 50, offset, total: rows.length }, counts });
    });
    vi.stubGlobal('fetch', fetcher);
    // The first scan reads a reordered second page, so the read starts again and finds only the Cancelled member's booking.
    shift = 1;
    let read = await attendanceClient.roster(id(2), 0);
    expect(read.unlisted.map(entry => entry.displayName)).toEqual(['Member 10']);
    expect(fetcher.mock.calls.filter(call => String(call[0]).includes('checkInEligible')).length).toBe(4);
    // Reordered on both tries: nobody is offered as left out rather than an eligible member.
    shift = 2;
    read = await attendanceClient.roster(id(2), 0);
    expect(read.unlisted).toEqual([]);
    // A page read before a member left the eligible roster still lists them: they aren't listed again as left out.
    fetcher.mockClear();
    const page = [...eligible.slice(50), row(10)];
    fetcher.mockImplementationOnce(async () => Response.json({ data: page, pagination: { limit: 50, offset: 50, total: 60 }, counts }));
    read = await attendanceClient.roster(id(2), 50);
    expect(read.data).toEqual(page); expect(read.unlisted).toEqual([]);
  });
  it('looks up walk-ins among eligible members only and supports paging', async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ data: [], pagination: { limit: 50, offset: 0, total: 0 } }));
    vi.stubGlobal('fetch', fetcher);
    expect(await attendanceClient.members('River')).toEqual([]);
    const url = new URL(String(fetcher.mock.calls[0]![0]), 'https://gym.test');
    expect(url.pathname).toBe('/api/members');
    expect(Object.fromEntries(url.searchParams)).toEqual({ search: 'River', checkInEligible: 'true', limit: '50', offset: '0' });
    fetcher.mockResolvedValueOnce(Response.json({ data: [], pagination: { limit: 50, offset: 50, total: 0 } }));
    expect(await attendanceClient.members('River', 50)).toEqual([]);
    const pageTwo = new URL(String(fetcher.mock.calls[1]![0]), 'https://gym.test');
    expect(Object.fromEntries(pageTwo.searchParams)).toEqual({ search: 'River', checkInEligible: 'true', limit: '50', offset: '50' });
  });
  it('checks whether a specific visit still exists for the member and session', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ data: [entry(10)], pagination: { limit: 1, offset: 0, total: 1 } }))
      .mockResolvedValueOnce(Response.json({ data: [entry(11)], pagination: { limit: 1, offset: 0, total: 1 } }))
      .mockResolvedValueOnce(Response.json({ data: [], pagination: { limit: 1, offset: 0, total: 0 } }));
    vi.stubGlobal('fetch', fetcher);
    expect(await attendanceClient.visitExists(id(10), id(1), id(2))).toBe(true);
    const url = new URL(String(fetcher.mock.calls[0]![0]), 'https://gym.test');
    expect(url.pathname).toBe('/api/attendance');
    expect(Object.fromEntries(url.searchParams)).toEqual({ memberId: id(1), sessionId: id(2), limit: '1', offset: '0' });
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ credentials: 'same-origin', redirect: 'error' });
    expect(await attendanceClient.visitExists(id(10), id(1), id(2))).toBe(false);
    expect(await attendanceClient.visitExists(id(10), id(1), id(2))).toBe(false);
    await expect(attendanceClient.visitExists(id(10), 'invalid', id(2))).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(3);
    fetcher.mockResolvedValueOnce(Response.json({ error: 'private detail' }, { status: 500 }));
    await expect(attendanceClient.visitExists(id(10), id(1), id(2))).rejects.toThrow('Attendance request failed');
    fetcher.mockResolvedValueOnce(Response.json({ data: [{ id: id(10) }], pagination: { limit: 1, offset: 0, total: 1 } }));
    await expect(attendanceClient.visitExists(id(10), id(1), id(2))).rejects.toThrow();
  });
  it('validates coach input and cannot submit an arbitrary source or import key', async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ data: entry(10) }));
    vi.stubGlobal('fetch', fetcher);
    await attendanceClient.record({ memberId: id(1), sessionId: id(2), programId: null });
    expect(fetcher).toHaveBeenCalledWith('/api/attendance', expect.objectContaining({ method: 'POST', credentials: 'same-origin',
      body: JSON.stringify({ memberId: id(1), sessionId: id(2), programId: null }) }));
    await expect(attendanceClient.record({ memberId: 'invalid', sessionId: null, programId: null })).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('rejects failed responses without displaying backend errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'private detail' }, { status: 500 })));
    await expect(attendanceClient.roster(id(2), 0)).rejects.toThrow('Attendance request failed');
    await expect(attendanceClient.members('River')).rejects.toThrow('Attendance request failed');
    await expect(attendanceClient.record({ memberId: id(1), sessionId: null, programId: null })).rejects.toThrow('Attendance request failed');
  });
  it('notifies refusal listeners once per 403 response and throws a plain Attendance request failed error', async () => {
    const listener = vi.fn();
    const unsubscribe = onApiError(listener);
    try {
      const forbidden = () => Response.json({ error: { details: { reason: ['role_required'] } } }, { status: 403 });
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => forbidden()));
      for (const call of [
        () => attendanceClient.members('River'),
        () => attendanceClient.record({ memberId: id(1), sessionId: null, programId: null }),
        () => attendanceClient.undo(id(10)),
      ]) {
        const failure = await call().catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).constructor).toBe(Error);
        expect((failure as Error).message).toBe('Attendance request failed');
      }
      expect(listener).toHaveBeenCalledTimes(3);
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ status: 403, reason: ['role_required'] }));
    } finally {
      unsubscribe();
    }
  });
});
