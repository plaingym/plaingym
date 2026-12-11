// SPDX-License-Identifier: AGPL-3.0-only
// The coaching requirement wherever a coach is set: templates, sessions, a coach swap and taking cover.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, eq } from 'drizzle-orm';
import { auditEvents, classSessions, classTemplates, credentialTypes, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, type StaffRole } from '@plaingym/shared';
import { credentialRequirementRefusalOf, type CreateClassSessionRequest } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { errorHandler } from '../../core/errors.js';
import { createServerRegistry } from '../../core/registry.js';
import { authorize } from '../staff/auth.permissions.js';
import { createScheduleService } from './schedule.js';
import { createScheduleRoutes } from './schedule.routes.js';

const database = useTestDatabase(), factory = createFactories(database);
const coverNotice = { enqueue: vi.fn(async () => {}) };
// 15:00 UTC is 10:00 in New York on 2026-03-01.
const clock = new TestClock('2026-03-01T15:00:00Z'), service = createScheduleService({ scope: database.forGym, clock, coverNotice });
const gymId = uuidv7();
type Name = 'owner' | 'held' | 'lacking' | 'other';
const staff = {} as Record<Name, { userId: string; profileId: string }>;
let kids: string, adults: string;
beforeAll(async () => {
  await factory('gyms', gymId, { timezone: 'America/New_York' });
  for (const [name, role] of [['owner', 'owner'], ['held', 'coach'], ['lacking', 'coach'], ['other', 'coach']] as const) {
    const user = await factory('authUser', gymId);
    await factory('staffRoles', gymId, { userId: user.id, role });
    staff[name] = { userId: user.id, profileId: (await factory('staffProfiles', gymId, { userId: user.id, displayName: name })).id };
  }
  kids = (await factory('classTags', gymId, { name: 'Kids' })).id;
  adults = (await factory('classTags', gymId, { name: 'Adults' })).id;
});
const as = (name: Name) => ({ gymId, actor: { kind: 'user' as const, userId: staff[name].userId } });
const coach = (name: Name) => staff[name].profileId;
/** A coaching requirement on a staff type, held current by the `held` coach (expiring on `expiresOn`). */
async function requirement(name: string, values: Record<string, unknown> = {}, expiresOn: string | null = null) {
  const type = await factory('credentialTypes', gymId, { name, holders: 'staff', expires: true, requiredToCoach: 'tags', ...values });
  if (type.requiredToCoach === 'tags') await factory('credentialTypeClassTags', gymId, { typeId: type.id, tagId: kids });
  await factory('credentialRecords', gymId, { typeId: type.id, staffProfileId: coach('held'), expiresOn });
  return type;
}
const archiveAll = () => database.forGym(gymId, tx => tx.update(credentialTypes).set({ archivedAt: new Date('2026-03-01Z') }));
const sessionBody = (coachId: string | null, tagIds: string[], startsAt = '2026-03-05T23:00:00Z'): CreateClassSessionRequest => ({
  name: 'Evening class', startsAt, endsAt: new Date(Date.parse(startsAt) + 3_600_000).toISOString(), coachId, capacity: null, notes: null,
  programIds: [], tagIds });
const templateBody = (coachId: string | null, tagIds: string[]) => ({ name: 'Weekly class', weekdays: [2, 4], localStartTime: '18:00',
  durationMinutes: 60, coachId, capacity: null, notes: null, programIds: [], tagIds });
async function refusal(work: Promise<unknown>) {
  const error = await work.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(AppError);
  expect((error as AppError).code).toBe('conflict');
  return credentialRequirementRefusalOf((error as AppError).details);
}
const overrides = (targetId: string) => database.forGym(gymId, tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.action, 'credential.requirement_overridden'), eq(auditEvents.targetId, targetId))));

describe('the coaching requirement', () => {
  it('refuses nothing while no type requires it', async () => {
    await factory('credentialTypes', gymId, { name: 'Not required', holders: 'staff' });
    await factory('credentialTypes', gymId, { name: 'Member type', holders: 'members', requiredToCoach: 'all' });
    await factory('credentialTypes', gymId, { name: 'Archived', holders: 'staff', requiredToCoach: 'all', archivedAt: new Date('2026-02-01Z') });
    const session = await service.createSession(as('owner'), sessionBody(coach('lacking'), [kids]));
    await service.changeSession(as('owner'), session.id, 'coach', { coachId: coach('other'), revision: session.revision });
    const [template] = await service.createTemplates(as('owner'), templateBody(coach('lacking'), [kids]));
    expect(template!.coachId).toBe(coach('lacking'));
    expect(await overrides(session.id)).toEqual([]);
    await archiveAll();
  });

  it('refuses a coach without the credential on a tagged class, and on no other', async () => {
    await requirement('Coaching certificate');
    expect(await refusal(service.createSession(as('owner'), sessionBody(coach('lacking'), [adults, kids]))))
      .toEqual({ typeNames: ['Coaching certificate'], unnamed: false });
    await service.createSession(as('owner'), sessionBody(coach('lacking'), [adults]));
    await service.createSession(as('owner'), sessionBody(coach('held'), [kids]));
    await service.createSession(as('owner'), sessionBody(null, [kids]));
    // A refused template makes none of its weekdays.
    const before = await database.forGym(gymId, tx => tx.$count(classTemplates));
    expect(await refusal(service.createTemplates(as('owner'), templateBody(coach('lacking'), [kids])))).not.toBeNull();
    expect(await database.forGym(gymId, tx => tx.$count(classTemplates))).toBe(before);
    await archiveAll();
  });

  it('sets the coach with a reason and audits each override on the class', async () => {
    const type = await requirement('Override certificate');
    const session = await service.createSession(as('owner'), { ...sessionBody(coach('lacking'), [kids]), overrideReason: 'Covering for one week' });
    expect((await overrides(session.id)).map(event => [event.actorUserId, event.targetType, event.after])).toEqual([[staff.owner.userId, 'schedule',
      { requirement: 'coach', reason: 'Covering for one week', typeIds: [type.id], classKind: 'session', classId: session.id, coachId: coach('lacking') }]]);
    const templates = await service.createTemplates(as('owner'), { ...templateBody(coach('lacking'), [kids]), overrideReason: 'Assessment booked' });
    for (const template of templates) expect((await overrides(template.id)).map(event => (event.after as { reason: string }).reason)).toEqual(['Assessment booked']);
    await archiveAll();
  });

  it('checks a change only for what it newly requires, and keeps a coach whose credential lapses later', async () => {
    await requirement('Update certificate');
    const session = await service.createSession(as('owner'), sessionBody(coach('lacking'), [adults]));
    // Adding the tag newly requires the credential of the same coach.
    expect(await refusal(service.updateSession(as('owner'), session.id, { ...sessionBody(coach('lacking'), [adults, kids]), revision: session.revision })))
      .not.toBeNull();
    const tagged = await service.updateSession(as('owner'), session.id, { ...sessionBody(coach('lacking'), [adults, kids]), revision: session.revision,
      overrideReason: 'Approved' });
    // The same coach and tags again (a notes change) needs nothing more.
    const noted = await service.updateSession(as('owner'), session.id, { ...sessionBody(coach('lacking'), [adults, kids]), notes: 'Bring pads',
      revision: tagged.revision });
    expect(noted.coachId).toBe(coach('lacking'));
    expect(await overrides(session.id)).toHaveLength(1);
    // A template's coach is judged the same way on update.
    const [template] = await service.createTemplates(as('owner'), templateBody(coach('lacking'), [adults]));
    const update = (coachId: string) => ({ name: 'Weekly class', weekday: 2, localStartTime: '18:00', durationMinutes: 60, coachId, capacity: null,
      notes: null, programIds: [], tagIds: [kids], revision: template!.revision });
    expect(await refusal(service.updateTemplate(as('owner'), template!.id, update(coach('lacking'))))).not.toBeNull();
    expect((await service.updateTemplate(as('owner'), template!.id, update(coach('held')))).coachId).toBe(coach('held'));
    await archiveAll();
  });

  it('refuses a swap to a coach without it, judged on the class\'s own day in the gym\'s zone', async () => {
    // Held through 2026-03-05: a class that evening (New York) is covered, one the next day isn't.
    await requirement('Dated certificate', {}, '2026-03-05');
    const evening = await service.createSession(as('owner'), sessionBody(null, [kids], '2026-03-06T04:59:00Z'));
    const swapped = await service.changeSession(as('owner'), evening.id, 'coach', { coachId: coach('held'), revision: evening.revision });
    expect(swapped.coachId).toBe(coach('held'));
    const next = await service.createSession(as('owner'), sessionBody(null, [kids], '2026-03-06T05:00:00Z'));
    expect(await refusal(service.changeSession(as('owner'), next.id, 'coach', { coachId: coach('held'), revision: next.revision }))).not.toBeNull();
    const overridden = await service.changeSession(as('owner'), next.id, 'coach', { coachId: coach('held'), revision: next.revision, overrideReason: 'Renewal sent' });
    expect(overridden.coachId).toBe(coach('held'));
    // Swapping to no coach is never refused.
    await service.changeSession(as('owner'), overridden.id, 'coach', { coachId: null, revision: overridden.revision });
    await archiveAll();
  });

  it('judges a class moved to another day again, with the same coach and tags', async () => {
    // Held through 2026-03-05: the class that evening (New York) is covered, the same class moved to the 10th isn't.
    await requirement('Moved certificate', {}, '2026-03-05');
    const session = await service.createSession(as('owner'), sessionBody(coach('held'), [kids]));
    const moved = { ...sessionBody(coach('held'), [kids], '2026-03-10T22:00:00Z'), revision: session.revision };
    expect(await refusal(service.updateSession(as('owner'), session.id, moved))).not.toBeNull();
    expect((await service.updateSession(as('owner'), session.id, { ...moved, overrideReason: 'Renewal booked' })).coachId).toBe(coach('held'));
    expect(await overrides(session.id)).toHaveLength(1);
    await archiveAll();
  });

  it('refuses taking cover without it, and takes it with a reason', async () => {
    await requirement('Cover certificate', { requiredToCoach: 'all' });
    const row = await factory('classSessions', gymId, { name: 'Covered class', startsAt: new Date('2026-03-03T23:00:00Z'),
      endsAt: new Date('2026-03-04T00:00:00Z'), coachId: coach('held') });
    const asked = await service.requestCover(as('held'), row.id, { note: 'Away' });
    const requestId = asked.coverRequest!.id;
    expect(await refusal(service.coverSession(as('lacking'), row.id, { requestId }))).toEqual({ typeNames: ['Cover certificate'], unnamed: false });
    const covered = await service.coverSession(as('lacking'), row.id, { requestId, overrideReason: 'Only coach free' });
    expect(covered.coachId).toBe(coach('lacking'));
    expect((await overrides(row.id)).map(event => (event.after as { reason: string }).reason)).toEqual(['Only coach free']);
    await archiveAll();
  });

  it('enforces a restricted type for a coach, naming it only to owners and admins, also through the route', async () => {
    await requirement('Background check', { restricted: true });
    expect(await refusal(service.createSession(as('owner'), sessionBody(coach('lacking'), [kids])))).toEqual({ typeNames: ['Background check'], unnamed: false });
    expect(await refusal(service.createSession(as('other'), sessionBody(coach('lacking'), [kids])))).toEqual({ typeNames: [], unnamed: true });
    const app = new OpenAPIHono<RequestEnvironment>();
    app.use('*', async (c, next) => {
      c.set('context', { gym: { gymId, timezone: 'America/New_York', enabledModules: new Set() }, clock, requestId: 'schedule-credentials',
        principal: { kind: 'staff', gymId, userId: staff.other.userId, roles: ['coach' as StaffRole] } });
      await next();
    });
    app.onError(errorHandler);
    createServerRegistry({ routes: createScheduleRoutes(service) }).mount(app, authorize, new Set());
    const post = (body: unknown) => app.request('/api/schedule/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const refused = await post(sessionBody(coach('lacking'), [kids]));
    expect(refused.status).toBe(409);
    const text = await refused.text();
    expect(text).not.toContain('Background check');
    expect(credentialRequirementRefusalOf((JSON.parse(text) as { error: { details: unknown } }).error.details)).toEqual({ typeNames: [], unnamed: true });
    const created = await post({ ...sessionBody(coach('lacking'), [kids]), overrideReason: 'Check in progress' });
    expect(created.status).toBe(200);
    const id = ((await created.json()) as { data: { id: string } }).data.id;
    expect(await database.forGym(gymId, tx => tx.select({ coachId: classSessions.coachId }).from(classSessions).where(eq(classSessions.id, id))))
      .toEqual([{ coachId: coach('lacking') }]);
    await archiveAll();
  });
});
