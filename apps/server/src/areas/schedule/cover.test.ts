// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, asc, eq, like } from 'drizzle-orm';
import { auditEvents, classCoverRequests, classSessions, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { StaffRole } from '@plaingym/shared';
import { scheduleContracts } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { errorHandler } from '../../core/errors.js';
import { createServerRegistry } from '../../core/registry.js';
import type { RequestEnvironment } from '../../core/context.js';
import { authorize } from '../staff/auth.permissions.js';
import * as cover from './cover.js';
import { createScheduleService } from './schedule.js';
import { createScheduleRoutes } from './schedule.routes.js';

const database = useTestDatabase(), factory = createFactories(database);
// The cover emails' job has its own tests (`cover.notices.test.ts`).
const coverNotice = { enqueue: vi.fn(async () => {}) };
const clock = new TestClock('2026-03-01T00:00:00Z'), service = createScheduleService({ scope: database.forGym, clock, coverNotice });
const gymId = uuidv7(), tomorrow = { startsAt: new Date('2026-03-02T18:00:00Z'), endsAt: new Date('2026-03-02T19:00:00Z') };
interface Staff { userId: string; profileId: string | null }
type Name = 'coachA' | 'coachB' | 'coachC' | 'admin' | 'owner' | 'bare';
const staff = {} as Record<Name, Staff>;
let program: string;
async function person(role: StaffRole, name: string | null): Promise<Staff> {
  const user = await factory('authUser', gymId);
  await factory('staffRoles', gymId, { userId: user.id, role });
  const profile = name === null ? null : await factory('staffProfiles', gymId, { userId: user.id, displayName: name });
  return { userId: user.id, profileId: profile?.id ?? null };
}
beforeAll(async () => {
  await factory('gyms', gymId, { timezone: 'America/New_York' });
  program = (await factory('programs', gymId)).id;
  staff.coachA = await person('coach', 'Coach A'); staff.coachB = await person('coach', 'Coach B'); staff.coachC = await person('coach', 'Coach C');
  staff.admin = await person('admin', null); staff.owner = await person('owner', 'Owner'); staff.bare = await person('coach', null);
});
const as = (name: Name) => ({ gymId, actor: { kind: 'user' as const, userId: staff[name].userId } });
const profile = (name: Name) => staff[name].profileId!;
async function session(overrides: Partial<typeof classSessions.$inferInsert> = {}) {
  const row = await factory('classSessions', gymId, { name: 'Evening class', ...tomorrow, coachId: profile('coachA'), ...overrides });
  await factory('classSessionPrograms', gymId, { sessionId: row.id, programId: program });
  return row;
}
const requests = (sessionId: string) => database.forGym(gymId, tx => tx.select().from(classCoverRequests)
  .where(eq(classCoverRequests.sessionId, sessionId)).orderBy(asc(classCoverRequests.createdAt), asc(classCoverRequests.id)));
const audits = (sessionId: string, prefix = 'schedule.') => database.forGym(gymId, tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.targetId, sessionId), like(auditEvents.action, prefix + '%'))).orderBy(asc(auditEvents.id)));
const refused = (code: string, reason?: string) => ({ code, ...(reason ? { details: { reason: [reason] } } : {}) });
function server(role: StaffRole, userId: string, using: { service: typeof service; clock: TestClock } = { service, clock }) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => {
    c.set('context', { gym: { gymId, timezone: 'America/New_York', enabledModules: new Set() },
      principal: { kind: 'staff', gymId, userId, roles: [role] }, clock: using.clock, requestId: 'cover-test' });
    await next();
  });
  app.onError(errorHandler);
  createServerRegistry({ routes: createScheduleRoutes(using.service) }).mount(app, authorize, new Set());
  return app;
}
const post = (app: ReturnType<typeof server>, path: string, body: unknown) => app.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('asking for cover', () => {
  it('lets the session coach ask with a note, without changing the session', async () => {
    const row = await session();
    const response = await post(server('coach', staff.coachA.userId), `/api/schedule/sessions/${row.id}/cover-request`, { note: '  Away at a seminar ' });
    expect(response.status).toBe(200);
    const { data } = scheduleContracts.requestCover.response.parse(await response.json());
    expect(data.coverRequest).toMatchObject({ requestedBy: { id: profile('coachA'), name: 'Coach A' }, note: 'Away at a seminar' });
    expect(data.revision).toBe(1);
    expect((await service.getSession(gymId, row.id)).coverRequest).toEqual(data.coverRequest);
    const [stored] = await requests(row.id);
    expect(stored).toMatchObject({ id: data.coverRequest!.id, status: 'open', requestedBy: profile('coachA'), coveredBy: null, resolvedAt: null });
    expect((await audits(row.id)).map(audit => [audit.action, audit.after])).toEqual([
      ['schedule.cover.requested', { requestId: stored!.id, requestedBy: profile('coachA'), note: 'Away at a seminar' }]]);
    const [after] = await database.forGym(gymId, tx => tx.select().from(classSessions).where(eq(classSessions.id, row.id)));
    expect(after!.revision).toBe(1);
  });
  it('refuses another coach and lets an admin ask for the session coach', async () => {
    const row = await session();
    await expect(service.requestCover(as('coachB'), row.id, {})).rejects.toMatchObject(refused('forbidden'));
    const asked = await service.requestCover(as('admin'), row.id, {});
    expect(asked.coverRequest).toMatchObject({ requestedBy: { id: profile('coachA'), name: 'Coach A' }, note: null });
    expect(await requests(row.id)).toHaveLength(1);
  });
  it('keeps one open request per session, also for two requests at once', async () => {
    const row = await session();
    await service.requestCover(as('coachA'), row.id, { note: ' ' });
    expect((await requests(row.id))[0]!.note).toBeNull();
    await expect(service.requestCover(as('owner'), row.id, {})).rejects.toMatchObject(refused('conflict', 'cover_already_requested'));
    const racing = await session();
    const results = await Promise.allSettled([service.requestCover(as('coachA'), racing.id, {}), service.requestCover(as('admin'), racing.id, {})]);
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: refused('conflict', 'cover_already_requested') });
    expect(await requests(racing.id)).toHaveLength(1);
  });
  it('refuses a cancelled session, a started one and one with no coach', async () => {
    for (const [overrides, reason] of [
      [{ status: 'cancelled' }, 'session_cancelled'],
      [{ startsAt: clock.now(), endsAt: new Date(clock.now().getTime() + 3_600_000) }, 'session_started'],
      [{ coachId: null }, 'no_coach'],
    ] as const) {
      const row = await session(overrides);
      await expect(service.requestCover(as('owner'), row.id, {}), reason).rejects.toMatchObject(refused('conflict', reason));
      expect(await requests(row.id)).toEqual([]);
    }
    await expect(service.requestCover(as('owner'), uuidv7(), {})).rejects.toMatchObject(refused('not_found'));
  });
});

describe('covering a class', () => {
  it('makes the covering coach the session coach and closes the request, with both audits', async () => {
    const row = await session(), asked = await service.requestCover(as('coachA'), row.id, {});
    const covered = await service.coverSession(as('coachB'), row.id, { requestId: asked.coverRequest!.id });
    expect(covered).toMatchObject({ coachId: profile('coachB'), coverRequest: null, revision: 2 });
    expect(await requests(row.id)).toMatchObject([{ status: 'covered', coveredBy: profile('coachB'), resolvedAt: clock.now() }]);
    const written = await audits(row.id);
    expect(written.map(audit => audit.action)).toEqual(['schedule.cover.requested', 'schedule.session.coach', 'schedule.cover.covered']);
    expect(written[1]).toMatchObject({ before: { coachId: profile('coachA'), revision: 1 }, after: { coachId: profile('coachB'), revision: 2 } });
    expect(written[2]!.after).toEqual({ requestId: asked.coverRequest!.id, coveredBy: profile('coachB'), by: 'cover' });
    for (const audit of written) for (const snapshot of [audit.before, audit.after]) if (snapshot !== null) expect(snapshot).not.toHaveProperty('coverRequest');
  });
  it('gives the class to exactly one of two coaches covering at once', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    const results = await Promise.allSettled((['coachB', 'coachC'] as const).map(name => service.coverSession(as(name), row.id, { requestId: coverRequest!.id })));
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: refused('conflict', 'cover_not_open') });
    const winner = results.find(result => result.status === 'fulfilled')!;
    const current = await service.getSession(gymId, row.id);
    expect(current).toMatchObject({ coachId: winner.value.coachId, revision: 2, coverRequest: null });
    expect([profile('coachB'), profile('coachC')]).toContain(current.coachId);
  });
  it('refuses the requester, a login without a profile and the front desk', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    const body = { requestId: coverRequest!.id };
    await expect(service.coverSession(as('coachA'), row.id, body)).rejects.toMatchObject(refused('conflict', 'own_request'));
    await expect(service.coverSession(as('bare'), row.id, body)).rejects.toMatchObject(refused('conflict', 'no_staff_profile'));
    await expect(service.coverSession({ gymId, actor: { kind: 'system' } }, row.id, body)).rejects.toMatchObject(refused('conflict', 'no_staff_profile'));
    expect((await post(server('front_desk', staff.coachB.userId), `/api/schedule/sessions/${row.id}/cover`, body)).status).toBe(403);
    expect((await requests(row.id))[0]!.status).toBe('open');
    // Another session's request, or none, is not found on this session.
    const other = await session();
    await expect(service.coverSession(as('coachB'), other.id, body)).rejects.toMatchObject(refused('not_found'));
    await expect(service.withdrawCover(as('coachA'), other.id, body)).rejects.toMatchObject(refused('not_found'));
  });
  it('refuses to cover a cancelled or started session', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    const later = new TestClock('2026-03-02T18:00:00Z'), started = createScheduleService({ scope: database.forGym, clock: later, coverNotice });
    await expect(started.coverSession(as('coachB'), row.id, { requestId: coverRequest!.id })).rejects.toMatchObject(refused('conflict', 'session_started'));
    // A started session's request can still be withdrawn.
    expect((await started.withdrawCover(as('coachA'), row.id, { requestId: coverRequest!.id })).coverRequest).toBeNull();
    const cancelled = await session(), asked = await service.requestCover(as('coachA'), cancelled.id, {});
    await database.forGym(gymId, tx => tx.update(classSessions).set({ status: 'cancelled' }).where(eq(classSessions.id, cancelled.id)));
    await expect(service.coverSession(as('coachB'), cancelled.id, { requestId: asked.coverRequest!.id })).rejects.toMatchObject(refused('conflict', 'session_cancelled'));
  });
});

describe('withdrawing a request', () => {
  it('lets the requester or an owner withdraw, and refuses another coach', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    const body = { requestId: coverRequest!.id };
    await expect(service.withdrawCover(as('coachB'), row.id, body)).rejects.toMatchObject(refused('forbidden'));
    expect((await service.withdrawCover(as('coachA'), row.id, body)).coverRequest).toBeNull();
    expect(await requests(row.id)).toMatchObject([{ status: 'withdrawn', coveredBy: null, resolvedAt: clock.now() }]);
    expect((await audits(row.id, 'schedule.cover.withdrawn'))[0]!.after).toEqual({ requestId: coverRequest!.id, reason: 'withdrawn' });
    await expect(service.withdrawCover(as('coachA'), row.id, body)).rejects.toMatchObject(refused('conflict', 'cover_not_open'));
    await expect(service.coverSession(as('coachB'), row.id, body)).rejects.toMatchObject(refused('conflict', 'cover_not_open'));
    const again = await service.requestCover(as('coachA'), row.id, {});
    expect((await service.withdrawCover(as('owner'), row.id, { requestId: again.coverRequest!.id })).coverRequest).toBeNull();
    expect((await requests(row.id)).map(request => request.status)).toEqual(['withdrawn', 'withdrawn']);
  });
});

describe('swaps, full updates and cancellations', () => {
  it('closes the request as covered when a swap or a full update moves the class to another coach', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    const unassigned = await service.changeSession(as('owner'), row.id, 'coach', { coachId: null, revision: 1 });
    expect(unassigned.coverRequest).toMatchObject({ id: coverRequest!.id });
    const back = await service.changeSession(as('owner'), row.id, 'coach', { coachId: profile('coachA'), revision: 2 });
    expect(back.coverRequest).toMatchObject({ id: coverRequest!.id });
    const swapped = await service.changeSession(as('owner'), row.id, 'coach', { coachId: profile('coachC'), revision: 3 });
    expect(swapped).toMatchObject({ coachId: profile('coachC'), coverRequest: null });
    expect(await requests(row.id)).toMatchObject([{ status: 'covered', coveredBy: profile('coachC') }]);
    expect((await audits(row.id, 'schedule.cover.covered'))[0]!.after).toEqual({ requestId: coverRequest!.id, coveredBy: profile('coachC'), by: 'swap' });

    const updated = await session(), asked = await service.requestCover(as('coachA'), updated.id, {});
    const fields = { name: 'Evening class', startsAt: tomorrow.startsAt.toISOString(), endsAt: tomorrow.endsAt.toISOString(), capacity: null,
      notes: null, kind: 'class' as const, programIds: [program], tagIds: [] };
    const same = await service.updateSession(as('owner'), updated.id, { ...fields, coachId: profile('coachA'), notes: 'Bring pads', revision: 1 });
    expect(same.coverRequest).toMatchObject({ id: asked.coverRequest!.id });
    const moved = await service.updateSession(as('owner'), updated.id, { ...fields, coachId: profile('coachC'), revision: 2 });
    expect(moved.coverRequest).toBeNull();
    expect(await requests(updated.id)).toMatchObject([{ status: 'covered', coveredBy: profile('coachC') }]);
  });
  it('withdraws the request when the session is cancelled, and a restore leaves it closed', async () => {
    const row = await session(), { coverRequest } = await service.requestCover(as('coachA'), row.id, {});
    const cancelled = await service.changeSession(as('owner'), row.id, 'cancel', { revision: 1 });
    expect(cancelled.coverRequest).toBeNull();
    expect(await requests(row.id)).toMatchObject([{ status: 'withdrawn', resolvedAt: clock.now() }]);
    expect((await audits(row.id, 'schedule.cover.withdrawn'))[0]!.after).toEqual({ requestId: coverRequest!.id, reason: 'session_cancelled' });
    const restored = await service.restoreSession(as('owner'), row.id, { revision: 2 });
    expect(restored.coverRequest).toBeNull();
    expect((await service.getSession(gymId, row.id)).coverRequest).toBeNull();
  });
});

describe('session lists', () => {
  it('carries each session\'s open request, read with one query for the page', async () => {
    const days = ['2026-03-10', '2026-03-11', '2026-03-12'];
    const rows = [];
    for (const day of days) rows.push(await session({ startsAt: new Date(`${day}T18:00:00Z`), endsAt: new Date(`${day}T19:00:00Z`) }));
    const { coverRequest } = await service.requestCover(as('coachA'), rows[1]!.id, { note: 'Seminar' });
    const read = vi.spyOn(cover, 'openCoverRequests');
    try {
      const list = await service.listSessions(gymId, { from: '2026-03-09T00:00:00Z', until: '2026-03-16T00:00:00Z', limit: 100, offset: 0 });
      expect(list.data.map(item => [item.id, item.coverRequest])).toEqual([[rows[0]!.id, null], [rows[1]!.id, coverRequest], [rows[2]!.id, null]]);
      expect(read).toHaveBeenCalledTimes(1);
    } finally { read.mockRestore(); }
  });
});

describe('a session that has started', () => {
  const now = new TestClock('2026-11-15T12:00:00Z'), later = createScheduleService({ scope: database.forGym, clock: now, coverNotice });
  const at = (startsAt: string) => session({ startsAt: new Date(startsAt), endsAt: new Date(new Date(startsAt).getTime() + 3_600_000) });
  const stored = (sessionId: string) => factory('classCoverRequests', gymId, { sessionId, requestedBy: profile('coachA'), note: 'Away' });

  it('answers no open request, in a list and alone, though its request stays open and can be withdrawn', async () => {
    const past = await at('2026-11-14T18:00:00Z'), request = await stored(past.id);
    const upcoming = await at('2026-11-16T18:00:00Z'), { coverRequest } = await later.requestCover(as('coachA'), upcoming.id, {});
    const list = await later.listSessions(gymId, { from: '2026-11-14T00:00:00Z', until: '2026-11-21T00:00:00Z', limit: 100, offset: 0 });
    const ids = [past.id, upcoming.id];
    expect(list.data.filter(item => ids.includes(item.id)).map(item => [item.id, item.coverRequest]))
      .toEqual([[past.id, null], [upcoming.id, coverRequest]]);
    expect(coverRequest).toMatchObject({ requestedBy: { id: profile('coachA') } });
    expect((await later.getSession(gymId, past.id)).coverRequest).toBeNull();
    expect(await requests(past.id)).toMatchObject([{ id: request.id, status: 'open' }]);

    const response = await post(server('coach', staff.coachA.userId, { service: later, clock: now }),
      `/api/schedule/sessions/${past.id}/cover-request/withdraw`, { requestId: request.id });
    expect(response.status).toBe(200);
    expect(scheduleContracts.withdrawCover.response.parse(await response.json()).data.coverRequest).toBeNull();
    expect(await requests(past.id)).toMatchObject([{ id: request.id, status: 'withdrawn', resolvedAt: now.now() }]);
  });
  it('answers no request from the moment it starts', async () => {
    const starting = await at('2026-11-15T12:00:00.000Z'); await stored(starting.id);
    const next = await at('2026-11-15T12:00:00.001Z'), request = await stored(next.id);
    expect((await later.getSession(gymId, starting.id)).coverRequest).toBeNull();
    expect((await later.getSession(gymId, next.id)).coverRequest).toMatchObject({ id: request.id, note: 'Away' });
  });
  it('is withdrawn by the nightly run once started, with one audit, and only while open', async () => {
    const past = await at('2026-11-14T18:00:00Z'), request = await stored(past.id);
    const edge = await at('2026-11-15T12:00:00Z'); await stored(edge.id);
    const ahead = await at('2026-11-15T12:00:01Z'); await stored(ahead.id);
    const done = await at('2026-11-14T20:00:00Z');
    await factory('classCoverRequests', gymId, { sessionId: done.id, requestedBy: profile('coachA'), status: 'covered',
      coveredBy: profile('coachB'), resolvedAt: new Date('2026-11-10T00:00:00Z') });
    const withdrawn = (sessionId: string) => audits(sessionId, 'schedule.cover.withdrawn');

    await later.materialize(gymId, 'America/New_York', now);
    for (const row of [past, edge])
      expect(await requests(row.id)).toMatchObject([{ status: 'withdrawn', resolvedAt: new Date('2026-11-15T12:00:00Z') }]);
    expect(await requests(ahead.id)).toMatchObject([{ status: 'open', resolvedAt: null }]);
    expect(await requests(done.id)).toMatchObject([{ status: 'covered', resolvedAt: new Date('2026-11-10T00:00:00Z') }]);
    expect(await withdrawn(past.id)).toMatchObject([{ actorKind: 'system', after: { requestId: request.id, reason: 'session_started' } }]);
    expect(await withdrawn(edge.id)).toHaveLength(1);
    expect(await withdrawn(ahead.id)).toEqual([]);
    expect(await withdrawn(done.id)).toEqual([]);

    await later.materialize(gymId, 'America/New_York', now);
    for (const [row, count] of [[past, 1], [edge, 1], [ahead, 0], [done, 0]] as const) expect(await withdrawn(row.id)).toHaveLength(count);
  });
  it('closes a request once when the nightly run meets a withdrawal', async () => {
    const raced = await at('2026-11-14T18:00:00Z'), request = await stored(raced.id);
    const [, withdrawal] = await Promise.allSettled([later.materialize(gymId, 'America/New_York', now),
      later.withdrawCover(as('coachA'), raced.id, { requestId: request.id })]);
    expect(await requests(raced.id)).toMatchObject([{ id: request.id, status: 'withdrawn' }]);
    const closed = await audits(raced.id, 'schedule.cover.withdrawn');
    expect(closed).toHaveLength(1);
    expect(['withdrawn', 'session_started']).toContain((closed[0]!.after as { reason: string }).reason);
    if (withdrawal.status === 'rejected') expect(withdrawal.reason).toMatchObject(refused('conflict', 'cover_not_open'));
  });
});
