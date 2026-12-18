// SPDX-License-Identifier: AGPL-3.0-only
import { OpenAPIHono } from '@hono/zod-openapi';
import { beforeAll, describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { attendances, auditEvents, credentialTypes, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { canStaff, staffRoles, type StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { errorHandler, respondError } from '../../core/errors.js';
import { createServerRegistry, type RouteRegistration } from '../../core/registry.js';
import { createAttendanceRoutes } from '../attendance/attendance.routes.js';
import { createAttendanceService } from '../attendance/attendance.js';
import { createKioskCheckin } from '../kiosk/standing/checkin.js';
import { createKioskCheckinRoutes } from '../kiosk/standing/standing.routes.js';
import { createQrCheckin } from '../kiosk/qr.js';
import type { CheckinCodeService } from '../members/checkin-code.js';
import { hashHouseholdPin } from '../members/pin.js';
import { authorize } from '../staff/auth.permissions.js';
import { checkinShortfalls, createCredentialCheckinService } from './checkin.js';
import { createCredentialCheckinRoutes } from './checkin.routes.js';
import { createCredentialTypesService } from './types.js';

// New York is on daylight time (UTC-4) from 2026-03-08: its 2026-03-16 starts at 04:00 UTC.
const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-03-10T15:00:00Z');
const timezone = 'America/New_York', secret = new Uint8Array(32).fill(7), pin = '0042';
const kiosk = createKioskCheckin({ scope: db.forGym, clock, pinSecret: async () => secret });
// The QR code a test shows is the member's ID; the code service itself is tested beside it.
const codes = { resolve: async (_gymId: string, code: string) => code } as unknown as CheckinCodeService;
const qr = createQrCheckin({ scope: db.forGym, clock, codes });

interface Gym { gymId: string; deviceId: string; users: Record<StaffRole, string> }
async function gym(): Promise<Gym> {
  const gymId = uuidv7(); await factory('gyms', gymId, { timezone });
  const users = {} as Record<StaffRole, string>;
  for (const role of staffRoles) {
    users[role] = (await factory('authUser', gymId)).id;
    await factory('staffRoles', gymId, { userId: users[role], role });
  }
  return { gymId, deviceId: (await factory('kioskDevices', gymId)).id, users };
}
/** An active member in their own household with a kiosk PIN, joined on `joined`. */
async function member(target: Gym, values: Record<string, unknown> = {}, joined = '2026-01-05T15:00:00Z') {
  const householdId = uuidv7(), name = 'Credential ' + householdId.slice(-8);
  await factory('households', target.gymId, { id: householdId, name, pinHash: hashHouseholdPin(secret, target.gymId, householdId, pin) });
  const row = await factory('members', target.gymId, { householdId, firstName: 'Dana', lastName: name.split(' ')[1]!, status: 'active',
    createdAt: new Date(joined), ...values });
  return { ...row, household: name };
}
/** A governing body membership required to check in since 2026-01-01 (New York), with 14 days' grace. */
const required = (target: Gym, values: Record<string, unknown> = {}) => factory('credentialTypes', target.gymId, { name: 'Governing body ' + uuidv7().slice(-6),
  holders: 'members', requiredToCheckIn: true, checkInGraceDays: 14, checkInRequiredSince: new Date('2026-01-01T15:00:00Z'), ...values });
const held = (target: Gym, typeId: string, memberId: string, expiresOn: string | null, values: Record<string, unknown> = {}) =>
  factory('credentialRecords', target.gymId, { typeId, memberId, status: 'current', expiresOn, ...values });

async function namePin(target: Gym, person: { id: string; household: string }) {
  const [result] = await kiosk.checkin(target.gymId, target.deviceId, { name: person.household, pin, checkins: [{ memberId: person.id, sessionId: null }] });
  return result!.status;
}
async function scan(target: Gym, person: { id: string }) {
  return (await qr.checkin(target.gymId, target.deviceId, { code: person.id, sessionId: null })).status;
}
/** Both kiosk paths, then the visits they left (a second path the same day replays the first visit). */
async function bothKioskPaths(target: Gym, person: { id: string; household: string }) {
  return [await namePin(target, person), await scan(target, person)];
}
const visits = (target: Gym, memberId: string) =>
  db.forGym(target.gymId, tx => tx.select().from(attendances).where(eq(attendances.memberId, memberId)));
async function clearVisits(target: Gym, memberId: string) {
  await db.forGym(target.gymId, tx => tx.delete(attendances).where(eq(attendances.memberId, memberId)));
}

function app(target: Gym, role: StaffRole, routes: readonly RouteRegistration[]) {
  const server = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
  server.use('*', async (ctx, next) => {
    ctx.set('context', { principal: { kind: 'staff', userId: target.users[role], gymId: target.gymId, roles: [role] },
      gym: { gymId: target.gymId, timezone, enabledModules: new Set() }, requestId: 'credential-checkin-test', clock });
    await next();
  });
  server.onError(errorHandler);
  createServerRegistry({ routes }).mount(server, authorize, new Set());
  return server;
}
const send = (server: OpenAPIHono<RequestEnvironment>, method: string, path: string, body: unknown) =>
  server.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const staffCheckIn = (target: Gym, role: StaffRole, body: Record<string, unknown>) =>
  send(app(target, role, createAttendanceRoutes(createAttendanceService({ scope: db.forGym, clock }))), 'POST', '/api/attendance',
    { sessionId: null, programId: null, ...body });
const setOption = (target: Gym, role: StaffRole, typeId: string, body: unknown) =>
  send(app(target, role, createCredentialCheckinRoutes(createCredentialCheckinService({ scope: db.forGym, clock }))), 'PUT',
    `/api/credentials/types/${typeId}/checkin`, body);
const overrides = (target: Gym) => db.forGym(target.gymId, tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.gymId, target.gymId), eq(auditEvents.action, 'attendance.credential_override'))));

let a: Gym, b: Gym;
beforeAll(async () => { a = await gym(); b = await gym(); });

describe('the credential check-in requirement against PostgreSQL and forced RLS', () => {
  it('lets owners and admins set the option, audited, and records when it turned on', async () => {
    const type = await factory('credentialTypes', a.gymId, { name: 'Option probe', holders: 'both' });
    for (const role of staffRoles) {
      const response = await setOption(a, role, type.id, { revision: 99, requiredToCheckIn: true, checkInGraceDays: 7 });
      expect(response.status, role).toBe(canStaff([role], 'settings.manage') ? 409 : 403);
    }
    clock.set('2026-03-10T15:00:00Z');
    const on = await setOption(a, 'admin', type.id, { revision: 1, requiredToCheckIn: true, checkInGraceDays: 7 });
    expect(on.status).toBe(200);
    expect(c.credentialTypeResponseSchema.parse(await on.json()).data).toMatchObject({ requiredToCheckIn: true, checkInGraceDays: 7,
      checkInRequiredSince: '2026-03-10T15:00:00.000Z', revision: 2 });
    // Saving again while on keeps the day it turned on; turning it off clears it.
    clock.set('2026-03-12T15:00:00Z');
    const again = c.credentialTypeResponseSchema.parse(await (await setOption(a, 'owner', type.id, { revision: 2, requiredToCheckIn: true, checkInGraceDays: 0 })).json()).data;
    expect(again).toMatchObject({ checkInGraceDays: 0, checkInRequiredSince: '2026-03-10T15:00:00.000Z' });
    const off = c.credentialTypeResponseSchema.parse(await (await setOption(a, 'owner', type.id, { revision: 3, requiredToCheckIn: false, checkInGraceDays: 0 })).json()).data;
    expect(off).toMatchObject({ requiredToCheckIn: false, checkInRequiredSince: null, revision: 4 });
    const audits = await db.forGym(a.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, type.id)));
    expect(audits.map(event => [event.action, (event.after as { requiredToCheckIn: boolean }).requiredToCheckIn])).toEqual([
      ['credential.type.updated', true], ['credential.type.updated', true], ['credential.type.updated', false]]);
    expect((await setOption(a, 'owner', type.id, { revision: 4, requiredToCheckIn: true, checkInGraceDays: 366 })).status).toBe(400);
  });

  it('refuses the option on a type that holds only staff, and on another gym\'s or a hidden restricted type', async () => {
    const staffOnly = await factory('credentialTypes', a.gymId, { holders: 'staff' });
    const refused = await setOption(a, 'owner', staffOnly.id, { revision: 1, requiredToCheckIn: true, checkInGraceDays: 14 });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { details: { requiredToCheckIn: ['staff_type'] } } });
    const foreign = await factory('credentialTypes', b.gymId, {});
    expect((await setOption(a, 'owner', foreign.id, { revision: 1, requiredToCheckIn: true, checkInGraceDays: 14 })).status).toBe(404);
    const restricted = await factory('credentialTypes', a.gymId, { restricted: true, holders: 'members' });
    expect((await setOption(a, 'admin', restricted.id, { revision: 1, requiredToCheckIn: true, checkInGraceDays: 14 })).status).toBe(200);
  });

  it('refuses a lapsed member at the kiosk after the grace period, by name and PIN and by QR, and accepts them within it', async () => {
    const target = await gym(), type = await required(target), person = await member(target);
    await held(target, type.id, person.id, '2026-03-01');
    // Expired on 2026-03-01: lacking from 03-02, so 14 days' grace runs through 03-15 and refuses from 03-16.
    clock.set('2026-03-10T15:00:00Z');
    expect(await bothKioskPaths(target, person)).toEqual(['checked_in', 'checked_in']);
    expect(await visits(target, person.id)).toHaveLength(1);
    await clearVisits(target, person.id);
    clock.set('2026-03-20T15:00:00Z');
    expect(await bothKioskPaths(target, person)).toEqual(['see_front_desk', 'see_front_desk']);
    expect(await visits(target, person.id)).toHaveLength(0);
    // The device's answer names no type; the staff view names the type.
    const [answer] = await kiosk.checkin(target.gymId, target.deviceId, { name: person.household, pin, checkins: [{ memberId: person.id, sessionId: null }] });
    expect(answer).toEqual({ status: 'see_front_desk' });
    expect(await kiosk.memberStanding(target.gymId, person.id, true)).toEqual({ memberId: person.id, status: 'front_desk', reasons: ['credential'],
      credentialTypes: [type.name] });
    // A renewal lets them in again at once.
    await held(target, type.id, person.id, '2027-03-01');
    expect(await bothKioskPaths(target, person)).toEqual(['checked_in', 'checked_in']);
  });

  it('judges the grace period on the gym\'s day, across its midnight', async () => {
    const target = await gym(), type = await required(target), person = await member(target);
    await held(target, type.id, person.id, '2026-03-01');
    // 03:59 UTC on 03-16 is still 03-15 in New York: the last day of grace.
    clock.set('2026-03-16T03:59:00Z');
    expect(await namePin(target, person)).toBe('checked_in');
    await clearVisits(target, person.id);
    expect(await scan(target, person)).toBe('checked_in');
    await clearVisits(target, person.id);
    clock.set('2026-03-16T04:00:00Z');
    expect(await bothKioskPaths(target, person)).toEqual(['see_front_desk', 'see_front_desk']);
    // A record expiring today is held until the gym's midnight.
    const other = await member(target);
    await held(target, type.id, other.id, '2026-03-16');
    clock.set('2026-03-17T03:59:00Z');
    expect(await namePin(target, other)).toBe('checked_in');
    await clearVisits(target, other.id);
    // With no grace, the gym's next day refuses.
    await db.forGym(target.gymId, tx => tx.update(credentialTypes).set({ checkInGraceDays: 0 }).where(eq(credentialTypes.id, type.id)));
    expect(await namePin(target, other)).toBe('checked_in');
    clock.set('2026-03-17T04:00:00Z');
    expect(await namePin(target, other)).toBe('see_front_desk');
  });

  it('gives a member who never held the type grace from the later of the requirement turning on and their join day', async () => {
    const target = await gym(), type = await required(target, { checkInRequiredSince: new Date('2026-03-01T15:00:00Z') });
    const early = await member(target, {}, '2025-06-01T15:00:00Z'), late = await member(target, {}, '2026-03-10T15:00:00Z');
    const day = async (on: string) => db.forGym(target.gymId, async tx => Promise.all([early, late].map(async person =>
      (await checkinShortfalls(tx, { memberId: person.id, day: on, timezone })).map(item => [item.typeId, item.lackingSince, item.refusedFrom, item.refused]))));
    expect(await day('2026-03-14')).toEqual([[[type.id, '2026-03-01', '2026-03-15', false]], [[type.id, '2026-03-10', '2026-03-24', false]]]);
    expect(await day('2026-03-15')).toEqual([[[type.id, '2026-03-01', '2026-03-15', true]], [[type.id, '2026-03-10', '2026-03-24', false]]]);
    clock.set('2026-03-20T15:00:00Z');
    expect(await namePin(target, early)).toBe('see_front_desk');
    expect(await namePin(target, late)).toBe('checked_in');
    // A record that expired before the requirement turned on gets its grace from the turn-on, not the expiry.
    const lapsed = await member(target, {}, '2025-06-01T15:00:00Z');
    await held(target, type.id, lapsed.id, '2025-12-01');
    expect(await db.forGym(target.gymId, async tx => (await checkinShortfalls(tx, { memberId: lapsed.id, day: '2026-03-14', timezone }))
      .map(item => [item.lackingSince, item.refusedFrom, item.refused]))).toEqual([['2026-03-01', '2026-03-15', false]]);
    expect(await namePin(target, lapsed)).toBe('see_front_desk');
    // One that expired after the turn-on counts from the day after its expiry.
    const later = await member(target, {}, '2025-06-01T15:00:00Z');
    await held(target, type.id, later.id, '2026-03-05');
    expect(await db.forGym(target.gymId, async tx => (await checkinShortfalls(tx, { memberId: later.id, day: '2026-03-20', timezone }))
      .map(item => [item.lackingSince, item.refusedFrom, item.refused]))).toEqual([['2026-03-06', '2026-03-20', true]]);
  });

  it('refuses nobody on the day the requirement turns on, however long ago their record expired', async () => {
    const target = await gym(), type = await factory('credentialTypes', target.gymId, { name: 'Turned on late', holders: 'members' });
    const lapsed = await member(target, {}, '2024-01-05T15:00:00Z');
    await held(target, type.id, lapsed.id, '2025-06-01');
    clock.set('2026-03-20T15:00:00Z');
    expect((await setOption(target, 'owner', type.id, { revision: type.revision, requiredToCheckIn: true, checkInGraceDays: 14 })).status).toBe(200);
    expect(await namePin(target, lapsed)).toBe('checked_in');
    await clearVisits(target, lapsed.id);
    // Grace counts from 03-20 New York: the last day is 04-02, and 04-03 refuses.
    clock.set('2026-04-03T03:59:00Z');
    expect(await namePin(target, lapsed)).toBe('checked_in');
    await clearVisits(target, lapsed.id);
    clock.set('2026-04-03T04:00:00Z');
    expect(await namePin(target, lapsed)).toBe('see_front_desk');
  });

  it('turns the requirement off when a type comes to hold only staff, and restarts it when it holds members again or is restored', async () => {
    const target = await gym(), types = createCredentialTypesService({ scope: db.forGym, clock });
    const owner = { gymId: target.gymId, userId: target.users.owner, roles: ['owner'] as StaffRole[], timezone };
    const person = await member(target);
    const option = async (id: string) => (await db.forGym(target.gymId, tx => tx.select().from(credentialTypes).where(eq(credentialTypes.id, id))))[0]!;
    const audits = (id: string) => db.forGym(target.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, id))
      .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id)));
    const turnOff = (id: string) => db.forGym(target.gymId, tx => tx.update(credentialTypes)
      .set({ requiredToCheckIn: false, checkInRequiredSince: null }).where(eq(credentialTypes.id, id)));

    // Holders set to staff in June: the requirement goes off, and back to members in September it stays off.
    const moved = await required(target);
    clock.set('2026-06-10T15:00:00Z');
    const toStaff = (await types.update(owner, moved.id, { revision: moved.revision, holders: 'staff' })).data;
    expect(toStaff).toMatchObject({ holders: 'staff', requiredToCheckIn: false, checkInRequiredSince: null });
    expect((await audits(moved.id)).at(-1)).toMatchObject({ action: 'credential.type.updated',
      before: { holders: 'members', requiredToCheckIn: true, checkInRequiredSince: '2026-01-01T15:00:00.000Z' },
      after: { holders: 'staff', requiredToCheckIn: false, checkInRequiredSince: null } });
    clock.set('2026-09-01T15:00:00Z');
    expect((await types.update(owner, moved.id, { revision: toStaff.revision, holders: 'members' })).data)
      .toMatchObject({ holders: 'members', requiredToCheckIn: false, checkInRequiredSince: null });
    expect(await namePin(target, person)).toBe('checked_in');
    await clearVisits(target, person.id);
    // An edit that leaves the holders alone leaves the date alone.
    const kept = await required(target);
    expect((await types.update(owner, kept.id, { revision: kept.revision, name: 'Renamed ' + kept.id.slice(-6) })).data)
      .toMatchObject({ requiredToCheckIn: true, checkInRequiredSince: '2026-01-01T15:00:00.000Z' });
    expect((await audits(kept.id)).at(-1)!.after).not.toHaveProperty('checkInRequiredSince');
    await turnOff(kept.id);

    // A staff type still carrying a requirement from before starts it afresh once it holds members.
    const legacy = await required(target, { holders: 'staff' });
    const toBoth = (await types.update(owner, legacy.id, { revision: legacy.revision, holders: 'both' })).data;
    expect(toBoth).toMatchObject({ holders: 'both', requiredToCheckIn: true, checkInRequiredSince: '2026-09-01T15:00:00.000Z' });
    expect(await namePin(target, person)).toBe('checked_in');
    await clearVisits(target, person.id);
    await turnOff(legacy.id);

    // Archived in March and restored in September: the date restarts at the restore.
    const archived = await required(target);
    clock.set('2026-03-01T15:00:00Z');
    const off = (await types.archive(owner, archived.id, { revision: archived.revision })).data;
    expect((await option(archived.id)).checkInRequiredSince).toEqual(new Date('2026-01-01T15:00:00Z'));
    clock.set('2026-09-01T15:00:00Z');
    expect((await types.restore(owner, archived.id, { revision: off.revision })).data)
      .toMatchObject({ archivedAt: null, requiredToCheckIn: true, checkInRequiredSince: '2026-09-01T15:00:00.000Z' });
    expect((await audits(archived.id)).at(-1)).toMatchObject({ action: 'credential.type.restored',
      after: { requiredToCheckIn: true, checkInRequiredSince: '2026-09-01T15:00:00.000Z' } });
    expect(await namePin(target, person)).toBe('checked_in');
    await clearVisits(target, person.id);
    clock.set('2026-09-15T15:00:00Z');
    expect(await namePin(target, person)).toBe('see_front_desk');
    // A type restored without the requirement keeps no date.
    const plain = await factory('credentialTypes', target.gymId, { holders: 'members', archivedAt: new Date('2026-02-01T15:00:00Z') });
    expect((await types.restore(owner, plain.id, { revision: plain.revision })).data).toMatchObject({ requiredToCheckIn: false, checkInRequiredSince: null });
  });

  it('counts only a held record: a pending submission or a revoked record is not, a linked staff profile\'s record is', async () => {
    const target = await gym(), type = await required(target), pending = await member(target), revoked = await member(target), linked = await member(target);
    await held(target, type.id, pending.id, null, { status: 'pending' });
    await held(target, type.id, revoked.id, '2027-01-01', { status: 'revoked' });
    const profile = await factory('staffProfiles', target.gymId, { displayName: 'Coach', memberId: linked.id });
    await factory('credentialRecords', target.gymId, { typeId: type.id, staffProfileId: profile.id, status: 'current', expiresOn: null });
    clock.set('2026-03-20T15:00:00Z');
    expect([await namePin(target, pending), await namePin(target, revoked), await namePin(target, linked)])
      .toEqual(['see_front_desk', 'see_front_desk', 'checked_in']);
  });

  it('refuses nobody while the requirement is off, archived, on a staff type, or for a member who isn\'t active', async () => {
    const target = await gym(), person = await member(target), trial = await member(target, { status: 'trial' });
    await factory('credentialTypes', target.gymId, { holders: 'members', requiredToCheckIn: false, warn: true });
    await required(target, { archivedAt: new Date('2026-02-01T15:00:00Z') });
    await required(target, { holders: 'staff' });
    const type = await required(target);
    clock.set('2026-03-20T15:00:00Z');
    expect(await namePin(target, trial)).toBe('checked_in');
    expect(await bothKioskPaths(target, person)).toEqual(['see_front_desk', 'see_front_desk']);
    await db.forGym(target.gymId, tx => tx.update(credentialTypes)
      .set({ requiredToCheckIn: false, checkInRequiredSince: null }).where(eq(credentialTypes.id, type.id)));
    expect(await bothKioskPaths(target, person)).toEqual(['checked_in', 'checked_in']);
    const staff = await staffCheckIn(target, 'coach', { memberId: person.id, sessionId: null });
    expect(staff.status).toBe(200);
    expect(await overrides(target)).toHaveLength(0);
  });

  it('refuses staff check-in without a reason, naming only types the role may read, and audits one with a reason', async () => {
    const target = await gym(), open = await required(target, { name: 'Governing body membership' });
    const check = await required(target, { name: 'Background check', restricted: true });
    const person = await member(target), both = await member(target);
    await held(target, open.id, person.id, '2027-01-01');
    clock.set('2026-03-20T15:00:00Z');
    // Only the restricted type is missing: a coach learns that a requirement refuses, never which.
    const coach = await staffCheckIn(target, 'coach', { memberId: person.id });
    expect(coach.status).toBe(409);
    expect(c.attendanceCredentialRefusalDetailsSchema.parse(((await coach.json()) as { error: { details: unknown } }).error.details))
      .toEqual({ reason: [c.attendanceCredentialRefusal], types: [] });
    const owner = await staffCheckIn(target, 'owner', { memberId: both.id });
    expect(((await owner.json()) as { error: { details: unknown } }).error.details)
      .toEqual({ reason: [c.attendanceCredentialRefusal], types: ['Background check', 'Governing body membership'].sort() });
    const desk = await staffCheckIn(target, 'front_desk', { memberId: both.id });
    expect(((await desk.json()) as { error: { details: unknown } }).error.details).toEqual({ reason: [c.attendanceCredentialRefusal], types: ['Governing body membership'] });
    expect(await visits(target, both.id)).toHaveLength(0);
    // A blank reason is no reason.
    expect((await staffCheckIn(target, 'coach', { memberId: both.id, overrideReason: '   ' })).status).toBe(400);
    const checked = await staffCheckIn(target, 'coach', { memberId: both.id, overrideReason: 'Renewal shown on paper' });
    expect(checked.status).toBe(200);
    const visit = c.recordAttendanceResponseSchema.parse(await checked.json()).data;
    const [audit] = await overrides(target);
    expect(audit).toMatchObject({ actorUserId: target.users.coach, targetType: 'attendance', targetId: visit.id,
      after: { memberId: both.id, hasReason: true } });
    expect(new Set((audit!.after as { typeIds: string[] }).typeIds)).toEqual(new Set([open.id, check.id]));
    // The reason is on the visit, which an erasure clears, and in no audit row.
    expect(await visits(target, both.id)).toEqual([expect.objectContaining({ id: visit.id, credentialOverrideReason: 'Renewal shown on paper' })]);
    const audited = JSON.stringify(await db.forGym(target.gymId, tx => tx.select().from(auditEvents)));
    expect(audited).not.toContain('Renewal shown on paper');
    // A retry of the recorded visit replays it without asking again.
    expect((await staffCheckIn(target, 'coach', { memberId: both.id })).status).toBe(200);
    expect(await overrides(target)).toHaveLength(1);
    // Undoing the visit audits the deleted row, again without the reason.
    await createAttendanceService({ scope: db.forGym, clock }).undo({ gymId: target.gymId, actor: { kind: 'user', userId: target.users.owner } }, visit.id);
    const events = await db.forGym(target.gymId, tx => tx.select().from(auditEvents));
    expect(events.find(event => event.action === 'attendance.undone')?.before).toMatchObject({ id: visit.id, hasCredentialOverrideReason: true });
    expect(JSON.stringify(events)).not.toContain('Renewal shown on paper');
  });

  it('judges a staff check-in on the visit\'s gym day, and leaves one within the grace period alone', async () => {
    const target = await gym(), type = await required(target), person = await member(target);
    await held(target, type.id, person.id, '2026-03-01');
    clock.set('2026-03-20T15:00:00Z');
    // A visit recorded late for the last day of grace is judged on that day; one for the day after is refused.
    expect((await staffCheckIn(target, 'front_desk', { memberId: person.id, occurredAt: '2026-03-16T03:59:00.000Z' })).status).toBe(200);
    expect((await staffCheckIn(target, 'front_desk', { memberId: person.id, occurredAt: '2026-03-16T04:00:00.000Z' })).status).toBe(409);
    expect(await overrides(target)).toHaveLength(0);
  });

  it('names the missing types in the staff standing view, a restricted one only to roles that read it', async () => {
    const target = await gym(), open = await required(target, { name: 'Governing body membership' });
    const check = await required(target, { name: 'Background check', restricted: true });
    const both = await member(target), onlyRestricted = await member(target);
    await held(target, open.id, onlyRestricted.id, '2027-01-01');
    clock.set('2026-03-20T15:00:00Z');
    const standing = async (role: StaffRole, memberId: string) => {
      const response = await app(target, role, createKioskCheckinRoutes(kiosk)).request(`/api/kiosk/standing/${memberId}`);
      return { status: response.status, body: response.status === 200 ? c.kioskStandingResponseSchema.parse(await response.json()).data : null };
    };
    for (const role of staffRoles) {
      const restricted = canStaff([role], 'credentials.restricted');
      const missing = await standing(role, both.id), hidden = await standing(role, onlyRestricted.id);
      expect(missing.status, role).toBe(canStaff([role], 'members.read') ? 200 : 403);
      if (missing.status !== 200) continue;
      expect(missing.body, role).toMatchObject({ status: 'front_desk', reasons: ['credential'],
        credentialTypes: restricted ? [check.name, open.name] : [open.name] });
      // Only the restricted type is missing: a role that can't read it learns that a requirement refuses, never which.
      expect(hidden.body, role).toMatchObject({ status: 'front_desk', reasons: ['credential'], credentialTypes: restricted ? [check.name] : [] });
    }
    // A member the requirement doesn't refuse carries no list.
    await held(target, open.id, both.id, '2027-01-01');
    await held(target, check.id, both.id, '2027-01-01');
    expect((await standing('owner', both.id)).body).toEqual({ memberId: both.id, status: 'ok', reasons: [] });
    // Another gym's member is not found.
    const other = await gym(), foreign = await member(other);
    expect((await standing('owner', foreign.id)).status).toBe(404);
  });

  it('records one visit and one override row when two staff check-ins with a reason race', async () => {
    const target = await gym(), type = await required(target), person = await member(target);
    await held(target, type.id, person.id, '2026-01-31');
    clock.set('2026-03-20T15:00:00Z');
    const reasons = ['Renewal shown on paper', 'Card at home', 'Head coach approved'];
    const responses = await Promise.all(reasons.map(overrideReason => staffCheckIn(target, 'front_desk', { memberId: person.id, overrideReason })));
    expect(responses.map(response => response.status)).toEqual([200, 200, 200]);
    const ids = new Set(await Promise.all(responses.map(async response => c.recordAttendanceResponseSchema.parse(await response.json()).data.id)));
    const recorded = await visits(target, person.id);
    expect(recorded).toHaveLength(1);
    expect([...ids]).toEqual([recorded[0]!.id]);
    const audits = await overrides(target);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ targetId: recorded[0]!.id, after: { memberId: person.id, typeIds: [type.id] } });
    expect(reasons).toContain(recorded[0]!.credentialOverrideReason);
  });

  it('keeps another gym\'s requirement and members apart', async () => {
    const target = await gym(), other = await gym();
    await required(other);
    const person = await member(target);
    clock.set('2026-03-20T15:00:00Z');
    expect(await bothKioskPaths(target, person)).toEqual(['checked_in', 'checked_in']);
    // Gym A's staff can't check in gym B's member at all.
    const foreign = await member(other);
    expect((await staffCheckIn(target, 'owner', { memberId: foreign.id })).status).toBe(404);
  });
});
