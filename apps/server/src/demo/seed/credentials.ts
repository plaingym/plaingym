// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray } from 'drizzle-orm';
import {
  classTags, credentialRecords, credentialSettings, credentialTypeClassTags, credentialTypes, forGym, gyms, householdUsers, households,
  members, staffProfiles, uuidv7, writeAudit,
} from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { addDays, localDate, localMidnight } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../core/clock.js';
import {
  checkProof, effectiveRetention, installProofRetention, proofKeyFor, releaseProofs, type ProofInstallRetention, type ProofUploads,
} from '../../areas/credentials/proofs.js';
import { renderPdf } from '../../infra/pdf/index.js';
import { demoEmail, demoStudent } from '../identities.js';
import { demoHouseholds, demoStaff, householdEmail, memberKey, type DemoCoach } from './members.js';
import { flavourOf } from './flavours/index.js';
import type { SeedStep } from './index.js';

export const credentialsSeeded = 'demo.credentials_seeded';
/** The types every flavour keeps for its coaches; the flavour adds its governing body memberships for members. */
export const demoCredentialTypes = { background: 'Background check', safeguarding: 'Safeguarding course', firstAid: 'First aid' } as const;
/** Reminders 30 and 7 days before a record expires, on every type that takes them (never a restricted one). */
export const demoReminderDays = [30, 7];
/** The first governing body is needed to check in, with two weeks' grace. */
export const demoCheckInGraceDays = 14;
/** Days before the seed's day the requirement turned on: before Owen's record lapsed, so his grace is long past. Every
 * active sample member holds the type, so nobody else is refused. */
export const demoCheckInRequiredDays = 60;
/** Days from the seed's day to each coach's expiry date, by type: one first aid lapsed and a few expiring within 30 days. */
export const demoStaffExpiry: Readonly<Record<DemoCoach, { background: number; safeguarding: number; firstAid: number }>> = {
  'Ana Ribeiro': { background: 610, safeguarding: 420, firstAid: 500 },
  'Jordan Lee': { background: 480, safeguarding: 230, firstAid: 300 },
  'Priya Nair': { background: 700, safeguarding: 540, firstAid: 19 },
  'Sam Okafor': { background: 21, safeguarding: 160, firstAid: -10 },
};
/** Jordan's first aid record holds a file (unless the install deletes files on approval), like a scanned certificate. */
export const demoProofHolder: DemoCoach = 'Jordan Lee';
/**
 * Governing body expiry dates, days from the seed's day, for the sample members whose first membership differs from the
 * spread the rest get: a few expiring, and Owen, not seen for weeks, lapsed well past the check-in grace period.
 */
export const demoMembershipExpiry: Readonly<Record<string, number>> = { 'Owen Murphy': -45, 'Sofia Rivera': 9, 'Tom Becker': 18, 'Kemi Adeyemi': 26 };
/** In a gym with a second governing body, the competition team and a few others hold it too: one expiring, one lapsed. */
export const demoSecondBody: Readonly<Record<string, number>> = {
  'Marcus Rivera': 240, 'Aisha Khan': 14, 'Tobi Adeyemi': 300, 'Elena Petrova': 180, 'Kenji Watanabe': -20, 'Ava Chen': 200,
};
/** The one-click student holds the first governing body, and has sent in first aid with a file, waiting for review. */
export const demoStudentMembershipDays = 230;

/** `proofRetention` is the install's `CREDENTIAL_PROOF_RETENTION`; without it, the one the runtime configured. */
type SeedOptions = { scope?: typeof forGym; clock?: Clock; uploadsFor: ProofUploads; proofRetention?: ProofInstallRetention };
type TypeRow = typeof credentialTypes.$inferInsert;
type RecordRow = typeof credentialRecords.$inferInsert;

/** A short sample certificate, rendered at seed time, standing in for a scan a person would attach. */
function certificate(title: string, holder: string, issuedOn: string, now: Date) {
  return renderPdf({ title, createdAt: now, footer: 'Sample document for a demo gym.', blocks: [
    { kind: 'text', text: title, size: 22 }, { kind: 'text', text: `Awarded to ${holder}`, size: 16 },
    { kind: 'text', text: `Completed on ${issuedOn}. Valid for three years.`, size: 12 }] });
}

/**
 * The credentials a sample gym keeps, written directly once a gym has no credential type: every flavour's coach
 * background check (restricted), safeguarding course (needed to coach classes with the flavour's kids tag) and first aid
 * (members and staff, with files and self-submission); the flavour's governing body memberships for members (the first
 * needed to check in). Warnings and reminders are on for each type, the staff digest and the dashboard tile for the gym.
 * The proof files are stored first; a run that finds types already there, or fails, releases them.
 */
export function credentialsSeed(options: SeedOptions): SeedStep {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  return { id: 'credentials', kind: 'flavour', async run(context) {
    const { gymId } = context, flavour = flavourOf(context), now = clock.now(), today = localDate(now, context.timezone);
    const on = (days: number) => addDays(today, days);
    const present = () => scope(gymId, async tx => (await tx.select({ id: credentialTypes.id }).from(credentialTypes).limit(1)).length > 0);
    if (await present()) return;
    const found = await scope(gymId, async tx => {
      const profiles = await tx.select({ id: staffProfiles.id, name: staffProfiles.displayName, userId: staffProfiles.userId }).from(staffProfiles)
        .where(inArray(staffProfiles.displayName, demoStaff.map(row => row.displayName)));
      const sample = await tx.select({ id: members.id, firstName: members.firstName, lastName: members.lastName, status: members.status })
        .from(members).innerJoin(households, eq(households.id, members.householdId))
        .where(inArray(households.email, demoHouseholds.map(householdEmail)));
      const [student] = await tx.select({ id: members.id, userId: householdUsers.userId }).from(householdUsers)
        .innerJoin(households, eq(households.id, householdUsers.householdId)).innerJoin(members, eq(members.id, householdUsers.memberId))
        .where(and(eq(households.email, demoEmail(gymId, 'student')), eq(members.firstName, demoStudent.firstName),
          eq(members.lastName, demoStudent.lastName))).limit(1);
      const [tag] = await tx.select({ id: classTags.id }).from(classTags).where(eq(classTags.name, flavour.credentials.kidsTag)).limit(1);
      return { profiles: new Map(profiles.map(row => [row.name, row])), sample, student, tag };
    });
    if (found.profiles.size !== demoStaff.length) throw new Error('Demo credentials need the sample coaches');
    const manager = found.profiles.get('Ana Ribeiro')!, verified = { verifiedBy: manager.userId, verifiedAt: manager.userId ? now : null };
    const coach = (name: DemoCoach) => found.profiles.get(name)!.id;
    const id = () => uuidv7(now.getTime()), row = (values: Omit<TypeRow, 'id' | 'gymId' | 'createdAt'>): TypeRow & { id: string } =>
      ({ id: id(), gymId, createdAt: now, ...values });
    const install = options.proofRetention ?? installProofRetention(), keep = install === 'keep' ? 'keep' : 'delete_on_approval';
    const reminding = { reminderDays: demoReminderDays, warn: true };
    const background = row({ name: demoCredentialTypes.background, holders: 'staff', expires: true, validityMonths: 36, restricted: true, warn: true });
    const safeguarding = row({ name: demoCredentialTypes.safeguarding, holders: 'staff', expires: true, validityMonths: 24,
      requiredToCoach: found.tag ? 'tags' : 'off', ...reminding });
    const firstAid = row({ name: demoCredentialTypes.firstAid, holders: 'both', hasNumber: true, expires: true, validityMonths: 36,
      allowsProof: true, allowsSelfSubmission: true, proofRetention: keep, ...reminding });
    const bodies = flavour.credentials.governingBodies.map((name, index) => row({ name, holders: 'members', hasNumber: true, expires: true,
      validityMonths: 12, allowsSelfSubmission: true, ...reminding,
      ...index === 0 ? { requiredToCheckIn: true, checkInGraceDays: demoCheckInGraceDays,
        checkInRequiredSince: localMidnight(on(-demoCheckInRequiredDays), context.timezone) } : {} }));

    const records: (RecordRow & { id: string })[] = [];
    const record = (typeId: string, holder: { memberId: string } | { staffProfileId: string }, expiresIn: number, months: number,
      extra: Pick<RecordRow, 'number' | 'provider' | 'reference'> = {}) => {
      const expiresOn = on(expiresIn), entry = { id: id(), gymId, createdAt: now, typeId, ...holder, status: 'current',
        issuedOn: addDays(expiresOn, -Math.round(months * 30.4)), expiresOn, ...verified, ...extra };
      records.push(entry);
      return entry;
    };
    demoStaff.forEach(({ displayName: name }, index) => {
      const staffProfileId = coach(name), days = demoStaffExpiry[name];
      record(background.id, { staffProfileId }, days.background, 36, { provider: 'Sample screening service', reference: `REF-${48213 + index * 1171}` });
      record(safeguarding.id, { staffProfileId }, days.safeguarding, 24);
      record(firstAid.id, { staffProfileId }, days.firstAid, 36, { number: `FA-${30417 + index * 853}` });
    });
    const active = found.sample.filter(member => member.status === 'active').sort((a, b) => memberKey(a).localeCompare(memberKey(b)));
    bodies.forEach((body, index) => {
      const code = index === 0 ? 'NGB' : 'RGB';
      if (index === 0) active.forEach((member, place) => record(body.id, { memberId: member.id },
        demoMembershipExpiry[memberKey(member)] ?? 40 + (place * 47) % 300, 12, { number: `${code}-${104_210 + place * 389}` }));
      else active.filter(member => memberKey(member) in demoSecondBody).forEach((member, place) => record(body.id, { memberId: member.id },
        demoSecondBody[memberKey(member)]!, 12, { number: `${code}-${52_870 + place * 211}` }));
    });
    if (found.student && bodies[0]) record(bodies[0].id, { memberId: found.student.id }, demoStudentMembershipDays, 12, { number: 'NGB-119044' });

    // The files: Jordan's certificate on their current record, and the student's on the submission waiting for review.
    const files: { recordId: string; title: string; holder: string; issuedOn: string }[] = [];
    if (effectiveRetention({ proofRetention: keep }, install) === 'keep') {
      const held = records.find(entry => entry.typeId === firstAid.id && entry.staffProfileId === coach(demoProofHolder))!;
      files.push({ recordId: held.id, title: 'First aid certificate', holder: demoProofHolder, issuedOn: held.issuedOn! });
    }
    if (found.student) {
      const issuedOn = on(-12), pending = { id: id(), gymId, createdAt: now, typeId: firstAid.id, memberId: found.student.id, status: 'pending',
        number: 'FA-77120', issuedOn, expiresOn: addDays(issuedOn, 3 * 365), submittedBy: found.student.userId };
      records.push(pending);
      files.push({ recordId: pending.id, title: 'First aid certificate', holder: memberKey(demoStudent), issuedOn });
    }
    const uploads = await options.uploadsFor(gymId), stored: string[] = [];
    try {
      for (const file of files) {
        const bytes = await certificate(file.title, file.holder, file.issuedOn, now), key = proofKeyFor(gymId, file.recordId, now);
        await uploads.put(key, bytes, await checkProof(gymId, bytes));
        stored.push(key);
        records.find(entry => entry.id === file.recordId)!.proofKey = key;
      }
      const written = await scope(gymId, async tx => {
        // Another run that wrote them first wins.
        await tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, gymId)).for('update');
        if ((await tx.select({ id: credentialTypes.id }).from(credentialTypes).limit(1)).length) return false;
        await tx.insert(credentialTypes).values([background, safeguarding, firstAid, ...bodies]);
        if (found.tag) await tx.insert(credentialTypeClassTags).values({ id: id(), gymId, createdAt: now, typeId: safeguarding.id, tagId: found.tag.id });
        await tx.insert(credentialRecords).values(records);
        const [settings] = await tx.select({ id: credentialSettings.id, revision: credentialSettings.revision }).from(credentialSettings).for('update');
        if (settings) await tx.update(credentialSettings).set({ dashboardTile: true, staffDigest: true, revision: settings.revision + 1 })
          .where(eq(credentialSettings.id, settings.id));
        else await tx.insert(credentialSettings).values({ id: id(), gymId, createdAt: now, dashboardTile: true, staffDigest: true });
        await writeAudit(tx, { gymId, actorKind: 'system', action: credentialsSeeded, targetType: 'gym', targetId: gymId, occurredAt: now,
          after: { types: 3 + bodies.length, records: records.length, files: stored.length } });
        return true;
      });
      if (!written) await releaseProofs(gymId, stored, async () => uploads);
    } catch (error) {
      await releaseProofs(gymId, stored, async () => uploads).catch(() => undefined);
      throw error;
    }
  } };
}
