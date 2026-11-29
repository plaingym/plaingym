// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createMembersService } from '../members/members.js';
import { createMembershipService } from './memberships.js';

// Records each member the services ask to promote; the lookup itself still runs.
const promotion = vi.hoisted(() => ({ members: [] as string[] }));
vi.mock('../bookings/bookings.js', async (load) => {
  const actual = await load<typeof import('../bookings/bookings.js')>();
  return { ...actual, promoteWaitlistForMember: async (...args: Parameters<typeof actual.promoteWaitlistForMember>) => {
    promotion.members.push(args[1]);
    return actual.promoteWaitlistForMember(...args);
  } };
});

const db = useTestDatabase(), factory = createFactories(db);
beforeEach(() => { promotion.members.length = 0; });

async function fixture(initialStatus: 'pending' | 'trial' | 'active') {
  const gymId = uuidv7(); await factory('gyms', gymId, { currency: 'CAD', timezone: 'America/Vancouver' });
  const clock = new TestClock('2028-01-15T12:00:00Z'), context = { gymId, actor: { kind: 'system' as const } };
  const home = await factory('households', gymId);
  const member = await factory('members', gymId, { householdId: home.id, status: initialStatus === 'pending' ? 'prospect' : initialStatus });
  const plan = await factory('plans', gymId);
  const options = { scope: db.forGym, clock, settings: createGymSettingsAccessor({ scope: db.forGym }) };
  const service = createMembershipService(options);
  const membership = await service.assign(context, { id: uuidv7(), memberId: member.id, householdId: home.id, planId: plan.id,
    startsOn: '2028-01-15', nextDueOn: '2028-01-15', firstPeriod: 'next_billing_date', initialStatus,
    ...(initialStatus === 'trial' ? { trialEndsOn: '2028-01-20' } : {}) });
  return { gymId, clock, context, member, options, service, membership };
}

describe('waitlist promotion after a membership or member status change', () => {
  it('makes no promotion lookup when a trial turns active on its scheduled date', async () => {
    const f = await fixture('trial');
    f.clock.set('2028-01-21T12:00:00Z');
    expect(await f.service.processDates(f.gymId, 'America/Vancouver')).toBe(1);
    expect(await f.service.get(f.gymId, f.membership.id)).toMatchObject({ status: 'active' });
    expect(promotion.members).toEqual([]);
  });

  it('promotes when a trial turns active for a member staff set to a status the portal refuses', async () => {
    const f = await fixture('trial'), staff = createMembersService(f.options);
    const [{ revision }] = await db.forGym(f.gymId, tx => tx.select({ revision: members.revision }).from(members)
      .where(eq(members.id, f.member.id))) as [{ revision: number }];
    await staff.updateMember(f.context, f.member.id, { revision, status: 'frozen' });
    expect(promotion.members).toEqual([]);
    f.clock.set('2028-01-21T12:00:00Z');
    expect(await f.service.processDates(f.gymId, 'America/Vancouver')).toBe(1);
    expect((await db.forGym(f.gymId, tx => tx.select({ status: members.status }).from(members)
      .where(eq(members.id, f.member.id))))[0]).toEqual({ status: 'active' });
    expect(promotion.members).toEqual([f.member.id]);
  });

  it('still promotes on a resume from frozen, scheduled or by staff, and on a pending activation', async () => {
    const f = await fixture('active');
    const frozen = await f.service.freeze(f.context, { membershipId: f.membership.id, revision: f.membership.revision, resumesOn: '2028-02-01' });
    f.clock.set('2028-02-01T12:00:00Z');
    expect(await f.service.processDates(f.gymId, 'America/Vancouver')).toBe(1);
    expect(promotion.members).toEqual([f.member.id]);
    const refrozen = await f.service.freeze(f.context, { membershipId: frozen.id, revision: frozen.revision + 1 });
    await f.service.activate(f.context, { membershipId: refrozen.id, revision: refrozen.revision });
    expect(promotion.members).toEqual([f.member.id, f.member.id]);
    const pending = await fixture('pending');
    await pending.service.activate(pending.context, { membershipId: pending.membership.id, revision: pending.membership.revision });
    expect(promotion.members).toEqual([f.member.id, f.member.id, pending.member.id]);
  });

  it('leaves promotion out of an activation that joins a caller\'s open transaction', async () => {
    const f = await fixture('pending');
    await db.forGym(f.gymId, async tx => {
      const joined: typeof db.forGym = async (_gymId, work) => work(tx);
      const within = createMembershipService({ scope: joined, clock: f.clock, settings: createGymSettingsAccessor({ scope: joined }) });
      await within.activate(f.context, { membershipId: f.membership.id, revision: f.membership.revision });
    });
    expect(await f.service.get(f.gymId, f.membership.id)).toMatchObject({ status: 'active' });
    expect(promotion.members).toEqual([]);
  });

  it('makes no promotion lookup for a staff freeze, cancellation or prospect status, and promotes on a bookable one', async () => {
    const f = await fixture('active'), staff = createMembersService(f.options);
    const revision = async () => (await db.forGym(f.gymId, tx => tx.select({ revision: members.revision }).from(members)
      .where(eq(members.id, f.member.id))))[0]!.revision;
    for (const status of ['frozen', 'cancelled', 'prospect'] as const)
      await staff.updateMember(f.context, f.member.id, { revision: await revision(), status });
    await staff.updateMember(f.context, f.member.id, { revision: await revision(), firstName: 'Renamed' });
    expect(promotion.members).toEqual([]);
    await staff.updateMember(f.context, f.member.id, { revision: await revision(), status: 'active' });
    expect(promotion.members).toEqual([f.member.id]);
  });

  it.each([['promotes on a staff change to prospect for a member holding a usable class credit', 'paid', true],
    ['makes no promotion lookup on a staff change to prospect once the credit\'s sale is refunded', 'refunded', false]] as const)(
    '%s', async (_name, invoiceStatus, promoted) => {
      const f = await fixture('active'), staff = createMembersService(f.options);
      const revision = async () => (await db.forGym(f.gymId, tx => tx.select({ revision: members.revision }).from(members)
        .where(eq(members.id, f.member.id))))[0]!.revision;
      await staff.updateMember(f.context, f.member.id, { revision: await revision(), status: 'frozen' });
      expect(promotion.members).toEqual([]);
      const pack = await factory('classPacks', f.gymId);
      const invoice = await factory('invoices', f.gymId, { householdId: f.member.householdId, status: invoiceStatus, number: 1 });
      const sale = await factory('classPackSales', f.gymId, { invoiceId: invoice.id, householdId: f.member.householdId, memberId: f.member.id, packId: pack.id });
      await factory('classCreditEntries', f.gymId, { memberId: f.member.id, kind: 'grant', credits: 10, saleId: sale.id, adjustmentId: null, reason: null });
      await staff.updateMember(f.context, f.member.id, { revision: await revision(), status: 'prospect' });
      expect(promotion.members).toEqual(promoted ? [f.member.id] : []);
    });

  // A usable credit already let the prospect book, so only one whose sale was refunded gains booking when the trial turns active.
  it.each([['processDates', 'paid', false], ['processDates', 'refunded', true],
    ['activate', 'paid', false], ['activate', 'refunded', true]] as const)(
    'a trial turning active through %s for a prospect member whose credit sale is %s promotes: %s',
    async (path, invoiceStatus, promoted) => {
      const f = await fixture('trial'), staff = createMembersService(f.options);
      const revision = async () => (await db.forGym(f.gymId, tx => tx.select({ revision: members.revision }).from(members)
        .where(eq(members.id, f.member.id))))[0]!.revision;
      const pack = await factory('classPacks', f.gymId);
      const invoice = await factory('invoices', f.gymId, { householdId: f.member.householdId, status: invoiceStatus, number: 1 });
      const sale = await factory('classPackSales', f.gymId, { invoiceId: invoice.id, householdId: f.member.householdId, memberId: f.member.id, packId: pack.id });
      await factory('classCreditEntries', f.gymId, { memberId: f.member.id, kind: 'grant', credits: 10, saleId: sale.id, adjustmentId: null, reason: null });
      await staff.updateMember(f.context, f.member.id, { revision: await revision(), status: 'prospect' });
      // Only what the trial turning active asks for counts here, not the staff change before it.
      promotion.members.length = 0;
      if (path === 'processDates') {
        f.clock.set('2028-01-21T12:00:00Z');
        expect(await f.service.processDates(f.gymId, 'America/Vancouver')).toBe(1);
      } else await f.service.activate(f.context, { membershipId: f.membership.id, revision: f.membership.revision });
      expect(await f.service.get(f.gymId, f.membership.id)).toMatchObject({ status: 'active' });
      expect(promotion.members).toEqual(promoted ? [f.member.id] : []);
    });
});
