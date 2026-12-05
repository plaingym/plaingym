// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createOwnLanguageReader } from './language.js';
const database = useTestDatabase(), factory = createFactories(database);

describe('a person\'s own language', () => {
  it('reads a staff user\'s from their profile and a member\'s from the member, in the gym the request is for', async () => {
    const gymA = uuidv7(), gymB = uuidv7();
    await factory('gyms', gymA, { language: 'pt-BR', region: 'BR' });
    await factory('gyms', gymB);
    const staff = await factory('authUser', gymA), unset = await factory('authUser', gymA);
    await factory('staffProfiles', gymA, { userId: staff.id, language: 'en' });
    await factory('staffProfiles', gymA, { userId: unset.id });
    const home = await factory('households', gymA);
    const member = await factory('members', gymA, { householdId: home.id, language: 'en' });
    const follows = await factory('members', gymA, { householdId: home.id });
    const read = createOwnLanguageReader(database.forGym);
    const memberPrincipal = (memberId?: string) => ({ kind: 'member' as const, userId: uuidv7(),
      scope: memberId ? { gymId: gymA, householdId: home.id, role: 'member' as const, memberId } : { gymId: gymA, householdId: home.id, role: 'payer' as const } });
    expect(await read(gymA, { kind: 'staff', userId: staff.id, gymId: gymA, roles: ['coach'] })).toBe('en');
    expect(await read(gymA, { kind: 'staff', userId: unset.id, gymId: gymA, roles: ['coach'] })).toBeNull();
    expect(await read(gymA, memberPrincipal(member.id))).toBe('en');
    expect(await read(gymA, memberPrincipal(follows.id))).toBeNull();
    expect(await read(gymA, memberPrincipal())).toBeNull();
    expect(await read(gymA, { kind: 'signed_link', gymId: gymA, linkId: uuidv7(), householdId: home.id,
      link: { purpose: 'sign_waiver', memberId: member.id } })).toBe('en');
    expect(await read(gymA, { kind: 'anonymous' })).toBeNull();
    // Another gym's rows are out of reach.
    expect(await read(gymB, { kind: 'staff', userId: staff.id, gymId: gymB, roles: ['coach'] })).toBeUndefined();
    expect(await read(gymB, memberPrincipal(member.id))).toBeUndefined();
  });
});
