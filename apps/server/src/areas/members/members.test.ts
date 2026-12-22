// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, eq, inArray } from 'drizzle-orm';
import { members, memberRanks, memberships, waiverSignatures, households, householdStripeCustomers, invoices, invoiceLineItems, attendances, householdUsers, signedLinks, auditEvents, paymentMethods, classBookings, classSessions, staffProfiles, leads, allocateInvoiceNumber, uuidv7, RevisionConflictError } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { canStaff, staffRoles, type StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { createMembersService, removeErasedLoginsJob } from './members.js';
import { createErasureJobs, createMembersRoutes, redactCustomerJob, releaseErasedFilesJob } from './members.routes.js';
import { createPaymentService } from '../billing/payments.js';
import { cardDetachedAction, detachJob } from '../billing/payments.mutations.js';
import { createMemberPhotoJobs } from './members.jobs.js';
import { createMemberPhotoService } from './photos.js';
import { hashHouseholdPin, verifyHouseholdPin } from './pin.js';
import { createKioskCheckin } from '../kiosk/standing/checkin.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { FakePayments, type DetachOptions } from '../../infra/payments/index.js';
import { createLoginIdentityReader } from '../../infra/auth/login-identities.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { authorize } from '../staff/auth.permissions.js';
import { TestClock } from '../../core/clock.js';
import { createServerRegistry } from '../../core/registry.js';
import { setLogSink } from '../../core/log.js';
import { errorHandler, respondError } from '../../core/errors.js';
import type { Principal, RequestEnvironment } from '../../core/context.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-10-22T12:00:00Z');
const gymA = uuidv7(), gymB = uuidv7(), secretA = new Uint8Array(32).fill(17), secretB = new Uint8Array(32).fill(29);
const service = createMembersService({ scope: database.forGym, clock, pinSecret: async (gymId) => gymId === gymA ? secretA : secretB,
  loginIdentities: createLoginIdentityReader(() => database.system.db) });
const stores = new Map<string, FakeUploads>(), uploadsFor = async (gymId: string) => {
  if (!stores.has(gymId)) stores.set(gymId, new FakeUploads(gymId, clock)); return stores.get(gymId)!;
};
const photos = createMemberPhotoService(service, uploadsFor);
const context = (gymId = gymA) => ({ gymId, actor: { kind: 'system' as const } });
/** The queue an erasure commits its cleanup jobs to. */
const erasureQueue = (jobs = new FakeJobs(clock)) => ({ jobs, timezone: 'UTC' });
let userId: string;
beforeAll(async () => { await factory('gyms', gymA); await factory('gyms', gymB); userId = (await factory('authUser', gymA)).id; });
function server(principal: Principal, gymId = gymA, people = service) {
  const app = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
  app.use('*', async (ctx, next) => { ctx.set('context', { principal, gym: { gymId, timezone: 'UTC', enabledModules: new Set() }, requestId: 'test', clock }); await next(); });
  app.onError(errorHandler);
  createServerRegistry({ routes: createMembersRoutes(people, uploadsFor, { jobs: new FakeJobs(clock) }) }).mount(app, authorize, new Set()); return app;
}
function erasureServer(erasure: Parameters<typeof createMembersRoutes>[2]) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => { ctx.set('context', { principal: { kind: 'staff', gymId: gymA, userId, roles: ['owner'] }, gym: { gymId: gymA, timezone: 'UTC', enabledModules: new Set() }, requestId: 'erase', clock }); await next(); });
  app.onError(errorHandler);
  createServerRegistry({ routes: createMembersRoutes(service, uploadsFor, erasure) }).mount(app, authorize, new Set());
  return app;
}
const staff = (role: StaffRole, gymId = gymA) => server({ kind: 'staff', userId, gymId, roles: [role] }, gymId);
const send = (app: ReturnType<typeof server>, path: string, method = 'GET', body?: unknown) => app.request(path, { method,
  ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

describe('staff SMS consent', () => {
  it.each(['staff', 'portal', 'join'] as const)('keeps consent for a reformatted number and clears it for a new one via %s writes', async source => {
    const gymId = uuidv7(); await factory('gyms', gymId, { address: { country: 'US' } });
    const ctx = context(gymId), consent = { phone: '2025550123', phoneE164: '+12025550123',
      smsNoticesConsentAt: clock.now(), smsNoticesConsentSource: 'join' };
    const person = await factory('members', gymId, { ...consent, smsAnnouncementsConsentAt: clock.now(), smsAnnouncementsConsentSource: 'portal' });
    const home = await factory('households', gymId, consent);
    const formattedMember = await service.updateMember(ctx, person.id, { phone: '(202) 555-0123', revision: 1 }, source);
    const formattedHome = await service.updateHousehold(ctx, home.id, { phone: '(202) 555-0123', revision: 1 }, source);
    expect(formattedMember.sms).toMatchObject({ notices: { source: 'join' }, announcements: { source: 'portal' } });
    expect(formattedHome.sms.notices?.source).toBe('join');
    const audits = () => database.forGym(gymId, tx => tx.select().from(auditEvents).where(inArray(auditEvents.action, ['member.sms_consent_changed', 'household.sms_consent_changed'])));
    expect(await audits()).toEqual([]);
    const changedMember = await service.updateMember(ctx, person.id, { phone: '2025550199', revision: formattedMember.revision }, source);
    const changedHome = await service.updateHousehold(ctx, home.id, { phone: '2025550199', revision: formattedHome.revision }, source);
    expect(changedMember.sms).toEqual({ phoneValid: true, phoneE164: '+12025550199', notices: null, announcements: null });
    expect(changedHome.sms.notices).toBeNull();
    expect(await audits()).toHaveLength(3);
  });
  it.each([false, true])('keeps revisions and audit history for repeated consent=%s, while rejecting stale retries', async consent => {
    const gymId = uuidv7(); await factory('gyms', gymId);
    // Legacy contacts can have a raw phone but no normalized number; an already-off choice is still a no-op.
    const ctx = context(gymId), choices = { phone: '+12025550123', phoneE164: consent ? '+12025550123' : null,
      smsNoticesConsentAt: consent ? clock.now() : null, smsNoticesConsentSource: consent ? 'join' : null };
    const person = await factory('members', gymId, { ...choices,
      smsAnnouncementsConsentAt: consent ? clock.now() : null, smsAnnouncementsConsentSource: consent ? 'portal' : null });
    const home = await factory('households', gymId, choices);
    for (const kind of ['notices', 'announcements'] as const) {
      const same = await service.changeMemberSmsConsent(ctx, person.id, { kind, consent, revision: 1 }, 'portal');
      expect(same.revision).toBe(1);
      await expect(service.changeMemberSmsConsent(ctx, person.id, { kind, consent, revision: 2 }, 'portal')).rejects.toBeInstanceOf(RevisionConflictError);
    }
    expect((await service.changeHouseholdSmsConsent(ctx, home.id, { consent, revision: 1 })).revision).toBe(1);
    await expect(service.changeHouseholdSmsConsent(ctx, home.id, { consent, revision: 2 })).rejects.toBeInstanceOf(RevisionConflictError);
    expect(await database.forGym(gymId, tx => tx.select().from(auditEvents))).toEqual([]);
  });
  it.each(['staff', 'portal'] as const)('clears stale announcements when already-off notices are withdrawn via %s', async source => {
    const gymId = uuidv7(); await factory('gyms', gymId, { address: { country: 'US' } });
    const ctx = context(gymId), at = clock.now();
    const person = await factory('members', gymId, { phone: '(202) 555-0123', phoneE164: '+12025550199',
      smsAnnouncementsConsentAt: at, smsAnnouncementsConsentSource: 'portal' });
    const withdraw = (revision: number) => service.changeMemberSmsConsent(ctx, person.id, { kind: 'notices', consent: false, revision }, source);
    const audits = () => database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'member.sms_consent_changed')));

    const changed = await withdraw(person.revision);
    expect(changed.revision).toBe(person.revision + 1);
    const [stored] = await database.forGym(gymId, tx => tx.select().from(members).where(eq(members.id, person.id)));
    expect(stored).toMatchObject({ phoneE164: '+12025550123', smsNoticesConsentAt: null, smsNoticesConsentSource: null,
      smsAnnouncementsConsentAt: null, smsAnnouncementsConsentSource: null });
    const events = await audits();
    expect(events).toHaveLength(1);
    expect(events[0]?.targetId).toBe(person.id);
    expect(events[0]?.before).toEqual({ kind: 'announcements', at: at.toISOString(), source: 'portal' });
    expect(events[0]?.after).toEqual({ kind: 'announcements', at: null, source: null, changeSource: source });

    expect((await withdraw(changed.revision)).revision).toBe(changed.revision);
    expect(await audits()).toEqual(events);
  });
  it('keeps announcements when withdrawing already-off notices on the same number', async () => {
    const gymId = uuidv7(); await factory('gyms', gymId);
    const at = clock.now(), person = await factory('members', gymId, { phone: '+1 (202) 555-0123', phoneE164: '+12025550123',
      smsAnnouncementsConsentAt: at, smsAnnouncementsConsentSource: 'portal' });
    const changed = await service.changeMemberSmsConsent(context(gymId), person.id, { kind: 'notices', consent: false, revision: person.revision });
    expect(changed.revision).toBe(person.revision);
    expect(changed.sms.announcements).toEqual({ at: at.toISOString(), source: 'portal' });
    expect(await database.forGym(gymId, tx => tx.select().from(auditEvents))).toEqual([]);
  });
  it('clears stale billing-phone notices on withdrawal', async () => {
    const gymId = uuidv7(); await factory('gyms', gymId);
    const ctx = context(gymId), at = clock.now();
    const home = await factory('households', gymId, { phone: '+12025550199', phoneE164: '+12025550123',
      smsNoticesConsentAt: at, smsNoticesConsentSource: 'join' });
    const withdraw = (revision: number) => service.changeHouseholdSmsConsent(ctx, home.id, { consent: false, revision }, 'portal');
    const audits = () => database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'household.sms_consent_changed')));

    const changed = await withdraw(home.revision);
    expect(changed.revision).toBe(home.revision + 1);
    const [stored] = await database.forGym(gymId, tx => tx.select().from(households).where(eq(households.id, home.id)));
    expect(stored).toMatchObject({ phoneE164: '+12025550199', smsNoticesConsentAt: null, smsNoticesConsentSource: null });
    const events = await audits();
    expect(events).toHaveLength(1);
    expect(events[0]?.targetId).toBe(home.id);
    expect(events[0]?.before).toEqual({ kind: 'notices', at: at.toISOString(), source: 'join' });
    expect(events[0]?.after).toEqual({ kind: 'notices', at: null, source: null, changeSource: 'portal' });

    expect((await withdraw(changed.revision)).revision).toBe(changed.revision);
    expect(await audits()).toEqual(events);
  });
  it.each(Array.from({ length: 20 }, (_, index) => index + 1))('audits a clear and a fresh grant when the billing phone has changed (run %i)', async () => {
    const gymId = uuidv7(); await factory('gyms', gymId, { address: { country: 'US' } });
    const oldConsentAt = new Date('2026-10-21T12:00:00Z');
    const home = await factory('households', gymId, { phone: '(202) 555-0199', phoneE164: '+12025550123',
      smsNoticesConsentAt: oldConsentAt, smsNoticesConsentSource: 'join' });
    const grant = (revision: number) => service.changeHouseholdSmsConsent(context(gymId), home.id, { consent: true, revision }, 'portal');
    const read = () => database.forGym(gymId, async tx => (await tx.select().from(households).where(eq(households.id, home.id)))[0]);
    const audits = () => database.forGym(gymId, tx => tx.select().from(auditEvents)
      .where(eq(auditEvents.action, 'household.sms_consent_changed')).orderBy(auditEvents.id));

    const before = await read();
    await expect(grant(home.revision + 1)).rejects.toBeInstanceOf(RevisionConflictError);
    expect(await read()).toEqual(before);
    expect(await audits()).toEqual([]);

    const at = clock.now(), granted = await grant(home.revision);
    expect(granted.revision).toBe(home.revision + 1);
    const stored = await read();
    expect(stored).toMatchObject({ phoneE164: '+12025550199', revision: granted.revision,
      smsNoticesConsentAt: at, smsNoticesConsentSource: 'portal' });

    const events = await audits();
    expect(events).toHaveLength(2);
    const emptyConsent = { kind: 'notices', at: null, source: null };
    expect(events.map(({ targetId, before, after }) => ({ targetId, before, after }))).toEqual([
      { targetId: home.id, before: { kind: 'notices', at: oldConsentAt.toISOString(), source: 'join' },
        after: { ...emptyConsent, changeSource: 'portal' } },
      { targetId: home.id, before: emptyConsent,
        after: { kind: 'notices', at: at.toISOString(), source: 'portal', changeSource: 'portal' } },
    ]);

    expect((await grant(granted.revision)).revision).toBe(granted.revision);
    expect(await read()).toEqual(stored);
    expect(await audits()).toEqual(events);
  });
  it('does not transfer another consent when the current phone no longer matches its normalized record', async () => {
    const person = await factory('members', gymA, { phone: '+12025550123', phoneE164: '+12025550123',
      smsAnnouncementsConsentAt: clock.now(), smsAnnouncementsConsentSource: 'portal' });
    await database.forGym(gymA, tx => tx.update(members).set({ phone: '+12025550199' }).where(eq(members.id, person.id)));
    const changed = await service.changeMemberSmsConsent(context(), person.id, { kind: 'notices', consent: true, revision: 1 });
    expect(changed.sms.phoneE164).toBe('+12025550199'); expect(changed.sms.notices?.source).toBe('staff');
    expect(changed.sms.announcements).toBeNull();
  });
  it('allows verbal notices, refuses announcements opt-in, withdraws either, and checks revisions', async () => {
    const person = await factory('members', gymA, { phone: '+1 202 555 0123' });
    const path = `/api/members/${person.id}/sms-consent`;
    expect((await send(staff('coach'), path, 'PUT', { kind: 'notices', consent: true, revision: 1 })).status).toBe(403);
    expect((await send(staff('owner'), path, 'PUT', { kind: 'announcements', consent: true, revision: 1 })).status).toBe(403);
    const response = await send(staff('front_desk'), path, 'PUT', { kind: 'notices', consent: true, revision: 1 });
    expect(response.status).toBe(200);
    const on = c.memberResponseSchema.parse(await response.json()).data;
    expect(on.sms).toEqual({ phoneValid: true, phoneE164: '+12025550123', notices: { at: clock.now().toISOString(), source: 'staff' }, announcements: null });
    expect((await send(staff('owner'), path, 'PUT', { kind: 'notices', consent: false, revision: 1 })).status).toBe(409);
    const announced = await service.changeMemberSmsConsent(context(), person.id, { kind: 'announcements', consent: true, revision: on.revision }, 'portal');
    const off = await service.changeMemberSmsConsent(context(), person.id, { kind: 'announcements', consent: false, revision: announced.revision });
    expect(off.sms.announcements).toBeNull(); expect(off.sms.notices?.source).toBe('staff');
    expect((await service.changeMemberSmsConsent(context(), person.id, { kind: 'notices', consent: false, revision: off.revision })).sms.notices).toBeNull();
  });
  it('validates with the gym country and clears both choices on a phone change in the same revision', async () => {
    const gymId = uuidv7(); await factory('gyms', gymId, { address: { country: 'US' } });
    const person = await factory('members', gymId, { phone: '202-555-0123' }), ctx = context(gymId);
    expect((await service.getMember(gymId, person.id)).sms.phoneValid).toBe(true);
    expect((await service.listMembers(gymId, { limit: 50, offset: 0 })).data[0]?.sms).toMatchObject({ phoneValid: true, phoneE164: '+12025550123' });
    const notices = await service.changeMemberSmsConsent(ctx, person.id, { kind: 'notices', consent: true, revision: 1 });
    const both = await service.changeMemberSmsConsent(ctx, person.id, { kind: 'announcements', consent: true, revision: notices.revision }, 'portal');
    const same = await service.updateMember(ctx, person.id, { firstName: 'Renamed', revision: both.revision });
    expect(same.sms.announcements?.source).toBe('portal');
    const changed = await service.updateMember(ctx, person.id, { phone: '202-555-0199', revision: same.revision });
    expect(changed.sms).toEqual({ phoneValid: true, phoneE164: '+12025550199', notices: null, announcements: null });
    const invalid = await service.updateMember(ctx, person.id, { phone: 'not a number', revision: changed.revision });
    await expect(service.changeMemberSmsConsent(ctx, person.id, { kind: 'notices', consent: true, revision: invalid.revision })).rejects.toMatchObject({ code: 'invalid_request' });
    const events = await database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'member.sms_consent_changed')));
    expect(events).toHaveLength(4);
    expect(JSON.stringify(events)).not.toContain('1202555');
    expect(events.filter(event => (event.after as { at?: unknown } | null)?.at === null)).toHaveLength(2);
  });
  it('records and clears billing-phone notices consent and denies cross-gym writes', async () => {
    const home = await factory('households', gymA, { phone: '+12025550123' }), foreign = await factory('households', gymB, { phone: '+12025550199' });
    const path = `/api/households/${home.id}/sms-consent`;
    expect((await send(staff('coach'), path, 'PUT', { consent: true, revision: 1 })).status).toBe(403);
    const response = await send(staff('front_desk'), path, 'PUT', { consent: true, revision: 1 });
    expect(response.status).toBe(200);
    const on = c.householdResponseSchema.parse(await response.json()).data;
    expect(on.sms.notices?.source).toBe('staff');
    const off = await service.changeHouseholdSmsConsent(context(), home.id, { consent: false, revision: on.revision });
    expect(off.sms.notices).toBeNull();
    const again = await service.changeHouseholdSmsConsent(context(), home.id, { consent: true, revision: off.revision });
    const changed = await service.updateHousehold(context(), home.id, { phone: '+12025550199', revision: again.revision });
    expect(changed.sms.notices).toBeNull();
    const invalid = await service.updateHousehold(context(), home.id, { phone: 'invalid', revision: changed.revision });
    await expect(service.changeHouseholdSmsConsent(context(), home.id, { consent: true, revision: invalid.revision })).rejects.toMatchObject({ code: 'invalid_request' });
    expect((await send(staff('owner'), `/api/households/${foreign.id}/sms-consent`, 'PUT', { consent: true, revision: 1 })).status).toBe(404);
    const events = await database.forGym(gymA, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, home.id), eq(auditEvents.action, 'household.sms_consent_changed'))));
    expect(events).toHaveLength(4); expect(JSON.stringify(events.map(event => [event.before, event.after]))).not.toContain('1202555');
  });
});

it.each([undefined, 'not json'])('rejects a missing or non-JSON member body: %s', async (body) => {
  const response = await staff('owner').request('/api/members', { method: 'POST', ...(body === undefined ? {} : { body }) });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
});

async function routeFixture(gymId: string) {
  const home = await factory('households', gymId), person = await factory('members', gymId, { householdId: home.id, medicalNotes: 'private health detail',
    staffNotes: 'private staff remark' });
  const tag = await factory('memberTags', gymId);
  return { home, person, tag };
}
async function requestFor(definition: ReturnType<typeof createMembersRoutes>[number]['definition'], gymId: string) {
  const { home, person, tag } = await routeFixture(gymId);
  if (definition.method === 'get' && definition.path.endsWith('/photo')) await photos.upload(context(gymId), person.id, 1, png, 'image/png');
  const householdId = definition.method === 'delete' && definition.path === '/api/households/{householdId}' ? (await factory('households', gymId)).id : home.id;
  const path = definition.path.replace('{memberId}', person.id).replace('{householdId}', householdId).replace('{tagId}', tag.id);
  let body: unknown;
  if (definition.method === 'delete' && !definition.path.endsWith('/tags/{tagId}')) body = { revision: 1 };
  if (definition.method !== 'get' && definition.method !== 'delete') {
    body = definition.path === '/api/members' ? { householdId: home.id, firstName: 'A', lastName: 'Member' }
      : definition.path === '/api/households' ? { name: 'Family' }
      : definition.path === '/api/member-tags' ? { name: uuidv7() }
      : definition.path.endsWith('/medical-notes') ? { revision: 1, medicalNotes: 'Updated medical' }
      : definition.path.endsWith('/staff-notes') ? { revision: 1, staffNotes: 'Updated staff remark' }
      : definition.path.endsWith('/anonymize') ? { revision: 1 }
      : definition.path.endsWith('/billing-settings') ? { revision: 1, billingDay: 31, familyDiscountBasisPoints: 0, collection: 'automatic' }
      : definition.path.endsWith('/pin') ? { revision: 1, pin: '1234' }
      : definition.path.endsWith('/pin-lock/clear') || definition.path.endsWith('/announcement-opt-out/clear') ? { revision: 1 }
      : definition.path.endsWith('/sms-consent') ? { revision: 1, consent: false, ...(definition.path.includes('/members/') ? { kind: 'notices' } : {}) }
      : definition.path.endsWith('/photo') ? { revision: 1, contentType: 'image/png', base64: png.toString('base64') }
      : definition.path.endsWith('/tags') ? { tagId: tag.id }
      : definition.path.includes('member-tags') ? { revision: 1, color: '#123456' }
      : definition.path.includes('households') ? { revision: 1, name: 'New family' }
      : { revision: 1, firstName: 'Updated' };
  }
  return { path, method: definition.method.toUpperCase(), body, foreignIds: [person.id, householdId, tag.id] };
}
describe('member route access boundaries', () => {
  it('matches every search word across first name, last name and email for members and the coach roster', async () => {
    const person = await factory('members', gymA, { firstName: 'Casey', lastName: 'Phone%only', email: 'literal_100only@example.test' });
    await factory('members', gymA, { firstName: 'Casey', lastName: 'Other', email: 'different@example.test' });
    await factory('members', gymB, { firstName: 'Casey', lastName: 'Phone%only', email: 'literal_100only@example.test' });
    for (const role of ['owner', 'coach'] as const) {
      for (const search of ['Casey Phone', ' PHONE   case ', 'Casey %only', 'literal_ Phone']) {
        const response = await staff(role).request('/api/members?search=' + encodeURIComponent(search));
        expect(response.status).toBe(200);
        const page = c.memberListResponseSchema.parse(await response.json());
        expect(page.data.map(row => row.id)).toEqual([person.id]); expect(page.pagination.total).toBe(1);
      }
      expect(c.memberListResponseSchema.parse(await (await staff(role).request('/api/members?search=Casey%20Missing')).json()).data).toEqual([]);
    }
  });
  it('reads extended household addresses while refusing the same extension on writes', async () => {
    const address = { city: 'Example', future: true }, home = await factory('households', gymA, { address });
    expect((await service.getHousehold(gymA, home.id)).address).toEqual({ city: 'Example' });
    expect((await service.listHouseholds(gymA, { limit: 100, offset: 0 })).data.find(row => row.id === home.id)?.address).toEqual({ city: 'Example' });
    await expect(service.updateHousehold(context(), home.id, { revision: 1, address })).rejects.toThrow();
    await expect(service.createHousehold(context(), { name: 'Family', address })).rejects.toThrow();
    await service.updateHousehold(context(), home.id, { revision: 1, name: 'Renamed' });
    expect(await database.forGym(gymA, tx => tx.select({ address: households.address }).from(households).where(eq(households.id, home.id))))
      .toEqual([{ address }]);
  });
  it('reads a stored address that does not parse as empty, so the list and the record still open and save', async () => {
    const other = await factory('households', gymA, { address: { city: 'Elsewhere' } });
    const home = await factory('households', gymA, { address: { countryCode: 'xx' } });
    const page = (await service.listHouseholds(gymA, { limit: 100, offset: 0 })).data;
    expect(page.find(row => row.id === home.id)?.address).toEqual({});
    expect(page.find(row => row.id === other.id)?.address).toEqual({ city: 'Elsewhere' });
    expect((await service.getHousehold(gymA, home.id)).address).toEqual({});
    await service.updateHousehold(context(), home.id, { revision: 1, address: { city: 'Example' } });
    expect((await service.getHousehold(gymA, home.id)).address).toEqual({ city: 'Example' });
  });
  it('refuses a date of birth before 1900 on writes, while a stored year 12 stays readable and editable', async () => {
    const person = await factory('members', gymA, { dateOfBirth: '0012-05-05' }), owner = staff('owner');
    const create = (dateOfBirth: string) => send(owner, '/api/members', 'POST', { householdId: person.householdId, firstName: 'Born', lastName: 'Then', dateOfBirth });
    const update = (changes: Record<string, unknown>) => send(owner, `/api/members/${person.id}`, 'PATCH', changes);
    const stored = () => database.forGym(gymA, tx => tx.select({ firstName: members.firstName, dateOfBirth: members.dateOfBirth }).from(members)
      .where(eq(members.householdId, person.householdId)));
    expect((await create('1899-12-31')).status).toBe(400);
    expect((await update({ revision: 1, dateOfBirth: '1899-12-31' })).status).toBe(400);
    expect(await stored()).toEqual([{ firstName: person.firstName, dateOfBirth: '0012-05-05' }]);
    expect((await service.getMember(gymA, person.id)).dateOfBirth).toBe('0012-05-05');
    expect((await send(owner, `/api/members/${person.id}`)).status).toBe(200);
    expect((await update({ revision: 1, firstName: 'Renamed' })).status).toBe(200);
    expect(await stored()).toEqual([{ firstName: 'Renamed', dateOfBirth: '0012-05-05' }]);
    expect((await update({ revision: 2, dateOfBirth: '1900-01-01' })).status).toBe(200);
    expect((await create('1900-01-01')).ok).toBe(true);
    expect((await stored()).map(row => row.dateOfBirth)).toEqual(['1900-01-01', '1900-01-01']);
  });
  // At 10:30 UTC both gyms are on another date than UTC: one a day ahead, one a day behind.
  it.each([['Pacific/Kiritimati', '2026-10-23', '2026-10-24'], ['Pacific/Pago_Pago', '2026-10-21', '2026-10-22']])(
    'refuses a date of birth after the local date of a gym in %s, while a stored future one stays editable', async (timezone, today, tomorrow) => {
      const gymId = uuidv7(); await factory('gyms', gymId, { timezone });
      const person = await factory('members', gymId, { dateOfBirth: '2102-05-05' });
      const early = createMembersService({ scope: database.forGym, clock: new TestClock('2026-10-22T10:30:00Z') });
      const owner = server({ kind: 'staff', userId, gymId, roles: ['owner'] }, gymId, early);
      const create = (dateOfBirth: string) => send(owner, '/api/members', 'POST', { householdId: person.householdId, firstName: 'Born', lastName: 'Then', dateOfBirth });
      const update = (changes: Record<string, unknown>) => send(owner, `/api/members/${person.id}`, 'PATCH', changes);
      const stored = () => database.forGym(gymId, tx => tx.select({ firstName: members.firstName, dateOfBirth: members.dateOfBirth }).from(members)
        .where(eq(members.householdId, person.householdId)));
      const refused = await create(tomorrow);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: { code: 'invalid_request', details: { fields: ['dateOfBirth'] } } });
      expect((await update({ revision: 1, dateOfBirth: tomorrow })).status).toBe(400);
      expect(await stored()).toEqual([{ firstName: person.firstName, dateOfBirth: '2102-05-05' }]);
      expect(await (await send(owner, `/api/members/${person.id}`)).json()).toMatchObject({ data: { dateOfBirth: '2102-05-05' } });
      expect((await update({ revision: 1, firstName: 'Renamed' })).status).toBe(200);
      expect(await stored()).toEqual([{ firstName: 'Renamed', dateOfBirth: '2102-05-05' }]);
      expect((await update({ revision: 2, dateOfBirth: today })).status).toBe(200);
      expect((await create(today)).ok).toBe(true);
      expect((await stored()).map(row => row.dateOfBirth)).toEqual([today, today]);
    });
  it('reads extended emergency contacts while refusing the same extension on writes', async () => {
    const contact = { name: 'Parent', relationship: null, phone: '555-0100', email: null }, emergencyContacts = [{ ...contact, future: true }];
    const person = await factory('members', gymA, { emergencyContacts });
    expect((await service.getMember(gymA, person.id)).emergencyContacts).toEqual([contact]);
    expect((await service.listMembers(gymA, { limit: 100, offset: 0 })).data.find(row => row.id === person.id)?.emergencyContacts).toEqual([contact]);
    await expect(service.updateMember(context(), person.id, { revision: 1, emergencyContacts })).rejects.toThrow();
    await expect(service.createMember(context(), { householdId: person.householdId, firstName: 'A', lastName: 'B', emergencyContacts })).rejects.toThrow();
    await service.updateMember(context(), person.id, { revision: 1, firstName: 'Renamed' });
    expect(await database.forGym(gymA, tx => tx.select({ emergencyContacts: members.emergencyContacts }).from(members).where(eq(members.id, person.id))))
      .toEqual([{ emergencyContacts }]);
  });
  it.each(staffRoles)('checks every route, including additional medical permission, for %s', async (role) => {
    for (const entry of createMembersRoutes(service, uploadsFor)) {
      const request = await requestFor(entry.definition, gymA);
      const permissions = [entry.definition.permission, ...(entry.definition.additionalPermissions ?? [])];
      const allowed = permissions.every((permission) => permission.kind === 'staff' && canStaff([role], permission.capability));
      const response = await send(staff(role), request.path, request.method, request.body);
      expect(response.status, role + ' ' + entry.id + ' ' + (response.status === 500 ? await response.text() : '')).toBe(allowed ? 200 : 403);
      if (response.ok && !request.path.endsWith('/photo')) {
        const text = await response.text();
        if (!request.path.endsWith('/medical-notes')) expect(text).not.toMatch(/medicalNotes|private health detail/);
        if (!request.path.endsWith('/staff-notes')) expect(text).not.toMatch(/staffNotes|private staff remark/);
        expect(text).not.toMatch(/pinHash|checkinCodeHash|stripeCustomerId/);
      }
    }
  });
  it('returns 404 for foreign gym resources on every resource route and rejects foreign create references', async () => {
    for (const entry of createMembersRoutes(service, uploadsFor)) {
      const request = await requestFor(entry.definition, gymB);
      if (entry.definition.path.includes('{') || entry.definition.path === '/api/members' && entry.definition.method === 'post') {
        expect((await send(staff('owner'), request.path, request.method, request.body)).status, entry.id).toBe(404);
      } else if (entry.definition.method === 'get') {
        const response = await send(staff('owner'), request.path);
        const json = await response.json();
        for (const foreignId of request.foreignIds) expect(JSON.stringify(json)).not.toContain(foreignId);
      }
    }
    const own = await routeFixture(gymA), other = await routeFixture(gymB);
    expect((await send(staff('owner'), `/api/members/${own.person.id}/tags`, 'POST', { tagId: other.tag.id })).status).toBe(404);
    expect((await send(staff('owner'), '/api/members?householdId=' + other.home.id)).status).toBe(404);
    expect((await send(staff('owner'), '/api/members?tagId=' + other.tag.id)).status).toBe(404);
  });
  it('denies household logins, signed links, devices and anonymous callers on every admin route', async () => {
    const a = await routeFixture(gymA), b = await routeFixture(gymA);
    for (const principal of [
      { kind: 'member', userId, scope: { role: 'payer', gymId: gymA, householdId: a.home.id } },
      { kind: 'member', userId, scope: { role: 'member', gymId: gymA, householdId: b.home.id, memberId: b.person.id } },
      { kind: 'signed_link', gymId: gymA, linkId: uuidv7(), householdId: a.home.id, link: { purpose: 'onboarding' } },
      { kind: 'kiosk', gymId: gymA, deviceId: uuidv7() }, { kind: 'anonymous' },
    ] satisfies Principal[]) {
      for (const entry of createMembersRoutes(service, uploadsFor)) {
        const request = await requestFor(entry.definition, gymA);
        const response = await send(server(principal), request.path, request.method, request.body);
        expect([401, 403, 404], entry.id).toContain(response.status);
      }
    }
  });
});

describe('members and households', () => {
  it('filters and pages by status, tag, household and literal search without leaking medical notes', async () => {
    const home = await service.createHousehold(context(), { name: 'Roster family' });
    const a = await service.createMember(context(), { householdId: home.id, firstName: 'Percent%name', lastName: 'Family', status: 'active' });
    await service.createMember(context(), { householdId: home.id, firstName: 'Other', lastName: 'Family', status: 'trial' });
    const tag = await service.createTag(context(), { name: uuidv7() });
    await service.addTag(context(), a.id, { tagId: tag.id }); await service.addTag(context(), a.id, { tagId: tag.id });
    const result = await service.listMembers(gymA, { householdId: home.id, status: 'active', tagId: tag.id, search: '%', limit: 1, offset: 0 });
    expect(result.data.map((row) => row.id)).toEqual([a.id]); expect(result.pagination.total).toBe(1);
    expect(await service.listMemberTags(gymA, a.id)).toHaveLength(1);
    expect(c.memberListResponseSchema.safeParse(result).success).toBe(true);
    expect(a.createdAt).toBe(clock.now().toISOString());
  });
  it('leaves erased and Cancelled members out of a check-in eligible lookup before paging, and lists everyone by default', async () => {
    const lastName = 'Eligible' + uuidv7().slice(-8), home = await factory('households', gymA);
    const person = (status: c.MemberStatus, firstName: string, anonymizedAt: Date | null = null) =>
      factory('members', gymA, { householdId: home.id, firstName, lastName, status, anonymizedAt });
    // Names sort the ineligible rows first, so a filter applied after paging would return an empty first page.
    const erased = await person('active', 'Aa', new Date()), cancelled = await person('cancelled', 'Ab');
    const eligible = [await person('active', 'Ba'), await person('frozen', 'Bb'), await person('trial', 'Bc'), await person('visitor', 'Bd')];
    await factory('members', gymB, { firstName: 'Ca', lastName, status: 'active' });
    const ids = async (query: Partial<c.MemberListQuery>) => (await service.listMembers(gymA, { search: lastName, limit: 50, offset: 0, ...query })).data.map(row => row.id);
    expect(await ids({ checkInEligible: true })).toEqual(eligible.map(row => row.id));
    const first = await service.listMembers(gymA, { search: lastName, checkInEligible: true, limit: 1, offset: 0 });
    expect(first.data.map(row => row.id)).toEqual([eligible[0]!.id]); expect(first.pagination.total).toBe(4);
    for (const query of [{}, { checkInEligible: false }]) expect(await ids(query)).toEqual([erased.id, cancelled.id, ...eligible.map(row => row.id)]);
    expect(await ids({ status: 'cancelled', checkInEligible: true })).toEqual([]);
    // The route's parsed value parses again in the service.
    expect(await ids(c.memberListQuerySchema.parse({ search: lastName, checkInEligible: 'true' }))).toEqual(eligible.map(row => row.id));
    const none = await service.listMembers(gymA, { search: 'No such ' + lastName, checkInEligible: true, limit: 50, offset: 0 });
    expect(none).toEqual({ data: [], pagination: { limit: 50, offset: 0, total: 0 } });
  });
  it('rejects stale revisions and racing edits with 409 and audits only committed mutations', async () => {
    const { person, home } = await routeFixture(gymA);
    const results = await Promise.allSettled([service.updateMember(context(), person.id, { revision: 1, firstName: 'One' }), service.updateMember(context(), person.id, { revision: 1, firstName: 'Two' })]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await send(staff('owner'), `/api/members/${person.id}`, 'PATCH', { revision: 1, firstName: 'Stale' })).status).toBe(409);
    await service.updateHousehold(context(), home.id, { revision: 1, name: 'Changed' });
    await expect(service.updateHouseholdBilling(context(), home.id, { revision: 1, billingDay: 2, familyDiscountBasisPoints: 0, collection: 'automatic' })).rejects.toBeInstanceOf(RevisionConflictError);
    const audits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.targetId, person.id)));
    expect(audits).toHaveLength(1); expect(audits[0]!.occurredAt).toEqual(clock.now());
    expect(JSON.stringify(audits)).not.toMatch(/firstName|medical|Stale/);
  });
  it('stores a household-bound keyed PIN hash, clears it, and never returns it', async () => {
    const { home } = await routeFixture(gymA);
    const saved = await service.setHouseholdPin(context(), home.id, { revision: 1, pin: '1234' });
    const [raw] = await database.forGym(gymA, (tx) => tx.select({ pin: households.pinHash }).from(households).where(eq(households.id, home.id)));
    expect(raw!.pin).toBe(hashHouseholdPin(secretA, gymA, home.id, '1234'));
    expect(verifyHouseholdPin(secretA, gymA, home.id, '1234', raw!.pin)).toBe(true);
    expect(verifyHouseholdPin(secretB, gymB, home.id, '1234', raw!.pin)).toBe(false);
    expect(verifyHouseholdPin(secretA, gymA, uuidv7(), '1234', raw!.pin)).toBe(false);
    expect(saved.data).not.toHaveProperty('pinHash'); expect(saved.data).not.toHaveProperty('pin'); expect(saved.data.pinSet).toBe(true);
    await service.setHouseholdPin(context(), home.id, { revision: 2, pin: null });
    expect(verifyHouseholdPin(secretA, gymA, home.id, '1234', null)).toBe(false);
    expect(verifyHouseholdPin(secretA, gymA, home.id, 'bad', raw!.pin)).toBe(false);
  });
  it('clears the kiosk wrong-PIN count, its time and the lock when staff set or clear the PIN', async () => {
    const { home } = await routeFixture(gymA);
    const lockState = () => database.forGym(gymA, (tx) => tx.select({ count: households.pinFailedCount, until: households.pinLockedUntil,
      failedAt: households.pinFailedAt }).from(households).where(eq(households.id, home.id)));
    const lock = () => database.forGym(gymA, (tx) => tx.update(households)
      .set({ pinFailedCount: 3, pinLockedUntil: new Date(clock.now().getTime() + 600_000), pinFailedAt: clock.now() }).where(eq(households.id, home.id)));
    await lock();
    const saved = await service.setHouseholdPin(context(), home.id, { revision: 1, pin: '4321' });
    expect(await lockState()).toEqual([{ count: 0, until: null, failedAt: null }]);
    expect(saved.data).not.toHaveProperty('pinFailedCount'); expect(saved.data).not.toHaveProperty('pinLockedUntil');
    expect(saved.data).not.toHaveProperty('pinFailedAt');
    await lock();
    await service.setHouseholdPin(context(), home.id, { revision: 2, pin: null });
    expect(await lockState()).toEqual([{ count: 0, until: null, failedAt: null }]);
  });
  describe('the kiosk\'s wrong-PIN lock for staff', () => {
    const lockState = async (id: string) => (await database.forGym(gymA, (tx) => tx.select({ count: households.pinFailedCount,
      until: households.pinLockedUntil, failedAt: households.pinFailedAt, revision: households.revision }).from(households).where(eq(households.id, id))))[0]!;
    const lockedHousehold = async () => {
      const name = 'Lockclear ' + uuidv7().slice(-8), home = await factory('households', gymA, { name });
      await factory('members', gymA, { householdId: home.id, firstName: 'Dana', lastName: name.split(' ')[0]!, status: 'active' });
      await service.setHouseholdPin(context(), home.id, { revision: 1, pin: '2468' });
      await database.forGym(gymA, (tx) => tx.update(households).set({ pinFailedCount: 2, pinFailedAt: clock.now(),
        pinLockedUntil: new Date(clock.now().getTime() + 600_000) }).where(eq(households.id, home.id)));
      return { ...home, name, revision: 2 };
    };
    it('answers the lock\'s end only while it is in force, and nothing else', async () => {
      const home = await lockedHousehold(), until = new Date(clock.now().getTime() + 600_000);
      const response = await send(staff('owner'), `/api/households/${home.id}/pin-lock`);
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ data: { lockedUntil: until.toISOString() } });
      const own = new TestClock(until), later = createMembersService({ scope: database.forGym, clock: own });
      expect(await later.getHouseholdPinLock(gymA, home.id)).toEqual({ data: { lockedUntil: null } });
      own.advance(1);
      expect(await later.getHouseholdPinLock(gymA, home.id)).toEqual({ data: { lockedUntil: null } });
      const open = await factory('households', gymA);
      expect(await service.getHouseholdPinLock(gymA, open.id)).toEqual({ data: { lockedUntil: null } });
      await expect(service.getHouseholdPinLock(gymB, home.id)).rejects.toMatchObject({ code: 'not_found' });
    });
    it('clears the lock with the household\'s revision, audits it, and lets the right PIN check in again', async () => {
      const home = await lockedHousehold(), until = new Date(clock.now().getTime() + 600_000);
      const kiosk = createKioskCheckin({ scope: database.forGym, clock, pinSecret: async () => secretA });
      expect(await kiosk.lookup(gymA, { name: home.name, pin: '2468' })).toEqual({ status: 'see_front_desk' });
      const stale = await send(staff('owner'), `/api/households/${home.id}/pin-lock/clear`, 'POST', { revision: home.revision - 1 });
      expect(stale.status).toBe(409);
      expect(await lockState(home.id)).toMatchObject({ count: 2, until, revision: home.revision });
      const response = await send(staff('owner'), `/api/households/${home.id}/pin-lock/clear`, 'POST', { revision: home.revision });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({ data: { id: home.id, pinSet: true, revision: home.revision + 1 } });
      expect(text).not.toMatch(/pinFailed|pinLocked|lockedUntil|pinHash/);
      expect(await lockState(home.id)).toEqual({ count: 0, until: null, failedAt: null, revision: home.revision + 1 });
      const audits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents)
        .where(and(eq(auditEvents.targetId, home.id), eq(auditEvents.action, 'household.pin_lock.cleared'))));
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actorKind: 'user', actorUserId: userId, targetType: 'household', occurredAt: clock.now(),
        before: { lockedUntil: until.toISOString() } });
      expect((await kiosk.lookup(gymA, { name: home.name, pin: '2468' })).status).toBe('select_member');
    });
    it('succeeds on a household with no lock', async () => {
      const home = await factory('households', gymA);
      const cleared = await service.clearHouseholdPinLock(context(), home.id, { revision: 1 });
      expect(cleared.data).toMatchObject({ id: home.id, revision: 2 });
      const audits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents)
        .where(and(eq(auditEvents.targetId, home.id), eq(auditEvents.action, 'household.pin_lock.cleared'))));
      expect(audits).toMatchObject([{ actorKind: 'system', before: { lockedUntil: null } }]);
      await expect(service.clearHouseholdPinLock(context(gymB), home.id, { revision: 2 })).rejects.toMatchObject({ code: 'not_found' });
    });
  });
  it('says whether a PIN is set, and when another household of the gym shares it, without naming it or returning a hash', async () => {
    // A fresh gym, so other tests' PINs can't count as shared.
    const gymId = uuidv7(); await factory('gyms', gymId);
    const owner = server({ kind: 'staff', userId, gymId, roles: ['owner'] }, gymId);
    const first = await factory('households', gymId), second = await factory('households', gymId);
    const responses: string[] = [];
    const call = async (path: string, method = 'GET', body?: unknown) => {
      const response = await send(owner, path, method, body); const text = await response.text(); responses.push(text);
      expect(response.status, path).toBe(200); return JSON.parse(text) as { data: { pinSet: boolean; revision: number }; sharedPin?: boolean };
    };
    expect((await call(`/api/households/${first.id}`)).data.pinSet).toBe(false);
    const saved = await call(`/api/households/${first.id}/pin`, 'PUT', { revision: 1, pin: '1234' });
    expect(saved).toMatchObject({ data: { pinSet: true }, sharedPin: false });
    const [firstStored] = await database.forGym(gymId, (tx) => tx.select({ pin: households.pinHash }).from(households).where(eq(households.id, first.id)));
    expect((await call(`/api/households/${first.id}`)).data.pinSet).toBe(true);
    expect((await call(`/api/households/${second.id}`)).data.pinSet).toBe(false);
    const shared = await call(`/api/households/${second.id}/pin`, 'PUT', { revision: 1, pin: '1234' });
    expect(shared).toMatchObject({ data: { pinSet: true }, sharedPin: true });
    expect(Object.keys(shared).sort()).toEqual(['data', 'sharedPin']);
    const [stored] = await database.forGym(gymId, (tx) => tx.select({ pin: households.pinHash }).from(households).where(eq(households.id, second.id)));
    expect(verifyHouseholdPin(secretB, gymId, second.id, '1234', stored!.pin)).toBe(true);
    const changed = await call(`/api/households/${second.id}/pin`, 'PUT', { revision: shared.data.revision, pin: '5678' });
    expect(changed).toMatchObject({ data: { pinSet: true }, sharedPin: false });
    const [changedStored] = await database.forGym(gymId, (tx) => tx.select({ pin: households.pinHash }).from(households).where(eq(households.id, second.id)));
    const cleared = await call(`/api/households/${first.id}/pin`, 'PUT', { revision: saved.data.revision, pin: null });
    expect(cleared).toMatchObject({ data: { pinSet: false }, sharedPin: false });
    expect((await call(`/api/households/${first.id}`)).data.pinSet).toBe(false);
    expect((await call(`/api/households?limit=50`) as unknown as { data: { id: string; pinSet: boolean }[] }).data
      .map((home) => [home.id, home.pinSet]).sort()).toEqual([[first.id, false], [second.id, true]].sort());
    for (const text of responses) { expect(text).not.toMatch(/pinHash|pin_hash/); for (const hash of [firstStored!.pin, stored!.pin, changedStored!.pin]) expect(text).not.toContain(hash!); }
    // The shared-PIN answer names only the household it saved.
    expect(JSON.stringify(shared)).not.toContain(first.id);
    // Another gym's staff can't set or probe this gym's household PINs.
    expect((await send(staff('owner'), `/api/households/${first.id}/pin`, 'PUT', { revision: 1, pin: '1234' })).status).toBe(404);
    const audits = await database.forGym(gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'household.pin.updated')));
    expect(audits).toHaveLength(4);
    expect(JSON.stringify(audits)).not.toMatch(/pinHash|pin_hash|sharedPin/);
    for (const hash of [firstStored!.pin, stored!.pin, changedStored!.pin]) {
      expect(hash).not.toBeNull();
      expect(JSON.stringify(audits)).not.toContain(hash!);
    }
    // Generated IDs can contain a PIN's digits, so UUID values are left out of that check.
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const values = JSON.stringify(audits,
      (_key, value: unknown) => typeof value === 'string' && uuid.test(value) ? undefined : value);
    expect(values).not.toMatch(/1234|5678/);
  });
  it('deletes unused households and tags with revision guards while retaining households with member or invoice references', async () => {
    const home = await service.createHousehold(context(), { name: 'Empty' });
    // A Stripe customer link (its customer since cleared) goes with the household, and stays when the delete is refused.
    await factory('householdStripeCustomers', gymA, { householdId: home.id, customerId: 'cus_cleared', linkSource: 'matched' });
    const customerLinks = () => database.forGym(gymA, (tx) => tx.select().from(householdStripeCustomers).where(eq(householdStripeCustomers.householdId, home.id)));
    await expect(service.deleteHousehold(context(), home.id, 2)).rejects.toBeInstanceOf(RevisionConflictError);
    expect(await customerLinks()).toHaveLength(1);
    await service.deleteHousehold(context(), home.id, 1);
    expect(await customerLinks()).toEqual([]);
    await expect(service.getHousehold(gymA, home.id)).rejects.toMatchObject({ code: 'not_found' });
    const fixture = await routeFixture(gymA);
    await expect(service.deleteHousehold(context(), fixture.home.id, 1)).rejects.toMatchObject({ code: 'conflict' });
    await service.addTag(context(), fixture.person.id, { tagId: fixture.tag.id });
    await expect(service.deleteTag(context(), fixture.tag.id, 2)).rejects.toBeInstanceOf(RevisionConflictError);
    expect(await service.listMemberTags(gymA, fixture.person.id)).toHaveLength(1);
    await service.deleteTag(context(), fixture.tag.id, 1);
    expect(await service.listMemberTags(gymA, fixture.person.id)).toHaveLength(0);
  });
  it('anonymizes PII and revokes access while retaining invoice, invoice-line and attendance IDs', async () => {
    const consent = { phoneE164: '+12025550123', smsNoticesConsentAt: clock.now(), smsNoticesConsentSource: 'portal' };
    const home = await factory('households', gymA, { name: 'Private family', email: 'private@example.test', phone: '123', address: { line1: 'Private street' }, pinHash: 'a'.repeat(64) });
    const person = await factory('members', gymA, { householdId: home.id, firstName: 'Private', lastName: 'Person', email: 'person@example.test', phone: '555', dateOfBirth: '2000-01-01', medicalNotes: 'Private condition', emergencyContacts: [{ name: 'Private contact' }], checkinCodeHash: 'b'.repeat(64) });
    await database.forGym(gymA, async tx => {
      await tx.update(members).set({ ...consent, smsAnnouncementsConsentAt: clock.now(), smsAnnouncementsConsentSource: 'join' }).where(eq(members.id, person.id));
      await tx.update(households).set(consent).where(eq(households.id, home.id));
    });
    const invoice = await factory('invoices', gymA, { householdId: home.id });
    const line = await factory('invoiceLineItems', gymA, { householdId: home.id, invoiceId: invoice.id });
    const attendance = await factory('attendances', gymA, { memberId: person.id });
    const promotion = await factory('memberRanks', gymA, { memberId: person.id, notes: 'Private Person, 555-0100, asthma', certificateNumber: 'REG-PRIVATE-1' });
    const otherPromotion = await factory('memberRanks', gymA, { notes: 'Someone else', certificateNumber: 'REG-OTHER-2' });
    // The languages the member and their lead chose go too; another person keeps theirs.
    await database.forGym(gymA, tx => tx.update(members).set({ language: 'pt-BR' }).where(eq(members.id, person.id)));
    const lead = await factory('leads', gymA, { memberId: person.id, language: 'pt-BR', lostReason: 'Private Person moved' });
    const neighbour = await factory('members', gymA, { language: 'pt-BR' });
    const otherLead = await factory('leads', gymA, { memberId: neighbour.id, language: 'pt-BR' });
    const signatureKey = gymA + '/waivers/' + uuidv7();
    await (await uploadsFor(gymA)).put(signatureKey, png, 'image/png');
    await factory('waiverSignatures', gymA, { memberId: person.id, signatureImageKey: signatureKey });
    const otherWaiver = await factory('waiverSignatures', gymA);
    await factory('householdUsers', gymA, { householdId: home.id, userId, scope: 'payer', memberId: person.id });
    const signed = await factory('signedLinks', gymA, { householdId: home.id, purpose: 'onboarding' });
    // Supply valid contacts before uploading; the fixture intentionally exercises scrubbing JSON too.
    await database.forGym(gymA, (tx) => tx.update(members).set({ emergencyContacts: [{ name: 'Private contact', phone: '123', email: null, relationship: null }] }).where(eq(members.id, person.id)));
    const uploaded = await photos.upload(context(), person.id, 1, png, 'image/png');
    const jobs = new FakeJobs(clock);
    const { member: saved, files } = await service.eraseMember(context(), person.id, { revision: uploaded.revision }, erasureQueue(jobs));
    expect(files).toEqual([uploaded.photoKey, signatureKey]);
    // The photo and signature image are marked deleted by the release job the erasure committed.
    const release = createErasureJobs({ uploadsFor }).find(job => job.id === releaseErasedFilesJob)!;
    for (const job of jobs.jobs.filter(job => job.name === releaseErasedFilesJob))
      await release.handler(job.payload, { jobId: 'release', gymId: gymA, timezone: 'UTC', attempt: 1, clock });
    expect(saved.id).toBe(person.id); expect(saved.anonymizedAt).toEqual(expect.any(String));
    const raw = await database.forGym(gymA, async (tx) => ({ member: (await tx.select().from(members).where(eq(members.id, person.id)))[0]!,
      home: (await tx.select().from(households).where(eq(households.id, home.id)))[0]!,
      invoice: await tx.select().from(invoices).where(eq(invoices.id, invoice.id)), line: await tx.select().from(invoiceLineItems).where(eq(invoiceLineItems.id, line.id)),
      attendance: await tx.select().from(attendances).where(eq(attendances.id, attendance.id)), users: await tx.select().from(householdUsers).where(eq(householdUsers.householdId, home.id)),
      signed: (await tx.select().from(signedLinks).where(eq(signedLinks.id, signed.id)))[0]!,
      promotions: await tx.select().from(memberRanks).where(inArray(memberRanks.id, [promotion.id, otherPromotion.id])),
      waivers: await tx.select().from(waiverSignatures),
      neighbour: (await tx.select().from(members).where(eq(members.id, neighbour.id)))[0]!,
      leads: await tx.select().from(leads).where(inArray(leads.id, [lead.id, otherLead.id])) }));
    expect(raw.member).toMatchObject({ email: null, phone: null, dateOfBirth: null, medicalNotes: null, emergencyContacts: [], photoKey: null, checkinCodeHash: null, status: 'cancelled' });
    expect(saved.language).toBeNull(); expect(raw.member.language).toBeNull();
    expect(raw.leads).toEqual(expect.arrayContaining([{ ...lead, language: null, lostReason: null }, otherLead]));
    expect(raw.neighbour.language).toBe('pt-BR');
    expect(raw.home).toMatchObject({ name: 'Anonymized household', email: null, phone: null, address: {}, pinHash: null });
    expect(raw.member).toMatchObject({ phoneE164: null, smsNoticesConsentAt: null, smsNoticesConsentSource: null, smsAnnouncementsConsentAt: null, smsAnnouncementsConsentSource: null });
    expect(raw.home).toMatchObject({ phoneE164: null, smsNoticesConsentAt: null, smsNoticesConsentSource: null });
    expect(raw.invoice[0]).toEqual(invoice); expect(raw.line[0]).toEqual(line); expect(raw.attendance[0]).toEqual(attendance);
    expect(raw.users).toHaveLength(0); expect(raw.signed.revokedAt).toEqual(clock.now());
    // Promotion history is kept with its rank and date; only its free text and certificate number are cleared, and only for
    // this member. The revision moves on, so an edit opened before the erasure can't write them back.
    expect(raw.promotions).toEqual(expect.arrayContaining([{ ...promotion, notes: null, certificateNumber: null,
      credentialOverrideReason: null, revision: promotion.revision + 1 }, otherPromotion]));
    // Signed waivers are erased with the member (rows and signature image); other members keep theirs.
    expect(raw.waivers.map((waiver) => waiver.id)).toEqual([otherWaiver.id]);
    expect((await (await uploadsFor(gymA)).head(signatureKey))!.deletedAt).toEqual(clock.now());
    expect((await (await uploadsFor(gymA)).head(uploaded.photoKey!))!.deletedAt).toEqual(clock.now());
    await expect(service.updateMedicalNotes(context(), person.id, { revision: saved.revision, medicalNotes: 'restore' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(photos.read(gymA, person.id)).rejects.toMatchObject({ code: 'not_found' });
  });
  it('preserves another household member and shared contacts while clearing the shared PIN', async () => {
    const { home, person } = await routeFixture(gymA);
    const consent = { phoneE164: '+12025550123', smsNoticesConsentAt: clock.now(), smsNoticesConsentSource: 'portal' };
    await database.forGym(gymA, tx => tx.update(households).set(consent).where(eq(households.id, home.id)));
    const sibling = await factory('members', gymA, { householdId: home.id });
    await service.eraseMember(context(), person.id, { revision: 1 }, erasureQueue());
    expect(await service.getHousehold(gymA, home.id)).toMatchObject({ name: home.name });
    expect((await database.forGym(gymA, tx => tx.select().from(households).where(eq(households.id, home.id))))[0]).toMatchObject(consent);
    expect(await service.getMember(gymA, sibling.id)).toMatchObject({ firstName: sibling.firstName });
  });
  /** A household of two adults whose contact name and phone are the first's, and a same-named household elsewhere in `gymId`. */
  async function sharedHousehold(gymId: string, contact: Record<string, unknown> = {}) {
    const details = { phone: '(202) 555-0177', phoneE164: '+12025550177' };
    const home = await factory('households', gymId, { name: ' dana  SILVA', ...details, address: { line1: '1 Shared street' },
      smsNoticesConsentAt: clock.now(), smsNoticesConsentSource: 'portal', ...contact });
    const erased = await factory('members', gymId, { householdId: home.id, firstName: 'Dana', lastName: 'Silva', phone: '2025550177', phoneE164: '+12025550177' });
    const partner = await factory('members', gymId, { householdId: home.id, firstName: 'Robin', lastName: 'Silva', phone: '2025550188', phoneE164: '+12025550188' });
    const elsewhere = await factory('households', gymId, { name: 'Dana Silva', ...details, smsNoticesConsentAt: clock.now(), smsNoticesConsentSource: 'portal' });
    return { home, erased, partner, elsewhere };
  }
  const homeRow = async (gymId: string, id: string) => (await database.forGym(gymId, tx => tx.select().from(households).where(eq(households.id, id))))[0]!;
  const memberRow = async (gymId: string, id: string) => (await database.forGym(gymId, tx => tx.select().from(members).where(eq(members.id, id))))[0]!;
  it('clears the household contact name and phone that are the erased adult\'s, and nobody else\'s', async () => {
    const own = await sharedHousehold(gymA), foreign = await sharedHousehold(gymB);
    await service.eraseMember(context(), own.erased.id, { revision: 1 }, erasureQueue());
    const cleared = await homeRow(gymA, own.home.id);
    expect(cleared).toMatchObject({ name: 'Anonymized household', phone: null, phoneE164: null, smsNoticesConsentAt: null, smsNoticesConsentSource: null,
      address: { line1: '1 Shared street' } });
    // The other adult, a household of the same name and phone, and another gym's household and members are untouched.
    expect(await memberRow(gymA, own.partner.id)).toEqual(own.partner);
    expect(await homeRow(gymA, own.elsewhere.id)).toEqual(own.elsewhere);
    expect(await homeRow(gymB, foreign.home.id)).toEqual(foreign.home);
    expect(await memberRow(gymB, foreign.erased.id)).toEqual(foreign.erased);
    const events = await database.forGym(gymA, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, own.home.id)));
    expect(events.find(event => event.action === 'household.pin.cleared')?.after).toEqual({ contactNameCleared: true, contactPhoneCleared: true });
    expect(events.map(event => event.action)).toContain('household.sms_consent_changed');
    expect(JSON.stringify(events)).not.toMatch(/Silva|2025550177|555-0177/i);
  });
  it('matches a phone stored without its international form by its digits', async () => {
    const own = await sharedHousehold(gymA, { name: 'Silva family', phone: '555 01-77', phoneE164: null, smsNoticesConsentAt: null, smsNoticesConsentSource: null });
    await database.forGym(gymA, tx => tx.update(members).set({ phone: '5550177', phoneE164: null }).where(eq(members.id, own.erased.id)));
    await service.eraseMember(context(), own.erased.id, { revision: 1 }, erasureQueue());
    expect(await homeRow(gymA, own.home.id)).toMatchObject({ name: 'Silva family', phone: null });
  });
  it('keeps the contact\'s phone and text consent when a child who shares the number is erased, and clears them with the contact', async () => {
    // As joining online stores a family: the contact's phone on every member.
    const own = await sharedHousehold(gymA), child = await factory('members', gymA, { householdId: own.home.id, firstName: 'Kit', lastName: 'Silva',
      phone: own.home.phone, phoneE164: own.home.phoneE164 });
    const sibling = await factory('members', gymA, { householdId: own.home.id, firstName: 'Max', lastName: 'Silva', phone: own.home.phone, phoneE164: own.home.phoneE164 });
    await service.eraseMember(context(), child.id, { revision: 1 }, erasureQueue());
    expect(await homeRow(gymA, own.home.id)).toEqual({ ...own.home, pinHash: null, revision: own.home.revision + 1 });
    await service.eraseMember(context(), own.erased.id, { revision: 1 }, erasureQueue());
    expect(await homeRow(gymA, own.home.id)).toMatchObject({ name: 'Anonymized household', phone: null, phoneE164: null, smsNoticesConsentAt: null });
    expect(await memberRow(gymA, sibling.id)).toEqual(sibling);
  });
  it('keeps household contact details that aren\'t the erased adult\'s', async () => {
    const own = await sharedHousehold(gymA, { name: 'Robin Silva', phone: '(202) 555-0188', phoneE164: '+12025550188' });
    await service.eraseMember(context(), own.erased.id, { revision: 1 }, erasureQueue());
    expect(await homeRow(gymA, own.home.id)).toEqual({ ...own.home, pinHash: null, revision: own.home.revision + 1 });
    const [event] = await database.forGym(gymA, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.targetId, own.home.id), eq(auditEvents.action, 'household.pin.cleared'))));
    expect(event!.after).toBeNull();
  });
  it('clears why staff overrode a credential requirement for the erased member\'s visits and promotions only', async () => {
    const own = await sharedHousehold(gymA), foreign = await sharedHousehold(gymB);
    const reason = { credentialOverrideReason: 'Dana showed the renewal on paper' };
    const seeded = async (gymId: string, memberId: string) => ({ visit: await factory('attendances', gymId, { memberId, ...reason }),
      promotion: await factory('memberRanks', gymId, { memberId, ...reason }) });
    const erased = await seeded(gymA, own.erased.id), partner = await seeded(gymA, own.partner.id);
    const stranger = await seeded(gymA, (await factory('members', gymA)).id), other = await seeded(gymB, foreign.erased.id);
    await service.eraseMember(context(), own.erased.id, { revision: 1 }, erasureQueue());
    const read = (gymId: string, row: typeof erased) => database.forGym(gymId, async tx => ({
      visit: (await tx.select().from(attendances).where(eq(attendances.id, row.visit.id)))[0],
      promotion: (await tx.select().from(memberRanks).where(eq(memberRanks.id, row.promotion.id)))[0] }));
    expect(await read(gymA, erased)).toEqual({ visit: { ...erased.visit, credentialOverrideReason: null },
      promotion: { ...erased.promotion, credentialOverrideReason: null, revision: erased.promotion.revision + 1 } });
    for (const [gymId, kept] of [[gymA, partner], [gymA, stranger], [gymB, other]] as const) expect(await read(gymId, kept)).toEqual(kept);
  });
  it.each([false, true])('revokes billing only when erasing the last member (another member: %s)', async another => {
    const { home, person } = await routeFixture(gymA);
    const customerId = 'cus_erase_' + home.id;
    await database.forGym(gymA, tx => tx.update(households).set({ stripeCustomerId: customerId }).where(eq(households.id, home.id)));
    if (another) await factory('members', gymA, { householdId: home.id });
    const card = await factory('paymentMethods', gymA, { householdId: home.id, isDefault: true });
    const revoked = await factory('paymentMethods', gymA, { householdId: home.id, revokedAt: new Date('2026-01-01Z') });
    const bill = async (householdId: string, status: string) => factory('invoices', gymA, { householdId, status,
      number: await database.forGym(gymA, tx => allocateInvoiceNumber(tx, gymA)) });
    const bills = await Promise.all(['open', 'past_due', 'paid', 'void'].map(status => bill(home.id, status)));
    const other = await routeFixture(gymA), otherCard = await factory('paymentMethods', gymA, { householdId: other.home.id, isDefault: true });
    const otherBill = await bill(other.home.id, 'open');
    const foreign = await routeFixture(gymB), foreignCard = await factory('paymentMethods', gymB, { householdId: foreign.home.id, isDefault: true });
    await expect(service.eraseMember(context(gymB), person.id, { revision: 1 }, erasureQueue())).rejects.toMatchObject({ code: 'not_found' });
    const jobs = new FakeJobs(clock), erased = await service.eraseMember(context(), person.id, { revision: 1 }, erasureQueue(jobs));
    expect(erased.revokedCards).toEqual(another ? [] : [{ id: card.id, processorId: card.processorId }]);
    expect(erased.erasedCustomerId).toBe(another ? null : customerId);
    // Only the card this erasure revoked gets a detach job, committed with it; the earlier revoked card already had its own.
    expect(jobs.jobs.filter(job => job.name === detachJob).map(job => job.payload))
      .toEqual(another ? [] : [{ paymentMethodId: card.id, redactBillingDetails: true, customerId }]);
    expect(jobs.jobs.filter(job => job.name === redactCustomerJob).map(job => job.payload)).toEqual(another ? [] : [{ customerId }]);
    const state = await database.forGym(gymA, async tx => ({
      home: (await tx.select().from(households).where(eq(households.id, home.id)))[0]!,
      cards: await tx.select().from(paymentMethods).where(inArray(paymentMethods.id, [card.id, revoked.id, otherCard.id])),
      bills: await tx.select().from(invoices).where(inArray(invoices.id, [...bills.map(bill => bill.id), otherBill.id])),
    }));
    expect(state.home.stripeCustomerId).toBe(another ? customerId : null);
    expect(state.cards.find(row => row.id === card.id)).toMatchObject({ revokedAt: another ? null : clock.now(), isDefault: another });
    expect(state.cards).toEqual(expect.arrayContaining([revoked, otherCard]));
    for (const bill of bills) expect(state.bills.find(row => row.id === bill.id)!.needsReview).toBe(!another && ['open', 'past_due'].includes(bill.status));
    expect(state.bills).toContainEqual(otherBill);
    expect(await database.forGym(gymB, tx => tx.select().from(paymentMethods).where(eq(paymentMethods.id, foreignCard.id)))).toEqual([foreignCard]);
  });
  it('cancels upcoming booked and waitlisted places under their session locks, keeps past bookings, and clears only the erased staff link', async () => {
    const { person } = await routeFixture(gymA), other = await routeFixture(gymA);
    const upcoming = { startsAt: new Date('2026-11-01T18:00:00Z'), endsAt: new Date('2026-11-01T19:00:00Z') };
    const sessions = await Promise.all([factory('classSessions', gymA, upcoming), factory('classSessions', gymA, upcoming)]);
    const bookings = await Promise.all(sessions.map((session, index) => factory('classBookings', gymA, { sessionId: session.id, memberId: person.id,
      bookedBy: userId, status: index ? 'waitlisted' : 'booked', waitlistPosition: index ? 1 : null })));
    // A session that has started (the factory default is in January) keeps its booking as history.
    const past = await factory('classBookings', gymA, { sessionId: (await factory('classSessions', gymA)).id, memberId: person.id, bookedBy: userId, status: 'booked' });
    const waiting = await factory('classBookings', gymA, { sessionId: sessions[1]!.id, memberId: other.person.id, bookedBy: userId, status: 'waitlisted', waitlistPosition: 2 });
    const profile = await factory('staffProfiles', gymA, { memberId: person.id });
    const otherProfile = await factory('staffProfiles', gymA, { memberId: other.person.id });
    // Serialize a concurrent capacity writer with erasure using the same session lock.
    await Promise.all([
      service.eraseMember(context(), person.id, { revision: 1 }, erasureQueue()),
      database.forGym(gymA, async tx => { await tx.select().from(classSessions).where(eq(classSessions.id, sessions[0]!.id)).for('update'); }),
    ]);
    const state = await database.forGym(gymA, async tx => ({
      bookings: await tx.select().from(classBookings).where(inArray(classBookings.id, [...bookings.map(row => row.id), waiting.id, past.id])),
      staff: await tx.select().from(staffProfiles).where(inArray(staffProfiles.id, [profile.id, otherProfile.id])),
    }));
    for (const booking of bookings) expect(state.bookings.find(row => row.id === booking.id)).toMatchObject({ status: 'cancelled', waitlistPosition: null, cancelledAt: clock.now() });
    expect(state.bookings).toContainEqual(waiting);
    expect(state.bookings).toContainEqual(past);
    expect(state.staff.find(row => row.id === profile.id)!.memberId).toBeNull();
    expect(state.staff).toContainEqual(otherProfile);
  });
  it.each([false, true])('detaches all revoked cards after commit and logs a failed attempt, which its committed job retries (failure: %s)', async failure => {
    const { home, person } = await routeFixture(gymA);
    const cards = await Promise.all([1, 2].map(() => factory('paymentMethods', gymA, { householdId: home.id, processorId: 'pm_erase_' + uuidv7().replaceAll('-', '') })));
    const payments = new FakePayments(gymA, clock), jobs = new FakeJobs(clock);
    payments.seedCustomer({ id: 'cus_erasure', email: 'payer@example.test' });
    for (const card of cards) {
      payments.recordPaymentMethod({ id: card.processorId, customerId: 'cus_erasure', last4: '4242', expiresMonth: 12, expiresYear: 2030 });
      payments.setBillingDetails(card.processorId, { name: 'Pat Payer', email: 'payer@example.test', phone: '+15555550100' });
    }
    const detachCard = vi.fn(async (gymId: string, processorId: string, options?: DetachOptions) => {
      expect(gymId).toBe(gymA);
      expect((await service.getMember(gymId, person.id)).anonymizedAt).not.toBeNull();
      expect((await database.forGym(gymA, tx => tx.select().from(paymentMethods).where(eq(paymentMethods.householdId, home.id)))).every(card => card.revokedAt)).toBe(true);
      if (failure && processorId === cards[0]!.processorId) throw Object.assign(new Error('Provider unavailable'), { statusCode: 503 });
      await payments.detachPaymentMethod(processorId, options);
    });
    const app = new OpenAPIHono<RequestEnvironment>();
    app.use('*', async (ctx, next) => { ctx.set('context', { principal: { kind: 'staff', gymId: gymA, userId, roles: ['owner'] }, gym: { gymId: gymA, timezone: 'UTC', enabledModules: new Set() }, requestId: 'erase', clock }); await next(); });
    const errors: unknown[] = [];
    app.onError((error, ctx) => { errors.push(error); return errorHandler(error, ctx); });
    createServerRegistry({ routes: createMembersRoutes(service, uploadsFor, { detachCard, jobs, clock, scope: database.forGym }) }).mount(app, authorize, new Set());
    const logs: unknown[] = [], previousLog = setLogSink(entry => { logs.push(JSON.parse(entry)); });
    try {
      // The erasure has committed; a queued retry makes a provider outage a logged warning, not a failed request.
      expect((await send(app, `/api/members/${person.id}/anonymize`, 'POST', { revision: 1 })).status, String(errors[0])).toBe(200);
    } finally { setLogSink(previousLog); }
    expect(detachCard).toHaveBeenCalledTimes(2);
    // An erasure clears each card's billing details before it detaches the card; the failed card keeps them until its retry.
    for (const card of cards) expect(detachCard).toHaveBeenCalledWith(gymA, card.processorId, { redactBillingDetails: true });
    expect(payments.billingDetails(cards[1]!.processorId)).toBeUndefined();
    expect(payments.billingDetails(cards[0]!.processorId)).toEqual(failure ? { name: 'Pat Payer', email: 'payer@example.test', phone: '+15555550100' } : undefined);
    const detaches = jobs.jobs.filter(job => job.name === detachJob);
    expect(detaches).toHaveLength(2);
    expect(detaches.map(job => job.payload)).toEqual(expect.arrayContaining(cards.map(card => ({ paymentMethodId: card.id, redactBillingDetails: true }))));
    expect(logs.filter(entry => (entry as { event?: string }).event === 'members.erasure.detach_failed')).toEqual(failure ? [expect.objectContaining({ event: 'members.erasure.detach_failed', gymId: gymA, memberId: person.id, paymentMethodId: cards[0]!.id })] : []);
    expect(JSON.stringify(logs)).not.toContain('Provider unavailable');
    const stored = await database.forGym(gymA, tx => tx.select().from(paymentMethods).where(eq(paymentMethods.householdId, home.id)));
    expect(stored.every(card => card.revokedAt && !card.isDefault)).toBe(true);
    // Before any detach job runs, immediately detached cards list as finished and a failed detach stays pending.
    const listed = (await createPaymentService({ scope: database.forGym, clock }).listPaymentMethods(gymA, home.id, {})).data;
    expect(listed.find(card => card.id === cards[1]!.id)).toMatchObject({ removal: 'finished' });
    expect(listed.find(card => card.id === cards[0]!.id)).toMatchObject({ removal: failure ? 'pending' : 'finished' });
    const detachedAudits = await database.forGym(gymA, tx => tx.select().from(auditEvents).where(and(
      eq(auditEvents.action, cardDetachedAction), inArray(auditEvents.targetId, cards.map(card => card.id)))));
    expect(detachedAudits.map(row => row.targetId).sort()).toEqual((failure ? [cards[1]!.id] : cards.map(card => card.id)).sort());
  });
  it('succeeds and logs when recording an immediate erasure detach fails, leaving the card pending for the job', async () => {
    const { home, person } = await routeFixture(gymA);
    const card = await factory('paymentMethods', gymA, { householdId: home.id, processorId: 'pm_erase_rec_' + uuidv7().replaceAll('-', '') });
    const jobs = new FakeJobs(clock), detachCard = vi.fn(async () => undefined);
    const failingScope: typeof database.forGym = async () => { throw new Error('audit transaction failed'); };
    const app = erasureServer({ detachCard, jobs, clock, scope: failingScope });
    const logs: { event?: string; gymId?: string; memberId?: string; paymentMethodId?: string }[] = [];
    const previousLog = setLogSink(entry => { logs.push(JSON.parse(entry)); });
    try {
      expect((await send(app, `/api/members/${person.id}/anonymize`, 'POST', { revision: 1 })).status).toBe(200);
    } finally { setLogSink(previousLog); }
    expect(detachCard).toHaveBeenCalledExactlyOnceWith(gymA, card.processorId, { redactBillingDetails: true });
    expect(logs.filter(entry => entry.event === 'members.erasure.detach_record_failed')).toEqual([expect.objectContaining({
      event: 'members.erasure.detach_record_failed', gymId: gymA, memberId: person.id, paymentMethodId: card.id,
    })]);
    expect(JSON.stringify(logs)).not.toContain('audit transaction failed');
    const listed = (await createPaymentService({ scope: database.forGym, clock }).listPaymentMethods(gymA, home.id, {})).data;
    expect(listed.find(row => row.id === card.id)).toMatchObject({ removal: 'pending' });
  });
  it.each([false, true])('redacts the last member\'s provider customer after commit and retries it from a queued job (failure: %s)', async failure => {
    const { home, person } = await routeFixture(gymA), customerId = 'cus_redact_' + uuidv7().replaceAll('-', '');
    await database.forGym(gymA, tx => tx.update(households).set({ stripeCustomerId: customerId }).where(eq(households.id, home.id)));
    const payments = new FakePayments(gymA, clock), jobs = new FakeJobs(clock);
    const details = { phone: '+15555550100', description: 'Payer, Tuesday class', address: { line1: '1 Mat Road' }, shipping: { name: 'Payer' } };
    payments.seedCustomer({ id: customerId, email: 'payer@example.test', ...details });
    const redactCustomer = vi.fn(async (gymId: string, id: string) => {
      expect(gymId).toBe(gymA);
      // Redaction runs only after the erasure, which cleared the local customer ID, has committed.
      expect((await database.forGym(gymA, tx => tx.select().from(households).where(eq(households.id, home.id))))[0]!.stripeCustomerId).toBeNull();
      if (failure) throw new Error('Provider unavailable');
      await payments.redactCustomer(id);
    });
    const app = erasureServer({ redactCustomer, jobs });
    const logs: unknown[] = [], previousLog = setLogSink(entry => { logs.push(JSON.parse(entry)); });
    try {
      expect((await send(app, `/api/members/${person.id}/anonymize`, 'POST', { revision: 1 })).status).toBe(200);
    } finally { setLogSink(previousLog); }
    expect(redactCustomer).toHaveBeenCalledExactlyOnceWith(gymA, customerId, { immediate: true });
    const cleared = { phone: null, description: null, address: null, shipping: null, individualName: null, businessName: null, customFields: null, taxIds: [] };
    expect(payments.customer(customerId)).toEqual(failure ? { name: null, email: 'payer@example.test', ...details, individualName: null, businessName: null, customFields: null, taxIds: [] }
      : { name: 'Erased member', email: null, ...cleared });
    expect(jobs.jobs.map(job => job.name)).toEqual([redactCustomerJob, removeErasedLoginsJob]);
    expect(jobs.jobs[0]!.payload).toEqual({ customerId });
    // The job redacts once more, a minute after the inline attempt.
    expect(jobs.jobs[0]!.runAt.getTime()).toBe(clock.now().getTime() + 60_000);
    expect(logs.filter(entry => (entry as { event?: string }).event === 'members.erasure.redact_failed'))
      .toEqual(failure ? [expect.objectContaining({ gymId: gymA, memberId: person.id })] : []);
    expect(JSON.stringify(logs)).not.toContain(customerId);
    // The erasure's audit keeps the cleared customer ID (not personal data) as a durable record for redaction.
    expect((await database.forGym(gymA, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.action, 'household.anonymized'),
      eq(auditEvents.targetId, home.id)))))[0]!.before).toEqual({ stripeCustomerId: customerId });
    // The retry needs only the job's payload: the household no longer stores the customer ID. It is safe to repeat.
    const [job] = createErasureJobs({ redactCustomer: (_gymId, id) => payments.redactCustomer(id) });
    for (let run = 1; run <= 2; run++) await job!.handler(jobs.jobs[0]!.payload, { jobId: 'redact', gymId: gymA, timezone: 'UTC', attempt: run, clock });
    expect(payments.customer(customerId)).toEqual({ name: 'Erased member', email: null, ...cleared });
    // A customer already deleted at the provider (or never there) counts as redacted.
    await expect(job!.handler({ customerId: 'cus_gone' }, { jobId: 'redact', gymId: gymA, timezone: 'UTC', attempt: 1, clock })).resolves.toBeUndefined();
    for (const payload of [{}, { customerId: '../cus_x' }]) await expect(job!.handler(payload,
      { jobId: 'redact', gymId: gymA, timezone: 'UTC', attempt: 1, clock })).rejects.toThrow();
  });
  it('keeps the provider customer untouched while another household member remains', async () => {
    const { home, person } = await routeFixture(gymA);
    await database.forGym(gymA, tx => tx.update(households).set({ stripeCustomerId: 'cus_kept' }).where(eq(households.id, home.id)));
    await factory('members', gymA, { householdId: home.id });
    const redactCustomer = vi.fn(async () => undefined), jobs = new FakeJobs(clock);
    expect((await send(erasureServer({ redactCustomer, jobs }), `/api/members/${person.id}/anonymize`, 'POST', { revision: 1 })).status).toBe(200);
    expect(redactCustomer).not.toHaveBeenCalled();
    expect(jobs.jobs.map(job => job.name)).toEqual([removeErasedLoginsJob]);
  });
  it('cancels the erased member\'s memberships in the same transaction and leaves the household\'s others billable', async () => {
    const { home, person } = await routeFixture(gymA);
    const sibling = await factory('members', gymA, { householdId: home.id });
    const plan = await factory('plans', gymA);
    const owned = (memberId: string, status: string, extra = {}) => factory('memberships', gymA, { householdId: home.id, memberId, planId: plan.id, status, ...extra });
    const active = await owned(person.id, 'active'), trial = await owned(person.id, 'trial', { trialEndsOn: '2026-02-01' });
    const frozen = await owned(person.id, 'frozen', { resumesOn: '2026-03-01' });
    const ended = await owned(person.id, 'cancelled', { cancelledAt: new Date('2025-12-01Z') });
    const siblings = await owned(sibling.id, 'active');
    await service.eraseMember(context(), person.id, { revision: 1 }, erasureQueue());
    const rows = new Map((await database.forGym(gymA, (tx) => tx.select().from(memberships))).map((row) => [row.id, row]));
    for (const id of [active.id, trial.id, frozen.id])
      expect(rows.get(id)).toMatchObject({ status: 'cancelled', cancelledAt: clock.now(), resumesOn: null, revision: 2 });
    expect(rows.get(ended.id)).toEqual(ended); expect(rows.get(siblings.id)).toEqual(siblings);
    const audits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.membership.cancelled')));
    expect(audits.map((audit) => audit.targetId).sort()).toEqual([active.id, trial.id, frozen.id].sort());
  });
  it('uses immutable gym-prefixed photo keys, cleans up failed saves, and rejects foreign keys and unsafe images', async () => {
    const { person } = await routeFixture(gymA);
    const first = await photos.upload(context(), person.id, 1, png, 'image/png');
    expect(first.photoKey).toMatch(new RegExp('^' + gymA + '/members/' + person.id + '/'));
    const second = await photos.upload(context(), person.id, 2, png, 'image/png');
    expect(second.photoKey).not.toBe(first.photoKey);
    expect((await (await uploadsFor(gymA)).head(first.photoKey!))!.deletedAt).toEqual(clock.now());
    await expect(photos.upload(context(), person.id, 1, png, 'image/png')).rejects.toBeInstanceOf(RevisionConflictError);
    await expect(service.updateMember(context(), person.id, { revision: 3, photoKey: gymB + '/private' })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(photos.upload(context(), person.id, 3, Buffer.from('<svg/>'), 'image/svg+xml')).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(photos.read(gymB, person.id)).rejects.toMatchObject({ code: 'not_found' });
    const uploads = await uploadsFor(gymA), put = uploads.put.bind(uploads);
    const spy = vi.spyOn(uploads, 'put').mockImplementationOnce(async (key, body, type) => {
      const info = await put(key, body, type);
      await service.updateMember(context(), person.id, { revision: second.revision, firstName: 'Concurrent edit' });
      return info;
    });
    try { await expect(photos.upload(context(), person.id, second.revision, png, 'image/png')).rejects.toBeInstanceOf(RevisionConflictError); }
    finally { spy.mockRestore(); }
    const abandoned = (await uploads.list(`${gymA}/members/${person.id}/`)).filter((object) => object.key !== first.photoKey && object.key !== second.photoKey);
    expect(abandoned).toHaveLength(1); expect(abandoned[0]!.deletedAt).toBeDefined();
  });
  it('preserves the attach conflict when cleanup of the failed upload also fails', async () => {
    const { person } = await routeFixture(gymA), uploads = await uploadsFor(gymA), put = uploads.put.bind(uploads);
    const race = vi.spyOn(uploads, 'put').mockImplementationOnce(async (...args) => {
      const info = await put(...args);
      await service.updateMember(context(), person.id, { revision: 1, firstName: 'Concurrent edit' });
      return info;
    });
    const failing = vi.spyOn(uploads, 'markDeleted').mockRejectedValue(new Error('storage unavailable'));
    const lines: string[] = [], previous = setLogSink(line => { lines.push(line); });
    try {
      const response = await send(staff('owner'), `/api/members/${person.id}/photo`, 'POST', { revision: 1, contentType: 'image/png', base64: png.toString('base64') });
      expect(response.status).toBe(409);
      expect(failing).toHaveBeenCalledOnce();
      expect(lines.some(line => line.includes('member.photo.release_failed'))).toBe(true);
      expect(await service.getMember(gymA, person.id)).toMatchObject({ revision: 2, photoKey: null });
    } finally { race.mockRestore(); failing.mockRestore(); setLogSink(previous); }
  });
  it('logs a storage failure that follows a committed photo save and reports the save', async () => {
    const { person } = await routeFixture(gymA), uploads = await uploadsFor(gymA);
    const first = await photos.upload(context(), person.id, 1, png, 'image/png');
    const lines: string[] = [], previous = setLogSink((line) => { lines.push(line); });
    const failing = vi.spyOn(uploads, 'markDeleted').mockRejectedValue(new Error('storage unavailable'));
    try {
      // Replacing the photo releases the old file, which fails; the new photo is saved and the revision moved on.
      const second = await photos.upload(context(), person.id, 2, png, 'image/png');
      expect(second.revision).toBe(3); expect(second.photoKey).not.toBe(first.photoKey);
      // Clearing the photo through an update does the same.
      const cleared = await photos.update(context(), person.id, { revision: 3, photoKey: null });
      expect(cleared.photoKey).toBeNull();
      expect(failing).toHaveBeenCalledTimes(2);
    } finally { failing.mockRestore(); setLogSink(previous); }
    expect(lines.filter((line) => line.includes('"event":"member.photo.release_failed"'))).toHaveLength(2);
    expect((await service.getMember(gymA, person.id)).revision).toBe(4);
    // The released file stays readable until the uploads sweep marks it.
    expect((await uploads.head(first.photoKey!))!.deletedAt).toBeUndefined();
  });
  it('retires uploads left by crashes without allowing an unfinished attachment to reuse the key', async () => {
    const { person } = await routeFixture(gymA), uploads = await uploadsFor(gymA);
    const key = `${gymA}/members/${person.id}/${uuidv7()}`;
    await uploads.put(key, png, 'image/png');
    const jobClock = new TestClock(new Date(clock.now().getTime() + 3_600_001));
    const job = createMemberPhotoJobs(uploadsFor, database.forGym)[0]!;
    await job.handler(null, { gymId: gymA, timezone: 'UTC', clock: jobClock, jobId: uuidv7(), attempt: 1 });
    expect((await uploads.head(key))!.deletedAt).toBeDefined();
    await expect(service.attachPhoto(context(), person.id, 1, key)).rejects.toBeInstanceOf(RevisionConflictError);
    const current = await service.getMember(gymA, person.id);
    const photo = await photos.upload(context(), person.id, current.revision, png, 'image/png');
    await job.handler(null, { gymId: gymA, timezone: 'UTC', clock: jobClock, jobId: uuidv7(), attempt: 1 });
    expect((await uploads.head(photo.photoKey!))!.deletedAt).toBeUndefined();
    expect((await service.getMember(gymA, person.id)).photoKey).toBe(photo.photoKey);
  });
});

describe('household family discount', () => {
  const billing = (id: string) => database.forGym(gymA, async tx => (await tx.select({ billingDay: households.billingDay,
    familyDiscountBasisPoints: households.familyDiscountBasisPoints, revision: households.revision }).from(households).where(eq(households.id, id)))[0]);
  const billingAudits = (id: string) => database.forGym(gymA, tx => tx.select().from(auditEvents)
    .where(and(eq(auditEvents.targetId, id), eq(auditEvents.action, 'household.billing.updated'))));
  const settings = (id: string) => `/api/households/${id}/billing-settings`;

  it('refuses front desk a discount change and writes nothing', async () => {
    const home = await factory('households', gymA);
    const response = await send(staff('front_desk'), settings(home.id), 'PATCH', { revision: 1, collection: 'automatic', billingDay:5, familyDiscountBasisPoints: 10000 });
    expect(response.status).toBe(403);
    expect(await billing(home.id)).toEqual({ billingDay: 1, familyDiscountBasisPoints: 0, revision: 1 });
    expect(await billingAudits(home.id)).toEqual([]);
  });
  it('lets front desk change the billing day with the stored discount unchanged', async () => {
    const home = await factory('households', gymA);
    expect((await send(staff('front_desk'), settings(home.id), 'PATCH', { revision: 1, collection: 'automatic', billingDay:5, familyDiscountBasisPoints: 0 })).status).toBe(200);
    expect(await billing(home.id)).toEqual({ billingDay: 5, familyDiscountBasisPoints: 0, revision: 2 });
  });
  it('treats lowering a stored discount as a change', async () => {
    const kept = await factory('households', gymA, { familyDiscountBasisPoints: 1500 });
    expect((await send(staff('front_desk'), settings(kept.id), 'PATCH', { revision: 1, collection: 'automatic', billingDay:5, familyDiscountBasisPoints: 1500 })).status).toBe(200);
    const lowered = await factory('households', gymA, { familyDiscountBasisPoints: 1500 });
    expect((await send(staff('front_desk'), settings(lowered.id), 'PATCH', { revision: 1, collection: 'automatic', billingDay:5, familyDiscountBasisPoints: 0 })).status).toBe(403);
    expect(await billing(lowered.id)).toEqual({ billingDay: 1, familyDiscountBasisPoints: 1500, revision: 1 });
  });
  it.each(['admin', 'owner'] as const)('lets %s change both and audits before and after', async (role) => {
    const home = await factory('households', gymA);
    const response = await send(staff(role), settings(home.id), 'PATCH', { revision: 1, collection: 'automatic', billingDay:7, familyDiscountBasisPoints: 2500 });
    expect(response.status).toBe(200);
    expect(await billing(home.id)).toEqual({ billingDay: 7, familyDiscountBasisPoints: 2500, revision: 2 });
    const audits = await billingAudits(home.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.before).toEqual({ billingDay: '1', familyDiscountBasisPoints: '0', collection: 'automatic' });
    expect(audits[0]!.after).toEqual({ billingDay: '7', familyDiscountBasisPoints: '2500', collection: 'automatic' });
  });
  it('refuses front desk a household created with a discount', async () => {
    const name = 'Family ' + uuidv7();
    const created = () => database.forGym(gymA, tx => tx.select({ id: households.id }).from(households).where(eq(households.name, name)));
    expect((await send(staff('front_desk'), '/api/households', 'POST', { name, familyDiscountBasisPoints: 500 })).status).toBe(403);
    expect(await created()).toEqual([]);
    expect((await send(staff('front_desk'), '/api/households', 'POST', { name, familyDiscountBasisPoints: 0 })).status).toBe(200);
    expect((await send(staff('front_desk'), '/api/households', 'POST', { name })).status).toBe(200);
    expect((await send(staff('admin'), '/api/households', 'POST', { name, familyDiscountBasisPoints: 500 })).status).toBe(200);
    expect(await created()).toHaveLength(3);
  });
  it('answers a stale revision with 409 for front desk sending the stored discount', async () => {
    const home = await factory('households', gymA);
    await service.updateHousehold(context(), home.id, { revision: 1, name: 'Changed' });
    expect((await send(staff('front_desk'), settings(home.id), 'PATCH', { revision: 1, collection: 'automatic', billingDay:5, familyDiscountBasisPoints: 0 })).status).toBe(409);
    expect(await billing(home.id)).toEqual({ billingDay: 1, familyDiscountBasisPoints: 0, revision: 2 });
  });
  it('answers 409, not 403, when an admin changed the discount since front desk loaded the form', async () => {
    const home = await factory('households', gymA, { familyDiscountBasisPoints: 1500 });
    expect((await send(staff('admin'), settings(home.id), 'PATCH', { revision: 1, collection: 'automatic', billingDay:1, familyDiscountBasisPoints: 1000 })).status).toBe(200);
    expect((await send(staff('front_desk'), settings(home.id), 'PATCH', { revision: 1, collection: 'automatic', billingDay:5, familyDiscountBasisPoints: 1500 })).status).toBe(409);
    expect(await billing(home.id)).toEqual({ billingDay: 1, familyDiscountBasisPoints: 1000, revision: 2 });
  });
});

describe('household collection', () => {
  const settings = (id: string) => `/api/households/${id}/billing-settings`;
  const stored = (gymId: string, id: string) => database.forGym(gymId, async tx => (await tx.select({ collection: households.collection,
    revision: households.revision }).from(households).where(eq(households.id, id)))[0]);
  const body = (collection: string, revision = 1) => ({ revision, billingDay: 1, familyDiscountBasisPoints: 0, collection });

  it('saves pays at the gym, answers it back and audits it before and after', async () => {
    const home = await factory('households', gymA);
    const response = await send(staff('front_desk'), settings(home.id), 'PATCH', body('manual'));
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({ id: home.id, collection: 'manual', revision: 2 });
    expect(await stored(gymA, home.id)).toEqual({ collection: 'manual', revision: 2 });
    expect((await (await send(staff('front_desk'), settings(home.id))).json()).data.collection).toBe('manual');
    const audits = await database.forGym(gymA, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.targetId, home.id), eq(auditEvents.action, 'household.billing.updated'))));
    expect(audits.map(row => [row.before, row.after])).toEqual([[
      { billingDay: '1', familyDiscountBasisPoints: '0', collection: 'automatic' },
      { billingDay: '1', familyDiscountBasisPoints: '0', collection: 'manual' }]]);
  });
  it('saves a change without collection and keeps the stored value', async () => {
    const home = await factory('households', gymA);
    expect((await send(staff('front_desk'), settings(home.id), 'PATCH', body('manual'))).status).toBe(200);
    const response = await send(staff('front_desk'), settings(home.id), 'PATCH', { revision: 2, billingDay: 9, familyDiscountBasisPoints: 0 });
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({ id: home.id, billingDay: 9, collection: 'manual', revision: 3 });
    expect(await stored(gymA, home.id)).toEqual({ collection: 'manual', revision: 3 });
    const audits = await database.forGym(gymA, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.targetId, home.id), eq(auditEvents.action, 'household.billing.updated'))).orderBy(auditEvents.id));
    expect(audits.at(-1)!.after).toEqual({ billingDay: '9', familyDiscountBasisPoints: '0', collection: 'manual' });
  });
  it('refuses an unknown collection and a stale revision, and writes nothing', async () => {
    const home = await factory('households', gymA);
    expect((await send(staff('owner'), settings(home.id), 'PATCH', body('other'))).status).toBe(400);
    await service.updateHousehold(context(), home.id, { revision: 1, name: 'Changed' });
    expect((await send(staff('owner'), settings(home.id), 'PATCH', body('manual'))).status).toBe(409);
    expect(await stored(gymA, home.id)).toEqual({ collection: 'automatic', revision: 2 });
  });
  it("answers 404 to gym A's staff for gym B's household", async () => {
    const foreign = await factory('households', gymB);
    expect((await send(staff('owner'), settings(foreign.id), 'PATCH', body('manual'))).status).toBe(404);
    expect((await send(staff('owner'), settings(foreign.id))).status).toBe(404);
    expect(await stored(gymB, foreign.id)).toEqual({ collection: 'automatic', revision: 1 });
  });
  it('creates a household as automatic unless it names pays at the gym', async () => {
    const plain = await (await send(staff('front_desk'), '/api/households', 'POST', { name: 'Family ' + uuidv7() })).json();
    expect((await service.getHouseholdBilling(gymA, plain.data.id)).collection).toBe('automatic');
    const cash = await (await send(staff('front_desk'), '/api/households', 'POST', { name: 'Family ' + uuidv7(), collection: 'manual' })).json();
    expect((await service.getHouseholdBilling(gymA, cash.data.id)).collection).toBe('manual');
    expect((await send(staff('front_desk'), '/api/households', 'POST', { name: 'Family ' + uuidv7(), collection: 'other' })).status).toBe(400);
  });
});
