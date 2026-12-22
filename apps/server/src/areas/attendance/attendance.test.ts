// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { attendances, auditEvents, classCreditEntries, classSessions, householdUsers, members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, errorResponse, staffRoles, type StaffRole } from '@plaingym/shared';
import { attendanceContracts } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { FakeAttendanceQueries, type AttendanceFixture } from '../../core/interfaces/attendance.js';
import { FakeMemberHouseholdContext } from '../../core/interfaces/member-household.js';
import { createServerRegistry } from '../../core/registry.js';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { authorize } from '../staff/auth.permissions.js';
import { createAttendanceService } from './attendance.js';
import { createAttendanceRoutes } from './attendance.routes.js';
import { countPromotionAttendance, promotionAttendanceKey } from './promotion.query.js';
import { usableLots } from '../billing/packs/ledger.js';
import { createKioskCheckinHelpers } from '../kiosk/checkin.js';
import { createBookingService } from '../bookings/bookings.js';

const database = useTestDatabase(), factory = createFactories(database);
const clock = new TestClock('2026-10-22T12:00:00Z');
const service = createAttendanceService({ scope: database.forGym, householdScope: database.forHousehold, clock });
const since = '2026-10-20T00:00:00.000Z';
const page = { limit: 50, offset: 0 };
async function fixture() {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const member = await factory('members', gymId);
  const sibling = await factory('members', gymId, { householdId: member.householdId });
  const outsider = await factory('members', gymId);
  const program = await factory('programs', gymId), otherProgram = await factory('programs', gymId);
  const tag = await factory('classTags', gymId), otherTag = await factory('classTags', gymId);
  const template = await factory('classTemplates', gymId);
  const session = await factory('classSessions', gymId, { templateId: template.id });
  for (const programId of [program.id, otherProgram.id])
    await factory('classSessionPrograms', gymId, { sessionId: session.id, programId });
  for (const tagId of [tag.id, otherTag.id])
    await factory('classSessionTags', gymId, { sessionId: session.id, tagId });
  // Template links deliberately differ: queries must use the materialized snapshot.
  await factory('classTemplateTags', gymId, { templateId: template.id, tagId: otherTag.id });
  const user = await factory('authUser', gymId);
  const context = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  const input = { memberId: member.id, sessionId: session.id, programId: program.id };
  return { gymId, member, sibling, outsider, program, otherProgram, tag, otherTag, session, user, context, input };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function app(f: Fixture, principal: Principal = { kind: 'staff', gymId: f.gymId, userId: f.user.id, roles: ['coach'] }) {
  const server = new OpenAPIHono<RequestEnvironment>();
  server.use('*', async (c, next) => {
    c.set('context', { gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() }, principal, clock, requestId: 'attendance-test' });
    await next();
  });
  server.onError((error, c) => c.json(errorResponse(error, 'attendance-test'), error instanceof AppError ? error.status : 500));
  createServerRegistry({ routes: createAttendanceRoutes(service) }).mount(server, authorize, new Set());
  return server;
}
const post = (server: ReturnType<typeof app>, input: unknown) => server.request('/api/attendance', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
});
async function snapshot(gymId: string) {
  return database.forGym(gymId, async (tx) => ({ rows: await tx.select().from(attendances), audits: await tx.select().from(auditEvents) }));
}

const ledger = (gymId: string) => database.forGym(gymId, tx => tx.select().from(classCreditEntries));
const balance = (f: Pick<Fixture, 'gymId' | 'member'>) => database.forGym(f.gymId, async tx =>
  (await usableLots(tx, f.member.id, clock.now())).reduce((sum, lot) => sum + lot.remaining, 0));
const undo = (server: ReturnType<typeof app>, id: string) => server.request(`/api/attendance/${id}/undo`, { method: 'POST' });

describe('attendance credits and undo with PostgreSQL', () => {
  it('serializes two kiosk visits with one credit: one spends and the refusal rolls back its attendance and audit', async () => {
    const f = await fixture();
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 1 });
    const device = await factory('kioskDevices', f.gymId);
    const helpers = createKioskCheckinHelpers({ scope: database.forGym, clock });
    const identity = { id: f.member.id, firstName: 'River', lastInitial: 'L', photoUrl: null };
    const results = await Promise.all([f.session.id, null].map(sessionId => helpers.record(f.gymId, device.id, identity, sessionId)));
    expect(results.map(result => result.status).sort()).toEqual(['checked_in', 'see_front_desk']);
    expect(results.find(result => result.status === 'see_front_desk')).toEqual({ status: 'see_front_desk' });
    expect((await ledger(f.gymId)).filter(row => row.kind === 'use')).toHaveLength(1);
    expect((await snapshot(f.gymId)).rows).toHaveLength(1);
    expect((await snapshot(f.gymId)).audits.filter(row => row.action === 'attendance.recorded')).toHaveLength(1);
    expect(await balance(f)).toBe(0);
  });
  it('deduplicates concurrent session retries before drawing the last credit', async () => {
    const f = await fixture();
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 1 });
    const results = await Promise.all(Array.from({ length: 5 }, () => service.record(f.context, f.input, { source: 'kiosk' })));
    expect(new Set(results.map(row => row.id)).size).toBe(1);
    expect((await ledger(f.gymId)).filter(row => row.kind === 'use')).toMatchObject([{ attendanceId: results[0]!.id, credits: -1 }]);
    expect(await service.record(f.context, f.input, { source: 'kiosk' })).toEqual(results[0]);
  });
  it('records two concurrent staff visits with one credit while spending exactly once', async () => {
    const f = await fixture();
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 1 });
    const rows = await Promise.all([f.session.id, null].map(sessionId => service.record(f.context, { ...f.input, sessionId })));
    expect(new Set(rows.map(row => row.id)).size).toBe(2);
    expect((await ledger(f.gymId)).filter(row => row.kind === 'use')).toHaveLength(1);
    expect((await snapshot(f.gymId)).audits.filter(row => row.action === 'attendance.recorded').map(row =>
      (row.after as { creditSpent: boolean }).creditSpent).sort()).toEqual([false, true]);
  });
  it.each(['active', 'trial', 'frozen'] as const)('%s membership determines whether a live check-in spends', async status => {
    const f = await fixture(), plan = await factory('plans', f.gymId);
    await factory('memberships', f.gymId, { memberId: f.member.id, householdId: f.member.householdId, planId: plan.id, status });
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 1 });
    await service.record(f.context, f.input);
    expect(await balance(f)).toBe(status === 'frozen' ? 0 : 1);
    expect((await ledger(f.gymId)).filter(row => row.kind === 'use')).toHaveLength(status === 'frozen' ? 1 : 0);
  });
  it('draws the soonest-expiring lot for open mat and never draws for imports', async () => {
    const f = await fixture();
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 1 });
    const first = await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 1, expiresAt: new Date('2026-10-23T00:00:00Z') });
    await service.record(f.context, f.input, { source: 'import', sourceKey: 'pack-import' });
    expect(await balance(f)).toBe(2);
    const row = await service.record(f.context, { ...f.input, sessionId: null }, { source: 'kiosk' });
    expect(row).toMatchObject({ sessionId: null, programId: f.program.id });
    expect(row).not.toHaveProperty('kind');
    expect((await ledger(f.gymId)).filter(row => row.kind === 'use')).toMatchObject([{ attendanceId: row.id, lotId: first.id }]);
  });
  it('records staff check-ins without credits and explicitly audits no spend; kiosk pack holders are refused', async () => {
    const f = await fixture();
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 1, expiresAt: clock.now() });
    await expect(service.record(f.context, f.input, { source: 'kiosk' })).rejects.toMatchObject({ code: 'conflict' });
    const response = await post(app(f), f.input);
    expect(response.status).toBe(200);
    const { data: row } = attendanceContracts.record.response.parse(await response.json());
    expect(row.needsCredits).toBe(true);
    expect(attendanceContracts.record.response.parse(await (await post(app(f), f.input)).json()).data).toEqual(row);
    expect((await snapshot(f.gymId)).audits.find(row => row.action === 'attendance.recorded')?.after).toMatchObject({ id: row.id, creditSpent: false });
    expect((await ledger(f.gymId)).filter(row => row.kind === 'use')).toHaveLength(0);
    const visitor = await service.record(f.context, { ...f.input, memberId: f.sibling.id }, { source: 'kiosk' });
    expect(visitor.memberId).toBe(f.sibling.id);
    expect(visitor).not.toHaveProperty('needsCredits');
  });
  it.each([false, true])('replays the original staff credit notice after a top-up without spending again; open mat = %s', async openMat => {
    const f = await fixture(), input = { ...f.input, sessionId: openMat ? null : f.input.sessionId };
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 1, expiresAt: clock.now() });
    const visit = await service.record(f.context, input);
    expect(visit).toHaveProperty('needsCredits', true);
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 5 });
    expect(await service.record(f.context, input)).toEqual(visit);
    const state = await snapshot(f.gymId);
    expect(state.rows).toHaveLength(1);
    expect(state.audits.filter(row => row.action === 'attendance.recorded')).toHaveLength(1);
    expect((await ledger(f.gymId)).filter(row => row.kind === 'use')).toHaveLength(0);
  });
  it('undo restores the same lot, audits the full deleted row, and permits a new visit with a different ID', async () => {
    const f = await fixture();
    const lot = await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 1 });
    const visit = await service.record(f.context, f.input, { source: 'kiosk' });
    const { credentialOverrideReason, ...raw } = (await snapshot(f.gymId)).rows[0]!;
    expect(credentialOverrideReason).toBeNull();
    const response = await undo(app(f), visit.id);
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ data: visit });
    expect(await balance(f)).toBe(1);
    expect((await ledger(f.gymId)).filter(row => row.kind === 'reverse')).toMatchObject([{ credits: 1, lotId: lot.id, attendanceId: visit.id }]);
    expect((await snapshot(f.gymId)).audits.find(row => row.action === 'attendance.undone')?.before)
      .toEqual(JSON.parse(JSON.stringify({ ...raw, hasCredentialOverrideReason: false })));
    expect((await undo(app(f), visit.id)).status).toBe(404);
    const again = await service.record(f.context, f.input);
    expect(again.id).not.toBe(visit.id); expect(await balance(f)).toBe(0);
  });
  it('concurrent undo returns once and reports 404 once without a second reversal', async () => {
    const f = await fixture();
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 1 });
    const visit = await service.record(f.context, f.input);
    const responses = await Promise.all([undo(app(f), visit.id), undo(app(f), visit.id)]);
    expect(responses.map(row => row.status).sort()).toEqual([200, 404]);
    expect((await ledger(f.gymId)).filter(row => row.kind === 'reverse')).toHaveLength(1);
    expect((await snapshot(f.gymId)).audits.filter(row => row.action === 'attendance.undone')).toHaveLength(1);
  });
  it('cannot undo imports or another gym, allows each staff role, and rejects nonstaff', async () => {
    const f = await fixture(), foreign = await fixture();
    const visit = await service.record(foreign.context, foreign.input);
    expect((await undo(app(f), visit.id)).status).toBe(404);
    const imported = await service.record(f.context, f.input, { source: 'import', sourceKey: 'immutable' });
    expect((await undo(app(f), imported.id)).status).toBe(409);
    for (const role of staffRoles) {
      const row = await service.record(f.context, { ...f.input, sessionId: null });
      expect((await undo(app(f, { kind: 'staff', gymId: f.gymId, userId: f.user.id, roles: [role] }), row.id)).status).toBe(200);
    }
    for (const principal of [{ kind: 'anonymous' } as const, { kind: 'staff', gymId: f.gymId, userId: f.user.id, roles: [] } as const])
      expect([401, 403]).toContain((await undo(app(f, principal), imported.id)).status);
  });
  it('rolls back spending and undo when the corresponding audit fails', async () => {
    const f = await fixture();
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 1 });
    const invalid = { ...f.context, actor: { kind: 'user' as const, userId: uuidv7() } };
    await expect(service.record(invalid, f.input)).rejects.toThrow();
    expect(await balance(f)).toBe(1); expect((await snapshot(f.gymId)).rows).toHaveLength(0);
    const row = await service.record(f.context, f.input);
    await expect(service.undo(invalid, row.id)).rejects.toThrow();
    expect(await balance(f)).toBe(0); expect((await snapshot(f.gymId)).rows).toHaveLength(1);
    expect((await ledger(f.gymId)).filter(row => row.kind === 'reverse')).toHaveLength(0);
  });
});

describe('staff session check-ins for Cancelled members with PostgreSQL', () => {
  const setStatus = (gymId: string, memberId: string, status: string) =>
    database.forGym(gymId, tx => tx.update(members).set({ status }).where(eq(members.id, memberId)));
  type Visited = Pick<Fixture, 'gymId' | 'member' | 'session'>;
  const recorded = async (f: Visited) => (await snapshot(f.gymId)).audits
    .filter(row => row.action === 'attendance.recorded' && (row.after as { memberId?: string } | null)?.memberId === f.member.id);
  const visits = async (f: Visited) => (await snapshot(f.gymId)).rows.filter(row => row.memberId === f.member.id && row.sessionId === f.session.id);
  /** An active pack holder with one credit and no membership, booked on the session. */
  async function packHolder() {
    const f = await fixture();
    await setStatus(f.gymId, f.member.id, 'active');
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 1 });
    await factory('classBookings', f.gymId, { memberId: f.member.id, sessionId: f.session.id, bookedBy: f.user.id });
    return { ...f, input: { memberId: f.member.id, sessionId: f.session.id, programId: null } };
  }
  it('refuses a member Cancelled after the roster was read, writing and spending nothing', async () => {
    const f = await packHolder();
    const roster = (eligible: boolean) => createBookingService({ scope: database.forGym, clock })
      .roster(f.gymId, f.session.id, { ...page, checkInEligible: eligible });
    expect((await roster(true)).data.map(row => row.booking?.memberId)).toEqual([f.member.id]);
    await setStatus(f.gymId, f.member.id, 'cancelled');
    const entries = (await ledger(f.gymId)).length;
    await expect(service.record(f.context, f.input)).rejects.toMatchObject({ code: 'conflict', message: 'Member is cancelled' });
    expect(await visits(f)).toEqual([]);
    expect(await recorded(f)).toEqual([]);
    expect(await balance(f)).toBe(1);
    expect(await ledger(f.gymId)).toHaveLength(entries);
    expect((await roster(true)).data).toEqual([]);
  });
  it('orders a check-in and a status change by the member lock', async () => {
    const f = await packHolder();
    let updated!: () => void, release!: () => void, settled = false;
    const isUpdated = new Promise<void>(resolve => { updated = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    const cancel = database.forGym(f.gymId, async tx => {
      await tx.update(members).set({ status: 'cancelled' }).where(eq(members.id, f.member.id));
      updated(); await gate;
    });
    await isUpdated;
    const attempt = service.record(f.context, f.input).finally(() => { settled = true; });
    const outcome = attempt.then(() => null, (error: unknown) => error);
    // The check-in can't finish while the status change holds the member row.
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(settled).toBe(false);
    release(); await cancel;
    expect(await outcome).toMatchObject({ code: 'conflict', message: 'Member is cancelled' });
    expect(await visits(f)).toEqual([]); expect(await recorded(f)).toEqual([]); expect(await balance(f)).toBe(1);
    // A check-in committed first stays.
    const other = await packHolder();
    const visit = await service.record(other.context, other.input);
    await setStatus(other.gymId, other.member.id, 'cancelled');
    expect((await visits(other)).map(row => row.id)).toEqual([visit.id]);
    expect(await recorded(other)).toHaveLength(1);
  });
  it('replays a visit recorded before the member was Cancelled, with its credit notice and no new audit', async () => {
    const f = await fixture();
    await setStatus(f.gymId, f.member.id, 'active');
    await factory('classCreditEntries', f.gymId, { memberId: f.member.id, credits: 1, expiresAt: clock.now() });
    const visit = await service.record(f.context, f.input);
    expect(visit).toHaveProperty('needsCredits', true);
    await setStatus(f.gymId, f.member.id, 'cancelled');
    expect(await service.record(f.context, f.input)).toEqual(visit);
    expect(await recorded(f)).toHaveLength(1);
  });
  it('reports the cancelled session first when the session and the member are both cancelled', async () => {
    const f = await fixture();
    await setStatus(f.gymId, f.member.id, 'cancelled');
    await database.forGym(f.gymId, tx => tx.update(classSessions).set({ status: 'cancelled' }).where(eq(classSessions.id, f.session.id)));
    await expect(service.record(f.context, f.input)).rejects.toMatchObject({ code: 'conflict', message: 'Session is cancelled' });
  });
  it('still records kiosk, open-mat and imported visits for a Cancelled member', async () => {
    const f = await fixture();
    await setStatus(f.gymId, f.member.id, 'cancelled');
    expect(await service.record(f.context, f.input, { source: 'kiosk' })).toMatchObject({ memberId: f.member.id, sessionId: f.session.id });
    expect(await service.record(f.context, { ...f.input, sessionId: null })).toMatchObject({ memberId: f.member.id, sessionId: null });
    const other = await fixture();
    await setStatus(other.gymId, other.member.id, 'cancelled');
    expect(await service.record(other.context, other.input, { source: 'import', sourceKey: 'cancelled-member-visit' }))
      .toMatchObject({ memberId: other.member.id, sessionId: other.session.id });
  });
  it('answers 409 over HTTP without writing a row', async () => {
    const f = await fixture();
    await setStatus(f.gymId, f.member.id, 'cancelled');
    const response = await post(app(f), f.input);
    expect(response.status).toBe(409);
    expect((await snapshot(f.gymId)).rows).toEqual([]);
  });
  it('undoes a visit recorded while active and returns its credit after the member is Cancelled', async () => {
    const f = await packHolder();
    const visit = await service.record(f.context, f.input);
    expect(await balance(f)).toBe(0);
    await setStatus(f.gymId, f.member.id, 'cancelled');
    expect(await service.undo(f.context, visit.id)).toMatchObject({ id: visit.id });
    expect(await balance(f)).toBe(1);
    expect(await visits(f)).toEqual([]);
  });
});

describe('attendance service with PostgreSQL', () => {
  it('serializes concurrent check-ins, returns the original, and audits exactly one mutation', async () => {
    const f = await fixture();
    const results = await Promise.all(Array.from({ length: 8 }, () => service.record(f.context, f.input)));
    for (const result of results) expect(result).toEqual(results[0]);
    expect(results[0]).toMatchObject({ occurredAt: clock.now().toISOString(), createdAt: clock.now().toISOString(), source: 'coach' });
    const data = await snapshot(f.gymId);
    const attendanceAudits = data.audits.filter(row => row.action === 'attendance.recorded');
    expect(data.rows).toHaveLength(1); expect(attendanceAudits).toHaveLength(1);
    expect(data.audits.filter(row => row.action === 'lead.stage_changed')).toHaveLength(1);
    expect(attendanceAudits[0]).toMatchObject({ actorKind: 'user', actorUserId: f.user.id, action: 'attendance.recorded',
      targetId: results[0]!.id, after: { ...results[0], creditSpent: false }, occurredAt: clock.now(), createdAt: clock.now() });
    expect(results[0]!.id).toMatch(/^[0-9a-f-]{14}7[0-9a-f]{3}-[89ab]/);
    expect(results[0]).not.toHaveProperty('sourceKey'); expect(results[0]).not.toHaveProperty('gymId');
  });
  it('records one live open-mat visit per member per local day and deduplicates imported visits by source key', async () => {
    const f = await fixture();
    const input = { ...f.input, sessionId: null };
    // A second tap, a retry or a kiosk visit after a staff one the same day returns the first visit.
    const first = await service.record(f.context, input), second = await service.record(f.context, input, { source: 'kiosk' });
    expect(second).toEqual(first);
    const imported = await Promise.all(Array.from({ length: 5 }, () => service.record(f.context,
      { ...input, occurredAt: since }, { source: 'import', sourceKey: 'legacy:visit:1' })));
    expect(new Set(imported.map((row) => row.id)).size).toBe(1);
    expect(imported[0]).toMatchObject({ source: 'import', occurredAt: since });
    await expect(service.record(f.context, { ...input, memberId: f.sibling.id }, { source: 'import', sourceKey: 'legacy:visit:1' }))
      .rejects.toMatchObject({ code: 'conflict' });
    expect((await snapshot(f.gymId)).rows).toHaveLength(2);
    const audits = (await snapshot(f.gymId)).audits;
    expect(audits.filter(row => row.action === 'attendance.recorded')).toHaveLength(2);
    expect(audits.filter(row => row.action === 'lead.stage_changed')).toHaveLength(1);
  });
  it('counts a visit toward the programs it is attributed to, whatever the session', async () => {
    const f = await fixture(), memberId = f.member.id;
    const unlinked = await factory('programs', f.gymId);
    // A session with no program, tagged only.
    const bare = await factory('classSessions', f.gymId), bareTag = await factory('classTags', f.gymId);
    await factory('classSessionTags', f.gymId, { sessionId: bare.id, tagId: bareTag.id });
    const day = (n: number) => `2026-10-2${n}T10:00:00.000Z`;
    const linked = await service.record(f.context, { memberId, sessionId: f.session.id, programId: null, occurredAt: day(0) });
    // Staff picked a program for a visit without a class; the kiosk's visit without a class has none.
    const picked = await service.record(f.context, { memberId, sessionId: null, programId: unlinked.id, occurredAt: day(0) });
    const kiosk = await service.record(f.context, { memberId, sessionId: null, programId: null, occurredAt: day(1) }, { source: 'kiosk' });
    const tagged = await service.record(f.context, { memberId, sessionId: bare.id, programId: null, occurredAt: day(1) });
    for (const row of [linked, picked, kiosk, tagged]) expect(row).not.toHaveProperty('kind');
    const payer = await factory('authUser', f.gymId);
    await factory('householdUsers', f.gymId, { householdId: f.member.householdId, userId: payer.id, scope: 'payer' });
    const scopes = [{ kind: 'gym' as const, gymId: f.gymId },
      { kind: 'household' as const, identity: { gymId: f.gymId, householdId: f.member.householdId, userId: payer.id } }];
    const counted = async (filter: { programId?: string; tagId?: string }) => Promise.all(scopes.map(async (scope) =>
      (await service.queries.history(scope, { memberId, since, ...filter }, page)).data.map((row) => row.id).sort()));
    // A session visit counts toward each program its session links, and no other.
    for (const program of [f.program, f.otherProgram]) expect(await counted({ programId: program.id })).toEqual([[linked.id], [linked.id]]);
    expect(await counted({ programId: unlinked.id })).toEqual([[picked.id], [picked.id]]);
    // A visit to a session with no program adds to the totals and its tags only.
    expect(await counted({ tagId: bareTag.id })).toEqual([[tagged.id], [tagged.id]]);
    expect(await counted({ tagId: f.tag.id })).toEqual([[linked.id], [linked.id]]);
    for (const scope of scopes) expect(await service.queries.countSince(scope, { memberId, since })).toBe(4);
    // The promotion criterion's batch read counts the same way.
    const windows = [f.program, f.otherProgram, unlinked].map((program) => ({ memberId, programId: program.id, since }));
    const batch = await countPromotionAttendance(database.forGym, f.gymId, windows, clock.now().toISOString());
    expect(windows.map((window) => batch.get(promotionAttendanceKey(window)))).toEqual([1, 1, 1]);
    const totals = await service.totals(f.gymId, { memberId });
    expect(totals).toEqual({ memberId, total: 4, openMat: 2,
      byProgram: [f.program.id, f.otherProgram.id, unlinked.id].sort().map((programId) => ({ programId, count: 1 })),
      byTag: [f.tag.id, f.otherTag.id, bareTag.id].sort().map((tagId) => ({ tagId, count: 1 })) });
  });
  it('rejects fresh check-ins to cancelled sessions, but still returns an existing check-in', async () => {
    const f = await fixture();
    const attendance = await service.record(f.context, f.input);
    const cancelled = await factory('classSessions', f.gymId, { status: 'cancelled' });
    await expect(service.record(f.context, { ...f.input, sessionId: cancelled.id })).rejects.toMatchObject({ code: 'conflict' });
    // Cancellation is fixture setup; schedule owns the runtime operation.
    await database.forGym(f.gymId, (tx) => tx.update(classSessions).set({ status: 'cancelled' }).where(eq(classSessions.id, f.session.id)));
    expect(await service.record(f.context, f.input)).toEqual(attendance);
  });
  it('rolls back attendance when its audit cannot be written', async () => {
    const f = await fixture();
    await expect(service.record({ ...f.context, actor: { kind: 'user', userId: uuidv7() } }, f.input)).rejects.toThrow();
    expect(await snapshot(f.gymId)).toEqual({ rows: [], audits: [] });
  });
  it('refuses erased members for session, open-mat and imported check-ins without writing data', async () => {
    const f = await fixture(), erased = await factory('members', f.gymId, { anonymizedAt: clock.now() });
    const foreign = await fixture(), foreignErased = await factory('members', foreign.gymId, { anonymizedAt: clock.now() });
    const server = app(f);
    for (const sessionId of [f.session.id, null]) {
      expect((await post(server, { ...f.input, memberId: erased.id, sessionId })).status).toBe(409);
      expect((await post(server, { ...f.input, memberId: foreignErased.id, sessionId })).status).toBe(404);
    }
    await expect(service.record(f.context, { ...f.input, memberId: erased.id, sessionId: null }, { source: 'import', sourceKey: 'erased:1' }))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(await snapshot(f.gymId)).toEqual({ rows: [], audits: [] });
  });
  const minutesFromNow = (minutes: number) => new Date(clock.now().getTime() + minutes * 60_000).toISOString();
  it('refuses a visit dated more than five minutes ahead without writing data', async () => {
    const f = await fixture();
    await expect(service.record(f.context, { ...f.input, occurredAt: minutesFromNow(6) })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(await snapshot(f.gymId)).toEqual({ rows: [], audits: [] });
  });
  it.each([4, 5, -30 * 24 * 60])('records a visit dated %i minutes from now', async minutes => {
    const f = await fixture(), occurredAt = minutesFromNow(minutes);
    expect(await service.record(f.context, { ...f.input, occurredAt })).toMatchObject({ occurredAt });
    expect((await snapshot(f.gymId)).rows).toHaveLength(1);
  });
  it('refuses a future visit for open mat, kiosk and import, and over HTTP', async () => {
    const f = await fixture(), occurredAt = minutesFromNow(6);
    await expect(service.record(f.context, { ...f.input, sessionId: null, occurredAt })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(service.record(f.context, { ...f.input, occurredAt }, { source: 'kiosk' })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(service.record(f.context, { ...f.input, occurredAt }, { source: 'import', sourceKey: 'x' })).rejects.toMatchObject({ code: 'invalid_request' });
    expect((await post(app(f), { ...f.input, occurredAt })).status).toBe(400);
    expect(await snapshot(f.gymId)).toEqual({ rows: [], audits: [] });
  });
  it('audits trusted kiosk check-ins as the device, with no staff identity', async () => {
    const f = await fixture(), device = await factory('kioskDevices', f.gymId);
    await service.record({ gymId: f.gymId, actor: { kind: 'device', deviceId: device.id } }, f.input, { source: 'kiosk' });
    expect((await snapshot(f.gymId)).audits[0]).toMatchObject({ actorKind: 'device', actorDeviceId: device.id, actorUserId: null });
  });
  it('counts program/tag snapshots once, includes direct imported programs, and uses [since, until)', async () => {
    const f = await fixture();
    await service.record(f.context, { ...f.input, occurredAt: since });
    await service.record(f.context, { ...f.input, sessionId: null, occurredAt: '2026-10-21T00:00:00Z' }, { source: 'import', sourceKey: 'old:2' });
    await service.record(f.context, { ...f.input, sessionId: null, programId: null, occurredAt: '2026-10-22T00:00:00Z' });
    const totals = await service.totals(f.gymId, { memberId: f.member.id });
    expect(totals.total).toBe(3);
    expect(totals.byProgram).toEqual(expect.arrayContaining([{ programId: f.program.id, count: 2 }, { programId: f.otherProgram.id, count: 1 }]));
    expect(totals.byTag).toEqual(expect.arrayContaining([{ tagId: f.tag.id, count: 1 }, { tagId: f.otherTag.id, count: 1 }]));
    expect((await service.totals(f.gymId, { memberId: f.member.id, since, until: '2026-10-21T00:00:00Z' })).total).toBe(1);
    expect((await service.list(f.gymId, { ...page, programId: f.otherProgram.id })).pagination.total).toBe(1);
    expect((await service.list(f.gymId, { ...page, source: 'import', tagId: f.tag.id })).data).toEqual([]);
    expect((await service.list(f.gymId, { ...page, source: 'import' })).pagination.total).toBe(1);
  });
});

describe('real AttendanceQueries conformance', () => {
  async function queriesFixture() {
    const f = await fixture();
    const first = await service.record(f.context, { ...f.input, occurredAt: since });
    const second = await service.record(f.context, { ...f.input, sessionId: null, occurredAt: '2026-10-21T00:00:00Z' }, { source: 'import', sourceKey: 'old' });
    const third = await service.record(f.context, { ...f.input, sessionId: null, occurredAt: '2026-10-21T00:00:00Z' });
    const fixtures: AttendanceFixture[] = [first, second, third].map(({ createdAt: _createdAt, ...entry }) => ({
      gymId: f.gymId, entry, sessionProgramIds: [f.program.id, f.otherProgram.id], sessionTagIds: [f.tag.id, f.otherTag.id],
    }));
    const fake = new FakeAttendanceQueries(fixtures);
    return { f, fake, fixtures, scope: { kind: 'gym' as const, gymId: f.gymId } };
  }
  it('matches the frozen fake for joins, direct import programs, tags, offsets, pagination, and stable ties', async () => {
    const { f, fake, scope } = await queriesFixture();
    for (const filter of [{}, { programId: f.program.id }, { programId: f.otherProgram.id }, { tagId: f.tag.id },
      { since: '2026-10-19T17:00:00-07:00', until: '2026-10-21T00:00:00Z' }, { programId: uuidv7() }]) {
      for (const pagination of [page, { limit: 1, offset: 1 }])
        expect(await service.queries.history(scope, filter, pagination)).toEqual(await fake.history(scope, filter, pagination));
      const countFilter = { ...filter, memberId: f.member.id, since };
      expect(await service.queries.countSince(scope, countFilter)).toBe(await fake.countSince(scope, countFilter));
    }
    await expect(service.queries.history(scope, {}, { limit: 101, offset: 0 })).rejects.toThrow();
    await expect(service.queries.countSince(scope, { memberId: f.member.id, since: '2026-10-22T00:00:00Z', until: since })).rejects.toThrow();
    expect(await service.queries.countSince(scope, { memberId: f.sibling.id, since })).toBe(0);
    expect(await service.queries.countSince(scope, { memberId: f.member.id, since, until: since })).toBe(0);
  });
  it('reloads household grants, separates payer/adult scope, and cannot expose another household or gym', async () => {
    const { f, fixtures } = await queriesFixture();
    const siblingVisit = await service.record(f.context, { ...f.input, memberId: f.sibling.id });
    await service.record(f.context, { ...f.input, memberId: f.outsider.id });
    const payer = await factory('authUser', f.gymId), adult = await factory('authUser', f.gymId);
    const payerIdentity = { gymId: f.gymId, householdId: f.member.householdId, userId: payer.id };
    const adultIdentity = { ...payerIdentity, userId: adult.id };
    await factory('householdUsers', f.gymId, { householdId: f.member.householdId, userId: payer.id, scope: 'payer' });
    const adultLink = await factory('householdUsers', f.gymId, { householdId: f.member.householdId, userId: adult.id, scope: 'member', memberId: f.member.id });
    const households = new FakeMemberHouseholdContext([f.member, f.sibling, f.outsider], [
      { ...payerIdentity, role: 'payer', memberId: null }, { ...adultIdentity, role: 'member', memberId: f.member.id },
    ]);
    const { createdAt: _createdAt, ...entry } = siblingVisit;
    expect(_createdAt).toBe(clock.now().toISOString());
    const fake = new FakeAttendanceQueries([...fixtures, { gymId: f.gymId, entry,
      sessionProgramIds: [f.program.id, f.otherProgram.id], sessionTagIds: [f.tag.id, f.otherTag.id] }]
      .map(fixture => ({ ...fixture, entry: { ...fixture.entry, sessionName: fixture.entry.sessionId ? f.session.name : null,
        programName: [f.program, f.otherProgram].find(program => program.id === fixture.entry.programId)?.name ?? null } })), households);
    for (const identity of [payerIdentity, adultIdentity]) {
      const scope = { kind: 'household' as const, identity };
      for (const filter of [{}, { tagId: f.tag.id }, { programId: f.otherProgram.id }, { memberId: f.member.id }])
        expect(await service.queries.history(scope, filter, page)).toEqual(await fake.history(scope, filter, page));
      expect(await service.queries.countSince(scope, { memberId: f.member.id, since })).toBe(3);
      await expect(service.queries.history(scope, { memberId: f.outsider.id }, page)).rejects.toMatchObject({ code: 'not_found' });
    }
    await expect(service.queries.countSince({ kind: 'household', identity: adultIdentity }, { memberId: f.sibling.id, since }))
      .rejects.toMatchObject({ code: 'not_found' });
    for (const identity of [{ ...adultIdentity, gymId: uuidv7() }, { ...adultIdentity, householdId: f.outsider.householdId }])
      await expect(service.queries.history({ kind: 'household', identity }, {}, page)).rejects.toMatchObject({ code: 'not_found' });
    await database.forGym(f.gymId, (tx) => tx.delete(householdUsers).where(eq(householdUsers.id, adultLink.id)));
    await expect(service.queries.history({ kind: 'household', identity: adultIdentity }, {}, page)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('attendance HTTP authorization and tenant isolation', () => {
  it.each(staffRoles)('allows %s to record, list, and read totals using frozen contracts', async (role: StaffRole) => {
    const f = await fixture(), server = app(f, { kind: 'staff', gymId: f.gymId, userId: f.user.id, roles: [role] });
    const recorded = await post(server, f.input); expect(recorded.status).toBe(200);
    expect(attendanceContracts.record.response.safeParse(await recorded.json()).success).toBe(true);
    const listed = await server.request('/api/attendance'); expect(listed.status).toBe(200);
    expect(attendanceContracts.list.response.safeParse(await listed.json()).success).toBe(true);
    const totals = await server.request('/api/attendance/totals?memberId=' + f.member.id); expect(totals.status).toBe(200);
    expect(attendanceContracts.totals.response.safeParse(await totals.json()).success).toBe(true);
    const activity = await server.request('/api/attendance/activity?memberId=' + f.member.id); expect(activity.status).toBe(200);
    expect(attendanceContracts.activity.response.parse(await activity.json()).data).toEqual({ from: '2025-10-23', to: '2026-10-22',
      days: [{ date: '2026-10-22', count: 1 }], total: 1, thisWeek: 1, streakWeeks: 1 });
  });
  it("counts each of one member's visits once by day, whatever its source, class or programs, as the list and totals do", async () => {
    const f = await fixture(), server = app(f), at = (occurredAt: string) => ({ gymId: f.gymId, occurredAt: new Date(occurredAt) });
    // A class with two programs and two tags is one visit.
    await service.record(f.context, { ...f.input, occurredAt: '2026-10-22T10:00:00.000Z' });
    await factory('attendances', f.gymId, { ...at('2026-10-22T08:00:00Z'), memberId: f.member.id, source: 'import' });
    await factory('attendances', f.gymId, { ...at('2026-10-13T08:00:00Z'), memberId: f.member.id, source: 'kiosk' });
    await factory('attendances', f.gymId, { ...at('2025-10-22T08:00:00Z'), memberId: f.member.id, source: 'kiosk' });
    for (const other of [f.sibling, f.outsider]) await factory('attendances', f.gymId, { ...at('2026-10-21T08:00:00Z'), memberId: other.id });
    const { data } = attendanceContracts.activity.response.parse(await (await server.request('/api/attendance/activity?memberId=' + f.member.id)).json());
    expect(data).toMatchObject({ days: [{ date: '2026-10-13', count: 1 }, { date: '2026-10-22', count: 2 }], total: 3, thisWeek: 2, streakWeeks: 2 });
    const listed = attendanceContracts.list.response.parse(await (await server.request(`/api/attendance?memberId=${f.member.id}&since=2025-10-23T00:00:00Z`)).json());
    expect(listed.pagination.total).toBe(data.total);
  });
  it('denies every endpoint to non-staff, unprivileged staff, and a staff session from another gym', async () => {
    const f = await fixture();
    const principals: Principal[] = [
      { kind: 'anonymous' }, { kind: 'staff', gymId: f.gymId, userId: f.user.id, roles: [] },
      { kind: 'staff', gymId: uuidv7(), userId: f.user.id, roles: ['owner'] },
      { kind: 'kiosk', gymId: f.gymId, deviceId: uuidv7() },
      { kind: 'member', userId: f.user.id, scope: { gymId: f.gymId, householdId: f.member.householdId, role: 'payer' } },
      { kind: 'signed_link', gymId: f.gymId, linkId: uuidv7(), householdId: f.member.householdId, link: { purpose: 'update_card' } },
    ];
    for (const principal of principals) {
      const server = app(f, principal), status = principal.kind === 'anonymous' ? 401 : 403;
      expect((await post(server, f.input)).status).toBe(status);
      expect((await server.request('/api/attendance')).status).toBe(status);
      expect((await server.request('/api/attendance/totals?memberId=' + f.member.id)).status).toBe(status);
      expect((await server.request('/api/attendance/activity?memberId=' + f.member.id)).status).toBe(status);
      expect((await undo(server, uuidv7())).status).toBe(status);
    }
    expect(await snapshot(f.gymId)).toEqual({ rows: [], audits: [] });
  });
  it('returns 404 for another gym\'s member, session, program, and tag on every relevant endpoint', async () => {
    const a = await fixture(), b = await fixture(), server = app(a);
    await service.record(b.context, b.input);
    for (const input of [{ ...a.input, memberId: b.member.id }, { ...a.input, sessionId: b.session.id }, { ...a.input, programId: b.program.id }])
      expect((await post(server, input)).status).toBe(404);
    for (const [key, value] of Object.entries({ memberId: b.member.id, sessionId: b.session.id, programId: b.program.id, tagId: b.tag.id }))
      expect((await server.request('/api/attendance?' + key + '=' + value)).status).toBe(404);
    expect((await server.request('/api/attendance/totals?memberId=' + b.member.id)).status).toBe(404);
    expect((await server.request('/api/attendance/activity?memberId=' + b.member.id)).status).toBe(404);
    expect((await service.queries.history({ kind: 'gym', gymId: a.gymId }, {}, page)).data).toEqual([]);
    expect(await service.queries.countSince({ kind: 'gym', gymId: a.gymId }, { memberId: b.member.id, since })).toBe(0);
    expect((await snapshot(b.gymId)).rows).toHaveLength(1);
    expect(await snapshot(a.gymId)).toEqual({ rows: [], audits: [] });
  });
  it('rejects malformed ranges and coach-supplied sources without writing', async () => {
    const f = await fixture(), server = app(f);
    expect((await post(server, { ...f.input, source: 'kiosk' })).status).toBe(400);
    expect((await post(server, { ...f.input, sourceKey: 'fake' })).status).toBe(400);
    expect((await server.request('/api/attendance?since=2026-10-22T00:00:00Z&until=2026-10-20T00:00:00Z')).status).toBe(400);
    expect((await snapshot(f.gymId)).rows).toHaveLength(0);
  });
});
