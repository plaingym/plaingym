// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import type { PortalIdentity } from '../../core/interfaces/member-household.js';
import { lockMemberPrivateCredits } from './credits.js';
import { privatesFixture } from './fixture.test-helper.js';
import { requirePortalStudent, type PortalActing } from './portal-grant.js';

const database = useTestDatabase();

/** The fixture's household with a payer login (the parent), the fixture's member as the child, and a sibling's member login. */
async function grantFixture() {
  const f = await privatesFixture(database);
  const parent = await f.factory('members', f.gymId, { householdId: f.home.id });
  const sibling = await f.factory('members', f.gymId, { householdId: f.home.id });
  const otherHome = await f.factory('households', f.gymId);
  const outsider = await f.factory('members', f.gymId, { householdId: otherHome.id });
  const payerUser = await f.factory('authUser', f.gymId), siblingUser = await f.factory('authUser', f.gymId);
  await f.factory('householdUsers', f.gymId, { householdId: f.home.id, userId: payerUser.id, memberId: parent.id, scope: 'payer' });
  await f.factory('householdUsers', f.gymId, { householdId: f.home.id, userId: siblingUser.id, memberId: sibling.id, scope: 'member' });
  const identity = (userId: string): PortalIdentity => ({ gymId: f.gymId, householdId: f.home.id, userId });
  return { ...f, parent, sibling, outsider, payer: identity(payerUser.id), siblingLogin: identity(siblingUser.id) };
}
type GrantFixture = Awaited<ReturnType<typeof grantFixture>>;

/** Runs the check as a write does: the member locked first, then the check in the same transaction. */
function check(f: GrantFixture, identity: PortalIdentity, memberId: string, options: { acting?: PortalActing; write?: 'book' | 'cancel'; member?: Partial<Record<'status' | 'householdId', string>> & { anonymizedAt?: Date } } = {}) {
  return database.forGym(f.gymId, async tx => {
    const member = await lockMemberPrivateCredits(tx, memberId);
    await requirePortalStudent(tx, options.acting ?? { gymId: f.gymId, userId: identity.userId }, identity, { ...member, ...options.member }, options.write ?? 'book');
    return member.id;
  });
}

describe('the portal private lesson grant check', () => {
  it('passes a payer for any member of the household and a member login for its own member', async () => {
    const f = await grantFixture();
    expect(await check(f, f.payer, f.member.id)).toBe(f.member.id);
    expect(await check(f, f.payer, f.sibling.id)).toBe(f.sibling.id);
    expect(await check(f, f.siblingLogin, f.sibling.id)).toBe(f.sibling.id);
    // A frozen member is still a member of the household.
    expect(await check(f, f.payer, f.member.id, { member: { status: 'frozen' } })).toBe(f.member.id);
  });

  it('answers 404 for an identity that isn\'t the acting gym\'s and login\'s', async () => {
    const f = await grantFixture();
    const acting: PortalActing[] = [{ gymId: uuidv7(), userId: f.payer.userId }, { gymId: f.gymId, userId: uuidv7() }, { gymId: f.gymId, userId: null }];
    for (const each of acting) await expect(check(f, f.payer, f.member.id, { acting: each })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('answers 404 for a member outside the household or erased, for either write', async () => {
    const f = await grantFixture();
    for (const write of ['book', 'cancel'] as const) {
      await expect(check(f, f.payer, f.outsider.id, { write })).rejects.toMatchObject({ code: 'not_found' });
      // As the locked row reads after a move or an erasure that committed while the write waited.
      await expect(check(f, f.payer, f.member.id, { write, member: { householdId: uuidv7() } })).rejects.toMatchObject({ code: 'not_found' });
      await expect(check(f, f.payer, f.member.id, { write, member: { anonymizedAt: new Date() } })).rejects.toMatchObject({ code: 'not_found' });
    }
  });

  it('refuses to book a cancelled member but lets the household cancel their lessons', async () => {
    const f = await grantFixture();
    await expect(check(f, f.payer, f.member.id, { member: { status: 'cancelled' } })).rejects.toMatchObject({ code: 'not_found' });
    expect(await check(f, f.payer, f.member.id, { write: 'cancel', member: { status: 'cancelled' } })).toBe(f.member.id);
    expect(await check(f, f.siblingLogin, f.sibling.id, { write: 'cancel', member: { status: 'cancelled' } })).toBe(f.sibling.id);
  });

  it('answers 404 for a login without a grant that reaches the member', async () => {
    const f = await grantFixture();
    // A member login reaches only its own member, and a login of no household reaches none.
    await expect(check(f, f.siblingLogin, f.member.id)).rejects.toMatchObject({ code: 'not_found' });
    const stranger = (await f.factory('authUser', f.gymId)).id;
    await expect(check(f, { ...f.payer, userId: stranger }, f.member.id)).rejects.toMatchObject({ code: 'not_found' });
  });
});
