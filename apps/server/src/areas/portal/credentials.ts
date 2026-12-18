// SPDX-License-Identifier: AGPL-3.0-only
// The household's credentials in the portal: each member the login reads, with their records, states and history, and
// submissions through the household boundary. An adult sends their own; the payer sends a child's.
import { forHousehold, uuidv7 } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { portalCredentialSubmissionFieldsSchema, type PortalCredentialMember } from '@plaingym/shared/contracts';
import { localDate } from '@plaingym/shared/time';
import type { MemberHouseholdContext, PortalIdentity } from '../../core/interfaces/member-household.js';
import { notFound } from '../../core/interfaces/common.js';
import { clock as defaultClock } from '../../core/clock.js';
import { createHouseholdAdultFacts, createMemberHouseholdContext } from '../members/household-users.context.js';
import { checkProof, configuredProofUploads, proofKeyFor, releaseProofs, type ProofUploads } from '../credentials/proofs.js';
import { checkSubmission, forMember, ownCredentialsView, ownRecordView, submissionFields } from '../credentials/submissions.js';
import { householdReader, managesMember } from './household.js';

/** Members' own credentials only: a type for staff alone isn't offered in the portal. */
const forHolder = forMember(false);

export function createPortalCredentialService(options: {
  households?: MemberHouseholdContext; householdScope?: typeof forHousehold; clock?: Clock;
  adultFacts?: ReturnType<typeof createHouseholdAdultFacts>; uploadsFor?: ProofUploads;
} = {}) {
  const households = options.households ?? createMemberHouseholdContext(), scope = options.householdScope ?? forHousehold;
  const clock = options.clock ?? defaultClock, adultFacts = options.adultFacts ?? createHouseholdAdultFacts();
  const read = householdReader(scope);
  const uploadsFor = () => options.uploadsFor ?? configuredProofUploads()
    ?? (() => { throw new AppError('unavailable', 'File storage is not configured'); })();
  /** The manage rule for this login on the gym's day: an adult decides for themselves, the payer for each child. */
  async function manager(identity: PortalIdentity, context: Awaited<ReturnType<MemberHouseholdContext['resolve']>>, today: string) {
    const facts = await adultFacts(identity.gymId, identity.householdId);
    return (member: { id: string; dateOfBirth: string | null }) => managesMember(context, member, facts, today);
  }
  return {
    /**
     * Whether the gym keeps credentials for members: a type members hold that isn't archived. Restricted types never
     * reach the portal, so they don't count. The portal lists its Credentials page only then. No record is read.
     */
    async keptForMembers(identity: PortalIdentity): Promise<boolean> {
      return read(identity, queries => queries.keepsMemberCredentials());
    },
    /** Each member the login reads, with their credentials; restricted types never reach the portal. */
    async list(identity: PortalIdentity, timezone: string): Promise<{ data: { today: string; members: PortalCredentialMember[] } }> {
      const context = await households.resolve(identity), today = localDate(clock.now(), timezone);
      const { people, types, records, linkedWaiting, linkedHeld } = await read(identity, async queries => ({ people: await queries.members(), ...await queries.credentials(today) }));
      const manages = await manager(identity, context, today);
      const visible = people.filter(person => context.visibleMemberIds.includes(person.id))
        .sort((a, b) => a.firstName.localeCompare(b.firstName) || a.lastName.localeCompare(b.lastName) || (a.id < b.id ? -1 : 1));
      return { data: { today, members: visible.map(person => {
        const manageable = manages(person);
        const waiting = new Set(linkedWaiting.filter(row => row.memberId === person.id).map(row => row.typeId));
        const held = new Map(linkedHeld.filter(row => row.memberId === person.id).map(row => [row.typeId, row.expiring ? 'expiring' as const : 'current' as const]));
        return { id: person.id, name: `${person.firstName} ${person.lastName}`, manageable,
          credentials: ownCredentialsView(types, records.filter(record => record.memberId === person.id), today, { forHolder, manageable, waiting, held }) };
      }) } };
    },
    /**
     * Sends a credential for one member, checked against the type before the file is stored and again in the inserting
     * transaction. A member outside the login's reach is not found; one it reads but doesn't decide for is forbidden.
     */
    async submit(identity: PortalIdentity, input: unknown, bytes: Uint8Array | null, timezone: string) {
      const body = portalCredentialSubmissionFieldsSchema.parse(input), fields = submissionFields(body);
      const context = await households.requireMember(identity, body.memberId, 'credentials.self');
      const now = clock.now(), today = localDate(now, timezone);
      // A submission waiting on a staff profile linked to the member counts: the holder has one waiting at a time.
      // One that a staff profile linked to the member holds outside the expiring window is refused the same way (the
      // profile's record stays staff-side); an expiring one takes a renewal.
      const { member, types, waiting, held } = await read(identity, async queries => ({ member: (await queries.member(body.memberId))[0],
        types: await queries.credentialTypes(), waiting: await queries.credentialWaiting(body.memberId, body.typeId),
        held: await queries.credentialHeldOnProfile(body.memberId, body.typeId, today) }));
      if (!member) notFound();
      if (!(await manager(identity, context, today))(member)) throw new AppError('forbidden', 'Adults send their own credentials; the payer sends a child\'s');
      const type = types.find(row => row.id === body.typeId);
      if (!type) throw new AppError('not_found', 'Credential type not found');
      checkSubmission({ ...type, restricted: false }, fields, { hasFile: bytes !== null, waiting, held: held === 'current', holder: forHolder(type) });
      const id = uuidv7(now.getTime());
      const uploads = bytes ? await uploadsFor()(identity.gymId) : null;
      let key: string | null = null;
      if (bytes && uploads) {
        const contentType = await checkProof(identity.gymId, bytes);
        key = proofKeyFor(identity.gymId, id, now);
        await uploads.put(key, bytes, contentType);
      }
      try {
        const row = await read(identity, queries => queries.submitCredential({ id, memberId: member.id, typeId: type.id, ...fields, proofKey: key, now, today },
          (locked, pending, heldElsewhere) => checkSubmission(locked, fields,
            { hasFile: key !== null, waiting: pending, held: heldElsewhere, holder: forHolder(locked) })));
        return { data: ownRecordView(row, type, today) };
      } catch (error) {
        if (key && uploads) await releaseProofs(identity.gymId, [key], async () => uploads);
        throw error;
      }
    },
  };
}
export type PortalCredentialService = ReturnType<typeof createPortalCredentialService>;
