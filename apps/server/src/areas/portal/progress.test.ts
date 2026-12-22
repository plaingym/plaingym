// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { portalContracts } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import type { Principal } from '../../core/context.js';
import { portalFixture, portalServices, type PortalFixture } from './schedule.testing.js';

const db = useTestDatabase(), factory = createFactories(db);
const clock = new TestClock('2026-10-29T16:00:00Z');
const services = portalServices(db, clock);

/** A three-step rank system: the child holds the first rank's last sub-rank, the parent the top rank. */
async function ranked(f: PortalFixture) {
  const system = await factory('rankSystems', f.gymId);
  const program = await factory('programs', f.gymId, { name: 'Grappling', rankSystemId: system.id });
  const retired = await factory('programs', f.gymId, { name: 'Retired', rankSystemId: system.id, active: false });
  const first = await factory('ranks', f.gymId, { rankSystemId: system.id, name: 'First', position: 0, color: '#ffffff', subRanks: [{ id: 'one', name: 'One' }] });
  const second = await factory('ranks', f.gymId, { rankSystemId: system.id, name: 'Second', position: 1, color: '#0000ff',
    criteria: [{ providerId: 'classes-since-promotion', config: { target: 2 } }, { providerId: 'minimum-age', config: { target: 16 } }] });
  const third = await factory('ranks', f.gymId, { rankSystemId: system.id, name: 'Third', position: 2 });
  const coach = await factory('staffProfiles', f.gymId, { userId: f.staff.id });
  const promote = (memberId: string, rankId: string, subRank: number, promotedAt: string, programId = program.id, notes: string | null = null,
    certificateNumber: string | null = null) =>
    factory('memberRanks', f.gymId, { memberId, programId, rankId, rankSystemId: system.id, subRank, promotedAt: new Date(promotedAt), notes, promotedBy: coach.id,
      certificateNumber });
  // Each gym's numbers carry its own id, so a leak from another gym or household is recognisable.
  const tag = f.gymId.slice(-8), numbers = { child: `CERT-${tag}-CHILD`, parent: `CERT-${tag}-PARENT` };
  await promote(f.child.id, first.id, 0, '2026-09-01T00:00:00Z');
  await promote(f.child.id, first.id, 1, '2026-10-01T00:00:00Z', program.id, 'Private coach note', numbers.child);
  await promote(f.child.id, first.id, 0, '2026-08-01T00:00:00Z', retired.id);
  await promote(f.parent.id, third.id, 0, '2026-06-01T00:00:00Z', program.id, null, numbers.parent);
  const attend = (memberId: string, occurredAt: string) => factory('attendances', f.gymId, { memberId, programId: program.id, occurredAt: new Date(occurredAt) });
  await attend(f.child.id, '2026-09-15T18:00:00Z'); await attend(f.child.id, '2026-10-15T18:00:00Z'); await attend(f.parent.id, '2026-10-16T18:00:00Z');
  return { system, program, retired, first, second, third, coach, numbers };
}
async function progress(f: PortalFixture, principal: Principal, memberId: string) {
  const response = await services.app(f.gymId, principal).request(`/api/portal/members/${memberId}/progress`);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const body: unknown = await response.json();
  return { raw: JSON.stringify(body), data: portalContracts.progress.response.parse(body).data };
}
const attendancePath = (memberId: string, query = '') => `/api/portal/members/${memberId}/attendance${query}`;
/** The twelve months up to the clock's Thursday, with these days' visits, none of them in the last two weeks. */
const activityOf = (...days: { date: string; count: number }[]) => ({ from: '2025-10-30', to: '2026-10-29', days,
  total: days.reduce((sum, day) => sum + day.count, 0), thisWeek: 0, streakWeeks: 0 });

describe('portal progress', () => {
  it("a parent sees the child's next step, criterion bars and referenced ranks only", async () => {
    const f = await portalFixture(factory), r = await ranked(f);
    const { raw, data } = await progress(f, f.principal('payer'), f.child.id);
    expect(data.history.map(row => [row.programId, row.rankId, row.subRank])).toEqual([
      [r.program.id, r.first.id, 1], [r.program.id, r.first.id, 0], [r.retired.id, r.first.id, 0]]);
    expect(data.programs).toEqual([{ id: r.program.id, name: 'Grappling', current: { rankId: r.first.id, subRank: 1 }, next: { rankId: r.second.id, subRank: 0 } },
      { id: r.retired.id, name: 'Retired', current: { rankId: r.first.id, subRank: 0 }, next: null }]);
    expect(data.ranks).toEqual([{ id: r.first.id, name: 'First', color: '#ffffff', subRanks: [{ id: 'one', name: 'One' }] },
      { id: r.second.id, name: 'Second', color: '#0000ff', subRanks: [] }]);
    expect(data.criteria).toEqual([
      { programId: r.program.id, rankId: r.second.id, criterionId: 'classes-since-promotion', labelKey: 'ranks/ranks:classes', current: 1, required: 2, eligible: false },
      { programId: r.program.id, rankId: r.second.id, criterionId: 'minimum-age', labelKey: 'ranks/ranks:age', current: 10, required: 16, eligible: false }]);
    for (const hidden of ['Private coach note', 'notes', 'promotedBy', r.coach.id, 'config', f.parent.id]) expect(raw).not.toContain(hidden);
    // The staff eligibility screen reaches the same target and the same measurements.
    const staff = (await services.ranks.eligibility(f.gymId, { programId: r.program.id, rankId: r.second.id, limit: 100 })).data.find(row => row.memberId === f.child.id)!;
    expect(staff.subRank).toBe(0);
    expect(staff.criteria.map(item => [item.providerId, item.current, item.target, item.met]))
      .toEqual(data.criteria.map(item => [item.criterionId, item.current, item.required, item.eligible]));
  });
  it("shows a promotion's certificate number to its member's household, never its notes, and no other household's or gym's number", async () => {
    const f = await portalFixture(factory), foreign = await portalFixture(factory), r = await ranked(f), other = await ranked(foreign);
    const child = await progress(f, f.principal('payer'), f.child.id);
    // Only the numbered promotion carries one; the others answer null rather than an empty label.
    expect(child.data.history.map(row => row.certificateNumber)).toEqual([r.numbers.child, null, null]);
    for (const hidden of [r.numbers.parent, other.numbers.child, other.numbers.parent, 'Private coach note']) expect(child.raw).not.toContain(hidden);
    for (const row of child.data.history) expect(Object.keys(row).sort()).toEqual(
      ['certificateNumber', 'id', 'memberId', 'programId', 'promotedAt', 'rankId', 'rankSystemId', 'subRank']);
    // The payer reads the payer's own number; the adult non-payer reads only their own member, which has none.
    expect((await progress(f, f.principal('payer'), f.parent.id)).data.history.map(row => row.certificateNumber)).toEqual([r.numbers.parent]);
    expect((await progress(f, f.principal('adult'), f.grown.id)).raw).not.toContain(r.numbers.child);
    // Another household's member, another gym's member and another gym's login read nothing.
    const server = services.app(f.gymId, f.principal('neighbour'));
    expect((await server.request(`/api/portal/members/${f.child.id}/progress`)).status).toBe(404);
    const crossGym = services.app(f.gymId, foreign.principal('payer'));
    const response = await crossGym.request(`/api/portal/members/${foreign.child.id}/progress`);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(other.numbers.child);
  });
  it('returns no next step at the top rank', async () => {
    const f = await portalFixture(factory), r = await ranked(f);
    const top = (await progress(f, f.principal('payer'), f.parent.id)).data;
    expect(top.programs).toEqual([{ id: r.program.id, name: 'Grappling', current: { rankId: r.third.id, subRank: 0 }, next: null }]);
    expect(top.criteria).toEqual([]);
    expect(top.ranks.map(rank => rank.id)).toEqual([r.third.id]);
  });
  it('lists only programs the member holds a rank in or has attended, ranked ones first', async () => {
    const f = await portalFixture(factory), r = await ranked(f);
    const system = await factory('rankSystems', f.gymId), first = await factory('ranks', f.gymId, { rankSystemId: system.id, name: 'Beginner', position: 0, color: '#00ff00',
      criteria: [{ providerId: 'classes-since-promotion', config: { target: 2 } }] });
    await factory('ranks', f.gymId, { rankSystemId: system.id, name: 'Later', position: 1 });
    // Named to sort before a ranked program: having no rank decides the place, not the name.
    const unranked = await factory('programs', f.gymId, { name: 'Aikido', rankSystemId: system.id });
    const closed = await factory('programs', f.gymId, { name: 'Closed', rankSystemId: system.id, active: false });
    const noRanks = await factory('programs', f.gymId, { name: 'No ranks', rankSystemId: (await factory('rankSystems', f.gymId)).id });
    await factory('programs', f.gymId, { name: 'Never attended', rankSystemId: system.id });
    // Two classes since the child joined: one through the attendance's program, one through its session's program.
    await factory('attendances', f.gymId, { memberId: f.child.id, programId: unranked.id, occurredAt: new Date('2026-03-01T18:00:00Z') });
    const session = await factory('classSessions', f.gymId);
    await factory('classSessionPrograms', f.gymId, { sessionId: session.id, programId: unranked.id });
    await factory('attendances', f.gymId, { memberId: f.child.id, sessionId: session.id, occurredAt: new Date('2026-03-02T18:00:00Z') });
    // An inactive program and a rank system without ranks offer nothing, though attended.
    for (const program of [closed, noRanks])
      await factory('attendances', f.gymId, { memberId: f.child.id, programId: program.id, occurredAt: new Date('2026-03-03T18:00:00Z') });
    const child = (await progress(f, f.principal('payer'), f.child.id)).data;
    expect(child.programs.map(program => [program.name, program.current?.rankId ?? null])).toEqual([['Grappling', r.first.id], ['Retired', r.first.id], ['Aikido', null]]);
    expect(child.programs[2]).toEqual({ id: unranked.id, name: 'Aikido', current: null, next: { rankId: first.id, subRank: 0 } });
    expect(child.ranks).toContainEqual({ id: first.id, name: 'Beginner', color: '#00ff00', subRanks: [] });
    // Without any rank or attendance, nothing shows.
    expect((await progress(f, f.principal('adult'), f.grown.id)).data).toEqual({ history: [], programs: [], ranks: [], criteria: [], hasRankedPrograms: true,
      activity: activityOf() });
    // One class through a session's program shows that program with its first rank.
    const grappling = await factory('classSessions', f.gymId);
    await factory('classSessionPrograms', f.gymId, { sessionId: grappling.id, programId: r.program.id });
    await factory('attendances', f.gymId, { memberId: f.grown.id, sessionId: grappling.id, occurredAt: new Date('2026-05-01T18:00:00Z') });
    const grown = (await progress(f, f.principal('adult'), f.grown.id)).data;
    expect(grown.programs).toEqual([{ id: r.program.id, name: 'Grappling', current: null, next: { rankId: r.first.id, subRank: 0 } }]);
    expect(grown.ranks.map(rank => rank.id)).toEqual([r.first.id]);
    expect(grown.history).toEqual([]);
    expect(grown.criteria).toEqual([]);
  });
  it('says whether the gym itself has an active program whose rank system has ranks, with or without visits', async () => {
    const f = await portalFixture(factory), foreign = await portalFixture(factory);
    // Another gym's ranked programs must not count.
    await ranked(foreign);
    const system = await factory('rankSystems', f.gymId);
    const plain = await factory('programs', f.gymId, { name: 'Open gym' });
    const inactive = await factory('programs', f.gymId, { name: 'Inactive', rankSystemId: system.id, active: false });
    for (const program of [plain, inactive])
      await factory('attendances', f.gymId, { memberId: f.child.id, programId: program.id, occurredAt: new Date('2026-03-01T18:00:00Z') });
    const both = async () => [(await progress(f, f.principal('payer'), f.child.id)).data, (await progress(f, f.principal('adult'), f.grown.id)).data];
    const nothing = { history: [], programs: [], ranks: [], criteria: [], activity: activityOf() };
    const twice = { date: '2026-03-01', count: 2 };
    expect(await both()).toEqual([{ ...nothing, hasRankedPrograms: false, activity: activityOf(twice) }, { ...nothing, hasRankedPrograms: false }]);
    // An active program on a rank system with no ranks yet, attended or not, shows nothing about ranks.
    const empty = await factory('programs', f.gymId, { name: 'Ranked', rankSystemId: system.id });
    await factory('attendances', f.gymId, { memberId: f.child.id, programId: empty.id, occurredAt: new Date('2026-03-02T18:00:00Z') });
    expect(await both()).toEqual([{ ...nothing, hasRankedPrograms: false, activity: activityOf(twice, { date: '2026-03-02', count: 1 }) },
      { ...nothing, hasRankedPrograms: false }]);
    // With a rank, the gym has ranks; the adult, who never attended, has no progress yet.
    await factory('ranks', f.gymId, { rankSystemId: system.id });
    expect((await progress(f, f.principal('adult'), f.grown.id)).data).toEqual({ ...nothing, hasRankedPrograms: true });
  });
  it("evaluates a first rank's criteria from when the member joined, as the staff eligibility screen does", async () => {
    const f = await portalFixture(factory);
    const system = await factory('rankSystems', f.gymId), program = await factory('programs', f.gymId, { name: 'Striking', rankSystemId: system.id });
    const first = await factory('ranks', f.gymId, { rankSystemId: system.id, name: 'Beginner', position: 0,
      criteria: [{ providerId: 'classes-since-promotion', config: { target: 2 } }] });
    // Before joining, a visit without a program and a class after now count for nothing; two classes since joining meet the target.
    for (const [occurredAt, programId] of [['2025-12-31T18:00:00Z', program.id], ['2026-03-01T18:00:00Z', null], ['2026-03-02T18:00:00Z', program.id],
      ['2026-03-03T18:00:00Z', program.id], ['2026-11-01T18:00:00Z', program.id]] as const)
      await factory('attendances', f.gymId, { memberId: f.child.id, programId, occurredAt: new Date(occurredAt) });
    const { data } = await progress(f, f.principal('payer'), f.child.id);
    expect(data.programs).toEqual([{ id: program.id, name: 'Striking', current: null, next: { rankId: first.id, subRank: 0 } }]);
    expect(data.criteria).toEqual([{ programId: program.id, rankId: first.id, criterionId: 'classes-since-promotion', labelKey: 'ranks/ranks:classes',
      current: 2, required: 2, eligible: true }]);
    const staff = (await services.ranks.eligibility(f.gymId, { programId: program.id, rankId: first.id, limit: 100 })).data.find(row => row.memberId === f.child.id)!;
    expect(staff).toMatchObject({ eligible: true, subRank: 0 });
    expect(staff.criteria.map(item => [item.providerId, item.current, item.target, item.met]))
      .toEqual(data.criteria.map(item => [item.criterionId, item.current, item.required, item.eligible]));
  });
  it('breaks a same-time tie by rank order, so history, current rank, next step and the staff list agree', async () => {
    const f = await portalFixture(factory), r = await ranked(f);
    // Recorded at the same instant; the lower sub-rank was created later, so creation order alone would pick it.
    const at = new Date('2026-10-20T00:00:00Z');
    const higher = await factory('memberRanks', f.gymId, { memberId: f.grown.id, programId: r.program.id, rankId: r.first.id, rankSystemId: r.system.id,
      subRank: 1, promotedAt: at, createdAt: new Date('2026-10-20T00:00:00Z') });
    const lower = await factory('memberRanks', f.gymId, { memberId: f.grown.id, programId: r.program.id, rankId: r.first.id, rankSystemId: r.system.id,
      subRank: 0, promotedAt: at, createdAt: new Date('2026-10-21T00:00:00Z') });
    const { data } = await progress(f, f.principal('adult'), f.grown.id);
    expect(data.programs).toEqual([{ id: r.program.id, name: 'Grappling', current: { rankId: r.first.id, subRank: 1 }, next: { rankId: r.second.id, subRank: 0 } }]);
    expect(data.history.map(row => row.id)).toEqual([higher.id, lower.id]);
    const staff = await services.ranks.listPromotions(f.gymId, { memberId: f.grown.id, limit: 50 });
    expect(staff.data.map(row => row.id)).toEqual([higher.id, lower.id]);
  });
  it("an adult non-payer reads only their own progress and attendance", async () => {
    const f = await portalFixture(factory); await ranked(f);
    const server = services.app(f.gymId, f.principal('adult'));
    for (const memberId of [f.parent.id, f.child.id]) {
      expect((await server.request(`/api/portal/members/${memberId}/progress`)).status).toBe(404);
      expect((await server.request(attendancePath(memberId))).status).toBe(404);
    }
    expect((await server.request(attendancePath(f.grown.id))).status).toBe(200);
  });
  it("lists a child's attendance newest first, filtered, without other members' visits", async () => {
    const f = await portalFixture(factory), r = await ranked(f), server = services.app(f.gymId, f.principal('payer'));
    const all = portalContracts.attendance.response.parse(await (await server.request(attendancePath(f.child.id))).json());
    expect(all.data.map(row => [row.memberId, row.occurredAt, row.programId])).toEqual([
      [f.child.id, '2026-10-15T18:00:00.000Z', r.program.id], [f.child.id, '2026-09-15T18:00:00.000Z', r.program.id]]);
    for (const row of all.data) expect(row).not.toHaveProperty('kind');
    const recent = portalContracts.attendance.response.parse(await (await server.request(attendancePath(f.child.id, '?since=2026-10-01T00:00:00Z&limit=1'))).json());
    expect(recent.pagination).toEqual({ limit: 1, offset: 0, total: 1 });
  });
  it("counts the member's own visits by day over twelve months, with this week and the streak, and no other member's, household's or gym's", async () => {
    const f = await portalFixture(factory), foreign = await portalFixture(factory);
    const attend = (gymId: string, memberId: string, occurredAt: string, more: object = {}) =>
      factory('attendances', gymId, { memberId, occurredAt: new Date(occurredAt), ...more });
    // One class with two programs is one visit, as in the visit list.
    const session = await factory('classSessions', f.gymId);
    for (const name of ['One', 'Two'])
      await factory('classSessionPrograms', f.gymId, { sessionId: session.id, programId: (await factory('programs', f.gymId, { name })).id });
    await attend(f.gymId, f.child.id, '2026-10-29T10:00:00Z', { sessionId: session.id });
    for (const at of ['2026-10-27T10:00:00Z', '2026-10-27T18:00:00Z', '2026-10-20T10:00:00Z', '2025-10-30T00:00:00Z', '2025-10-29T23:59:00Z'])
      await attend(f.gymId, f.child.id, at);
    // On days of their own, so one of theirs in the child's answer shows.
    await attend(f.gymId, f.parent.id, '2026-10-01T10:00:00Z');
    await attend(f.gymId, f.grown.id, '2026-10-02T10:00:00Z');
    await attend(f.gymId, f.other.id, '2026-10-03T10:00:00Z');
    await attend(foreign.gymId, foreign.child.id, '2026-10-04T10:00:00Z');
    const { data } = await progress(f, f.principal('payer'), f.child.id);
    expect(data.activity).toEqual({ from: '2025-10-30', to: '2026-10-29', total: 5, thisWeek: 3, streakWeeks: 2, days: [
      { date: '2025-10-30', count: 1 }, { date: '2026-10-20', count: 1 }, { date: '2026-10-27', count: 2 }, { date: '2026-10-29', count: 1 }] });
    const listed = portalContracts.attendance.response.parse(await (await services.app(f.gymId, f.principal('payer'))
      .request(attendancePath(f.child.id, '?since=2025-10-30T00:00:00Z'))).json());
    expect(listed.pagination.total).toBe(data.activity.total);
    // The payer reads each member of the household on their own, and the adult only themselves.
    expect((await progress(f, f.principal('payer'), f.parent.id)).data.activity).toEqual(activityOf({ date: '2026-10-01', count: 1 }));
    expect((await progress(f, f.principal('adult'), f.grown.id)).data.activity).toEqual(activityOf({ date: '2026-10-02', count: 1 }));
    for (const [gymId, principal, memberId] of [[f.gymId, f.principal('neighbour'), f.child.id], [f.gymId, f.principal('adult'), f.child.id],
      [f.gymId, f.principal('payer'), f.other.id], [f.gymId, f.principal('payer'), foreign.child.id], [f.gymId, foreign.principal('payer'), foreign.child.id],
      [f.gymId, foreign.principal('payer'), f.child.id]] as const) {
      const refused = await services.app(gymId, principal).request(`/api/portal/members/${memberId}/progress`);
      expect(refused.status).toBe(404);
      expect(await refused.text()).not.toMatch(/activity|2026-10/);
    }
  });
  it('keeps other households and gyms out of progress and attendance', async () => {
    const f = await portalFixture(factory), foreign = await portalFixture(factory);
    await ranked(f); await ranked(foreign);
    const server = services.app(f.gymId, f.principal('payer'));
    for (const memberId of [f.other.id, foreign.child.id, f.erased.id, uuidv7()]) {
      expect((await server.request(`/api/portal/members/${memberId}/progress`)).status).toBe(404);
      expect((await server.request(attendancePath(memberId))).status).toBe(404);
    }
    const neighbour = services.app(f.gymId, f.principal('neighbour'));
    expect((await neighbour.request(`/api/portal/members/${f.child.id}/progress`)).status).toBe(404);
    const crossGym = services.app(f.gymId, foreign.principal('payer'));
    expect((await crossGym.request(`/api/portal/members/${foreign.child.id}/progress`)).status).toBe(404);
    expect((await crossGym.request(attendancePath(foreign.child.id))).status).toBe(404);
  });
  it('names attended sessions, preserves imported visits and excludes other household session names', async () => {
    const f = await portalFixture(factory), foreign = await portalFixture(factory);
    const session = await factory('classSessions', f.gymId, { name: 'Evening fundamentals' });
    const privateSession = await factory('classSessions', foreign.gymId, { name: 'Foreign private class' });
    await factory('attendances', f.gymId, { memberId: f.child.id, sessionId: session.id, occurredAt: clock.now() });
    await factory('attendances', f.gymId, { memberId: f.child.id, sessionId: null, occurredAt: new Date('2026-10-28T16:00:00Z') });
    await factory('attendances', foreign.gymId, { memberId: foreign.child.id, sessionId: privateSession.id, occurredAt: clock.now() });
    const server = services.app(f.gymId, f.principal('payer'));
    const all = portalContracts.attendance.response.parse(await (await server.request(attendancePath(f.child.id))).json());
    expect(all.data.map(row => row.sessionName)).toEqual(['Evening fundamentals', null]);
    expect(JSON.stringify(all)).not.toContain('Foreign private class');
    expect((await server.request(attendancePath(foreign.child.id))).status).toBe(404);
    expect((await services.app(f.gymId, f.principal('adult')).request(attendancePath(f.child.id))).status).toBe(404);
  });
  it("names each visit's program, also one the progress answer leaves out, and no other household's or gym's", async () => {
    const f = await portalFixture(factory), foreign = await portalFixture(factory);
    // Neither program is in the progress answer: one's rank system has no ranks, and the other is inactive with no rank held in it.
    const unranked = await factory('programs', f.gymId, { name: 'Conditioning' });
    const closed = await factory('programs', f.gymId, { name: 'Closed program', active: false });
    const neighbours = await factory('programs', f.gymId, { name: 'Neighbour program' });
    const foreigners = await factory('programs', foreign.gymId, { name: 'Foreign program' });
    const attend = (gymId: string, memberId: string, programId: string | null, day: number) =>
      factory('attendances', gymId, { memberId, programId, sessionId: null, occurredAt: new Date(Date.UTC(2026, 9, day)) });
    await attend(f.gymId, f.child.id, unranked.id, 12); await attend(f.gymId, f.child.id, closed.id, 11); await attend(f.gymId, f.child.id, null, 10);
    await attend(f.gymId, f.other.id, neighbours.id, 12); await attend(foreign.gymId, foreign.child.id, foreigners.id, 12);
    expect((await progress(f, f.principal('payer'), f.child.id)).data.programs).toEqual([]);
    const server = services.app(f.gymId, f.principal('payer'));
    const all = portalContracts.attendance.response.parse(await (await server.request(attendancePath(f.child.id))).json());
    expect(all.data.map(row => [row.programId, row.programName])).toEqual([[unranked.id, 'Conditioning'], [closed.id, 'Closed program'], [null, null]]);
    for (const [principal, memberId] of [['payer', f.other.id], ['payer', foreign.child.id], ['neighbour', f.child.id], ['adult', f.child.id]] as const) {
      const refused = await services.app(f.gymId, f.principal(principal)).request(attendancePath(memberId));
      expect(refused.status).toBe(404);
      expect(await refused.text()).not.toMatch(/program|Conditioning/i);
    }
  });
  it('denies anonymous, staff and kiosk principals and reports unconfigured ranks as unavailable', async () => {
    const f = await portalFixture(factory);
    for (const principal of [{ kind: 'anonymous' }, { kind: 'staff', gymId: f.gymId, userId: f.staff.id, roles: ['owner'] },
      { kind: 'kiosk', gymId: f.gymId, deviceId: uuidv7() }] as Principal[]) {
      const server = services.app(f.gymId, principal);
      expect([401, 403, 404]).toContain((await server.request(`/api/portal/members/${f.parent.id}/progress`)).status);
      expect([401, 403, 404]).toContain((await server.request(attendancePath(f.parent.id))).status);
    }
    const unconfigured = portalServices(db, clock, { configured: false }).app(f.gymId, f.principal('payer'));
    expect((await unconfigured.request(`/api/portal/members/${f.parent.id}/progress`)).status).toBe(503);
  });
});
