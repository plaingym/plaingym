// SPDX-License-Identifier: AGPL-3.0-only
import { parseResponse } from '../../lib/response.js';
import { readRefusal } from '../../lib/api.js';
import {
  attendanceContracts, attendanceCredentialRefusalDetailsSchema, attendanceTotalsResponseSchema, bookingsContracts,
  memberListResponseSchema, ranksContracts, classTagListResponseSchema,
  type BookingRosterEntry, type RecordAttendanceRequest, type Member,
} from '@plaingym/shared/contracts';

/**
 * A staff check-in refused because the member is past a credential check-in requirement's grace period: record it again
 * with an `overrideReason`. `types` names only the required types this user may read, and may be empty.
 */
export class CredentialCheckinRefused extends Error {
  constructor(readonly types: readonly string[]) {
    super('A credential this gym requires to check in is missing');
    this.name = 'CredentialCheckinRefused';
  }
}
function refusalDetails(body: unknown): unknown {
  const error = body && typeof body === 'object' && 'error' in body ? body.error : undefined;
  return error && typeof error === 'object' && 'details' in error ? error.details : undefined;
}
async function get(path: string, query: Record<string, string | number>) {
  const params = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)]));
  const result = await fetch(`${path}?${params}`, { credentials: 'same-origin', redirect: 'error', headers: { Accept: 'application/json' } });
  if (!result.ok) { await readRefusal(result); throw new Error('Attendance request failed'); }
  return result.json() as Promise<unknown>;
}
async function catalog<T>(path: string, parse: (value: unknown) => { data: T[]; pagination: { total: number } }) {
  const data: T[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = parse(await get(path, { limit: 100, offset }));
    data.push(...page.data);
    if (offset + 100 >= page.pagination.total) return data;
  }
}
type RosterResponse = ReturnType<typeof bookingsContracts.roster.response.parse>;
/** The most roster pages a scan for left-out bookings reads: a class holds far fewer people. */
const ROSTER_SCAN_PAGES = 40;
const rosterMember = (entry: BookingRosterEntry) => entry.booking?.memberId ?? entry.attendance?.memberId;
/**
 * Every entry of a session roster, from its first page (read here when not given) on; `null` when the scan can't be
 * trusted to list each person once: the roster changed between its page reads (a total moved, or the order shifted so
 * someone was skipped or read twice), or it is longer than the scan reads.
 */
async function readAll(first: RosterResponse | null, read: (offset: number) => Promise<RosterResponse>) {
  const start = first ?? await read(0), data = [...start.data], total = start.pagination.total;
  for (let pages = 1, offset = 50; offset < total; pages++, offset += 50) {
    if (pages >= ROSTER_SCAN_PAGES) return null;
    const next = await read(offset);
    if (next.pagination.total !== total) return null;
    data.push(...next.data);
  }
  return new Set(data.map(rosterMember)).size === total && data.length === total ? data : null;
}
/** Booked first, then the waitlist by its place in line. */
const rosterOrder = (entry: BookingRosterEntry) => entry.booking?.status === 'waitlisted' ? entry.booking.queueRank : 0;
export const attendanceClient = {
  /** Walk-in suggestions: members who can be checked in, never erased or Cancelled ones. */
  async members(search: string, offset = 0): Promise<Member[]> {
    return parseResponse(memberListResponseSchema, await get('/api/members', { search, checkInEligible: 'true', limit: 50, offset })).data;
  },
  /** Checks whether an attendance record still exists for a member and session. */
  async visitExists(attendanceId: string, memberId: string, sessionId: string): Promise<boolean> {
    attendanceContracts.list.query.parse({ memberId, sessionId, limit: 1, offset: 0 });
    return parseResponse(attendanceContracts.list.response,
      await get(attendanceContracts.list.path, { memberId, sessionId, limit: 1, offset: 0 })).data.some(row => row.id === attendanceId);
  },
  /**
   * A page of the session's eligible roster (booked members, then the waitlist in queue order, then walk-ins), and in
   * `unlisted` the whole session's active bookings it leaves out: those of erased or Cancelled members who haven't checked
   * in, booked first and then the waitlist in queue order. Those can't be checked in, but staff can still cancel them.
   * The rosters are read page by page, so when they keep changing during the read (or are too long to scan), `unlisted` stays
   * empty until a later read: never an eligible member marked as one who can't check in, or anyone listed twice.
   */
  async roster(sessionId: string, offset: number) {
    const params = bookingsContracts.roster.params.parse({ sessionId });
    const path = bookingsContracts.roster.path.replace('{sessionId}', params.sessionId);
    const read = async (eligible: boolean, at: number) => parseResponse(bookingsContracts.roster.response,
      await get(path, { ...eligible ? { checkInEligible: 'true' } : {}, limit: 50, offset: at }));
    for (let attempt = 1; ; attempt++) {
      // Every member is on the unflagged roster: when it lists more than the eligible one, some bookings are left out.
      const [page, everyone] = await Promise.all([read(true, offset), read(false, 0)]);
      if (everyone.pagination.total <= page.pagination.total) return { ...page, unlisted: [] as BookingRosterEntry[] };
      const [eligible, all] = await Promise.all([
        readAll(offset === 0 ? page : null, at => read(true, at)),
        readAll(everyone, at => read(false, at)),
      ]);
      if (!eligible || !all) {
        if (attempt < 2) continue;
        return { ...page, unlisted: [] as BookingRosterEntry[] };
      }
      // The page may have been read apart from the scan: whoever it shows is listed.
      const listed = new Set([...page.data, ...eligible].map(rosterMember));
      const unlisted = all.filter(entry => entry.booking && !entry.attendance && !listed.has(entry.booking.memberId))
        .sort((a, b) => rosterOrder(a) - rosterOrder(b));
      return { ...page, unlisted };
    }
  },
  async totals(memberId: string) {
    return parseResponse(attendanceTotalsResponseSchema, await get('/api/attendance/totals', { memberId })).data;
  },
  /** The member's last twelve months by day, with this week's count and their streak. */
  async activity(memberId: string) {
    return parseResponse(attendanceContracts.activity.response, await get(attendanceContracts.activity.path, { memberId })).data;
  },
  async labels() {
    const [programs, tags] = await Promise.all([
      catalog('/api/programs', (value) => parseResponse(ranksContracts.listPrograms.response, value)),
      catalog('/api/schedule/tags', (value) => parseResponse(classTagListResponseSchema, value)),
    ]);
    return { programs, tags };
  },
  /** Throws `CredentialCheckinRefused` when a credential check-in requirement wants a reason first. */
  async record(input: RecordAttendanceRequest) {
    const result = await fetch(attendanceContracts.record.path, { method: 'POST', credentials: 'same-origin', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(attendanceContracts.record.body.parse(input)) });
    if (!result.ok) {
      const refusal = await readRefusal(result);
      const details = result.status === 409 ? attendanceCredentialRefusalDetailsSchema.safeParse(refusalDetails(refusal.body)) : undefined;
      if (details?.success) throw new CredentialCheckinRefused(details.data.types);
      throw new Error('Attendance request failed');
    }
    return parseResponse(attendanceContracts.record.response, await result.json()).data;
  },
  async undo(id: string) {
    const contract = attendanceContracts.undo;
    const params = contract.params.parse({ id });
    const result = await fetch(contract.path.replace('{id}', params.id), { method: 'POST', credentials: 'same-origin', redirect: 'error',
      headers: { Accept: 'application/json' } });
    if (!result.ok) { await readRefusal(result); throw new Error('Attendance request failed'); }
    return parseResponse(contract.response, await result.json()).data;
  },
};
