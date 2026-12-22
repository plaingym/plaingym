// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { announcementOptOuts, auditEvents, members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { StaffRole } from '@plaingym/shared';
import { announcementDraftSchema, memberResponseSchema } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { errorHandler } from '../../core/errors.js';
import { createServerRegistry } from '../../core/registry.js';
import { FakeEmail } from '../../infra/email/index.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createAnnouncementsService } from '../announcements/send.js';
import { authorize } from '../staff/auth.permissions.js';
import { createMembersService } from './members.js';
import { createMembersRoutes } from './members.routes.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-22T12:00:00Z');
const service = createMembersService({ scope: db.forGym, clock });
const address = 'family@example.test', cleared = 'member.announcement_opt_out_cleared';
const none = { household: false, elsewhere: false };

async function gym() {
  const gymId = uuidv7(); await factory('gyms', gymId, { memberEmailsEnabled: true });
  const user = await factory('authUser', gymId), home = await factory('households', gymId);
  await factory('staffRoles', gymId, { userId: user.id, role: 'owner' });
  const member = (values: Partial<typeof members.$inferInsert> = {}) =>
    factory('members', gymId, { householdId: home.id, status: 'active', email: address, ...values });
  const optOut = async (...ids: string[]) => { for (const memberId of ids) await factory('announcementOptOuts', gymId, { memberId }); };
  const optedOut = async () => (await db.forGym(gymId, tx => tx.select({ id: announcementOptOuts.memberId }).from(announcementOptOuts)
    .orderBy(asc(announcementOptOuts.memberId)))).map(row => row.id);
  const audits = () => db.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, cleared)).orderBy(asc(auditEvents.targetId)));
  const stored = async (id: string) => (await db.forGym(gymId, tx => tx.select().from(members).where(eq(members.id, id))))[0]!;
  const app = (role: StaffRole = 'front_desk') => {
    const app = new OpenAPIHono<RequestEnvironment>();
    app.use('*', async (ctx, next) => { ctx.set('context', { principal: { kind: 'staff', gymId, userId: user.id, roles: [role] },
      gym: { gymId, timezone: 'UTC', enabledModules: new Set() }, requestId: 'opt-out', clock }); await next(); });
    app.onError(errorHandler);
    createServerRegistry({ routes: createMembersRoutes(service) }).mount(app, authorize, new Set());
    return app;
  };
  const clear = (id: string, revision = 1, role?: StaffRole) => app(role).request(`/api/members/${id}/announcement-opt-out/clear`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision }) });
  const read = async (id: string, role?: StaffRole) => memberResponseSchema.parse(await (await app(role).request(`/api/members/${id}`)).json()).data.announcementOptOut;
  /** The addresses an announcement to the active members is emailed to. */
  const announce = async () => {
    const email = new FakeEmail(), announcements = createAnnouncementsService({ scope: db.forGym, clock, jobs: new FakeJobs(clock), smtp: { configured: async () => true },
      demoMode: false, origin: async () => 'https://gym.example.test', mailer: async () => email, senderEmail: async () => user.email });
    const row = await announcements.send({ gymId, userId: user.id }, { ...announcementDraftSchema.parse({ subject: 'Closed Monday', body: 'See you Tuesday.' }),
      confirm: true, sendGeneration: uuidv7() });
    await announcements.run({ announcementId: row.id }, gymId);
    return email.messages.map(message => message.to);
  };
  return { gymId, user, home, member, optOut, optedOut, audits, stored, app, clear, read, announce };
}

describe('an announcement opt-out staff clear', () => {
  it('shows on the member, goes with an audit and a new revision, and lets announcements reach the address', async () => {
    const g = await gym(), person = await g.member();
    expect(await g.read(person.id)).toEqual(none);
    await g.optOut(person.id);
    // Every staff role reads it; only the single-member read carries it.
    expect(await g.read(person.id, 'coach')).toEqual({ household: true, elsewhere: false });
    expect((await service.listMembers(g.gymId, { limit: 10, offset: 0 })).data[0]).not.toHaveProperty('announcementOptOut');
    expect(await g.announce()).toEqual([]);
    const response = await g.clear(person.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { id: person.id, revision: 2, announcementOptOut: none } });
    expect(await g.optedOut()).toEqual([]);
    expect(await g.audits()).toEqual([expect.objectContaining({ actorKind: 'user', actorUserId: g.user.id, targetType: 'member', targetId: person.id,
      after: { announcementOptOut: false } })]);
    expect(await g.announce()).toEqual([address]);
  });

  it('covers everyone in the household at the address, whichever profile it is cleared on, and nobody at another address', async () => {
    const g = await gym(), first = await g.member(), second = await g.member({ email: ' FAMILY@example.test ' }), viewed = await g.member();
    const other = await g.member({ email: 'other@example.test' });
    await g.optOut(first.id, second.id, other.id);
    // The viewed member never opted out; a household member at their address did.
    expect(await g.read(viewed.id)).toEqual({ household: true, elsewhere: false });
    expect((await g.clear(viewed.id)).status).toBe(200);
    expect(await g.optedOut()).toEqual([other.id]);
    expect((await g.audits()).map(row => row.targetId)).toEqual([first.id, second.id].sort());
    expect((await g.stored(viewed.id)).revision).toBe(2);
    for (const { id } of [first, second, other]) expect((await g.stored(id)).revision).toBe(1);
    expect(await g.announce()).toEqual([address]);
  });

  it('leaves another household\'s at the same address, and says the address is still held back without naming anyone', async () => {
    const g = await gym(), person = await g.member(), neighbours = await factory('households', g.gymId);
    const neighbour = await g.member({ householdId: neighbours.id, firstName: 'Quentin', lastName: 'Neighbour' });
    await g.optOut(person.id, neighbour.id);
    expect(await g.read(person.id)).toEqual({ household: true, elsewhere: true });
    const response = await g.clear(person.id), body = await response.text();
    expect(response.status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ data: { revision: 2, announcementOptOut: { household: false, elsewhere: true } } });
    for (const detail of [neighbour.id, neighbours.id, 'Quentin', 'Neighbour']) expect(body).not.toContain(detail);
    expect(await g.optedOut()).toEqual([neighbour.id]);
    expect(await g.announce()).toEqual([]);
    // Nothing of this household's is left to clear: the same request writes nothing.
    expect(await (await g.clear(person.id, 2)).json()).toMatchObject({ data: { revision: 2, announcementOptOut: { household: false, elsewhere: true } } });
    expect(await g.audits()).toHaveLength(1);
  });

  it('touches neither the email opt-out nor an undeliverable mark, and no ordinary edit clears it', async () => {
    const g = await gym(), person = await g.member({ emailOptOut: true, emailDeliverable: false });
    await g.optOut(person.id);
    const edited = await service.updateMember({ gymId: g.gymId, actor: { kind: 'user', userId: g.user.id } }, person.id, { emailOptOut: false, firstName: 'New', revision: 1 });
    expect(await g.optedOut()).toEqual([person.id]);
    const again = await service.updateMember({ gymId: g.gymId, actor: { kind: 'user', userId: g.user.id } }, person.id, { emailOptOut: true, revision: edited.revision });
    expect((await g.clear(person.id, again.revision)).status).toBe(200);
    expect(await g.stored(person.id)).toMatchObject({ emailOptOut: true, emailDeliverable: false });
    expect(await g.announce()).toEqual([]);
  });

  it('refuses a coach, a stale revision, an erased member and another gym\'s member, and changes nothing', async () => {
    const g = await gym(), other = await gym(), person = await g.member(), foreign = await other.member();
    const erased = await g.member({ email: null, anonymizedAt: clock.now() });
    await g.optOut(person.id, erased.id); await other.optOut(foreign.id);
    expect((await g.clear(person.id, 1, 'coach')).status).toBe(403);
    expect((await g.clear(person.id, 2)).status).toBe(409);
    expect((await g.clear(erased.id)).status).toBe(409);
    expect((await g.clear(foreign.id)).status).toBe(404);
    expect(await g.read(erased.id)).toEqual(none);
    expect(await g.optedOut()).toEqual([person.id, erased.id].sort());
    expect(await other.optedOut()).toEqual([foreign.id]);
    // The same address in another gym neither shows nor counts.
    expect(await g.read(person.id)).toEqual({ household: true, elsewhere: false });
    expect([...await g.audits(), ...await other.audits()]).toEqual([]);
  });

  it('settles requests for two members at one address made at once, clearing each opt-out once', async () => {
    const g = await gym(), first = await g.member(), second = await g.member();
    await g.optOut(first.id, second.id);
    const responses = await Promise.all([g.clear(first.id), g.clear(second.id)]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(await g.optedOut()).toEqual([]);
    expect((await g.audits()).map(row => row.targetId)).toEqual([first.id, second.id].sort());
    // Only the request that cleared something made a new revision.
    const revisions = await db.forGym(g.gymId, tx => tx.select({ revision: members.revision }).from(members).where(and(inArray(members.id, [first.id, second.id]))));
    expect(revisions.map(row => row.revision).sort()).toEqual([1, 2]);
  });
});
