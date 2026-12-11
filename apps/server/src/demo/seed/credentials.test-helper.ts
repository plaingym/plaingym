// SPDX-License-Identifier: AGPL-3.0-only
import { expect } from 'vitest';
import { eq, isNotNull } from 'drizzle-orm';
import { classTags, credentialRecords, credentialSettings, credentialTypeClassTags, credentialTypes, gyms, householdUsers, members,
  staffProfiles, staffRoles } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { localDate } from '@plaingym/shared/time';
import { checkinRefusals, hasCheckinRequirement } from '../../areas/credentials/checkin.js';
import { unmetCoachRequirements } from '../../areas/credentials/requirements.js';
import { createCredentialReviewService } from '../../areas/credentials/review.js';
import { createCredentialSubmissionsService } from '../../areas/credentials/submissions.js';
import { createCredentialTypesService } from '../../areas/credentials/types.js';
import { createCredentialWarningsService } from '../../areas/credentials/warnings.js';
import { createHouseholdAdultFacts, createMemberHouseholdContext } from '../../areas/members/household-users.context.js';
import { createPortalCredentialService } from '../../areas/portal/credentials.js';
import type { FakeUploads } from '../../infra/storage/index.js';
import { demoCredentialTypes, demoProofHolder } from './credentials.js';
import type { DemoFlavour } from './flavours/types.js';
import { memberKey } from './members.js';
import { studentRows } from './portal.fixture.test-helper.js';
import type { TestDatabase } from './seeded-database.test-helper.js';

/**
 * What the credentials seed gives a sandbox of `flavour`, read the way each one-click login reads it: the owner sees every
 * type, the review queue and the warnings; the coach no restricted type but their own records; the student their own
 * credentials in the portal, with their submission waiting. The flavour's first governing body refuses check-in to one
 * lapsed member only, never the student or the kiosk's examples, and the kids classes' coach holds what coaching needs.
 */
export async function expectDemoCredentials(db: TestDatabase, gymId: string, flavour: DemoFlavour, clock: Clock, uploads?: Map<string, FakeUploads>) {
  const bodies = flavour.credentials.governingBodies;
  const rows = await db.forGym(gymId, async tx => ({
    gym: (await tx.select().from(gyms))[0]!, types: await tx.select().from(credentialTypes), settings: await tx.select().from(credentialSettings),
    tagged: await tx.select({ type: credentialTypes.name, tag: classTags.name }).from(credentialTypeClassTags)
      .innerJoin(credentialTypes, eq(credentialTypes.id, credentialTypeClassTags.typeId)).innerJoin(classTags, eq(classTags.id, credentialTypeClassTags.tagId)),
    owner: (await tx.select().from(staffRoles).where(eq(staffRoles.role, 'owner')))[0]!,
    coach: (await tx.select().from(staffRoles).where(eq(staffRoles.role, 'coach')))[0]!,
    profiles: await tx.select().from(staffProfiles), members: await tx.select().from(members),
    files: await tx.select().from(credentialRecords).where(isNotNull(credentialRecords.proofKey)),
  }));
  const today = localDate(clock.now(), rows.gym.timezone), timezone = rows.gym.timezone;
  const owner = { gymId, userId: rows.owner.userId, roles: ['owner'] as const, timezone };
  const coach = { gymId, userId: rows.coach.userId, roles: ['coach'] as const, timezone };

  // Every type warns; the gym has the digest and the dashboard tile on.
  expect(rows.types.map(type => type.name).sort()).toEqual([...Object.values(demoCredentialTypes), ...bodies].sort());
  expect(rows.types.every(type => type.warn)).toBe(true);
  expect(rows.settings).toEqual([expect.objectContaining({ dashboardTile: true, staffDigest: true })]);
  expect(rows.tagged).toEqual([{ type: demoCredentialTypes.safeguarding, tag: flavour.credentials.kidsTag }]);

  // The owner sees every type, the coach none restricted.
  const types = createCredentialTypesService({ scope: db.forGym, clock });
  expect((await types.list(owner)).data.map(type => type.name).sort()).toEqual(rows.types.map(type => type.name).sort());
  expect((await types.list(coach)).data.map(type => type.name)).not.toContain(demoCredentialTypes.background);

  // The coach login's own credentials: their background check as status and dates only, and first aid with its file.
  const own = (await createCredentialSubmissionsService({ scope: db.forGym, clock }).own(coach)).data;
  expect(own.holder?.name).toBe(demoProofHolder);
  expect(own.credentials.map(item => [item.type.name, item.state]).sort()).toEqual([[demoCredentialTypes.background, 'current'],
    [demoCredentialTypes.firstAid, 'current'], [demoCredentialTypes.safeguarding, 'current']]);
  expect(JSON.stringify(own)).not.toMatch(/REF-|screening/);

  // The student's portal: their membership held, and first aid sent in with a file, waiting for review.
  const student = await studentRows(db, gymId);
  const [login] = await db.forGym(gymId, tx => tx.select().from(householdUsers).where(eq(householdUsers.memberId, student.member.id)));
  const portal = createPortalCredentialService({ households: createMemberHouseholdContext(db.forGym), householdScope: db.forHousehold, clock,
    adultFacts: createHouseholdAdultFacts(db.forGym) });
  const identity = { gymId, householdId: student.home.id, userId: login!.userId };
  expect(await portal.keptForMembers(identity)).toBe(true);
  const listed = (await portal.list(identity, timezone)).data.members;
  expect(listed.map(row => row.id)).toEqual([student.member.id]);
  const held = Object.fromEntries(listed[0]!.credentials.map(item => [item.type.name, item.state]));
  expect(held).toEqual({ [demoCredentialTypes.firstAid]: 'pending', ...bodies.length ? { [bodies[0]!]: 'current' } : {},
    ...Object.fromEntries(bodies.slice(1).map(name => [name, 'missing'])) });
  const queue = (await createCredentialReviewService({ scope: db.forGym, clock }).list(owner)).data;
  expect(queue.map(item => [item.typeName, item.holder.id, item.record.hasProof])).toEqual([[demoCredentialTypes.firstAid, student.member.id, true]]);

  // Two files: the coach's certificate and the student's submission, both stored.
  expect(rows.files).toHaveLength(2);
  for (const file of rows.files) if (uploads) expect(await uploads.get(gymId)!.head(file.proofKey!)).toBeTruthy();

  // Owners see warnings on the lapsed and the expiring, staff profiles' and members'.
  const named = (name: string) => rows.members.find(member => memberKey(member) === name)!.id;
  const profile = (name: string) => rows.profiles.find(row => row.displayName === name)!.id;
  const warnings = (await createCredentialWarningsService({ scope: db.forGym, clock }).read(owner,
    { memberIds: bodies.length ? [named('Owen Murphy'), named('Marcus Rivera')] : [], staffProfileIds: [profile('Sam Okafor'), profile('Ana Ribeiro')] })).data;
  expect(JSON.stringify(warnings)).toContain(demoCredentialTypes.firstAid);

  // Check-in: only the lapsed member is refused; the coach of the kids classes holds what coaching them needs.
  await db.forGym(gymId, async tx => {
    expect(await hasCheckinRequirement(tx)).toBe(bodies.length > 0);
    const refused = async (memberId: string) => (await checkinRefusals(tx, { gymId, memberId, at: clock.now() })).length > 0;
    expect(await refused(student.member.id)).toBe(false);
    for (const name of ['Marcus Rivera', 'Elena Petrova', 'Sofia Rivera']) expect(await refused(named(name)), name).toBe(false);
    expect(await refused(named('Owen Murphy'))).toBe(bodies.length > 0);
    const [tag] = await tx.select().from(classTags).where(eq(classTags.name, flavour.credentials.kidsTag));
    expect(await unmetCoachRequirements(tx, { coachId: profile('Priya Nair'), tagIds: [tag!.id], day: today })).toEqual([]);
  });
}
