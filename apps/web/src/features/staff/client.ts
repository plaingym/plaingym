// SPDX-License-Identifier: AGPL-3.0-only
import { parseResponse } from '../../lib/response.js';
import { createApiClient, reasonsIn } from '../../lib/api.js';
import { staffProfileListResponseSchema, staffProfileResponseSchema, staffProfileDetailResponseSchema, staffRoleListResponseSchema, inviteStaffResponseSchema,
  createStaffProfileRequestSchema, updateStaffProfileRequestSchema, inviteStaffRequestSchema, grantStaffRoleRequestSchema,
  staffAccountListResponseSchema, memberListResponseSchema, memberResponseSchema, portalAccessContracts,
  type CreateStaffProfileRequest, type UpdateStaffProfileRequest, type InviteStaffRequest, type AssignableStaffRole } from '@plaingym/shared/contracts';
import { adultAge, hasReachedAge, localDate } from '@plaingym/shared/time';
export class StaffRequestError extends Error {
  constructor(readonly status: number, readonly reason: readonly string[] = []) { super('Staff request failed'); }
}
export type PersonKind = 'member' | 'account' | 'staff';
export interface PersonOption { id: string; displayName: string; email: string | null }
/** The account and the member a staff profile is linked to. */
export interface ProfileLinks { userId: string | null; memberId: string | null }
/** The staff notes a change of links opens: those on the member the profile named, and those on the new member's household. */
export interface OpenedNotes { linked: boolean; others: boolean }
function defined<T extends object>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}
export function createStaffClient(fetcher: typeof fetch = fetch) {
  const api = createApiClient({ fetch: fetcher, credentials: 'same-origin' });
  function check<T>(result: { response: Response; data?: T; error?: unknown }) {
    if (!result.response.ok) throw new StaffRequestError(result.response.status, reasonsIn(result.error));
    return result.data;
  }
  return {
    async people(kind: PersonKind, search: string, offset: number): Promise<{ data: PersonOption[]; total: number }> {
      if (kind === 'member') {
        const page = parseResponse(memberListResponseSchema, check(await api.GET('/api/members', { params: { query: { limit: 25, offset, ...(search ? { search } : {}) } } })));
        return { data: page.data.map(row => ({ id: row.id, displayName: `${row.firstName} ${row.lastName}`, email: row.email })), total: page.pagination.total };
      }
      const page = parseResponse(staffAccountListResponseSchema, check(await api.GET('/api/staff/accounts', { params: { query: { limit: 25, offset, staffOnly: kind === 'staff' ? 'true' : 'false', ...(search ? { search } : {}) } } })));
      return { data: page.data, total: page.pagination.total };
    },
    async person(kind: PersonKind, id: string): Promise<PersonOption | null> {
      if (kind === 'member') {
        const { data } = parseResponse(memberResponseSchema, check(await api.GET('/api/members/{memberId}', { params: { path: { memberId: id } } })));
        return { id: data.id, displayName: `${data.firstName} ${data.lastName}`, email: data.email };
      }
      const page = parseResponse(staffAccountListResponseSchema, check(await api.GET('/api/staff/accounts', { params: { query: { userId: id, limit: 1, offset: 0, staffOnly: kind === 'staff' ? 'true' : 'false' } } })));
      return page.data[0] ?? null;
    },
    /**
     * Which staff notes saving a profile with the links in `next` opens to a coach or front desk user. The server keeps the
     * notes on a member from a user while a profile or their portal login says, or may say, that they are that member.
     * `profile` holds the saved links, none for a new one; `timezone` is the gym's, whose date decides who is a child.
     */
    async opensStaffNotes(profile: ProfileLinks, next: ProfileLinks, timezone = 'UTC'): Promise<OpenedNotes> {
      const opened = { linked: false, others: false };
      if (next.userId === profile.userId && next.memberId === profile.memberId) return opened;
      const restricted = new Map<string, boolean>();
      const isRestricted = async (userId: string) => {
        if (!restricted.size) for (let offset = 0, total = 1; offset < total; offset += 100) {
          const page = parseResponse(staffRoleListResponseSchema, check(await api.GET('/api/staff/roles', { params: { query: { limit: 100, offset } } })));
          for (const { userId: holder, role } of page.data) restricted.set(holder, role !== 'owner' && role !== 'admin' && restricted.get(holder) !== false);
          total = page.pagination.total;
        }
        return restricted.get(userId) ?? false;
      };
      const member = async (id: string) => parseResponse(memberResponseSchema, check(await api.GET('/api/members/{memberId}', { params: { path: { memberId: id } } }))).data;
      const loginIn = async (householdId: string, userId: string) => {
        for (let offset = 0, total = 1; offset < total; offset += 100) {
          const page = parseResponse(portalAccessContracts.logins.response, check(await api.GET('/api/households/{householdId}/portal-logins', { params: { path: { householdId }, query: { limit: 100, offset } } })));
          const login = page.data.find(row => row.userId === userId);
          if (login) return login;
          total = page.pagination.total;
        }
        return undefined;
      };
      const isChild = (dateOfBirth: string | null) => !!dateOfBirth && !hasReachedAge(dateOfBirth, adultAge, localDate(new Date(), timezone));
      const before = profile.userId && profile.memberId && await isRestricted(profile.userId) ? await member(profile.memberId) : undefined;
      const after = next.userId && next.memberId && await isRestricted(next.userId) ? await member(next.memberId) : undefined;
      // The household the user's own profile already named someone in: its other notes are open.
      const settled = next.userId === profile.userId ? before?.householdId : undefined;
      if (before) {
        const login = await loginIn(before.householdId, profile.userId!);
        opened.linked = !login || (login.memberId ? login.memberId !== before.id
          // A login that names nobody keeps the notes on every adult of the household, until the profile names another member of it.
          : isChild(before.dateOfBirth) || (!!after && settled === after.householdId));
      }
      if (after && after.householdId !== settled) {
        const login = await loginIn(after.householdId, next.userId!), address = login?.email?.trim().toLowerCase();
        // Until this link, a login that names nobody kept the notes on every adult, and on a child with the login's address.
        if (login && !login.memberId) for (let offset = 0, total = 1; !opened.others && offset < total; offset += 100) {
          const page = parseResponse(memberListResponseSchema, check(await api.GET('/api/members', { params: { query: { householdId: after.householdId, limit: 100, offset } } })));
          opened.others = page.data.some(row => row.id !== after.id && !row.anonymizedAt
            && (!isChild(row.dateOfBirth) || (!!address && row.email?.trim().toLowerCase() === address)));
          total = page.pagination.total;
        }
      }
      return opened;
    },
    async uploadPhoto(id: string, revision: number, photo: File) {
      let binary = '';
      for (const byte of new Uint8Array(await photo.arrayBuffer())) binary += String.fromCharCode(byte);
      return parseResponse(staffProfileResponseSchema, check(await api.POST('/api/staff/profiles/{staffProfileId}/photo', {
        params: { path: { staffProfileId: id } }, body: { revision, contentType: photo.type as 'image/jpeg' | 'image/png' | 'image/webp', base64: btoa(binary) },
      }))).data;
    },
    async profiles(offset: number, search: string) { return parseResponse(staffProfileListResponseSchema, check(await api.GET('/api/staff/profiles', { params: { query: { limit: 25, offset, ...(search ? { search } : {}) } } }))); },
    /** The records on the profile's linked member that unlinking it asks about; null when there is no such question. */
    async sharedCredentials(id: string) { return parseResponse(staffProfileDetailResponseSchema, check(await api.GET('/api/staff/profiles/{staffProfileId}', { params: { path: { staffProfileId: id } } }))).data.sharedCredentials ?? null; },
    async roles(offset: number) { return parseResponse(staffRoleListResponseSchema, check(await api.GET('/api/staff/roles', { params: { query: { limit: 25, offset } } }))); },
    async createProfile(input: CreateStaffProfileRequest) { return parseResponse(staffProfileResponseSchema, check(await api.POST('/api/staff/profiles', { body: defined(createStaffProfileRequestSchema.parse(input)) }))).data; },
    async updateProfile(id: string, input: UpdateStaffProfileRequest) { return parseResponse(staffProfileResponseSchema, check(await api.PATCH('/api/staff/profiles/{staffProfileId}', { params: { path: { staffProfileId: id } }, body: defined(updateStaffProfileRequestSchema.parse(input)) }))).data; },
    async invite(input: InviteStaffRequest) { return parseResponse(inviteStaffResponseSchema, check(await api.POST('/api/staff/invitations', { body: inviteStaffRequestSchema.parse(input) }))).data; },
    async grantRole(userId: string, role: AssignableStaffRole) { check(await api.POST('/api/staff/roles', { body: grantStaffRoleRequestSchema.parse({ userId, role }) })); },
    async changeRole(id: string, role: AssignableStaffRole, revision: number) { check(await api.PATCH('/api/staff/roles/{staffRoleId}', { params: { path: { staffRoleId: id } }, body: { role, revision } })); },
    async revokeRole(id: string, revision: number) { check(await api.DELETE('/api/staff/roles/{staffRoleId}', { params: { path: { staffRoleId: id } }, body: { revision } })); },
    async resetPassword(userId: string, newPassword: string) { check(await api.POST('/api/staff/users/{userId}/reset-password', { params: { path: { userId } }, body: { newPassword } })); },
  };
}
export type StaffClient = ReturnType<typeof createStaffClient>;
