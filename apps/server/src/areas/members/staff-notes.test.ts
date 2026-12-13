// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, eq } from 'drizzle-orm';
import { auditEvents, members, RevisionConflictError, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { staffRoles, type StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { createMembersService } from './members.js';
import { createMembersRoutes } from './members.routes.js';
import { birthdayDays } from './birthdays.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { authorize } from '../staff/auth.permissions.js';
import { TestClock } from '../../core/clock.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler, respondError } from '../../core/errors.js';
import type { Principal, RequestEnvironment } from '../../core/context.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-12-12T12:00:00Z');
const gymA = uuidv7(), gymB = uuidv7(), service = createMembersService({ scope: database.forGym, clock });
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
    const saved = await service.updateStaffNotes(context(), person.id, { revision: 1, staffNotes: 'Line one\nLine two' });
    expect(saved).toEqual({ id: person.id, staffNotes: 'Line one\nLine two', revision: 2 });
    await expect(service.updateStaffNotes(context(), person.id, { revision: 1, staffNotes: 'Stale' })).rejects.toThrow(RevisionConflictError);
    expect((await send(owner, `/api/members/${person.id}/staff-notes`, 'PATCH', { revision: 1, staffNotes: 'Stale' })).status).toBe(409);
    const long = 'x'.repeat(c.STAFF_NOTES_MAX_LENGTH + 1);
    expect((await send(owner, `/api/members/${person.id}/staff-notes`, 'PATCH', { revision: 2, staffNotes: long })).status).toBe(400);
    const full = await service.updateStaffNotes(context(), person.id, { revision: 2, staffNotes: long.slice(1) });
    expect(full.staffNotes).toHaveLength(c.STAFF_NOTES_MAX_LENGTH);
    expect((await service.updateStaffNotes(context(), person.id, { revision: full.revision, staffNotes: '  \n ' })).staffNotes).toBeNull();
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
    const notes = await service.getStaffNotes(gymA, person.id);
    expect(notes.staffNotes).toBeNull();
    await expect(service.updateStaffNotes(context(), person.id, { revision: notes.revision, staffNotes: 'Back' })).rejects.toThrow();
    expect(await stored(gymA, person.id)).toBeNull();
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
