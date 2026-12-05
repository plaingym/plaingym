// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createPortalPrincipalLoader } from '../areas/members/household-users.context.js';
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

  it('comes with the principal a session loads, as the reader would read it, in that gym only', async () => {
    const gymA = uuidv7(), gymB = uuidv7();
    await factory('gyms', gymA);
    await factory('gyms', gymB);
    const staff = await factory('authUser', gymA), unset = await factory('authUser', gymA), roleless = await factory('authUser', gymA);
    await factory('staffRoles', gymA, { userId: staff.id, role: 'owner' });
    await factory('staffProfiles', gymA, { userId: staff.id, language: 'pt-BR' });
    await factory('staffRoles', gymA, { userId: unset.id });
    await factory('staffProfiles', gymA, { userId: roleless.id, language: 'pt-BR' });
    const home = await factory('households', gymA);
    const adult = await factory('members', gymA, { householdId: home.id, language: 'pt-BR' });
    const child = await factory('members', gymA, { householdId: home.id, language: 'pt-BR' });
    const payer = await factory('authUser', gymA), payerOnly = await factory('authUser', gymA), childLogin = await factory('authUser', gymA);
    await factory('householdUsers', gymA, { householdId: home.id, userId: payer.id, scope: 'payer', memberId: adult.id });
    await factory('householdUsers', gymA, { householdId: home.id, userId: payerOnly.id, scope: 'payer' });
    await factory('householdUsers', gymA, { householdId: home.id, userId: childLogin.id, scope: 'member', memberId: child.id });
    let reads = 0;
    const scope: typeof database.forGym = (gymId, fn) => { reads += 1; return database.forGym(gymId, fn); };
    const load = createPortalPrincipalLoader(database.forGym), read = createOwnLanguageReader(scope);
    for (const [userId, expected] of [[staff.id, 'pt-BR'], [unset.id, null], [roleless.id, 'pt-BR'], [payer.id, 'pt-BR'],
      [payerOnly.id, null], [childLogin.id, 'pt-BR']] as const) {
      const principal = await load(gymA, userId);
      expect(await read(gymA, principal), userId).toBe(expected);
      expect(reads, 'the carried language needs no read').toBe(0);
      // The same person's principal made any other way, or asked about in another gym, is read as before.
      // (A person with no profile reads as undefined, the same as null: the gym's language.)
      expect(await read(gymA, { ...principal }) ?? null).toBe(expected);
      expect(await read(gymB, principal) ?? null).toBeNull();
      // A payer login with no member of its own has no language to read at all.
      expect(reads).toBe(userId === payerOnly.id ? 0 : 2);
      reads = 0;
    }
    // Loaded in another gym, a person brings none of gym A's rows.
    const elsewhere = await load(gymB, staff.id);
    expect(elsewhere).toMatchObject({ kind: 'staff', roles: [] });
    expect(await read(gymB, elsewhere)).toBeNull();
    expect(reads).toBe(0);
  });
});
