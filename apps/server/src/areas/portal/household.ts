// SPDX-License-Identifier: AGPL-3.0-only
import { forHousehold, HouseholdAccessError } from '@plaingym/db';
import { AppError, type Clock, type MemberPermission } from '@plaingym/shared';
import {
  paginationSchema, portalHouseholdSchema, portalHouseholdUpdateRequestSchema, portalMemberSchema, portalMemberUpdateRequestSchema,
  portalMembershipSchema, type Pagination, type PortalEmergencyContact, type PortalHouseholdUpdateRequest, type PortalMemberUpdateRequest,
  type ChangeSmsConsentRequest, type ChangeHouseholdSmsConsentRequest, type ChangeLeaderboardHiddenRequest, type ChangeLeaderboardPhotoRequest,
  type UploadMemberPhotoRequest, type ChangeMemberLanguageRequest,
} from '@plaingym/shared/contracts';
import { localDate } from '@plaingym/shared/time';
import type { MemberHouseholdContext, PortalIdentity } from '../../core/interfaces/member-household.js';
import { notFound } from '../../core/interfaces/common.js';
import { clock as defaultClock } from '../../core/clock.js';
import { DemoUploads } from '../../demo/uploads.js';
import { adultBornOnOrBefore } from '../displays/leaderboard.js';
import { createHouseholdAdultFacts, createMemberHouseholdContext, type HouseholdAdultFacts } from '../members/household-users.context.js';
import { createMembersService, type MembersService } from '../members/members.js';
import { createMemberPhotoService, type MemberUploads } from '../members/photos.js';
import { needsGuardian } from '../waivers/snapshot.js';
import { smsState, readPhoneCountry, withoutSmsColumns } from '../members/member-write.js';
import { createGymSettingsAccessor } from '../settings/settings.js';

export type HouseholdQueries = Parameters<Parameters<typeof forHousehold>[1]>[0];
type StoredContact = { name: string; relationship: string | null; phone: string; email: string | null };
/** Contacts keep their stored shape; an empty relationship is stored and shown as none. */
const contact = (row: StoredContact): PortalEmergencyContact => ({ name: row.name, relationship: row.relationship?.trim() || null,
  phone: row.phone, ...(row.email ? { email: row.email } : {}) });
const stored = (row: PortalEmergencyContact): StoredContact => ({ name: row.name, phone: row.phone, email: row.email ?? null,
  relationship: row.relationship?.trim() || null });

type OptedOut = ReadonlyMap<string, string>;
const noOptOuts: OptedOut = new Map();
/** The STOP date is read in the same household transaction as the rows, for rows with a phone, and shown only for a valid number. */
const optedOutFor = (queries: HouseholdQueries, type: 'member' | 'household', rows: readonly { id: string; phone: string | null }[]) => {
  const ids = rows.filter(row => row.phone).map(row => row.id);
  return ids.length ? queries.smsOptedOut(type, ids) : Promise.resolve(noOptOuts);
};
function sms<T extends { phoneE164: string | null }>(state: T, id: string, optedOut: OptedOut) {
  return { ...state, optedOutAt: state.phoneE164 ? optedOut.get(id) ?? null : null };
}
function project(row: Awaited<ReturnType<HouseholdQueries['members']>>[number], country: string | null | undefined, optedOut: OptedOut,
  manageable?: boolean) {
  return portalMemberSchema.parse({ id: row.id, firstName: row.firstName, lastName: row.lastName, email: row.email, phone: row.phone,
    sms: sms(smsState(row, row.phone, country), row.id, optedOut),
    dateOfBirth: row.dateOfBirth, photoKey: row.photoKey, status: row.status, leaderboardHidden: row.leaderboardHidden,
    leaderboardPhoto: row.leaderboardPhoto, language: row.language, leadLanguage: row.leadLanguage ?? null, revision: row.revision,
    emergencyContacts: ('emergencyContacts' in row ? row.emergencyContacts as StoredContact[] | null : null)?.map(contact) ?? [],
    ...(manageable === undefined ? {} : { manageable }) });
}

/**
 * Whether a household member is an adult on the gym-local date `today`, by the leaderboard's rule: a recorded birth date
 * decides; without one, a member is an adult when a payer login of the household is linked to them or they are the
 * household's only member.
 */
export function householdAdult(member: { readonly id: string; readonly dateOfBirth: string | null }, facts: HouseholdAdultFacts, today: string) {
  if (member.dateOfBirth !== null) return member.dateOfBirth <= adultBornOnOrBefore(today);
  return facts.payerMemberIds.has(member.id) || ![...facts.memberIds].some(id => id !== member.id);
}
/**
 * Whether a portal login decides a member's own choices, such as their photo: an adult decides for themselves only, and
 * the payer for each of the household's children. A child's own login, and a payer for another adult, do not.
 */
export function managesMember(context: { readonly role: 'payer' | 'member'; readonly memberId?: string | undefined },
  member: { readonly id: string; readonly dateOfBirth: string | null }, facts: HouseholdAdultFacts, today: string) {
  return householdAdult(member, facts, today) ? member.id === context.memberId : context.role === 'payer';
}

let configuredUploads: MemberUploads | undefined;
/** Runtime supplies the gym's uploads before serving requests; until then the portal photo routes fail closed. */
export function configurePortalPhotos(options: { uploadsFor: MemberUploads }) { configuredUploads = options.uploadsFor; }

/** Opens the household boundary for a portal identity; a denied or missing grant is the same not-found response. */
export function householdReader(scope: typeof forHousehold) {
  return async function read<T>(identity: PortalIdentity, fn: (queries: HouseholdQueries) => Promise<T>) {
    try { return await scope({ kind: 'user', ...identity }, fn); }
    catch (error) {
      if (error instanceof HouseholdAccessError) notFound();
      throw error;
    }
  };
}
/** OpenAPI 200 response for a portal route. */
export const ok = <T>(description: string, schema: T) => ({ 200: { description, content: { 'application/json': { schema } } } });

/**
 * Whom a payer may act for (edit a profile, sign or upload a waiver): their own member, and children whose recorded
 * birth date makes them under 18 in the gym's timezone. An unknown birth date proves nothing, so that member is
 * refused here; the waiver service still requires a guardian signature for them. Member-only logins need a recorded
 * adult birth date, so an adult with their own login is always refused too.
 */
export function payerMayActFor(context: { readonly memberId?: string }, member: { id: string; dateOfBirth: string | null }, now: Date, timezone: string) {
  return member.id === context.memberId || (member.dateOfBirth !== null && needsGuardian(member.dateOfBirth, now, timezone));
}

/** Read-only household access for portal logins; edits go through the members service after the household check. */
export function createPortalHouseholdService(options: {
  households?: MemberHouseholdContext; householdScope?: typeof forHousehold; members?: MembersService; clock?: Clock;
  adultFacts?: ReturnType<typeof createHouseholdAdultFacts>; uploadsFor?: MemberUploads;
} = {}) {
  const households = options.households ?? createMemberHouseholdContext(), scope = options.householdScope ?? forHousehold;
  const clock = options.clock ?? defaultClock, members = options.members ?? createMembersService({ clock });
  const adultFacts = options.adultFacts ?? createHouseholdAdultFacts();
  function uploadsFor(): MemberUploads {
    const uploads = options.uploadsFor ?? configuredUploads;
    if (!uploads) throw new AppError('unavailable', 'Photo storage is not configured');
    return uploads;
  }
  const settings = createGymSettingsAccessor();
  const read = householdReader(scope);
  const phoneCountry = (gymId: string, phones: readonly (string | null)[]) =>
    readPhoneCountry(phones, async () => (await settings.get(gymId)).country);
  async function member(identity: PortalIdentity, id: string, manageable?: (row: { id: string; dateOfBirth: string | null }) => boolean) {
    const { row, optedOut } = await read(identity, async queries => {
      const rows = await queries.member(id);
      return { row: rows[0], optedOut: await optedOutFor(queries, 'member', rows) };
    });
    if (!row) notFound();
    return project(row, await phoneCountry(identity.gymId, [row.phone]), optedOut, manageable?.(row));
  }
  /** The manage rule for one login, with the household's facts read once after the household check. */
  async function manager(identity: PortalIdentity, context: { readonly role: 'payer' | 'member'; readonly memberId?: string | undefined }, timezone: string) {
    const facts = await adultFacts(identity.gymId, identity.householdId), today = localDate(clock.now(), timezone);
    return (row: { id: string; dateOfBirth: string | null }) => managesMember(context, row, facts, today);
  }
  /**
   * The household check, then the manage rule: the member themselves when an adult, or the payer for a child. A member
   * outside the login's scope is not found; one it may see but not manage is forbidden. Returns the member as read.
   */
  async function requireManaged(identity: PortalIdentity, memberId: string, permission: MemberPermission, timezone: string) {
    const context = await households.requireMember(identity, memberId, permission);
    const current = await member(identity, memberId, await manager(identity, context, timezone));
    if (!current.manageable) throw new AppError('forbidden', 'Adults decide for themselves; the payer decides for children');
    return current;
  }
  async function household(identity: PortalIdentity) {
    const { row, optedOut } = await read(identity, async queries => {
      const rows = await queries.household();
      return { row: rows[0], optedOut: await optedOutFor(queries, 'household', rows) };
    });
    if (!row) notFound();
    return portalHouseholdSchema.parse({ ...withoutSmsColumns(row),
      sms: sms(smsState(row, row.phone, await phoneCountry(identity.gymId, [row.phone])), row.id, optedOut),
      address: Object.fromEntries(Object.entries(row.address ?? {}).filter(([, value]) => typeof value === 'string')) });
  }
  const actor = (identity: PortalIdentity) => ({ gymId: identity.gymId, actor: { kind: 'user' as const, userId: identity.userId } });
  return {
    /** Payers read every current household member; an adult member reads only their own profile. */
    async profile(identity: PortalIdentity, memberId: string, timezone: string) {
      const context = await households.requireMember(identity, memberId, 'profile.read');
      return member(identity, memberId, await manager(identity, context, timezone));
    },
    async list(identity: PortalIdentity, input: Pagination, timezone: string) {
      const query = paginationSchema.parse(input), context = await households.requirePayer(identity, 'household.read');
      const manageable = await manager(identity, context, timezone);
      const { rows, page, optedOut } = await read(identity, async queries => {
        const rows = (await queries.members()).filter(row => context.visibleMemberIds.includes(row.id))
          .sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName) || a.id.localeCompare(b.id));
        // A page holds at most 100 members, so their STOP dates come from one batched read.
        const page = rows.slice(query.offset, query.offset + query.limit);
        return { rows, page, optedOut: await optedOutFor(queries, 'member', page) };
      });
      const country = await phoneCountry(identity.gymId, page.map(row => row.phone));
      return { data: page.map(row => project(row, country, optedOut, manageable(row))), pagination: { limit: query.limit, offset: query.offset, total: rows.length } };
    },
    /** Payers edit their own profile and children's profiles; status, memberships and check-in credentials are not fields here. */
    async updateMember(identity: PortalIdentity, memberId: string, input: PortalMemberUpdateRequest, timezone: string) {
      const { emergencyContacts, photoKey, ...changes } = portalMemberUpdateRequestSchema.parse(input);
      const context = await households.requireMember(identity, memberId, 'household.manage');
      const current = await member(identity, memberId);
      if (!payerMayActFor(context, current, clock.now(), timezone)) throw new AppError('forbidden', 'Adults manage their own profile');
      if (photoKey !== undefined && photoKey !== current.photoKey) throw new AppError('invalid_request', 'Use the photo upload endpoint');
      await members.updateMember(actor(identity), memberId, { ...changes, ...(emergencyContacts ? { emergencyContacts: emergencyContacts.map(stored) } : {}) }, 'portal');
      return member(identity, memberId);
    },
    household(identity: PortalIdentity) { return households.requirePayer(identity, 'household.read').then(() => household(identity)); },
    async updateHousehold(identity: PortalIdentity, input: PortalHouseholdUpdateRequest) {
      const changes = portalHouseholdUpdateRequestSchema.parse(input);
      await households.requirePayer(identity, 'household.manage');
      // Through the household boundary first; the members service then writes with the revision check and audit.
      await household(identity);
      await members.updateHousehold(actor(identity), identity.householdId, changes, 'portal');
      return household(identity);
    },
    async changeMemberSmsConsent(identity: PortalIdentity, memberId: string, input: ChangeSmsConsentRequest, timezone: string) {
      const context = await households.requireMember(identity, memberId, 'sms_consent.manage');
      const current = await member(identity, memberId);
      if (!payerMayActFor(context, current, clock.now(), timezone)) throw new AppError('forbidden', 'Adults manage their own consent');
      await members.changeMemberSmsConsent(actor(identity), memberId, input, 'portal');
      return member(identity, memberId);
    },
    /**
     * Hides a member from the gym's leaderboard or shows them again, both ways under the manage rule: an adult for
     * themselves, the payer for the household's children. A member outside the login's scope is not found; one it may
     * see but not decide for (another adult) is forbidden, so that adult's own choice sticks.
     */
    async changeLeaderboardHidden(identity: PortalIdentity, memberId: string, input: ChangeLeaderboardHiddenRequest, timezone: string) {
      // Through the household boundary and the manage rule first; the members service then writes with the revision check and audit.
      await requireManaged(identity, memberId, 'leaderboard.self', timezone);
      await members.changeMemberLeaderboardHidden(actor(identity), memberId, input, 'portal');
      return { ...await member(identity, memberId), manageable: true };
    },
    /** Shows the member's photo on the gym's leaderboard or stops showing it, under the same rule as the hide switch. */
    async changeLeaderboardPhoto(identity: PortalIdentity, memberId: string, input: ChangeLeaderboardPhotoRequest, timezone: string) {
      await requireManaged(identity, memberId, 'leaderboard.self', timezone);
      await members.changeMemberLeaderboardPhoto(actor(identity), memberId, input, 'portal');
      return { ...await member(identity, memberId), manageable: true };
    },
    /**
     * Sets a member's own language under the same rule as the leaderboard switches: an adult for themselves, the payer for
     * the household's children. While the gym has the language switcher off, members don't choose (staff still can).
     */
    async changeLanguage(identity: PortalIdentity, memberId: string, input: ChangeMemberLanguageRequest, gym: { timezone: string; languageSwitcher?: boolean }) {
      await requireManaged(identity, memberId, 'language.self', gym.timezone);
      if (gym.languageSwitcher === false) throw new AppError('forbidden', 'This gym chooses the language for its members');
      await members.changeMemberLanguage(actor(identity), memberId, input, 'portal');
      return { ...await member(identity, memberId), manageable: true };
    },
    async changeHouseholdSmsConsent(identity: PortalIdentity, input: ChangeHouseholdSmsConsentRequest) {
      await households.requirePayer(identity, 'household.manage');
      await household(identity);
      await members.changeHouseholdSmsConsent(actor(identity), identity.householdId, input, 'portal');
      return household(identity);
    },
    requireManaged,
    /**
     * An adult uploads or replaces their own photo, the payer each child's, under the staff upload's file rules; the old
     * file is released and the audit row names the portal. Demo uploads refuse before the file is examined.
     */
    async uploadPhoto(identity: PortalIdentity, memberId: string, input: UploadMemberPhotoRequest, timezone: string) {
      await requireManaged(identity, memberId, 'photo.self', timezone);
      const resolve = uploadsFor(), uploads = await resolve(identity.gymId);
      if (uploads instanceof DemoUploads) await uploads.put();
      await createMemberPhotoService(members, async () => uploads)
        .upload(actor(identity), memberId, input.revision, Buffer.from(input.base64, 'base64'), input.contentType, 'portal');
      return { ...await member(identity, memberId), manageable: true };
    },
    /** Removes a photo under the same rule as an upload, releasing the file; refused in the demo like an upload. */
    async removePhoto(identity: PortalIdentity, memberId: string, revision: number, timezone: string) {
      await requireManaged(identity, memberId, 'photo.self', timezone);
      const resolve = uploadsFor(), uploads = await resolve(identity.gymId);
      if (uploads instanceof DemoUploads) await uploads.put();
      await createMemberPhotoService(members, async () => uploads).remove(actor(identity), memberId, revision, 'portal');
      return { ...await member(identity, memberId), manageable: true };
    },
    /** The photo of a member the login may read, through the household boundary; not found without one. */
    async photo(identity: PortalIdentity, memberId: string) {
      await households.requireMember(identity, memberId, 'profile.read');
      const { photoKey } = await member(identity, memberId);
      if (!photoKey) notFound();
      const uploads = await uploadsFor()(identity.gymId), metadata = await uploads.head(photoKey);
      if (!metadata || metadata.deletedAt) notFound();
      const stream = await uploads.get(photoKey);
      return stream ? { stream, contentType: metadata.contentType } : notFound();
    },
    /** Memberships are read-only in the portal; staff make every membership change. */
    async memberships(identity: PortalIdentity, memberId: string, input: Pagination) {
      const query = paginationSchema.parse(input);
      await households.requireMember(identity, memberId, 'profile.read');
      const { rows, total } = await read(identity, queries => queries.membershipPage(memberId, query));
      return { data: rows.map(row => portalMembershipSchema.parse(row)), pagination: { limit: query.limit, offset: query.offset, total } };
    },
  };
}
export type PortalHouseholdService = ReturnType<typeof createPortalHouseholdService>;
