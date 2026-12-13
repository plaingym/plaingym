// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { asc, eq } from 'drizzle-orm';
import { auditEvents, memberRanks, ranks, uuidv7 } from '@plaingym/db';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, errorResponse, canStaff, staffRoles, type ContentPack, type StaffRole } from '@plaingym/shared';
import { ranksContracts, type CreatePromotionRequest } from '@plaingym/shared/contracts';
import { createServerRegistry } from '../../core/registry.js';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { TestClock } from '../../core/clock.js';
import { FakeAttendanceQueries } from '../../core/interfaces/attendance.js';
import { createAttendanceQueries } from '../attendance/attendance.js';
import { FakePromotionCriterionProvider } from '../../core/interfaces/extensions.js';
import { authorize } from '../staff/auth.permissions.js';
import { createPromotionCriteria } from './criteria.js';
import { createRanksService } from './ranks.service.js';
import { createRanksRoutes } from './ranks.routes.js';
import { createContentPackService } from './packs.js';

const database = useTestDatabase(), factory = createFactories(database);
const clock = new TestClock('2026-10-22T12:00:00Z');
let userId: string;
beforeAll(async () => {
  const gym = uuidv7(); await factory('gyms', gym); userId = (await factory('authUser', gym)).id;
});
const mutation = (gymId: string) => ({ gymId, actor: { kind: 'user' as const, userId } });
async function fixture() {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const criteria = createPromotionCriteria(new FakeAttendanceQueries());
  const service = createRanksService({ scope: database.forGym, clock, criteria });
  const context = mutation(gymId);
  const system = await service.createRankSystem(context, { name: 'Progression' });
  const program = await service.createProgram(context, { name: 'Adults', rankSystemId: system.id, active: true });
  const rank = await service.createRank(context, { rankSystemId: system.id, name: 'Foundation', position: 0,
    color: '#ffffff', subRanks: [{ id: 'tip', name: 'Tip' }], criteria: [] });
  const member = await factory('members', gymId, { status: 'active', dateOfBirth: '2000-01-01', createdAt: new Date('2026-09-01Z') });
  const promotion: CreatePromotionRequest = { memberId: member.id, programId: program.id, rankId: rank.id,
    rankSystemId: system.id, subRank: 0, promotedAt: '2026-10-01T12:00:00Z' };
  return { gymId, service, criteria, context, system, program, rank, member, promotion };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function server(f: Fixture, role: StaffRole = 'owner', principal?: Principal, enabledModules = new Set<string>()) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => {
    c.set('context', { gym: { gymId: f.gymId, timezone: 'UTC', enabledModules },
      principal: principal ?? { kind: 'staff', gymId: f.gymId, userId, roles: [role] }, clock, requestId: 'ranks-test' });
    await next();
  });
  app.onError((error, c) => c.json(errorResponse(error, 'ranks-test'), error instanceof AppError ? error.status : 500));
  createServerRegistry({ routes: createRanksRoutes(() => f.service) }).mount(app, authorize, enabledModules);
  return app;
}
type Operation = Exclude<keyof typeof ranksContracts, 'catalog' | 'listPacks' | 'applyPack'>;
const operations: Operation[] = ['listPrograms', 'createProgram', 'updateProgram', 'listRankSystems', 'createRankSystem',
  'updateRankSystem', 'listRanks', 'createRank', 'updateRank', 'listPromotions', 'promote', 'updatePromotion', 'bulkPromote', 'eligibility'];
function request(app: ReturnType<typeof server>, operation: Operation, f: Fixture, promotionId?: string) {
  const contract = ranksContracts[operation];
  const bodies: Partial<Record<Operation, unknown>> = {
    createProgram: { name: 'New program', rankSystemId: f.system.id, active: true },
    updateProgram: { revision: f.program.revision, name: 'Edited program' },
    createRankSystem: { name: 'New system' }, updateRankSystem: { revision: f.system.revision, name: 'Edited system' },
    createRank: { rankSystemId: f.system.id, name: 'Advanced', position: 1, color: '#123456', subRanks: [], criteria: [] },
    updateRank: { revision: f.rank.revision, color: '#654321' }, promote: f.promotion,
    updatePromotion: { revision: 1, certificateNumber: 'REG-2026-01' },
    bulkPromote: { ...f.promotion, memberId: undefined, memberIds: [f.member.id] },
  };
  const suffix: Partial<Record<Operation, string>> = {
    listPrograms: '?rankSystemId=' + f.system.id, listRanks: '?rankSystemId=' + f.system.id,
    listPromotions: '?memberId=' + f.member.id + '&programId=' + f.program.id,
    eligibility: '?programId=' + f.program.id + '&rankId=' + f.rank.id + '&readyOnly=true',
  };
  const id = operation === 'updateProgram' ? f.program.id : operation === 'updateRankSystem' ? f.system.id
    : operation === 'updatePromotion' ? (promotionId ?? f.rank.id) : f.rank.id;
  return app.request(contract.path.replace('{id}', id) + (suffix[operation] ?? ''), { method: contract.method.toUpperCase(),
    ...(bodies[operation] ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(bodies[operation]) } : {}) });
}

describe('rank routes with real permissions and Postgres RLS', () => {
  it.each(['subRanks', 'criteria'] as const)('reads extended stored %s in lists, eligibility and member progress, keeping writes strict', async (field) => {
    const f = await fixture(), entry = field === 'subRanks' ? { id: 'tip', name: 'Tip' } : { providerId: 'minimum-age', config: { target: 16 } };
    const stored = [{ ...entry, future: true }];
    await database.forGym(f.gymId, tx => tx.update(ranks).set({ [field]: stored }).where(eq(ranks.id, f.rank.id)));
    expect((await f.service.listRanks(f.gymId, { rankSystemId: f.system.id })).data[0]?.[field]).toEqual([entry]);
    expect((await f.service.eligibility(f.gymId, { programId: f.program.id, rankId: f.rank.id })).data).toHaveLength(1);
    const progress = await f.service.memberProgress(f.gymId, { memberId: f.member.id, dateOfBirth: f.member.dateOfBirth,
      createdAt: f.member.createdAt, history: [], attendedProgramIds: [f.program.id], attendanceScope: { kind: 'gym', gymId: f.gymId } });
    expect(progress.ranks[0]?.subRanks).toEqual(field === 'subRanks' ? [entry] : f.rank.subRanks);
    expect(progress.criteria).toHaveLength(field === 'criteria' ? 1 : 0);
    await expect(f.service.dashboardEligibility(f.gymId)).resolves.toBeDefined();
    await expect(f.service.updateRank(f.context, f.rank.id, { revision: 1, [field]: stored })).rejects.toThrow();
    await expect(f.service.createRank(f.context, { rankSystemId: f.system.id, name: 'New', position: 1, subRanks: [], criteria: [], [field]: stored })).rejects.toThrow();
    expect((await f.service.updateRank(f.context, f.rank.id, { revision: 1, name: 'Renamed' }))[field]).toEqual([entry]);
    const [saved] = await database.forGym(f.gymId, tx => tx.select().from(ranks).where(eq(ranks.id, f.rank.id)));
    expect(saved?.[field]).toEqual(stored);
    const audits = await database.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, f.rank.id)));
    const audit = audits.find(row => row.action === 'rank.updated');
    expect(audit).toMatchObject({ before: { [field]: stored }, after: { [field]: stored, name: 'Renamed', revision: 2 } });
    await expect(f.service.promote(f.context, f.promotion)).resolves.toMatchObject({ rankId: f.rank.id });
  });
  it('keeps provider configuration validation strict on writes and evaluation', async () => {
    const f = await fixture(), criteria = [{ providerId: 'minimum-age', config: { target: 16, future: true } }];
    await expect(f.service.createRank(f.context, { rankSystemId: f.system.id, name: 'New', position: 1, subRanks: [], criteria })).rejects.toMatchObject({ code: 'conflict' });
    await expect(f.service.updateRank(f.context, f.rank.id, { revision: 1, criteria })).rejects.toMatchObject({ code: 'conflict' });
    await database.forGym(f.gymId, tx => tx.update(ranks).set({ criteria }).where(eq(ranks.id, f.rank.id)));
    await expect(f.service.eligibility(f.gymId, { programId: f.program.id, rankId: f.rank.id })).rejects.toMatchObject({ code: 'conflict' });
  });
  it('evaluates only the requested eligibility page while ready-only pagination still filters first', async () => {
    const f = await fixture();
    for (let i = 0; i < 4; i++) await factory('members', f.gymId, { status: 'active' });
    let calls = 0;
    const provider = new FakePromotionCriterionProvider('page-check', 'ranks/ranks:classes');
    const evaluate = provider.evaluate.bind(provider);
    provider.evaluate = async (...args) => { calls++; return evaluate(...args); };
    f.criteria.register(provider);
    await f.service.updateRank(f.context, f.rank.id, { revision: f.rank.revision, criteria: [{ providerId: provider.id, config: { target: 1 } }] });
    const input = { programId: f.program.id, rankId: f.rank.id, limit: 2, offset: 2 };
    const result = await f.service.eligibility(f.gymId, input);
    expect(result.pagination).toEqual({ limit: 2, offset: 2, total: 5 });
    expect(result.data).toHaveLength(2); expect(calls).toBe(2);
    calls = 0;
    const ready = await f.service.eligibility(f.gymId, { ...input, readyOnly: 'true' });
    expect(ready).toMatchObject({ data: [], pagination: { total: 0 } });
    expect(calls).toBe(5);
  });
  for (const operation of operations) {
    for (const role of staffRoles) it(`${operation}: ${role} follows the declared permission`, async () => {
      const f = await fixture(), contract = ranksContracts[operation];
      const promotionId = operation === 'updatePromotion' ? (await f.service.promote(f.context, f.promotion)).id : undefined;
      const response = await request(server(f, role), operation, f, promotionId);
      expect(response.status).toBe(canStaff([role], contract.permission.capability) ? 200 : 403);
    });
    it(`${operation}: never accesses another gym's references or list`, async () => {
      const a = await fixture(), b = await fixture();
      const promotionId = operation === 'updatePromotion' ? (await b.service.promote(b.context, b.promotion)).id : undefined;
      const response = await request(server(a), operation, b, promotionId);
      // Lists without resource references return only this gym's own records.
      if (operation === 'listRankSystems') {
        expect(response.status).toBe(200);
        expect((await response.json() as { data: { gymId: string }[] }).data.every((row) => row.gymId === a.gymId)).toBe(true);
      } else if (operation === 'createRankSystem') {
        expect(response.status).toBe(200);
        expect((await response.json() as { data: { gymId: string } }).data.gymId).toBe(a.gymId);
      } else expect(response.status).toBe(404);
    });
    it(`${operation}: rejects an anonymous or member principal`, async () => {
      const f = await fixture();
      const promotionId = operation === 'updatePromotion' ? (await f.service.promote(f.context, f.promotion)).id : undefined;
      expect((await request(server(f, 'owner', { kind: 'anonymous' }), operation, f, promotionId)).status).toBe(401);
      const household = await factory('households', f.gymId);
      const principal: Principal = { kind: 'member', userId, scope: { gymId: f.gymId, householdId: household.id, role: 'payer' } };
      expect((await request(server(f, 'owner', principal), operation, f, promotionId)).status).toBe(403);
    });
  }
  it('generates OpenAPI for JSON-configured criteria without recursion', async () => {
    const app = server(await fixture());
    expect(app.getOpenAPIDocument({ openapi: '3.1.0', info: { title: 'Ranks', version: '1' } }).paths).toHaveProperty('/api/ranks');
  });
});

describe('rank editing and promotion services', () => {
  it('uses revisions, writes audits with the injected clock and preserves edits on pack reapply', async () => {
    const f = await fixture();
    const packs = createContentPackService({ scope: database.forGym, clock });
    const pack: ContentPack = { id: 'custom', name: 'Custom', version: 1, classTags: [],
      programs: [{ id: 'track', name: 'Pack track', rankSystemId: 'system' }],
      rankSystems: [{ id: 'system', name: 'Pack system', ranks: [{ id: 'base', name: 'Base', color: '#ffffff', subRanks: [] }] }] };
    const installed = await packs.apply(f.context, pack);
    const original = (await f.service.listRanks(f.gymId, { rankSystemId: installed.rankSystems[0]!.id })).data[0]!;
    const edited = await f.service.updateRank(f.context, original.id, { revision: original.revision, name: 'Our name',
      color: '#123abc', position: 5, subRanks: [{ id: 'degree', name: 'Degree' }], criteria: [{ providerId: 'minimum-age', config: { target: 16 } }] });
    await packs.apply(f.context, pack);
    expect((await f.service.listRanks(f.gymId, { rankSystemId: original.rankSystemId })).data).toEqual([edited]);
    await expect(f.service.updateRank(f.context, original.id, { revision: 1, name: 'Stale' })).rejects.toMatchObject({ code: 'conflict' });
    const audits = await database.forGym(f.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.targetId, original.id)));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorUserId: userId, occurredAt: clock.now(), before: { name: 'Base' }, after: { name: 'Our name', color: '#123abc', revision: 2 } });
  });
  it('includes external module providers in eligibility without evaluating inside a transaction', async () => {
    const f = await fixture();
    const fake = new FakePromotionCriterionProvider('skills', 'skills:complete');
    fake.setProgress({ gymId: f.gymId, memberId: f.member.id, programId: f.program.id, rankId: f.rank.id,
      promotedAt: f.member.createdAt.toISOString() }, 3);
    f.criteria.register({ id: fake.id, labelKey: fake.labelKey, configSchema: fake.configSchema, moduleId: 'skills',
      evaluate: async (context, config) => { assertNoTransaction('criterion'); return fake.evaluate(context, fake.configSchema.parse(config)); } });
    await f.service.updateRank(f.context, f.rank.id, { revision: 1, criteria: [{ providerId: 'skills', config: { target: 3 } }] });
    const response = await request(server(f, 'coach', undefined, new Set(['skills'])), 'eligibility', f);
    expect(response.status).toBe(200);
    expect((await response.json() as { data: unknown[] }).data).toMatchObject([{ eligible: true, criteria: [{ providerId: 'skills', current: 3 }] }]);
    await expect(f.service.eligibility(f.gymId, { programId: f.program.id, rankId: f.rank.id })).rejects.toMatchObject({ code: 'conflict' });
  });
  it('resets class and time counters at promotion and records the shared system and staff profile', async () => {
    const f = await fixture();
    await factory('staffProfiles', f.gymId, { userId });
    const attendance = new FakeAttendanceQueries(['2026-09-20Z', '2026-10-02Z'].map((date) => ({ gymId: f.gymId,
      entry: { id: uuidv7(), memberId: f.member.id, programId: f.program.id, sessionId: null, source: 'import', occurredAt: new Date(date).toISOString() },
      sessionProgramIds: [], sessionTagIds: [] })));
    const service = createRanksService({ scope: database.forGym, clock, criteria: createPromotionCriteria(attendance) });
    await service.updateRank(f.context, f.rank.id, { revision: 1, criteria: [
      { providerId: 'classes-since-promotion', config: { target: 2 } }, { providerId: 'time-at-rank', config: { target: 30 } }] });
    const query = { programId: f.program.id, rankId: f.rank.id };
    expect((await service.eligibility(f.gymId, query)).data[0]).toMatchObject({ eligible: true, subRank: 0, criteria: [{ current: 2 }, { current: 51 }] });
    const promoted = await service.promote(f.context, f.promotion);
    expect(promoted.rankSystemId).toBe(f.system.id); expect(promoted.promotedBy).not.toBeNull();
    expect((await service.eligibility(f.gymId, query)).data[0]).toMatchObject({ eligible: false, subRank: 1, criteria: [{ current: 1 }, { current: 21 }] });
    expect((await service.eligibility(f.gymId, { ...query, readyOnly: 'true' })).data).toEqual([]);
    expect((await service.listPromotions(f.gymId, { memberId: f.member.id })).data).toEqual([promoted]);
    await service.promote(f.context, { ...f.promotion, subRank: 1, promotedAt: clock.now().toISOString() });
    expect((await service.eligibility(f.gymId, query)).data).toEqual([]);
    await expect(service.updateRank(f.context, f.rank.id, { revision: 2, subRanks: [] })).rejects.toMatchObject({ code: 'conflict' });
  });
  it('serializes concurrent duplicate promotions and rejects future, mismatched and anonymized promotions', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([f.service.promote(f.context, f.promotion), f.service.promote(f.context, f.promotion)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await database.forGym(f.gymId, (tx) => tx.select().from(memberRanks))).toHaveLength(1);
    await expect(f.service.promote(f.context, { ...f.promotion, subRank: 2 })).rejects.toMatchObject({ code: 'conflict' });
    await expect(f.service.promote(f.context, { ...f.promotion, promotedAt: '2027-01-01T00:00:00Z' })).rejects.toMatchObject({ code: 'conflict' });
    const other = await f.service.createRankSystem(f.context, { name: 'Other' });
    await expect(f.service.promote(f.context, { ...f.promotion, rankSystemId: other.id })).rejects.toMatchObject({ code: 'conflict' });
    await expect(f.service.updateProgram(f.context, f.program.id, { revision: 1, rankSystemId: other.id })).rejects.toMatchObject({ code: 'conflict' });
    const anonymized = await factory('members', f.gymId, { anonymizedAt: clock.now() });
    await expect(f.service.promote(f.context, { ...f.promotion, memberId: anonymized.id })).rejects.toMatchObject({ code: 'conflict' });
  });
  it('uses progression order to break identical promotion timestamps without allowing duplicates', async () => {
    const f = await fixture();
    await f.service.promote(f.context, f.promotion);
    await f.service.promote(f.context, { ...f.promotion, subRank: 1 });
    expect((await f.service.listPromotions(f.gymId, { memberId: f.member.id })).data.map((row) => row.subRank)).toEqual([1, 0]);
    await expect(f.service.promote(f.context, { ...f.promotion, subRank: 1 })).rejects.toMatchObject({ code: 'conflict' });
    expect((await f.service.eligibility(f.gymId, { programId: f.program.id, rankId: f.rank.id })).data).toEqual([]);
  });
  it('bulk promotes with an audit per member and preflights cross-gym members before writing', async () => {
    const f = await fixture(), foreign = await fixture();
    const second = await factory('members', f.gymId);
    const { memberId, ...body } = f.promotion; void memberId;
    await expect(f.service.bulkPromote(f.context, { ...body, memberIds: [f.member.id, foreign.member.id] })).rejects.toMatchObject({ code: 'not_found' });
    expect(await database.forGym(f.gymId, (tx) => tx.select().from(memberRanks))).toHaveLength(0);
    const promoted = await f.service.bulkPromote(f.context, { ...body, notes: 'Knee injury, call 555-0100', memberIds: [f.member.id, second.id] });
    expect(promoted.map((row) => row.memberId)).toEqual([f.member.id, second.id]);
    const audits = await database.forGym(f.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'promotion.created')));
    expect(audits).toHaveLength(2);
    // Append-only audit rows must not keep notes that anonymization later clears.
    for (const audit of audits) { expect(JSON.stringify(audit.after)).not.toContain('555-0100'); expect(audit.after).toMatchObject({ hasNotes: true }); }
  });
  it('ready-only eligibility uses one batch attendance read and keeps the same answer', async () => {
    const f = await fixture(), extra = await Promise.all(Array.from({ length: 5 }, () =>
      factory('members', f.gymId, { status: 'active', createdAt: new Date('2026-09-01Z') })));
    const visit = (memberId: string, occurredAt: string) =>
      factory('attendances', f.gymId, { memberId, programId: f.program.id, occurredAt: new Date(occurredAt) });
    for (const occurredAt of ['2026-09-10T00:00:00Z', '2026-10-01T00:00:00Z']) await visit(f.member.id, occurredAt);
    for (const occurredAt of ['2026-09-10T00:00:00Z', '2026-09-20T00:00:00Z', '2026-10-01T00:00:00Z']) await visit(extra[0]!.id, occurredAt);
    await visit(extra[1]!.id, '2026-10-01T00:00:00Z');
    // extra[2] has no visits. extra[3] and extra[4] visit before their promotion, which resets the count.
    for (const occurredAt of ['2026-09-10T00:00:00Z', '2026-09-20T00:00:00Z']) {
      await visit(extra[3]!.id, occurredAt); await visit(extra[4]!.id, occurredAt);
    }
    await visit(extra[3]!.id, '2026-10-16T00:00:00Z');
    for (const occurredAt of ['2026-10-16T00:00:00Z', '2026-10-20T00:00:00Z']) await visit(extra[4]!.id, occurredAt);
    for (const member of [extra[3]!, extra[4]!]) await factory('memberRanks', f.gymId, { memberId: member.id,
      programId: f.program.id, rankSystemId: f.system.id, rankId: f.rank.id, subRank: 0, promotedAt: new Date('2026-10-15Z') });
    const attendance = createAttendanceQueries({ scope: database.forGym, clock });
    const service = createRanksService({ scope: database.forGym, clock, criteria: createPromotionCriteria(attendance) });
    await service.updateRank(f.context, f.rank.id, { revision: f.rank.revision,
      criteria: [{ providerId: 'classes-since-promotion', config: { target: 2 } }] });
    const query = { programId: f.program.id, rankId: f.rank.id, limit: 100, offset: 0 };
    const all = await service.eligibility(f.gymId, query), expected = all.data.filter(row => row.eligible);
    expect(expected.map(row => row.memberId)).toEqual([f.member.id, extra[0]!.id, extra[4]!.id].sort((a, b) => a.localeCompare(b)));
    const original = database.app.sql.options.debug, statements: string[] = [];
    database.app.sql.options.debug = (_id, statement) => { statements.push(statement); };
    let ready;
    try { ready = await service.eligibility(f.gymId, { ...query, readyOnly: 'true' }); }
    finally { database.app.sql.options.debug = original; }
    expect(ready.data).toEqual(expected);
    expect(ready.pagination).toEqual({ limit: 100, offset: 0, total: expected.length });
    const attendanceReads = statements.filter(statement => statement.includes('attendances'));
    expect(attendanceReads).toHaveLength(1);
    expect(attendanceReads[0]).toContain('jsonb_to_recordset');
    const page = await service.eligibility(f.gymId, { ...query, limit: 2, offset: 1, readyOnly: 'true' });
    expect(page).toEqual({ data: expected.slice(1, 3), pagination: { limit: 2, offset: 1, total: expected.length } });
  });
  it('lists eligibility by last name, first name, then member ID, across pages', async () => {
    const f = await fixture();
    const add = (firstName: string, lastName: string) => factory('members', f.gymId, { status: 'active', firstName, lastName });
    // Created out of name order, so ID order would differ. The fixture's own member is "Test Member".
    const zimmer = await add('Ana', 'Zimmer'), cleo = await add('Cleo', 'Abbott'), bo = await add('Bo', 'Abbott');
    const namesake = await add('Test', 'Member');
    const expected = [bo.id, cleo.id, ...[f.member.id, namesake.id].sort(), zimmer.id];
    for (const readyOnly of ['false', 'true']) {
      const query = { programId: f.program.id, rankId: f.rank.id, readyOnly };
      expect((await f.service.eligibility(f.gymId, query)).data.map(row => row.memberId)).toEqual(expected);
      const pages = await Promise.all([0, 2, 4].map(offset => f.service.eligibility(f.gymId, { ...query, limit: 2, offset })));
      expect(pages.flatMap(page => page.data.map(row => row.memberId))).toEqual(expected);
    }
  });
  it('paginates consistently, filters inactive programs, and rejects stale configuration saves', async () => {
    const f = await fixture();
    await f.service.updateProgram(f.context, f.program.id, { revision: 1, active: false });
    expect((await f.service.listPrograms(f.gymId, { active: 'true' })).data).toEqual([]);
    expect((await f.service.eligibility(f.gymId, { programId: f.program.id, rankId: f.rank.id })).data).toEqual([]);
    await expect(f.service.updateProgram(f.context, f.program.id, { revision: 1, name: 'Stale' })).rejects.toMatchObject({ code: 'conflict' });
    await f.service.updateRankSystem(f.context, f.system.id, { revision: 1, name: 'New name' });
    await expect(f.service.updateRankSystem(f.context, f.system.id, { revision: 1, name: 'Stale' })).rejects.toMatchObject({ code: 'conflict' });
    await f.service.createRank(f.context, { rankSystemId: f.system.id, name: 'Second', position: 1, subRanks: [], criteria: [] });
    expect(await f.service.listRanks(f.gymId, { rankSystemId: f.system.id, limit: 1, offset: 1 }))
      .toMatchObject({ data: [{ name: 'Second' }], pagination: { total: 2, limit: 1, offset: 1 } });
    const before = await database.forGym(f.gymId, (tx) => tx.select().from(ranks));
    await expect(f.service.createRank(f.context, { rankSystemId: f.system.id, name: 'Collision', position: 0, subRanks: [], criteria: [] })).rejects.toMatchObject({ code: 'conflict' });
    expect(await database.forGym(f.gymId, (tx) => tx.select().from(ranks))).toEqual(before);
  });
  it('stores, updates and clears optional certificate numbers without leaking them into audit rows', async () => {
    const f = await fixture();
    const created = await f.service.promote(f.context, { ...f.promotion, certificateNumber: '  USJ-2026-8841  ', notes: 'Panel approved' });
    expect(created.certificateNumber).toBe('USJ-2026-8841');
    expect(created.revision).toBe(1);
    expect((await f.service.listPromotions(f.gymId, { memberId: f.member.id })).data).toEqual([created]);

    const updated = await f.service.updatePromotion(f.context, created.id, { revision: created.revision, certificateNumber: '  USJ-2026-9900  ', notes: 'Updated note' });
    expect(updated).toMatchObject({ id: created.id, certificateNumber: 'USJ-2026-9900', notes: 'Updated note', revision: 2 });

    const cleared = await f.service.updatePromotion(f.context, created.id, { revision: updated.revision, certificateNumber: '   ' });
    expect(cleared).toMatchObject({ id: created.id, certificateNumber: null, notes: 'Updated note', revision: 3 });
    expect((await f.service.listPromotions(f.gymId, { memberId: f.member.id })).data[0]).toEqual(cleared);

    const audits = await database.forGym(f.gymId, (tx) => tx.select().from(auditEvents)
      .where(eq(auditEvents.targetId, created.id)).orderBy(asc(auditEvents.id)));
    expect(audits.map((row) => row.action)).toEqual(['promotion.created', 'promotion.updated', 'promotion.updated']);
    for (const audit of audits) {
      const text = JSON.stringify([audit.before, audit.after]);
      expect(text).not.toContain('USJ-2026-8841');
      expect(text).not.toContain('USJ-2026-9900');
      expect(text).not.toContain('Panel approved');
      expect(text).not.toContain('Updated note');
    }
    expect(audits[0]?.after).toMatchObject({ hasNotes: true, hasCertificateNumber: true, revision: 1 });
    expect(audits[2]?.before).toMatchObject({ hasCertificateNumber: true, revision: 2 });
    expect(audits[2]?.after).toMatchObject({ hasCertificateNumber: false, revision: 3 });

    const anonymized = await factory('members', f.gymId, { anonymizedAt: clock.now() });
    const anonymizedPromotion = await factory('memberRanks', f.gymId, { memberId: anonymized.id, programId: f.program.id,
      rankId: f.rank.id, rankSystemId: f.system.id, subRank: 0, promotedAt: new Date('2026-10-01Z') });
    await expect(f.service.updatePromotion(f.context, anonymizedPromotion.id, { revision: anonymizedPromotion.revision, certificateNumber: 'REG-1' }))
      .rejects.toMatchObject({ code: 'conflict' });
  });
  it('checks promotion revision so two edits from the same revision yield one save and one 409', async () => {
    const f = await fixture();
    const app = server(f);
    const created = await f.service.promote(f.context, { ...f.promotion, certificateNumber: 'REG-1', notes: 'Initial' });
    expect(created.revision).toBe(1);

    const patch = (body: unknown) => app.request(`/api/promotions/${created.id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const [first, second] = await Promise.all([
      patch({ revision: created.revision, certificateNumber: 'REG-A' }),
      patch({ revision: created.revision, notes: 'Second staff note' }),
    ]);
    const responses = [first, second];
    const saved = responses.find((response) => response.status === 200);
    const conflicted = responses.find((response) => response.status === 409);
    expect(saved).toBeDefined();
    expect(conflicted).toBeDefined();
    expect(await conflicted!.json()).toMatchObject({ error: { code: 'conflict', details: { reason: ['revision_conflict'] } } });
    const savedBody = await saved!.json() as { data: { revision: number; certificateNumber: string | null; notes: string | null } };
    expect(savedBody.data.revision).toBe(2);

    // A later stale edit from revision 1 still gets 409 without writing another audit or overwriting the saved fields.
    const stale = await patch({ revision: 1, certificateNumber: 'STALE' });
    expect(stale.status).toBe(409);
    const [stored] = (await f.service.listPromotions(f.gymId, { memberId: f.member.id })).data;
    expect(stored).toMatchObject({ id: created.id, revision: 2, certificateNumber: savedBody.data.certificateNumber, notes: savedBody.data.notes });
    const audits = await database.forGym(f.gymId, (tx) => tx.select().from(auditEvents)
      .where(eq(auditEvents.targetId, created.id)).orderBy(asc(auditEvents.id)));
    expect(audits.map((row) => row.action)).toEqual(['promotion.created', 'promotion.updated']);

    // Reloading to revision 2 allows the next edit to save cleanly.
    const next = await patch({ revision: stored!.revision, certificateNumber: 'REG-FINAL' });
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({ data: { id: created.id, revision: 3, certificateNumber: 'REG-FINAL' } });
  });
});
