// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { readCredentialStandings } from '../reports/credentials.query.js';
import { composeDigest } from './digest.js';
import { createCredentialRequirementsService } from './requirements.js';

const db = useTestDatabase(), factory = createFactories(db);
const gymId = uuidv7(), timezone = 'America/New_York', today = '2026-03-09', now = new Date('2026-03-09T15:00:00Z');
const actor = { gymId, userId: uuidv7(), roles: ['owner'] as const, timezone };
beforeAll(async () => { await factory('gyms', gymId, { timezone }); });

const type = (values: Record<string, unknown>) => factory('credentialTypes', gymId, { holders: 'staff', expires: true, ...values });
const coach = (displayName: string, values: Record<string, unknown> = {}) => factory('staffProfiles', gymId, { displayName, ...values });
const record = (values: Record<string, unknown>) => factory('credentialRecords', gymId, { status: 'current', ...values });
async function session(name: string, coachId: string, startsAt: string, tagIds: string[] = []) {
  const start = new Date(startsAt), row = await factory('classSessions', gymId, { name, coachId, startsAt: start,
    endsAt: new Date(start.getTime() + 3600_000) });
  for (const tagId of tagIds) await factory('classSessionTags', gymId, { sessionId: row.id, tagId });
  return row;
}
const digest = () => db.forGym(gymId, tx => composeDigest(tx, today, now, timezone));

describe('the staff digest and the coaching requirement', () => {
  it('name the same coaches and types for classes of every requirement kind, an expired record included', async () => {
    const everyClass = await type({ name: 'Safeguarding', requiredToCoach: 'all' });
    const tagged = await type({ name: 'Coaching certificate', requiredToCoach: 'tags' });
    const restricted = await type({ name: 'Background check', requiredToCoach: 'all', restricted: true });
    const kids = await factory('classTags', gymId, {});
    await factory('credentialTypeClassTags', gymId, { typeId: tagged.id, tagId: kids!.id });
    const [held, lapsed, lapsing, lacking] = await Promise.all([coach('Coach Held'), coach('Coach Lapsed'), coach('Coach Lapsing'),
      coach('Coach Lacking')]);
    for (const typeId of [everyClass.id, tagged.id, restricted.id]) await record({ typeId, staffProfileId: held.id, expiresOn: '2027-01-01' });
    await record({ typeId: everyClass.id, staffProfileId: lapsed.id, expiresOn: '2026-03-01' });
    // Held through the 12th in the gym's zone: a class on the 11th is covered, one on the 13th isn't.
    await record({ typeId: everyClass.id, staffProfileId: lapsing.id, expiresOn: '2026-03-12' });
    // Coach Lacking lacks the restricted type too.
    for (const profile of [lapsed, lapsing]) await record({ typeId: restricted.id, staffProfileId: profile.id, expiresOn: '2027-01-01' });
    const sessions = [
      await session('Adults', lapsed.id, '2026-03-10T23:00:00Z'), await session('Kids', lapsed.id, '2026-03-11T22:00:00Z', [kids!.id]),
      await session('Adults', lapsed.id, '2026-03-12T23:00:00Z'), await session('Adults', lapsing.id, '2026-03-11T23:00:00Z'),
      await session('Open mat', lapsing.id, '2026-03-13T23:00:00Z'), await session('Kids', held.id, '2026-03-12T22:00:00Z', [kids!.id]),
      await session('Kids', lacking.id, '2026-03-14T22:00:00Z', [kids!.id]),
    ];
    const { data: { lapses } } = await createCredentialRequirementsService({ scope: db.forGym })
      .coachLapses(actor, { sessionIds: sessions.map(row => row.id) });

    // What the class badges say, grouped as the digest groups it: per coach and type, the first class and the count.
    const names = new Map([[held.id, 'Coach Held'], [lapsed.id, 'Coach Lapsed'], [lapsing.id, 'Coach Lapsing'], [lacking.id, 'Coach Lacking']]);
    const expected = new Map<string, { holder: string; type: string; className: string; classes: number }>();
    for (const row of sessions) for (const lapse of lapses.filter(entry => entry.sessionId === row.id))
      for (const entry of lapse.types) {
        const key = `${lapse.coachId}:${entry.typeId}`, line = expected.get(key);
        if (line) line.classes++;
        else expected.set(key, { holder: names.get(lapse.coachId)!, type: entry.typeName, className: row.name, classes: 1 });
      }
    const coaches = (await digest()).coaches.lines.map(({ holder, type, className, classes }) => ({ holder, type, className, classes }));
    const sort = <T extends { holder: string; type: string }>(lines: T[]) => [...lines].sort((a, b) => `${a.holder}${a.type}`.localeCompare(`${b.holder}${b.type}`));
    expect(sort(coaches)).toEqual(sort([...expected.values()].filter(line => line.type !== 'Background check')));
    expect(sort(coaches)).toEqual(sort([
      { holder: 'Coach Lacking', type: 'Safeguarding', className: 'Kids', classes: 1 },
      { holder: 'Coach Lacking', type: 'Coaching certificate', className: 'Kids', classes: 1 },
      { holder: 'Coach Lapsed', type: 'Safeguarding', className: 'Adults', classes: 3 },
      { holder: 'Coach Lapsed', type: 'Coaching certificate', className: 'Kids', classes: 1 },
      { holder: 'Coach Lapsing', type: 'Safeguarding', className: 'Open mat', classes: 1 },
    ]));
    // The restricted type is never in the digest, though the badge counts it.
    expect(lapses.some(lapse => lapse.types.some(entry => entry.typeId === restricted.id))).toBe(true);
  });

  it('leave out a former coach\'s expiring and waiting records, as the Credentials report does', async () => {
    const firstAid = await type({ name: 'First aid' });
    const [stays, leaves] = await Promise.all([factory('authUser', gymId, { email: `stays.${gymId.slice(-12)}@example.invalid` }),
      factory('authUser', gymId, { email: `leaves.${gymId.slice(-12)}@example.invalid` })]);
    await factory('staffRoles', gymId, { userId: stays.id, role: 'coach' });
    const current = await coach('Coach Staying', { userId: stays.id }), former = await coach('Coach Gone', { userId: leaves.id });
    const noLogin = await coach('Visiting Coach');
    for (const profile of [current, former, noLogin]) await record({ typeId: firstAid.id, staffProfileId: profile.id, expiresOn: '2026-03-20' });
    await record({ typeId: firstAid.id, staffProfileId: former.id, status: 'pending', expiresOn: '2027-03-20' });
    const sections = await digest();
    const holders = (section: keyof typeof sections) => sections[section].lines.filter(line => line.type === 'First aid').map(line => line.holder).sort();
    expect(holders('expiring')).toEqual(['Coach Staying', 'Visiting Coach']);
    expect(holders('pending')).toEqual([]);
  });

  it('keeps a former coach\'s records under their linked active member for types members hold', async () => {
    const shared = await type({ name: 'CPR', holders: 'both' });
    const lapsed = await type({ name: 'AED', holders: 'both' });
    const renewal = await type({ name: 'Water safety', holders: 'both' });
    const staffOnly = await type({ name: 'Coaching license', holders: 'staff' });
    const [activeUser, cancelledUser, erasedUser] = await Promise.all([
      factory('authUser', gymId, { email: `active.${gymId.slice(-12)}@example.invalid` }),
      factory('authUser', gymId, { email: `cancelled.${gymId.slice(-12)}@example.invalid` }),
      factory('authUser', gymId, { email: `erased.${gymId.slice(-12)}@example.invalid` }),
    ]);
    const [activeMember, cancelledMember, erasedMember] = await Promise.all([
      factory('members', gymId, { firstName: 'Maya', lastName: 'Lin', status: 'active' }),
      factory('members', gymId, { firstName: 'Sam', lastName: 'West', status: 'cancelled' }),
      factory('members', gymId, { firstName: 'Pat', lastName: 'Void', status: 'active', anonymizedAt: new Date('2026-03-01T12:00:00Z') }),
    ]);
    const [activeProfile, cancelledProfile, erasedProfile] = await Promise.all([
      coach('Former Coach Maya', { userId: activeUser.id, memberId: activeMember.id }),
      coach('Former Coach Sam', { userId: cancelledUser.id, memberId: cancelledMember.id }),
      coach('Former Coach Pat', { userId: erasedUser.id, memberId: erasedMember.id }),
    ]);
    await record({ typeId: shared.id, staffProfileId: activeProfile.id, expiresOn: '2026-03-20' });
    await record({ typeId: shared.id, staffProfileId: activeProfile.id, status: 'pending', expiresOn: '2027-03-20' });
    await record({ typeId: lapsed.id, staffProfileId: activeProfile.id, expiresOn: '2026-03-01' });
    await record({ typeId: renewal.id, staffProfileId: activeProfile.id, expiresOn: '2026-03-01' });
    await record({ typeId: renewal.id, memberId: activeMember.id, expiresOn: '2027-06-01' });
    await record({ typeId: staffOnly.id, staffProfileId: activeProfile.id, expiresOn: '2026-03-20' });
    for (const profile of [cancelledProfile, erasedProfile]) {
      await record({ typeId: shared.id, staffProfileId: profile.id, expiresOn: '2026-03-20' });
      await record({ typeId: lapsed.id, staffProfileId: profile.id, expiresOn: '2026-03-01' });
      await record({ typeId: shared.id, staffProfileId: profile.id, status: 'pending', expiresOn: '2027-03-20' });
    }
    const sections = await digest();
    const lines = (section: keyof typeof sections, typeName: string) =>
      sections[section].lines.filter(line => line.type === typeName).map(line => line.holder);
    expect(lines('expiring', 'CPR')).toEqual(['Maya Lin']);
    expect(lines('pending', 'CPR')).toEqual(['Maya Lin']);
    expect(lines('lapsed', 'AED')).toEqual(['Maya Lin']);
    expect(lines('lapsed', 'Water safety')).toEqual([]);
    expect(lines('expiring', 'Coaching license')).toEqual([]);
  });

  it('lists a trial, visitor or prospect member\'s waiting submission, but not their expiring record, a cancelled or an erased member\'s', async () => {
    const waiver = await type({ name: 'Photo release', holders: 'members' });
    const people = await Promise.all([
      factory('members', gymId, { firstName: 'Tess', lastName: 'Trial', status: 'trial' }),
      factory('members', gymId, { firstName: 'Vic', lastName: 'Visitor', status: 'visitor' }),
      factory('members', gymId, { firstName: 'Pia', lastName: 'Prospect', status: 'prospect' }),
      factory('members', gymId, { firstName: 'Cal', lastName: 'Cancelled', status: 'cancelled' }),
      factory('members', gymId, { firstName: 'Eve', lastName: 'Erased', status: 'trial', anonymizedAt: new Date('2026-03-01T12:00:00Z') }),
    ]);
    for (const member of people) {
      await record({ typeId: waiver.id, memberId: member.id, status: 'pending', expiresOn: '2027-03-20' });
      await record({ typeId: waiver.id, memberId: member.id, expiresOn: '2026-03-20' });
    }
    const sections = await digest();
    const lines = (section: keyof typeof sections) => sections[section].lines.filter(line => line.type === 'Photo release').map(line => line.holder).sort();
    expect(lines('pending')).toEqual(['Pia Prospect', 'Tess Trial', 'Vic Visitor']);
    expect(lines('expiring')).toEqual([]);
  });

  it('judge a class already held by the records as they stood on its day, so a later credential gives it no badge', async () => {
    const required = await type({ name: 'Past class license', requiredToCoach: 'all' });
    const profile = await coach('Coach Later');
    await record({ typeId: required.id, staffProfileId: profile.id, issuedOn: '2026-03-05', expiresOn: '2027-03-05' });
    const before = await session('Before issue', profile.id, '2026-03-03T23:00:00Z'), after = await session('After issue', profile.id, '2026-03-07T23:00:00Z');
    const next = await session('Upcoming', profile.id, '2026-03-12T23:00:00Z');
    const service = createCredentialRequirementsService({ scope: db.forGym, clock: new TestClock(now) });
    const { data: { lapses } } = await service.coachLapses(actor, { sessionIds: [before.id, after.id, next.id] });
    const lapsing = lapses.filter(lapse => lapse.types.some(entry => entry.typeId === required.id)).map(lapse => lapse.sessionId);
    expect(lapsing).toEqual([before.id]);
  });

  describe('with a member linked to a staff profile, lists each record under the holder the Credentials report does', () => {
    const roleUser = async (label: string, role: string | null) => {
      const user = await factory('authUser', gymId, { email: `${label}.${gymId.slice(-12)}@example.invalid` });
      if (role) await factory('staffRoles', gymId, { userId: user.id, role });
      return user;
    };
    /** The report's rows for one type that hold a record, as `holder:state`. */
    const reported = async (typeId: string) => {
      const standings = await db.forGym(gymId, tx => readCredentialStandings(tx, { gymId, today, includeRestricted: false, typeId }));
      return standings!.rows.filter(row => row.record).map(row => `${row.holder.name}:${row.state}`).sort();
    };
    const digested = async (typeName: string) => {
      const sections = await digest(), state = { expiring: 'expiring', lapsed: 'expired' } as const;
      return (['expiring', 'lapsed'] as const).flatMap(section => sections[section].lines
        .filter(line => line.type === typeName).map(line => `${line.holder}:${state[section]}`)).sort();
    };

    it('(a) a current coach whose linked member is cancelled still has the lapse added after the link', async () => {
      const license = await type({ name: 'Linked license A' });
      const member = await factory('members', gymId, { firstName: 'Cass', lastName: 'Gone', status: 'cancelled' });
      const user = await roleUser('cancelled-link', 'coach');
      await coach('Coach Cass', { userId: user.id, memberId: member.id });
      await record({ typeId: license.id, memberId: member.id, expiresOn: '2026-03-01' });
      expect(await reported(license.id)).toEqual(['Coach Cass:expired']);
      expect(await digested('Linked license A')).toEqual(['Coach Cass:expired']);
    });

    it('(b) a former coach\'s staff-only record on their member row is left out', async () => {
      const license = await type({ name: 'Linked license B' });
      const member = await factory('members', gymId, { firstName: 'Fran', lastName: 'Former', status: 'active' });
      const user = await roleUser('former-member-row', null);
      await coach('Coach Fran', { userId: user.id, memberId: member.id });
      await record({ typeId: license.id, memberId: member.id, expiresOn: '2026-03-20' });
      await record({ typeId: license.id, memberId: member.id, status: 'pending', expiresOn: '2027-03-20' });
      expect(await reported(license.id)).toEqual([]);
      expect(await digested('Linked license B')).toEqual([]);
      expect((await digest()).pending.lines.filter(line => line.type === 'Linked license B')).toEqual([]);
    });

    it('(c) with a current and a former profile on one member, a record on the former one still decides the current coach\'s lapse', async () => {
      const license = await type({ name: 'Linked license C' });
      const member = await factory('members', gymId, { firstName: 'Cory', lastName: 'Two', status: 'active' });
      const [currentUser, formerUser] = [await roleUser('two-current', 'coach'), await roleUser('two-former', null)];
      const current = await coach('Coach Cory', { userId: currentUser.id, memberId: member.id });
      const former = await coach('Coach Cory (old)', { userId: formerUser.id, memberId: member.id });
      await record({ typeId: license.id, staffProfileId: current.id, expiresOn: '2025-01-01' });
      await record({ typeId: license.id, staffProfileId: former.id, expiresOn: '2026-03-01' });
      expect(await reported(license.id)).toEqual(['Coach Cory:expired']);
      expect(await digested('Linked license C')).toEqual(['Coach Cory:expired']);
    });
  });
});
