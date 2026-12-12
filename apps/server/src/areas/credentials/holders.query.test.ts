// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { formerStaffProfiles, readHolderStandings } from './holders.query.js';
import { createCredentialRecordsService } from './records.js';
import { unmetPromotionRequirements } from './requirements.js';
import { credentialDay } from './state.js';

const db = useTestDatabase(), factory = createFactories(db);
const gymA = uuidv7(), gymB = uuidv7();
beforeAll(async () => { await factory('gyms', gymA, { timezone: 'America/New_York' }); await factory('gyms', gymB); });

describe('holder standings in one batch read', () => {
  it('gives each holder and type its best record and state, sharing records between a member and its linked profile', async () => {
    const membership = await factory('credentialTypes', gymA, { holders: 'both' });
    const windowed = await factory('credentialTypes', gymA, { holders: 'members', reminderDays: [90] });
    const check = await factory('credentialTypes', gymA, { holders: 'staff', restricted: true });
    const [ana, ben, cal] = await Promise.all([factory('members', gymA), factory('members', gymA), factory('members', gymA)]);
    const linked = await factory('staffProfiles', gymA, { memberId: ben.id }), guest = await factory('staffProfiles', gymA);
    const record = (values: Record<string, unknown>) => factory('credentialRecords', gymA, values);
    const old = await record({ typeId: membership.id, memberId: ana.id, expiresOn: '2025-12-31', createdAt: new Date('2025-01-01Z') });
    const renewed = await record({ typeId: membership.id, memberId: ana.id, expiresOn: '2026-12-31', createdAt: new Date('2026-01-01Z') });
    await record({ typeId: membership.id, memberId: ana.id, status: 'revoked', expiresOn: '2030-12-31' });
    const soon = await record({ typeId: windowed.id, memberId: ana.id, expiresOn: '2026-05-30' });
    const pending = await record({ typeId: membership.id, memberId: ben.id, status: 'pending' });
    const onProfile = await record({ typeId: check.id, staffProfileId: linked.id, expiresOn: '2026-03-08' });
    const guestCheck = await record({ typeId: check.id, staffProfileId: guest.id, expiresOn: '2027-01-01' });
    const today = credentialDay(new Date('2026-03-09T15:00:00Z'), 'America/New_York');
    const read = (includeRestricted: boolean, typeIds?: string[]) => db.forGym(gymA, tx => readHolderStandings(tx, { today, includeRestricted,
      memberIds: [ana.id, ben.id, cal.id], staffProfileIds: [linked.id, guest.id], ...(typeIds ? { typeIds } : {}) }));
    const all = await read(true);
    expect(all.get({ kind: 'member', id: ana.id }, membership.id)).toMatchObject({ state: 'current', record: { id: renewed.id } });
    expect(all.get({ kind: 'member', id: ana.id }, windowed.id)).toMatchObject({ state: 'expiring', record: { id: soon.id } });
    expect(all.get({ kind: 'member', id: ben.id }, membership.id)).toMatchObject({ state: 'pending', record: { id: pending.id } });
    expect(all.get({ kind: 'staff', id: linked.id }, membership.id)).toMatchObject({ state: 'pending', record: { id: pending.id } });
    expect(all.get({ kind: 'member', id: ben.id }, check.id)).toMatchObject({ state: 'expired', record: { id: onProfile.id } });
    expect(all.get({ kind: 'staff', id: guest.id }, check.id)).toMatchObject({ state: 'current', record: { id: guestCheck.id } });
    expect(all.get({ kind: 'member', id: cal.id }, membership.id)).toEqual({ holder: { kind: 'member', id: cal.id }, typeId: membership.id, state: 'missing', record: null });
    expect(all.entries).toHaveLength(7);
    expect(old.id).not.toBe(renewed.id);
    const open = await read(false);
    expect(open.entries.some(entry => entry.typeId === check.id)).toBe(false);
    expect(open.get({ kind: 'staff', id: guest.id }, check.id).state).toBe('missing');
    const one = await read(true, [windowed.id]);
    expect(one.entries.map(entry => entry.typeId)).toEqual([windowed.id]);
    expect((await read(true, [])).entries).toEqual([]);
  });
  it('ignores the date a record kept once its type stopped expiring', async () => {
    const type = await factory('credentialTypes', gymA, { holders: 'members', expires: false }), member = await factory('members', gymA);
    const kept = await factory('credentialRecords', gymA, { typeId: type.id, memberId: member.id, expiresOn: '2025-01-31' });
    const standings = await db.forGym(gymA, tx => readHolderStandings(tx, { today: '2026-03-09', includeRestricted: false, memberIds: [member.id] }));
    expect(standings.get({ kind: 'member', id: member.id }, type.id)).toMatchObject({ state: 'current', record: { id: kept.id } });
  });
  it('judges a past day with only the records issued by then, and a backdated promotion the same way', async () => {
    const type = await factory('credentialTypes', gymA, { holders: 'members', requiredForPromotion: true });
    const [late, undated] = await Promise.all([factory('members', gymA), factory('members', gymA)]);
    await factory('credentialRecords', gymA, { typeId: type.id, memberId: late.id, issuedOn: '2026-03-01', expiresOn: '2027-03-01' });
    await factory('credentialRecords', gymA, { typeId: type.id, memberId: undated.id, expiresOn: '2027-03-01' });
    const on = (day: string, asOfDay: boolean) => db.forGym(gymA, tx => readHolderStandings(tx, { today: day, includeRestricted: false,
      memberIds: [late.id, undated.id], typeIds: [type.id], asOfDay }));
    expect((await on('2026-02-01', false)).get({ kind: 'member', id: late.id }, type.id).state).toBe('current');
    const before = await on('2026-02-01', true);
    expect(before.get({ kind: 'member', id: late.id }, type.id).state).toBe('missing');
    // A record without an issue date counts: nothing says it came later.
    expect(before.get({ kind: 'member', id: undated.id }, type.id).state).toBe('current');
    expect((await on('2026-03-01', true)).get({ kind: 'member', id: late.id }, type.id).state).toBe('current');

    const unmetOn = (day: string) => db.forGym(gymA, async tx => [...(await unmetPromotionRequirements(tx,
      { memberIds: [late.id, undated.id], day, types: [{ id: type.id, name: type.name, restricted: false }] })).unmet.keys()]);
    expect(await unmetOn('2026-02-01')).toEqual([late.id]);
    expect(await unmetOn('2026-03-01')).toEqual([]);
  });
  it('tells former staff (a login without a staff role) from current staff and profiles without a login', async () => {
    const [kept, revoked] = await Promise.all([factory('authUser', gymA, { email: 'kept@example.invalid' }),
      factory('authUser', gymA, { email: 'revoked@example.invalid' })]);
    await factory('staffRoles', gymA, { userId: kept.id, role: 'coach' });
    const [current, former, noLogin] = await Promise.all([factory('staffProfiles', gymA, { userId: kept.id }),
      factory('staffProfiles', gymA, { userId: revoked.id }), factory('staffProfiles', gymA)]);
    expect([...await db.forGym(gymA, tx => formerStaffProfiles(tx, [current.id, former.id, noLogin.id]))]).toEqual([former.id]);
    expect([...await db.forGym(gymA, tx => formerStaffProfiles(tx, []))]).toEqual([]);
  });
  it('gives two profiles linked to one member the same records, in the batch and in the holder view', async () => {
    const certificate = await factory('credentialTypes', gymA, { holders: 'staff' }), membership = await factory('credentialTypes', gymA, { holders: 'both' });
    const member = await factory('members', gymA);
    const first = await factory('staffProfiles', gymA, { memberId: member.id }), second = await factory('staffProfiles', gymA, { memberId: member.id });
    // Kept on the second profile from before it was linked, and on the member.
    const kept = await factory('credentialRecords', gymA, { typeId: certificate.id, staffProfileId: second.id, expiresOn: '2027-01-01' });
    const shared = await factory('credentialRecords', gymA, { typeId: membership.id, memberId: member.id, expiresOn: '2027-01-01' });
    const standings = await db.forGym(gymA, tx => readHolderStandings(tx, { today: '2026-03-09', includeRestricted: true,
      memberIds: [member.id], staffProfileIds: [first.id, second.id] }));
    for (const holder of [{ kind: 'member', id: member.id }, { kind: 'staff', id: first.id }, { kind: 'staff', id: second.id }] as const) {
      expect(standings.get(holder, certificate.id), holder.id).toMatchObject({ state: 'current', record: { id: kept.id } });
      expect(standings.get(holder, membership.id), holder.id).toMatchObject({ state: 'current', record: { id: shared.id } });
    }
    // Asked for one profile alone, it still reads the other's.
    const alone = await db.forGym(gymA, tx => readHolderStandings(tx, { today: '2026-03-09', includeRestricted: true, staffProfileIds: [first.id] }));
    expect(alone.get({ kind: 'staff', id: first.id }, certificate.id)).toMatchObject({ record: { id: kept.id } });
    const records = createCredentialRecordsService({ scope: db.forGym, clock: new TestClock('2026-03-09T15:00:00Z') });
    const actor = { gymId: gymA, userId: uuidv7(), roles: ['owner'] as const, timezone: 'America/New_York' };
    const views = await Promise.all([{ memberId: member.id }, { staffProfileId: first.id }, { staffProfileId: second.id }]
      .map(input => records.holder(actor, input)));
    for (const view of views) {
      const ids = view.data.credentials.flatMap(item => item.history.map(record => record.id)).sort();
      expect(ids).toEqual([kept.id, shared.id].sort());
    }
    // Gym B reads none of them.
    expect((await db.forGym(gymB, tx => readHolderStandings(tx, { today: '2026-03-09', includeRestricted: true,
      staffProfileIds: [first.id, second.id] }))).entries).toEqual([]);
    await expect(records.holder({ ...actor, gymId: gymB }, { staffProfileId: first.id })).rejects.toMatchObject({ code: 'not_found' });
  });
  it('reads only the transaction\'s gym, whatever IDs it is given', async () => {
    const type = await factory('credentialTypes', gymB, { holders: 'both' }), member = await factory('members', gymB);
    const profile = await factory('staffProfiles', gymB, { memberId: member.id });
    await factory('credentialRecords', gymB, { typeId: type.id, memberId: member.id });
    const standings = await db.forGym(gymA, tx => readHolderStandings(tx, { today: '2026-03-09', includeRestricted: true,
      memberIds: [member.id], staffProfileIds: [profile.id] }));
    expect(standings.entries).toEqual([]);
    expect(standings.get({ kind: 'member', id: member.id }, type.id).state).toBe('missing');
  });
});
