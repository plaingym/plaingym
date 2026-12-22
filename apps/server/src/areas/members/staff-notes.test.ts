// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
// eslint-disable-next-line database/system-tables -- Reads backend PIDs to see a member's change wait for the household lock.
import { and, eq, sql } from 'drizzle-orm';
import { auditEvents, households, householdUsers, members, RevisionConflictError, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { staffRoles, type StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { createMembersService } from './members.js';
import { createMembersRoutes } from './members.routes.js';
import { birthdayDays } from './birthdays.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { createPortalInvitationStore } from '../../infra/auth/portal-invitations.js';
import { authorize } from '../staff/auth.permissions.js';
import { TestClock } from '../../core/clock.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler, respondError } from '../../core/errors.js';
import type { Principal, RequestEnvironment } from '../../core/context.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-12-12T12:00:00Z');
const { withLoginEmail } = createPortalInvitationStore(() => database.system.db);
const gymA = uuidv7(), gymB = uuidv7(), service = createMembersService({ scope: database.forGym, clock, withLoginEmail });
const uploadsFor = async (gymId: string) => new FakeUploads(gymId, clock);
const context = (gymId = gymA) => ({ gymId, actor: { kind: 'system' as const } });
let userId: string;
beforeAll(async () => { await factory('gyms', gymA); await factory('gyms', gymB); userId = (await factory('authUser', gymA)).id; });
function server(principal: Principal, gymId = gymA) {
  const app = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
  app.use('*', async (ctx, next) => { ctx.set('context', { principal, gym: { gymId, timezone: 'UTC', enabledModules: new Set() }, requestId: 'test', clock }); await next(); });
  app.onError(errorHandler);
  createServerRegistry({ routes: createMembersRoutes(service, uploadsFor, { jobs: new FakeJobs(clock) }) }).mount(app, authorize, new Set());
  return app;
}
const staff = (role: StaffRole, gymId = gymA) => server({ kind: 'staff', userId, gymId, roles: [role] }, gymId);
const send = (app: ReturnType<typeof server>, path: string, method = 'GET', body?: unknown) => app.request(path, { method,
  ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const stored = (gymId: string, id: string) => database.forGym(gymId, async tx =>
  (await tx.select({ staffNotes: members.staffNotes }).from(members).where(eq(members.id, id)))[0]?.staffNotes);

describe('staff notes', () => {
  it.each(staffRoles)('lets %s read them, and only member editors change them', async (role) => {
    const person = await factory('members', gymA, { staffNotes: 'Prefers evening classes.' });
    const read = await send(staff(role), `/api/members/${person.id}/staff-notes`);
    expect(read.status).toBe(200);
    expect(c.memberStaffNotesResponseSchema.parse(await read.json()).data).toEqual({ id: person.id, staffNotes: 'Prefers evening classes.', revision: 1 });
    const write = await send(staff(role), `/api/members/${person.id}/staff-notes`, 'PATCH', { revision: 1, staffNotes: 'Changed' });
    const editor = role === 'owner' || role === 'admin' || role === 'front_desk';
    expect(write.status).toBe(editor ? 200 : 403);
    expect(await stored(gymA, person.id)).toBe(editor ? 'Changed' : 'Prefers evening classes.');
  });
  describe('about the staff member themselves', () => {
    /** One signed-in staff user and the member their login is tied to, by a portal login or by their staff profile. */
    async function self(link: 'payer' | 'member' | 'profile', gymId = gymA) {
      const user = await factory('authUser', gymId), person = await factory('members', gymId, { staffNotes: 'What the owner wrote' });
      if (link === 'profile') await factory('staffProfiles', gymId, { userId: user.id, memberId: person.id });
      else await factory('householdUsers', gymId, { householdId: person.householdId, userId: user.id, memberId: person.id, scope: link });
      const as = (...roles: StaffRole[]) => server({ kind: 'staff', userId: user.id, gymId, roles }, gymId);
      return { person, path: `/api/members/${person.id}/staff-notes`, as };
    }
    it.each(['payer', 'member', 'profile'] as const)('refuses a coach and front desk their own member\'s notes, linked by %s, and changes nothing', async (link) => {
      const { person, path, as } = await self(link);
      for (const app of [as('coach'), as('front_desk'), as('coach', 'front_desk')]) {
        for (const [method, body] of [['GET', undefined], ['PATCH', { revision: 1, staffNotes: 'Mine now' }], ['PATCH', { revision: 1, staffNotes: null }],
          ['PATCH', { revision: 9, staffNotes: 'Stale' }]] as const) {
          const response = await send(app, path, method, body), text = await response.text();
          expect(response.status, text).toBe(403);
          expect(text).not.toContain('What the owner wrote');
        }
        // The rest of their own profile stays readable, without the notes.
        const profile = await send(app, `/api/members/${person.id}`);
        expect(profile.status).toBe(200);
        expect(await profile.text()).not.toContain('What the owner wrote');
      }
      expect((await (await send(as('coach'), path)).json())).toMatchObject({ error: { code: 'forbidden', details: { reason: ['own_staff_notes'] } } });
      expect(await stored(gymA, person.id)).toBe('What the owner wrote');
    });
    it.each(['payer', 'profile'] as const)('lets an owner and an admin read and change the notes on their own member, linked by %s', async (link) => {
      const { person, path, as } = await self(link);
      let revision = 1;
      for (const app of [as('owner'), as('admin'), as('admin', 'coach')]) {
        expect((await send(app, path)).status).toBe(200);
        expect((await send(app, path, 'PATCH', { revision: revision++, staffNotes: 'Kept by managers' })).status).toBe(200);
      }
      expect(await stored(gymA, person.id)).toBe('Kept by managers');
    });
    it('still lets them open everyone else\'s: a housemate, a member nobody is linked to and one with another login', async () => {
      const { person, as } = await self('payer'), other = await self('payer');
      const housemate = await factory('members', gymA, { householdId: person.householdId, staffNotes: 'Housemate' });
      const stranger = await factory('members', gymA, { staffNotes: 'Stranger' });
      for (const id of [housemate.id, stranger.id, other.person.id]) {
        expect((await send(as('coach'), `/api/members/${id}/staff-notes`)).status).toBe(200);
        expect((await send(as('front_desk'), `/api/members/${id}/staff-notes`, 'PATCH', { revision: 1, staffNotes: 'Changed' })).status).toBe(200);
        expect(await stored(gymA, id)).toBe('Changed');
      }
    });
    describe('when their payer login names no member, as joining online and payer invitations leave it', () => {
      const about = 'What the owner wrote', gymLocal = uuidv7();
      beforeAll(async () => { await factory('gyms', gymLocal, { timezone: 'Pacific/Kiritimati' }); });
      /** A signed-in staff user who pays for one household through a login with no member, and that household's members. */
      async function payer(births: readonly (string | null)[], gymId = gymA) {
        const user = await factory('authUser', gymId), home = await factory('households', gymId), people = [];
        for (const dateOfBirth of births) people.push(await factory('members', gymId, { householdId: home.id, dateOfBirth, staffNotes: about }));
        await factory('householdUsers', gymId, { householdId: home.id, userId: user.id, memberId: null, scope: 'payer' });
        return { user, home, people, as: (...roles: StaffRole[]) => server({ kind: 'staff', userId: user.id, gymId, roles }, gymId) };
      }
      const path = (person: { id: string }) => `/api/members/${person.id}/staff-notes`;
      async function refused(as: Awaited<ReturnType<typeof payer>>['as'], person: { id: string }, gymId = gymA) {
        for (const app of [as('coach'), as('front_desk')]) {
          for (const [method, body] of [['GET', undefined], ['PATCH', { revision: 1, staffNotes: 'Mine now' }]] as const) {
            const response = await send(app, path(person), method, body), text = await response.text();
            expect(response.status, text).toBe(403);
            expect(text).not.toContain(about);
          }
        }
        expect(await (await send(as('coach'), path(person))).json()).toMatchObject({ error: { code: 'forbidden', details: { reason: ['own_staff_notes'] } } });
        expect(await stored(gymId, person.id)).toBe(about);
      }
      async function allowed(as: Awaited<ReturnType<typeof payer>>['as'], person: { id: string }, gymId = gymA) {
        expect((await send(as('coach'), path(person))).status).toBe(200);
        expect((await send(as('front_desk'), path(person))).status).toBe(200);
        expect((await send(as('front_desk'), path(person), 'PATCH', { revision: 1, staffNotes: 'Changed' })).status).toBe(200);
        expect(await stored(gymId, person.id)).toBe('Changed');
      }
      it.each([['1990-05-01'], [null]])('refuses the household\'s only member, born %s', async (birth) => {
        const { people, as } = await payer([birth]);
        await refused(as, people[0]!);
      });
      it('refuses every member it could be, and allows a recorded child', async () => {
        const { people, as } = await payer(['1990-05-01', '1988-01-01', null, '2016-05-01']);
        for (const person of people.slice(0, 3)) await refused(as, person);
        await allowed(as, people[3]!);
      });
      it('reads a child\'s age on the gym\'s date', async () => {
        // At 12:00 UTC on 12 December it is already the 13th in this gym.
        const { people, as } = await payer(['2008-12-13', '2008-12-14'], gymLocal);
        await refused(as, people[0]!, gymLocal);
        await allowed(as, people[1]!, gymLocal);
      });
      it('refuses front desk a child\'s birth date that would open the notes, and allows any other', async () => {
        const { user, home, people, as } = await payer(['1990-05-01', null, '2016-05-01']), [own, undated, child] = people;
        await factory('staffRoles', gymA, { userId: user.id, role: 'front_desk' });
        const born = (app: ReturnType<typeof server>, person: { id: string }, revision: number, dateOfBirth: string | null) =>
          send(app, `/api/members/${person.id}`, 'PATCH', { revision, dateOfBirth });
        for (const person of [own!, undated!]) {
          const response = await born(as('front_desk'), person, 1, '2016-05-01');
          expect(response.status).toBe(403);
          expect(await response.json()).toMatchObject({ error: { code: 'forbidden', details: { reason: ['own_birth_date'] } } });
          await refused(as, person);
        }
        expect((await born(as('front_desk'), own!, 1, '1991-05-01')).status).toBe(200);
        expect((await born(as('front_desk'), child!, 1, '2017-05-01')).status).toBe(200);
        const stranger = await factory('members', gymA);
        expect((await born(as('front_desk'), stranger, 1, '2016-05-01')).status).toBe(200);
        // An owner who pays for the same household records it.
        const owner = await factory('authUser', gymA);
        await factory('staffRoles', gymA, { userId: owner.id, role: 'owner' });
        await factory('householdUsers', gymA, { householdId: home.id, userId: owner.id, memberId: null, scope: 'payer' });
        expect((await born(server({ kind: 'staff', userId: owner.id, gymId: gymA, roles: ['owner'] }), undated!, 1, '2016-05-01')).status).toBe(200);
      });
      it('refuses a recorded child who is the household\'s only member: a minor on staff who pays for themselves', async () => {
        const { home, people, as } = await payer(['2010-05-01']);
        await refused(as, people[0]!);
        // An erased member is nobody else.
        await factory('members', gymA, { householdId: home.id, anonymizedAt: clock.now() });
        await refused(as, people[0]!);
      });
      it('refuses a recorded child with the login\'s address, and allows a parent who coaches their other child\'s', async () => {
        const { user, people, as } = await payer(['1990-05-01', '2010-05-01', '2016-05-01']), [, own, sibling] = people;
        await database.forGym(gymA, tx => tx.update(members).set({ email: user.email.toUpperCase() }).where(eq(members.id, own!.id)));
        await database.forGym(gymA, tx => tx.update(members).set({ email: 'sibling@example.test' }).where(eq(members.id, sibling!.id)));
        await refused(as, own!);
        await allowed(as, sibling!);
      });
      it('opens the child\'s notes to a parent who coaches once the login names the parent, also with a shared address', async () => {
        const { user, people, as } = await payer(['1990-05-01', '2010-05-01']);
        await database.forGym(gymA, tx => tx.update(members).set({ email: user.email }).where(eq(members.id, people[1]!.id)));
        await refused(as, people[1]!);
        await database.forGym(gymA, tx => tx.update(householdUsers).set({ memberId: people[0]!.id }).where(eq(householdUsers.userId, user.id)));
        await refused(as, people[0]!);
        await allowed(as, people[1]!);
      });
      it('refuses front desk a change that would open a child\'s notes that may be about them: another email, or a second member', async () => {
        const { user, home, people, as } = await payer(['2010-05-01']), child = people[0]!, app = as('front_desk');
        await factory('staffRoles', gymA, { userId: user.id, role: 'front_desk' });
        const add = (householdId: string) => send(app, '/api/members', 'POST', { householdId, firstName: 'New', lastName: 'Person', status: 'active' });
        const refusal = { error: { code: 'forbidden', details: { reason: ['opens_own_notes'] } } };
        const second = await add(home.id);
        expect(second.status).toBe(403);
        expect(await second.json()).toMatchObject(refusal);
        expect(await database.forGym(gymA, tx => tx.$count(members, eq(members.householdId, home.id)))).toBe(1);
        expect((await add((await factory('households', gymA)).id)).status).toBe(200);
        // Beside a sibling, only the login's address says the child may be the user.
        await factory('members', gymA, { householdId: home.id, dateOfBirth: '2016-05-01' });
        const email = (value: string | null, revision: number) => send(app, `/api/members/${child.id}`, 'PATCH', { revision, email: value });
        expect((await email(user.email, 1)).status).toBe(200);
        await refused(as, child);
        const other = await email('other@example.test', 2);
        expect(other.status).toBe(403);
        expect(await other.json()).toMatchObject(refusal);
        await refused(as, child);
      });
      it('refuses another email while a second member is being added: each alone would keep the notes hidden', async () => {
        const { user, home, people, as } = await payer(['2010-05-01']), child = people[0]!;
        await factory('staffRoles', gymA, { userId: user.id, role: 'front_desk' });
        await database.forGym(gymA, tx => tx.update(members).set({ email: user.email }).where(eq(members.id, child.id)));
        const locked = Promise.withResolvers<number>(), finish = Promise.withResolvers<void>();
        // What adding a member does: the household's lock, then the row.
        const adding = database.forGym(gymA, async tx => {
          await tx.select({ id: households.id }).from(households).where(eq(households.id, home.id)).for('update');
          await tx.insert(members).values({ id: uuidv7(), gymId: gymA, householdId: home.id, firstName: 'New', lastName: 'Person', createdAt: clock.now() });
          // eslint-disable-next-line database/system-tables -- The holder's backend PID, for the lock-wait probe.
          const { pid } = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!;
          locked.resolve(pid);
          await finish.promise;
        });
        try {
          const pid = await locked.promise;
          const changing = send(as('front_desk'), `/api/members/${child.id}`, 'PATCH', { revision: 1, email: 'other@example.test' });
          await expect.poll(async () => {
            // eslint-disable-next-line database/system-tables -- The lock-wait probe.
            const [waiting] = await database.system.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`);
            return waiting!.n;
          }, { timeout: 5000, interval: 10 }).toBeGreaterThan(0);
          finish.resolve();
          await adding;
          const response = await changing;
          expect(response.status).toBe(403);
          expect(await response.json()).toMatchObject({ error: { details: { reason: ['opens_own_notes'] } } });
          await refused(as, child);
        } finally { finish.resolve(); await adding; }
      });
      it('allows another household\'s member, and an owner and admin everyone', async () => {
        const { people, as } = await payer(['1990-05-01']), other = await payer(['1990-05-01']);
        await allowed(as, other.people[0]!);
        let revision = 1;
        for (const role of ['owner', 'admin'] as const) {
          expect((await send(as(role), path(people[0]!))).status).toBe(200);
          expect((await send(as(role), path(people[0]!), 'PATCH', { revision: revision++, staffNotes: 'Kept by managers' })).status).toBe(200);
        }
      });
      it('refuses only their own notes once their staff profile names their member there', async () => {
        const { user, people, as } = await payer(['1990-05-01', '1988-01-01']);
        await factory('staffProfiles', gymA, { userId: user.id, memberId: people[0]!.id });
        await refused(as, people[0]!);
        await allowed(as, people[1]!);
      });
      it('still refuses when their staff profile names no member, or one of another household', async () => {
        for (const memberId of [null, (await factory('members', gymA)).id]) {
          const { user, people, as } = await payer(['1990-05-01']);
          await factory('staffProfiles', gymA, { userId: user.id, memberId });
          await refused(as, people[0]!);
        }
      });
      it('answers another gym\'s member as not found', async () => {
        const { as } = await payer(['1990-05-01']), foreign = await payer(['1990-05-01'], gymB);
        for (const role of ['coach', 'front_desk'] as const) expect((await send(as(role), path(foreign.people[0]!))).status).toBe(404);
        expect((await send(as('front_desk'), path(foreign.people[0]!), 'PATCH', { revision: 1, staffNotes: 'Leaked' })).status).toBe(404);
        expect(await stored(gymB, foreign.people[0]!.id)).toBe(about);
      });
    });
    it('answers another gym\'s member as not found, also when the login is linked to one here', async () => {
      const { as } = await self('payer'), foreign = await self('payer', gymB);
      for (const role of ['coach', 'front_desk', 'owner'] as const)
        expect((await send(as(role), foreign.path)).status).toBe(404);
      expect((await send(as('front_desk'), foreign.path, 'PATCH', { revision: 1, staffNotes: 'Leaked' })).status).toBe(404);
      expect(await stored(gymB, foreign.person.id)).toBe('What the owner wrote');
    });
  });
  it('returns 404 for another gym\'s member on both routes and changes nothing there', async () => {
    const foreign = await factory('members', gymB, { staffNotes: 'Other gym' });
    expect((await send(staff('owner'), `/api/members/${foreign.id}/staff-notes`)).status).toBe(404);
    expect((await send(staff('owner'), `/api/members/${foreign.id}/staff-notes`, 'PATCH', { revision: 1, staffNotes: 'Leaked' })).status).toBe(404);
    expect(await stored(gymB, foreign.id)).toBe('Other gym');
  });
  it('denies portal logins, signed links, the kiosk and anonymous callers', async () => {
    const person = await factory('members', gymA, { staffNotes: 'Staff only' });
    for (const principal of [
      { kind: 'member', userId, scope: { role: 'payer', gymId: gymA, householdId: person.householdId } },
      { kind: 'member', userId, scope: { role: 'member', gymId: gymA, householdId: person.householdId, memberId: person.id } },
      { kind: 'signed_link', gymId: gymA, linkId: uuidv7(), householdId: person.householdId, link: { purpose: 'onboarding' } },
      { kind: 'kiosk', gymId: gymA, deviceId: uuidv7() }, { kind: 'anonymous' },
    ] satisfies Principal[]) {
      for (const method of ['GET', 'PATCH']) {
        const response = await send(server(principal), `/api/members/${person.id}/staff-notes`, method, method === 'PATCH' ? { revision: 1, staffNotes: 'x' } : undefined);
        expect([401, 403, 404]).toContain(response.status);
        expect(await response.text()).not.toContain('Staff only');
      }
    }
  });
  it('saves with the revision, clears on blank text, refuses over 5,000 characters and audits without the text', async () => {
    const person = await factory('members', gymA), owner = staff('owner');
    const saved = await service.updateStaffNotes(context(), person.id, { revision: 1, staffNotes: 'Line one\nLine two' }, 'system');
    expect(saved).toEqual({ id: person.id, staffNotes: 'Line one\nLine two', revision: 2 });
    await expect(service.updateStaffNotes(context(), person.id, { revision: 1, staffNotes: 'Stale' }, 'system')).rejects.toThrow(RevisionConflictError);
    expect((await send(owner, `/api/members/${person.id}/staff-notes`, 'PATCH', { revision: 1, staffNotes: 'Stale' })).status).toBe(409);
    const long = 'x'.repeat(c.STAFF_NOTES_MAX_LENGTH + 1);
    expect((await send(owner, `/api/members/${person.id}/staff-notes`, 'PATCH', { revision: 2, staffNotes: long })).status).toBe(400);
    const full = await service.updateStaffNotes(context(), person.id, { revision: 2, staffNotes: long.slice(1) }, 'system');
    expect(full.staffNotes).toHaveLength(c.STAFF_NOTES_MAX_LENGTH);
    expect((await service.updateStaffNotes(context(), person.id, { revision: full.revision, staffNotes: '  \n ' }, 'system')).staffNotes).toBeNull();
    // The database bound holds for a write that skips the contract too.
    await expect(database.forGym(gymA, tx => tx.update(members).set({ staffNotes: long }).where(eq(members.id, person.id)))).rejects.toThrow();
    const audits = await database.forGym(gymA, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, 'member.staff_notes.updated'), eq(auditEvents.targetId, person.id))));
    expect(audits).toHaveLength(3);
    expect(JSON.stringify(audits)).not.toContain('Line one');
  });
  it('never reaches the member reads, the household\'s own reads or the member list', async () => {
    const person = await factory('members', gymA, { staffNotes: 'Never shown to members' });
    expect(JSON.stringify(await service.getMember(gymA, person.id))).not.toContain('Never shown');
    expect(JSON.stringify(await service.listMembers(gymA, { limit: 100, offset: 0 }))).not.toContain('Never shown');
    const payer = await factory('authUser', gymA);
    await factory('householdUsers', gymA, { householdId: person.householdId, userId: payer.id, scope: 'payer' });
    await database.forHousehold({ kind: 'user', gymId: gymA, householdId: person.householdId, userId: payer.id }, async (queries) => {
      const rows = [...await queries.members(), ...await queries.member(person.id)];
      expect(rows.map(row => row.id)).toContain(person.id);
      expect(JSON.stringify(rows)).not.toContain('Never shown');
    });
  });
  it('is cleared by erasure, after which it can no longer be changed', async () => {
    const person = await factory('members', gymA, { staffNotes: 'Erase me' });
    await service.eraseMember(context(), person.id, { revision: 1 }, { jobs: new FakeJobs(clock), timezone: 'UTC' });
    expect(await stored(gymA, person.id)).toBeNull();
    const notes = await service.getStaffNotes(gymA, person.id, 'system');
    expect(notes.staffNotes).toBeNull();
    await expect(service.updateStaffNotes(context(), person.id, { revision: notes.revision, staffNotes: 'Back' }, 'system')).rejects.toThrow();
    expect(await stored(gymA, person.id)).toBeNull();
  });
});

describe('the birth date of a member with their own portal login', () => {
  it.each([false, true])('stays an adult\'s while the login is linked (housemates: %s)', async (housemates) => {
    const person = await factory('members', gymA, { dateOfBirth: '1990-05-01' }), user = await factory('authUser', gymA), owner = staff('owner');
    if (housemates) await factory('members', gymA, { householdId: person.householdId });
    const login = await factory('householdUsers', gymA, { householdId: person.householdId, userId: user.id, memberId: person.id, scope: 'member' });
    const change = (revision: number, fields: Record<string, unknown>) => send(owner, `/api/members/${person.id}`, 'PATCH', { revision, ...fields });
    for (const dateOfBirth of [null, '2008-12-13', '2016-05-01']) {
      const response = await change(1, { dateOfBirth });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { details: { reason: ['member_login_birth_date'] } } });
    }
    expect((await change(1, { dateOfBirth: '2008-12-12' })).status).toBe(200);
    expect((await change(2, { firstName: 'Renamed', dateOfBirth: '2008-12-12' })).status).toBe(200);
    await database.forGym(gymA, tx => tx.delete(householdUsers).where(eq(householdUsers.id, login.id)));
    expect((await change(3, { dateOfBirth: null })).status).toBe(200);
  });
  it('is free for a member a payer login names', async () => {
    const person = await factory('members', gymA, { dateOfBirth: '1990-05-01' }), user = await factory('authUser', gymA);
    await factory('householdUsers', gymA, { householdId: person.householdId, userId: user.id, memberId: person.id, scope: 'payer' });
    expect((await send(staff('owner'), `/api/members/${person.id}`, 'PATCH', { revision: 1, dateOfBirth: null })).status).toBe(200);
  });
});

describe('birthdays', () => {
  it('counts 29 February birthdays on 28 February only in a year without that day', () => {
    expect(birthdayDays('2027-02-28')).toEqual([[2, 28], [2, 29]]);
    expect(birthdayDays('2028-02-28')).toEqual([[2, 28]]);
    expect(birthdayDays('2028-02-29')).toEqual([[2, 29]]);
    expect(birthdayDays('2027-03-01')).toEqual([[3, 1]]);
  });
  it('lists the active members whose birthday is the date, by name, with the age it marks', async () => {
    const gymId = uuidv7(); await factory('gyms', gymId);
    const born = (firstName: string, dateOfBirth: string | null, extra: Record<string, unknown> = {}) =>
      factory('members', gymId, { firstName, lastName: 'Test', dateOfBirth, status: 'active', ...extra });
    const ana = await born('Ana', '1990-02-28'), leap = await born('Leap', '2004-02-29'), kid = await born('Kid', '2017-02-28');
    await born('Tomorrow', '1990-03-01'); await born('Unknown', null); await born('Frozen', '1985-02-28', { status: 'frozen' });
    await born('Newborn', '2027-02-28'); await factory('members', gymB, { dateOfBirth: '1990-02-28', status: 'active' });
    expect(await service.birthdaysOn(gymId, '2027-02-28')).toEqual({ count: 3, members: [
      { memberId: ana.id, firstName: 'Ana', lastName: 'Test', age: 37 }, { memberId: kid.id, firstName: 'Kid', lastName: 'Test', age: 10 },
      { memberId: leap.id, firstName: 'Leap', lastName: 'Test', age: 23 }] });
    // In a leap year the 29 February birthday is on its own day.
    expect((await service.birthdaysOn(gymId, '2028-02-28')).members.map(row => row.firstName)).toEqual(['Ana', 'Kid', 'Newborn']);
    expect(await service.birthdaysOn(gymId, '2028-02-29')).toEqual({ count: 1, members: [{ memberId: leap.id, firstName: 'Leap', lastName: 'Test', age: 24 }] });
    expect(await service.birthdaysOn(gymId, '2027-06-01')).toEqual({ count: 0, members: [] });
  });
});
