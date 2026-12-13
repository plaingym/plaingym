// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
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
});
