// SPDX-License-Identifier: AGPL-3.0-only
// The promotion requirement: readiness through the credential criterion, and the promote route's refusal and override.
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, eq } from 'drizzle-orm';
import { auditEvents, credentialTypes, memberRanks, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, errorResponse, type StaffRole } from '@plaingym/shared';
import { credentialCriterionId, credentialRequirementRefusalOf, type CreatePromotionRequest } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { TestClock } from '../../core/clock.js';
import { FakeAttendanceQueries } from '../../core/interfaces/attendance.js';
import { createServerRegistry } from '../../core/registry.js';
import { authorize } from '../staff/auth.permissions.js';
import { createPromotionCriteria } from './criteria.js';
import { createRanksRoutes } from './ranks.routes.js';
import { createRanksService } from './ranks.service.js';

const database = useTestDatabase(), factory = createFactories(database);
// 12:00 UTC is 08:00 in New York on 2026-10-22.
const clock = new TestClock('2026-10-22T12:00:00Z'), timezone = 'America/New_York';

async function fixture() {
  const gymId = uuidv7(); await factory('gyms', gymId, { timezone });
  const users = {} as Record<StaffRole, string>;
  for (const role of ['owner', 'coach'] as const) {
    users[role] = (await factory('authUser', gymId)).id;
    await factory('staffRoles', gymId, { userId: users[role], role });
  }
  const service = createRanksService({ scope: database.forGym, clock, criteria: createPromotionCriteria(new FakeAttendanceQueries()) });
  const context = { gymId, actor: { kind: 'user' as const, userId: users.owner } };
  const system = await service.createRankSystem(context, { name: 'Progression' });
  const program = await service.createProgram(context, { name: 'Adults', rankSystemId: system.id, active: true });
  const rank = await service.createRank(context, { rankSystemId: system.id, name: 'Foundation', position: 0, color: null, subRanks: [],
    criteria: [{ providerId: 'minimum-age', config: { target: 0 } }] });
  const member = async (lastName: string) => factory('members', gymId, { firstName: 'Kim', lastName, status: 'active', dateOfBirth: '2000-01-01',
    createdAt: new Date('2026-09-01Z') });
  const type = (values: Record<string, unknown>) => factory('credentialTypes', gymId, { holders: 'members', expires: true, ...values });
  const record = (typeId: string, memberId: string, expiresOn: string | null, status = 'current') =>
    factory('credentialRecords', gymId, { typeId, memberId, expiresOn, status });
  const promotion = (memberId: string, values: Partial<CreatePromotionRequest> = {}): CreatePromotionRequest => ({ memberId, programId: program.id,
    rankId: rank.id, rankSystemId: system.id, subRank: 0, promotedAt: '2026-10-22T11:00:00Z', ...values });
  const as = (role: StaffRole) => ({ gymId, actor: { kind: 'user' as const, userId: users[role] } });
  return { gymId, users, service, context, system, program, rank, member, type, record, promotion, as };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function refusal(work: Promise<unknown>) {
  const error = await work.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(AppError);
  expect((error as AppError).code).toBe('conflict');
  return credentialRequirementRefusalOf((error as AppError).details);
}
const promotions = (f: Fixture, memberId: string) => database.forGym(f.gymId, tx => tx.select().from(memberRanks).where(eq(memberRanks.memberId, memberId)));
const overrides = (f: Fixture) => database.forGym(f.gymId, tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.gymId, f.gymId), eq(auditEvents.action, 'credential.requirement_overridden'))));
const readiness = async (f: Fixture, readyOnly: boolean) =>
  (await f.service.eligibility(f.gymId, { programId: f.program.id, rankId: f.rank.id, readyOnly: String(readyOnly) })).data;

describe('the promotion requirement', () => {
  let f: Fixture;
  beforeAll(async () => { f = await fixture(); });

  it('adds no criterion and refuses nothing while no type requires it', async () => {
    const member = await f.member('Off');
    await f.type({ name: 'Not required', requiredForPromotion: false });
    await f.type({ name: 'Staff only', holders: 'staff', requiredForPromotion: true });
    await f.type({ name: 'Archived', requiredForPromotion: true, archivedAt: new Date('2026-10-01Z') });
    const row = (await readiness(f, false)).find(item => item.memberId === member.id)!;
    expect(row.criteria.map(item => item.providerId)).toEqual(['minimum-age']);
    expect(row.eligible).toBe(true);
    expect(await f.service.dashboardEligibility(f.gymId)).toEqual(expect.arrayContaining([expect.objectContaining({ memberId: member.id })]));
    await f.service.promote(f.context, f.promotion(member.id));
    expect(await promotions(f, member.id)).toHaveLength(1);
    expect(await overrides(f)).toEqual([]);
  });

  it('counts the required types held current today: the ready list, the dashboard and promote agree', async () => {
    const insurance = await f.type({ name: 'Mat insurance', requiredForPromotion: true, holders: 'both' });
    const [held, expiring, expired, pending, missing] = await Promise.all(['Held', 'Expiring', 'Expired', 'Pending', 'Missing'].map(f.member));
    await f.record(insurance.id, held!.id, '2027-06-01');
    await f.record(insurance.id, expiring!.id, '2026-10-30');
    await f.record(insurance.id, expired!.id, '2026-10-21');
    await f.record(insurance.id, pending!.id, '2027-06-01', 'pending');
    const all = await readiness(f, false);
    const progress = (id: string) => all.find(item => item.memberId === id)!.criteria.find(item => item.providerId === credentialCriterionId);
    expect(progress(held!.id)).toEqual({ providerId: credentialCriterionId, labelKey: 'ranks/ranks:credentials', current: 1, target: 1, met: true });
    expect(progress(expiring!.id)?.met).toBe(true);
    for (const id of [expired!.id, pending!.id, missing!.id]) expect(progress(id)).toMatchObject({ current: 0, target: 1, met: false });
    const ready = (await readiness(f, true)).map(item => item.memberId);
    expect(ready).toEqual(expect.arrayContaining([held!.id, expiring!.id]));
    for (const id of [expired!.id, pending!.id, missing!.id]) expect(ready).not.toContain(id);
    const dashboard = (await f.service.dashboardEligibility(f.gymId)).map(item => item.memberId);
    expect(dashboard).toEqual(expect.arrayContaining([held!.id, expiring!.id]));
    expect(dashboard).not.toContain(expired!.id);
    await f.service.promote(f.context, f.promotion(held!.id));
    expect(await refusal(f.service.promote(f.context, f.promotion(expired!.id)))).toEqual({ typeNames: ['Mat insurance'], unnamed: false });
    expect(await promotions(f, expired!.id)).toEqual([]);
    await database.forGym(f.gymId, tx => tx.update(credentialTypes).set({ archivedAt: new Date('2026-10-22Z') }).where(eq(credentialTypes.id, insurance.id)));
  });

  it('promotes with a reason kept on the promotion, and audits the override without it', async () => {
    const card = await f.type({ name: 'Grading card', requiredForPromotion: true });
    const member = await f.member('Override');
    const before = (await overrides(f)).length;
    const promoted = await f.service.promote(f.as('coach'), f.promotion(member.id, { overrideReason: '  Card renewed at the desk today  ' }));
    expect(await promotions(f, member.id)).toEqual([expect.objectContaining({ id: promoted.id, credentialOverrideReason: 'Card renewed at the desk today' })]);
    expect(promoted).not.toHaveProperty('credentialOverrideReason');
    expect(JSON.stringify(await database.forGym(f.gymId, tx => tx.select().from(auditEvents)))).not.toContain('Card renewed at the desk today');
    const audits = (await overrides(f)).slice(before);
    expect(audits.map(event => [event.actorUserId, event.targetType, event.targetId, event.after])).toEqual([[f.users.coach, 'member', member.id, {
      requirement: 'promotion', hasReason: true, typeIds: [card.id], memberId: member.id, promotionId: promoted.id,
      programId: f.program.id, rankId: f.rank.id, subRank: 0 }]]);
    await database.forGym(f.gymId, tx => tx.update(credentialTypes).set({ archivedAt: new Date('2026-10-22Z') }).where(eq(credentialTypes.id, card.id)));
  });

  it('judges a promotion on its own day in the gym\'s zone', async () => {
    const card = await f.type({ name: 'Dated card', requiredForPromotion: true });
    const [before, after] = await Promise.all([f.member('Dated before'), f.member('Dated after')]);
    for (const member of [before, after]) await f.record(card.id, member.id, '2026-10-21');
    // 03:59 UTC on 2026-10-22 is still 2026-10-21 in New York: the card was current.
    await f.service.promote(f.context, f.promotion(before.id, { promotedAt: '2026-10-22T03:59:00Z' }));
    // Past the gym's midnight it had expired.
    expect(await refusal(f.service.promote(f.context, f.promotion(after.id, { promotedAt: '2026-10-22T04:00:00Z' }))))
      .toEqual({ typeNames: ['Dated card'], unnamed: false });
    await database.forGym(f.gymId, tx => tx.update(credentialTypes).set({ archivedAt: new Date('2026-10-22Z') }).where(eq(credentialTypes.id, card.id)));
  });

  it('refuses a whole bulk promotion when one member lacks a required type, and overrides each with a reason', async () => {
    const card = await f.type({ name: 'Bulk card', requiredForPromotion: true });
    const [held, lacking] = await Promise.all([f.member('Bulk held'), f.member('Bulk lacking')]);
    await f.record(card.id, held.id, null);
    const body = { programId: f.program.id, rankId: f.rank.id, rankSystemId: f.system.id, subRank: 0, promotedAt: '2026-10-22T11:00:00Z' };
    expect(await refusal(f.service.bulkPromote(f.context, { ...body, memberIds: [held.id, lacking.id] }))).toEqual({ typeNames: ['Bulk card'], unnamed: false });
    expect([...await promotions(f, held.id), ...await promotions(f, lacking.id)]).toEqual([]);
    const before = (await overrides(f)).length;
    await f.service.bulkPromote(f.context, { ...body, memberIds: [held.id, lacking.id], overrideReason: 'Grading day' });
    expect((await promotions(f, held.id)).length + (await promotions(f, lacking.id)).length).toBe(2);
    // Only the member who lacked it is an override.
    expect((await overrides(f)).slice(before).map(event => event.targetId)).toEqual([lacking.id]);
    expect([...await promotions(f, held.id), ...await promotions(f, lacking.id)].map(row => row.credentialOverrideReason)).toEqual([null, 'Grading day']);
    await database.forGym(f.gymId, tx => tx.update(credentialTypes).set({ archivedAt: new Date('2026-10-22Z') }).where(eq(credentialTypes.id, card.id)));
  });

  it('enforces a restricted type for every role but names it only to those who may read it', async () => {
    await f.type({ name: 'Background check', restricted: true, requiredForPromotion: true });
    const open = await f.type({ name: 'Open card', requiredForPromotion: true });
    const member = await f.member('Restricted');
    expect(await refusal(f.service.promote(f.as('owner'), f.promotion(member.id)))).toEqual({ typeNames: ['Background check', 'Open card'], unnamed: false });
    expect(await refusal(f.service.promote(f.as('coach'), f.promotion(member.id)))).toEqual({ typeNames: ['Open card'], unnamed: true });
    await f.record(open.id, member.id, null);
    expect(await refusal(f.service.promote(f.as('coach'), f.promotion(member.id)))).toEqual({ typeNames: [], unnamed: true });
    // The criterion counts the restricted type too, without naming it.
    const row = (await readiness(f, false)).find(item => item.memberId === member.id)!;
    expect(row.criteria.find(item => item.providerId === credentialCriterionId)).toMatchObject({ current: 1, target: 2, met: false });
    await database.forGym(f.gymId, tx => tx.update(credentialTypes).set({ archivedAt: new Date('2026-10-22Z') })
      .where(eq(credentialTypes.requiredForPromotion, true)));
  });

  it('answers the refusal through the promote route with its details', async () => {
    await f.type({ name: 'Route card', requiredForPromotion: true });
    const member = await f.member('Route');
    const app = new OpenAPIHono<RequestEnvironment>();
    app.use('*', async (c, next) => {
      c.set('context', { gym: { gymId: f.gymId, timezone, enabledModules: new Set() }, clock, requestId: 'ranks-credentials',
        principal: { kind: 'staff', gymId: f.gymId, userId: f.users.coach, roles: ['coach'] } });
      await next();
    });
    app.onError((error, c) => c.json(errorResponse(error, 'ranks-credentials'), error instanceof AppError ? error.status : 500));
    createServerRegistry({ routes: createRanksRoutes(() => f.service) }).mount(app, authorize, new Set());
    const post = (body: unknown) => app.request('/api/promotions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const refused = await post(f.promotion(member.id));
    expect(refused.status).toBe(409);
    expect(credentialRequirementRefusalOf(((await refused.json()) as { error: { details: unknown } }).error.details)).toEqual({ typeNames: ['Route card'], unnamed: false });
    expect((await post({ ...f.promotion(member.id), overrideReason: '   ' })).status).toBe(400);
    expect((await post({ ...f.promotion(member.id), overrideReason: 'Approved by the head coach' })).status).toBe(200);
  });
});
