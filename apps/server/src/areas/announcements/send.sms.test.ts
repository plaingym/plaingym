// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import { and, asc, eq, ne } from 'drizzle-orm';
import { OpenAPIHono } from '@hono/zod-openapi';
// eslint-disable-next-line database/system-tables -- Isolated fixtures switch the persisted member text setting mid-page.
import { announcementOptOuts, announcements, announcementSmsRecipients, gyms, members, smsDailyUsage, smsDeliveries, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createMembersService } from '../members/members.js';
import { announcementSmsBody, announcementStopLine, AppError, errorResponse, smsSegments, type StaffRole } from '@plaingym/shared';
import { announcementDraftSchema } from '@plaingym/shared/contracts';
import { locales } from '@plaingym/shared/locales';
import type { RequestEnvironment } from '../../core/context.js';
import { TestClock } from '../../core/clock.js';
import { setLogSink } from '../../core/log.js';
import { createServerRegistry } from '../../core/registry.js';
import { FakeEmail } from '../../infra/email/index.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createSmsPhoneDigest, DeliveryError, FakeSms } from '../../infra/sms/index.js';
import { smsInFlightMs } from '../../infra/sms/deliveries.js';
import { takeSmsSlot } from '../../infra/sms/daily-cap.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { authorize } from '../staff/auth.permissions.js';
import { createAnnouncementJobs } from './jobs.js';
import { createAnnouncementRoutes } from './send.routes.js';
import { createAnnouncementsService } from './send.js';
import { announcementSmsJob, announcementSmsKey, createAnnouncementSmsDelivery, nextAnnouncementSmsTime } from './send.sms.js';

const db = useTestDatabase(), factory = createFactories(db), phone = '+12025550123';
const digest = createSmsPhoneDigest('announcement-text-tests');
const draft = announcementDraftSchema.parse({ subject: 'Classes', body: 'Email body', sms: { body: 'Classes resume Monday.' } });
async function fixture(at = '2026-11-10T15:00:00Z', role: StaffRole = 'owner', gym: { smsDailyCap?: number } = {}) {
  const gymId = uuidv7(), clock = new TestClock(at);
  await factory('gyms', gymId, { name: 'Cedar Gym', timezone: 'America/New_York', settings: { address: { country: 'US' } }, memberEmailsEnabled: true, memberSmsEnabled: true, ...gym });
  const user = await factory('authUser', gymId), home = await factory('households', gymId);
  await factory('staffRoles', gymId, { userId: user.id, role });
  const email = new FakeEmail(), sms = new FakeSms(), jobs = new FakeJobs(clock);
  const resolver = { resolve: vi.fn(async (id: string) => ({ gymId: id, name: 'Cedar Gym', sms })),
    configured: async () => true, status: async () => ({ source: 'gym' as const, unreadable: false }) };
  const options = { scope: db.forGym, clock, jobs, smtp: { configured: async () => true }, mailer: async () => email,
    origin: async () => 'https://gym.example.test', senderEmail: async () => user.email, demoMode: false, sms: { resolver, phoneDigest: digest } };
  const service = createAnnouncementsService(options), actor = { gymId, userId: user.id };
  createServerRegistry({ jobs: createAnnouncementJobs(() => service) }).registerJobs(jobs, new Set());
  const member = (values: Partial<typeof members.$inferInsert> = {}) => factory('members', gymId, { householdId: home.id,
    phone, phoneE164: phone, status: 'active', email: uuidv7() + '@example.test', smsAnnouncementsConsentAt: clock.now(), smsAnnouncementsConsentSource: 'portal', ...values });
  const send = () => service.send(actor, { ...draft, confirm: true, sendGeneration: uuidv7() });
  const run = (id: string) => service.runSms({ announcementId: id }, gymId);
  function app() {
    const app = new OpenAPIHono<RequestEnvironment>();
    app.use('*', async (c, next) => { c.set('context', { requestId: 'texts', gym: { gymId, timezone: 'America/New_York', enabledModules: new Set() },
      principal: { kind: 'staff', gymId, userId: user.id, roles: [role] }, clock }); await next(); });
    app.onError((error, c) => c.json(errorResponse(error, 'texts'), error instanceof AppError ? error.status : 500));
    createServerRegistry({ routes: createAnnouncementRoutes(() => service) }).mount(app, authorize, new Set());
    return app;
  }
  return { gymId, clock, sms, email, jobs, resolver, options, actor, service, member, send, run, app };
}
it.each([
  ['2026-03-08T03:00:00Z', '2026-03-08T12:00:00.000Z'],
  ['2026-11-01T02:00:00Z', '2026-11-01T13:00:00.000Z'],
  ['2026-11-11T03:00:00Z', '2026-11-11T13:00:00.000Z'],
])('a 22:00 confirmation waits until 08:00 across clock changes: %s', async (at, expected) => {
  const f = await fixture(at); await f.member();
  const row = await f.send();
  expect(row.smsScheduledFor).toBe(expected);
  await f.service.run({ announcementId: row.id }, f.gymId);
  expect(f.email.messages).toHaveLength(1); expect(f.sms.messages).toHaveLength(0);
  expect(f.jobs.jobs.find(job => job.name === announcementSmsJob)?.runAt.toISOString()).toBe(expected);
  expect(await f.jobs.runNext()).toBe(true); // Email is due immediately.
  expect(await f.jobs.runNext()).toBe(false);
  f.clock.set(new Date(expected)); expect(await f.jobs.runNext()).toBe(true);
  expect(f.sms.messages).toEqual([{ to: phone, body: announcementSmsBody('Cedar Gym', draft.sms!.body) }]);
  expect(await f.service.get(f.gymId, row.id)).toMatchObject({ smsSent: 1, smsScheduledFor: null, smsCompletedAt: expected });
});
it('uses exact open and closing boundaries', () => {
  expect(nextAnnouncementSmsTime(new Date('2026-11-10T13:00:00Z'), 'America/New_York')).toBeNull();
  expect(nextAnnouncementSmsTime(new Date('2026-11-11T02:00:00Z'), 'America/New_York')?.toISOString()).toBe('2026-11-11T13:00:00.000Z');
});
it('queues email first so an immediately due text batch cannot hold it up', async () => {
  const f = await fixture(); await f.member(); await f.send();
  expect(f.jobs.jobs.map(job => job.name)).toEqual(['announcements.send', announcementSmsJob]);
  expect(await f.jobs.runNext()).toBe(true); expect(f.email.messages).toHaveLength(1); expect(f.sms.messages).toHaveLength(0);
  expect(await f.jobs.runNext()).toBe(true); expect(f.sms.messages).toHaveLength(1);
});
it('pauses a batch crossing 21:00 and resumes its remaining phone at 08:00', async () => {
  const f = await fixture('2026-11-11T01:59:59Z'); await f.member(); await f.member({ phone: '+12025550124', phoneE164: '+12025550124' });
  const row = await f.send(), send = f.sms.sendSms.bind(f.sms);
  vi.spyOn(f.sms, 'sendSms').mockImplementation(async message => { const result = await send(message); f.clock.set(new Date('2026-11-11T02:00:00Z')); return result; });
  await f.run(row.id); expect(f.sms.messages).toHaveLength(1);
  expect(await f.service.get(f.gymId, row.id)).toMatchObject({ smsSent: 1, smsScheduledFor: '2026-11-11T13:00:00.000Z' });
  f.clock.set(new Date('2026-11-11T13:00:00Z')); await f.run(row.id); await f.run(row.id);
  expect(f.sms.messages).toHaveLength(2); expect(new Set(f.sms.messages.map(message => message.to)).size).toBe(2);
});
it('rechecks quiet hours after slow provider resolution without deciding the recipient', async () => {
  const f = await fixture('2026-11-11T01:59:59Z'); await f.member(); const row = await f.send();
  f.resolver.resolve.mockImplementation(async id => { f.clock.set(new Date('2026-11-11T02:00:00Z')); return { gymId: id, name: 'Cedar Gym', sms: f.sms }; });
  await f.run(row.id); expect(f.sms.messages).toHaveLength(0);
  expect(await f.service.get(f.gymId, row.id)).toMatchObject({ smsFailed: 0, smsScheduledFor: '2026-11-11T13:00:00.000Z' });
});
it('counts only consenting phones, ignores email preferences, deduplicates and rechecks consent', async () => {
  const f = await fixture(); const first = await f.member({ emailOptOut: true }); await f.member({ email: null });
  await db.forGym(f.gymId, tx => tx.insert(announcementOptOuts).values({ gymId: f.gymId, memberId: first.id }));
  await f.member({ phone: '+12025550124', phoneE164: '+12025550124', smsAnnouncementsConsentAt: null, smsAnnouncementsConsentSource: null, smsNoticesConsentAt: f.clock.now(), smsNoticesConsentSource: 'staff' });
  await f.member({ phone: 'invalid' });
  const b = await fixture(); await b.member();
  const preview = await f.service.preview(f.gymId, draft);
  expect(preview.smsRecipientCount).toBe(1); expect(preview.smsSegments).toBe(smsSegments(announcementSmsBody('Cedar Gym', draft.sms!.body)).segments);
  const row = await f.send(); await Promise.allSettled([f.run(row.id), f.run(row.id)]); await f.run(row.id);
  expect(f.sms.messages).toHaveLength(1); expect(b.sms.messages).toHaveLength(0);
  const later = await f.send(); await db.forGym(f.gymId, tx => tx.update(members).set({ smsAnnouncementsConsentAt: null, smsAnnouncementsConsentSource: null }));
  await f.run(later.id); expect(f.sms.messages).toHaveLength(1);
  expect(await f.service.get(f.gymId, later.id)).toMatchObject({ smsSkipped: 1 });
});
it.each(['accepted', 'sending', 'unknown'] as const)('settles a crashed %s reservation without texting again', async state => {
  const f = await fixture(); const person = await f.member(), row = await f.send();
  await factory('smsDeliveries', f.gymId, { key: announcementSmsKey(row.id, person.id), state,
    commandDigest: `announcement-sms:${row.id}:${digest(phone)}`, updatedAt: new Date(f.clock.now().getTime() - smsInFlightMs - 1) });
  await f.run(row.id); await f.run(row.id); expect(f.sms.messages).toHaveLength(0);
  expect(await f.service.get(f.gymId, row.id)).toMatchObject(state === 'accepted' ? { smsSent: 1 } : { smsFailed: 1 });
});
it('never resends an unknown provider outcome', async () => {
  const f = await fixture(); await f.member(); const row = await f.send();
  f.sms.respondNext(new DeliveryError('unknown', 'Lost response')); await f.run(row.id); await f.run(row.id);
  expect(await f.service.get(f.gymId, row.id)).toMatchObject({ smsFailed: 1 }); expect(f.sms.messages).toHaveLength(0);
});
it('includes the prefix and STOP line in the 480-character limit and generation replay', async () => {
  const f = await fixture();
  // The longest shipped opt-out line sets the limit, though every reader here gets the English one.
  const overhead = Math.max(...Object.values(locales).map(catalog =>
    `Cedar Gym: \n${catalog['announcements/send']?.smsStopLine ?? announcementStopLine}`.length));
  const exact = { ...draft, sms: { body: 'x'.repeat(480 - overhead) } };
  await expect(f.service.preview(f.gymId, exact)).resolves.toMatchObject({ smsSegments: 4 });
  await expect(f.service.preview(f.gymId, { ...exact, sms: { body: exact.sms.body + 'x' } })).rejects.toMatchObject({ code: 'invalid_request' });
  const input = { ...exact, confirm: true as const, sendGeneration: uuidv7() }, row = await f.service.send(f.actor, input);
  expect((await f.service.send(f.actor, input)).id).toBe(row.id);
  await expect(f.service.send(f.actor, { ...input, sms: { body: 'Changed' } })).rejects.toMatchObject({ code: 'conflict' });
});
it('test texts use only the entered phone, bypass member consent and consume the cap', async () => {
  const f = await fixture('2026-11-11T03:00:00Z'); await f.member();
  await f.service.testSms(f.actor, { ...draft, sms: draft.sms!, testTo: '+12025550124' });
  expect(f.sms.messages).toEqual([{ to: '+12025550124', body: announcementSmsBody('Cedar Gym', draft.sms!.body) }]);
  const usage = await db.forGym(f.gymId, tx => tx.select().from(smsDailyUsage)); expect(usage[0]?.sent).toBe(1);
});
it.each(['owner', 'admin', 'coach', 'front_desk'] as const)('enforces announcements.send on text test and send for %s', async role => {
  const f = await fixture(undefined, role);
  for (const [path, body] of [['test-sms', { ...draft, testTo: phone }], ['send', { ...draft, confirm: true, sendGeneration: uuidv7() }]] as const) {
    const response = await f.app().request('/api/announcements/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(response.status).toBe(['owner', 'admin'].includes(role) ? 200 : 403);
  }
});
it('isolates announcement texts and program selection across gyms', async () => {
  const a = await fixture(), b = await fixture(); await a.member(); const row = await a.send();
  await expect(b.run(row.id)).rejects.toMatchObject({ code: 'not_found' });
  const foreign = await factory('programs', b.gymId);
  await expect(a.service.preview(a.gymId, { ...draft, audience: { ...draft.audience, programIds: [foreign.id] } })).rejects.toMatchObject({ code: 'not_found' });
  const response = await a.app().request('/api/announcements/test-sms', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...draft, testTo: phone, audience: { ...draft.audience, programIds: [foreign.id] } }) });
  expect(response.status).toBe(404); expect(a.sms.messages).toHaveLength(0);
});
function memberRemoval(f: Awaited<ReturnType<typeof fixture>>) {
  const service = createMembersService({ scope: db.forGym, clock: f.clock });
  const context = { gymId: f.gymId, actor: { kind: 'user' as const, userId: f.actor.userId } };
  const cleanup = { jobs: f.jobs, timezone: 'America/New_York' };
  return {
    erase: (id: string) => service.eraseMember(context, id, { revision: 1 }, cleanup),
    remove: (id: string) => service.deleteMember(context, id, 1, cleanup),
    recipients: () => db.forGym(f.gymId, tx => tx.select().from(announcementSmsRecipients)),
    deliveries: () => db.forGym(f.gymId, tx => tx.select().from(smsDeliveries)),
  };
}

it('erases the first member of a pending shared text and sends it once to the remaining member', async () => {
  const f = await fixture(), first = await f.member(), sibling = await f.member(), row = await f.send();
  const removal = memberRemoval(f), [before] = await removal.recipients();
  expect(before).toMatchObject({ memberId: first.id, memberIds: [first.id, sibling.id], phoneDigest: digest(phone) });
  await removal.erase(first.id);
  expect(await removal.recipients()).toEqual([expect.objectContaining({ id: before!.id, memberId: sibling.id,
    memberIds: [sibling.id], phoneDigest: digest(phone), state: 'pending' })]);
  await f.run(row.id); await f.run(row.id);
  expect(f.sms.messages).toEqual([{ to: phone, body: announcementSmsBody('Cedar Gym', draft.sms!.body) }]);
});

it('clears transport digests during erasure and keeps the snapshot digest until the last member leaves', async () => {
  const f = await fixture(), first = await f.member(), sibling = await f.member(), row = await f.send();
  const removal = memberRemoval(f);
  await f.run(row.id);
  await removal.erase(sibling.id);
  expect(await removal.deliveries()).toEqual([expect.objectContaining({ commandDigest: null, state: 'accepted' })]);
  expect(await removal.recipients()).toEqual([expect.objectContaining({ memberIds: [first.id], phoneDigest: digest(phone) })]);
  await removal.erase(first.id);
  expect(await removal.recipients()).toEqual([expect.objectContaining({ phoneDigest: null, state: 'sent' })]);
  expect(await f.service.get(f.gymId, row.id)).toMatchObject({ smsSent: 1 });
});

it.each([false, true])('keeps the shared row and removes a deleted member (first=%s)', async deleteFirst => {
  const f = await fixture(), first = await f.member(), second = await f.member(), row = await f.send();
  const removal = memberRemoval(f), [before] = await removal.recipients();
  const remaining = deleteFirst ? second : first;
  await removal.remove(deleteFirst ? first.id : second.id);
  expect(await removal.recipients()).toEqual([expect.objectContaining({ id: before!.id, memberId: remaining.id,
    memberIds: [remaining.id], phoneDigest: digest(phone) })]);
  await f.run(row.id);
  expect(f.sms.messages).toHaveLength(1);
});

it.each(['accepted', 'not_accepted'] as const)('preserves a legacy %s reservation after deleting its anchor', async state => {
  const f = await fixture(), first = await f.member(), second = await f.member(), row = await f.send();
  const removal = memberRemoval(f), [before] = await removal.recipients();
  const delivery = await factory('smsDeliveries', f.gymId, { key: announcementSmsKey(row.id, first.id),
    commandDigest: `announcement-sms:${row.id}:${digest(phone)}`, state });
  await removal.remove(first.id);
  expect(await removal.recipients()).toEqual([expect.objectContaining({ memberId: second.id, memberIds: [second.id] })]);
  await f.run(row.id); await f.run(row.id);
  expect(f.sms.messages).toHaveLength(state === 'accepted' ? 0 : 1);
  expect(await removal.deliveries()).toEqual([expect.objectContaining({ id: delivery.id, key: announcementSmsKey(row.id, before!.id),
    commandDigest: null, state: 'accepted' })]);
});
it('keeps unbilled member deletion working after a text recipient was snapshotted', async () => {
  const f = await fixture(), person = await f.member(); await f.send();
  const removal = memberRemoval(f);
  await removal.remove(person.id);
  expect(await removal.recipients()).toEqual([]);
});
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function capFixture(at = '2026-11-10T15:00:00Z', smsDailyCap = 3) {
  const f = await fixture(at, 'owner', { smsDailyCap });
  for (const number of ['+12025550141', '+12025550142', '+12025550143']) await f.member({ phone: number, phoneE164: number });
  return f;
}
const usage = (f: Fixture, day: string, sent: number, refused = 0, gymId = f.gymId) =>
  db.forGym(gymId, tx => tx.insert(smsDailyUsage).values({ gymId, day, sent, refused, createdAt: f.clock.now() }));
const segments = smsSegments(announcementSmsBody('Cedar Gym', draft.sms!.body)).segments;
it('previews the full cap when no texts were sent and writes no usage row', async () => {
  const f = await capFixture();
  expect(await f.service.preview(f.gymId, draft)).toEqual({ recipientCount: 3, smsRecipientCount: 3, smsSegments: segments, smsLanguages: [{ language: 'en', readers: 3, segments }], smsCapRemaining: 3, smsCapDay: 'today' });
  expect(await db.forGym(f.gymId, tx => tx.select().from(smsDailyUsage))).toEqual([]);
});
it('previews no more texts than the cap minus sent, ignoring refused', async () => {
  const f = await capFixture(); await usage(f, '2026-11-10', 1, 5);
  expect(await f.service.preview(f.gymId, draft)).toMatchObject({ smsCapRemaining: 2, smsCapDay: 'today' });
});
it.each([[3], [4]])('previews zero remaining texts with %i sent against a cap of 3', async sent => {
  const f = await capFixture(); await usage(f, '2026-11-10', sent);
  expect(await f.service.preview(f.gymId, draft)).toMatchObject({ smsCapRemaining: 0, smsCapDay: 'today' });
});
it('does not count other days or other gyms against the cap', async () => {
  const f = await capFixture(), other = await fixture();
  await usage(f, '2026-11-09', 3); await usage(other, '2026-11-10', 3, 0, other.gymId);
  expect(await f.service.preview(f.gymId, draft)).toMatchObject({ smsCapRemaining: 3, smsCapDay: 'today' });
});
it('previews tomorrow\'s day after 21:00 gym time', async () => {
  const f = await capFixture('2026-11-11T03:00:00Z');
  await usage(f, '2026-11-10', 3); await usage(f, '2026-11-11', 1);
  expect(await f.service.preview(f.gymId, draft)).toMatchObject({ smsCapRemaining: 2, smsCapDay: 'tomorrow' });
});
it('previews today before 08:00 gym time', async () => {
  const f = await capFixture('2026-11-10T11:00:00Z'); await usage(f, '2026-11-10', 1);
  expect(await f.service.preview(f.gymId, draft)).toMatchObject({ smsCapRemaining: 2, smsCapDay: 'today' });
});
it('previews the highest allowed cap', async () => {
  const f = await fixture('2026-11-10T15:00:00Z', 'owner', { smsDailyCap: 100_000 });
  expect(await f.service.preview(f.gymId, draft)).toMatchObject({ smsCapRemaining: 100_000 });
});
it('returns only the email count for a draft without a text', async () => {
  const f = await capFixture();
  expect(Object.keys(await f.service.preview(f.gymId, { ...draft, sms: undefined }))).toEqual(['recipientCount']);
});
it('takes no slot when previewing', async () => {
  const f = await capFixture(); await f.service.preview(f.gymId, draft);
  for (const expected of [true, true, true, false])
    expect(await db.forGym(f.gymId, tx => takeSmsSlot(tx, f.gymId, f.clock.now(), 'America/New_York', 3))).toBe(expected);
});
it('answers the preview route with the remaining cap', async () => {
  const f = await capFixture(); await usage(f, '2026-11-10', 1, 5);
  const response = await f.app().request('/api/announcements/preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(draft) });
  expect(response.status).toBe(200);
  expect((await response.json() as { data: Record<string, unknown> }).data).toMatchObject({ smsCapRemaining: 2, smsCapDay: 'today' });
});
it('stops in the cap transaction at 21:00 without taking a slot and sends once at 08:00', async () => {
  const f = await fixture('2026-11-11T01:59:59Z'); await f.member(); await usage(f, '2026-11-10', 1);
  let armClock = false;
  const service = createAnnouncementsService({
    ...f.options,
    sms: {
      resolver: f.resolver,
      phoneDigest(value) {
        if (armClock) { armClock = false; f.clock.set(new Date('2026-11-11T02:00:00Z')); }
        return digest(value);
      },
    },
  });
  const row = await service.send(f.actor, { ...draft, confirm: true, sendGeneration: uuidv7() });
  armClock = true;
  await service.runSms({ announcementId: row.id }, f.gymId);
  expect(f.sms.messages).toHaveLength(0);
  expect(await db.forGym(f.gymId, tx => tx.select().from(smsDailyUsage))).toEqual([expect.objectContaining({ day: '2026-11-10', sent: 1, refused: 0 })]);
  expect(await db.forGym(f.gymId, tx => tx.select().from(announcementSmsRecipients))).toEqual([expect.objectContaining({ state: 'pending' })]);
  expect(await service.get(f.gymId, row.id)).toMatchObject({ smsSent: 0, smsFailed: 0, smsSkipped: 0, smsScheduledFor: '2026-11-11T13:00:00.000Z', smsCompletedAt: null });
  f.clock.set(new Date('2026-11-11T13:00:00Z'));
  await service.runSms({ announcementId: row.id }, f.gymId);
  await service.runSms({ announcementId: row.id }, f.gymId);
  expect(f.sms.messages).toHaveLength(1);
  expect(await service.get(f.gymId, row.id)).toMatchObject({ smsSent: 1, smsScheduledFor: null, smsCompletedAt: '2026-11-11T13:00:00.000Z' });
});
it('reads provider credentials and gym settings once per page of 25', async () => {
  const f = await fixture('2026-11-10T15:00:00Z', 'owner', { smsDailyCap: 100 });
  for (let index = 0; index < 60; index++) {
    const number = `+1202555${String(100 + index).padStart(4, '0')}`;
    await f.member({ phone: number, phoneE164: number });
  }
  const row = await f.send();
  f.resolver.resolve.mockClear();
  const baseSettings = createGymSettingsAccessor({ scope: db.forGym });
  const settings = { get: vi.fn((gymId: string) => baseSettings.get(gymId)) };
  const delivery = createAnnouncementSmsDelivery({ scope: db.forGym, clock: f.clock, jobs: f.jobs, settings, sms: f.options.sms });
  await delivery.run(f.gymId, row.id);
  expect(f.sms.messages).toHaveLength(60);
  expect(await f.service.get(f.gymId, row.id)).toMatchObject({ smsSent: 60, smsCompletedAt: '2026-11-10T15:00:00.000Z', smsScheduledFor: null });
  expect(f.resolver.resolve).toHaveBeenCalledTimes(3);
  expect(settings.get).toHaveBeenCalledTimes(4);
});
it('flushes counts when deferring mid-page and completes instead of deferring with no pending row', async () => {
  const f = await fixture('2026-11-11T01:59:59Z', 'owner', { smsDailyCap: 100 });
  for (let index = 0; index < 15; index++) {
    const number = `+1202555${String(100 + index).padStart(4, '0')}`;
    await f.member({ phone: number, phoneE164: number });
  }
  const row = await f.send(), send = f.sms.sendSms.bind(f.sms);
  vi.spyOn(f.sms, 'sendSms').mockImplementation(async message => {
    const result = await send(message);
    if (f.sms.messages.length === 10) f.clock.set(new Date('2026-11-11T02:00:00Z'));
    return result;
  });
  await f.run(row.id);
  expect(f.sms.messages).toHaveLength(10);
  expect(await f.service.get(f.gymId, row.id)).toMatchObject({ smsSent: 10, smsScheduledFor: '2026-11-11T13:00:00.000Z', smsCompletedAt: null });

  const done = await fixture('2026-11-11T01:59:59Z');
  await done.member({ phone: '+12025550123', phoneE164: '+12025550123' });
  await done.member({ phone: '+12025550124', phoneE164: '+12025550124' });
  const finished = await done.send(), doneSend = done.sms.sendSms.bind(done.sms);
  vi.spyOn(done.sms, 'sendSms').mockImplementation(async message => {
    const result = await doneSend(message);
    if (done.sms.messages.length === 2) done.clock.set(new Date('2026-11-11T02:00:00Z'));
    return result;
  });
  await done.run(finished.id);
  expect(done.sms.messages).toHaveLength(2);
  expect(await done.service.get(done.gymId, finished.id)).toMatchObject({ smsSent: 2, smsCompletedAt: '2026-11-11T02:00:00.000Z', smsScheduledFor: null });
  expect(done.jobs.jobs.filter(job => job.name === announcementSmsJob && job.runAt.toISOString() === '2026-11-11T13:00:00.000Z')).toHaveLength(0);

  const unflushed = await fixture('2026-11-11T01:59:59Z');
  await unflushed.member();
  const stale = await unflushed.send();
  await db.forGym(unflushed.gymId, tx => tx.update(announcementSmsRecipients).set({ state: 'sent' }).where(eq(announcementSmsRecipients.announcementId, stale.id)));
  unflushed.clock.set(new Date('2026-11-11T02:00:00Z'));
  await unflushed.run(stale.id);
  expect(await unflushed.service.get(unflushed.gymId, stale.id)).toMatchObject({ smsSent: 1, smsCompletedAt: '2026-11-11T02:00:00.000Z', smsScheduledFor: null });
  expect(unflushed.jobs.jobs.filter(job => job.name === announcementSmsJob && job.runAt.toISOString() === '2026-11-11T13:00:00.000Z')).toHaveLength(0);
});
const textsOn = (gymId: string, memberSmsEnabled: boolean) =>
  db.forGym(gymId, tx => tx.update(gyms).set({ memberSmsEnabled }).where(eq(gyms.id, gymId)));
const ordered = (f: Fixture, id: string) => db.forGym(f.gymId, tx => tx.select().from(announcementSmsRecipients)
  .where(eq(announcementSmsRecipients.announcementId, id)).orderBy(asc(announcementSmsRecipients.id)));
async function pageFixture() {
  const f = await fixture();
  for (const number of ['+12025550141', '+12025550142', '+12025550143']) await f.member({ phone: number, phoneE164: number });
  return { f, row: await f.send() };
}
it('sends the rest of a page that started with texts off once the owner turns them on', async () => {
  const { f, row } = await pageFixture();
  await textsOn(f.gymId, false);
  const base = createGymSettingsAccessor({ scope: db.forGym });
  const settings = { async get(gymId: string) {
    // The owner turns texts on as soon as the first row is decided.
    const decided = await db.forGym(gymId, tx => tx.select({ id: announcementSmsRecipients.id }).from(announcementSmsRecipients)
      .where(and(eq(announcementSmsRecipients.announcementId, row.id), ne(announcementSmsRecipients.state, 'pending'))));
    if (decided.length) await textsOn(gymId, true);
    return base.get(gymId);
  } };
  await createAnnouncementSmsDelivery({ scope: db.forGym, clock: f.clock, jobs: f.jobs, settings, sms: f.options.sms }).run(f.gymId, row.id);
  expect((await ordered(f, row.id)).map(recipient => [recipient.state, recipient.reason]))
    .toEqual([['skipped', 'disabled'], ['sent', null], ['sent', null]]);
  expect(f.sms.messages).toHaveLength(2);
  expect(await f.service.get(f.gymId, row.id)).toMatchObject({ smsSent: 2, smsSkipped: 1, smsFailed: 0, smsCompletedAt: '2026-11-10T15:00:00.000Z' });
});
it('skips the rest of a page through the recheck when texts go off mid-page', async () => {
  const { f, row } = await pageFixture(), send = f.sms.sendSms.bind(f.sms);
  vi.spyOn(f.sms, 'sendSms').mockImplementation(async message => {
    const result = await send(message);
    await textsOn(f.gymId, false);
    return result;
  });
  await f.run(row.id);
  expect((await ordered(f, row.id)).map(recipient => [recipient.state, recipient.reason]))
    .toEqual([['sent', null], ['skipped', 'disabled'], ['skipped', 'disabled']]);
  expect(f.sms.messages).toHaveLength(1);
  expect(await f.service.get(f.gymId, row.id)).toMatchObject({ smsSent: 1, smsSkipped: 2 });
});
it('writes the counts of a page whose row throws before the error fails the job', async () => {
  const { f, row } = await pageFixture(), [, skipped, busy] = await ordered(f, row.id);
  // The second row's member withdraws consent; the third row's text is still in flight from another worker.
  await db.forGym(f.gymId, tx => tx.update(members).set({ smsAnnouncementsConsentAt: null, smsAnnouncementsConsentSource: null })
    .where(eq(members.id, skipped!.memberId)));
  await factory('smsDeliveries', f.gymId, { key: announcementSmsKey(row.id, busy!.id), state: 'sending',
    commandDigest: `announcement-sms:${row.id}:${busy!.phoneDigest}`, updatedAt: f.clock.now() });
  await expect(f.run(row.id)).rejects.toMatchObject({ code: 'conflict' });
  const states = (await ordered(f, row.id)).map(recipient => recipient.state);
  expect(states).toEqual(['sent', 'skipped', 'pending']);
  expect(await f.service.get(f.gymId, row.id)).toMatchObject({ smsSent: 1, smsSkipped: 1, smsFailed: 0, smsCompletedAt: null });
});
it('fails each row of a page whose provider cannot be resolved and completes the send', async () => {
  const { f, row } = await pageFixture(), error = new Error('Stored credentials are unreadable');
  f.resolver.resolve.mockRejectedValue(error);
  expect(await f.jobs.runNext()).toBe(true); // Email.
  const log = vi.fn(), previousSink = setLogSink(log);
  try { expect(await f.jobs.runNext()).toBe(true); } finally { setLogSink(previousSink); }
  expect(log.mock.calls.map(([line]) => JSON.parse(line as string))).toContainEqual(expect.objectContaining({
    event: 'announcements.sms_provider_unresolved', gymId: f.gymId, announcementId: row.id }));
  // MemberSms reports a failed preparation as a definite non-send, as it did when each row resolved its own provider.
  expect((await ordered(f, row.id)).map(recipient => [recipient.state, recipient.reason]))
    .toEqual(Array.from({ length: 3 }, () => ['failed', 'not_accepted']));
  expect(f.resolver.resolve).toHaveBeenCalled();
  expect(f.sms.messages).toHaveLength(0);
  expect(await f.service.get(f.gymId, row.id)).toMatchObject({ smsFailed: 3, smsCompletedAt: '2026-11-10T15:00:00.000Z' });
  expect(f.jobs.jobs.filter(job => job.name === announcementSmsJob)).toEqual([expect.objectContaining({ status: 'completed', attempt: 1 })]);
  expect(await f.jobs.runNext()).toBe(false);
});
it('builds the delivered body with the shared helper when spaces surround the body', async () => {
  const f = await fixture(); await f.member();
  const spaced = { ...draft, sms: { body: '  Classes resume Monday.  ' } };
  const row = await f.service.send(f.actor, { ...spaced, confirm: true, sendGeneration: uuidv7() });
  await db.forGym(f.gymId, tx => tx.update(announcements).set({ smsBody: spaced.sms.body }).where(eq(announcements.id, row.id)));
  await f.run(row.id);
  expect(f.sms.messages).toEqual([{ to: phone, body: announcementSmsBody('Cedar Gym', spaced.sms.body) }]);
});

const longerName = 'Cedar Gym and Community Training Centre of the Northern Valley';
/**
 * Confirms a text, renames the gym while it waits out quiet hours, and moves to 08:00 when it is due. A confirmation
 * in open hours is deferred by its first run after 21:00; one at 22:00 is queued for the morning.
 */
async function renamedBeforeDelivery(body: string, confirmedAt = '2026-11-11T03:00:00Z') {
  const f = await fixture(confirmedAt); await f.member();
  const row = await f.service.send(f.actor, { ...draft, sms: { body }, confirm: true, sendGeneration: uuidv7() });
  const drain = async () => { while (await f.jobs.runNext()); };
  f.clock.set(new Date('2026-11-11T03:00:00Z'));
  await drain();
  await db.forGym(f.gymId, tx => tx.update(gyms).set({ name: longerName }).where(eq(gyms.id, f.gymId)));
  f.resolver.resolve.mockImplementation(async id => ({ gymId: id, name: longerName, sms: f.sms }));
  f.clock.set(new Date('2026-11-11T13:00:00Z'));
  const usage = () => db.forGym(f.gymId, tx => tx.select().from(smsDailyUsage));
  return { ...f, row, usage, drain };
}
const nearLimit = 'x'.repeat(480 - Math.max(...Object.values(locales).map(catalog =>
  `Cedar Gym: \n${catalog['announcements/send']?.smsStopLine ?? announcementStopLine}`.length)));

it.each([
  ['queued for the morning', '2026-11-11T03:00:00Z'],
  ['deferred by its first run', '2026-11-10T15:00:00Z'],
])('sends a text %s that no longer fits after a rename with the name it was checked with', async (_, confirmedAt) => {
  const f = await renamedBeforeDelivery(nearLimit, confirmedAt);
  await f.drain();
  expect(f.sms.messages).toEqual([{ to: phone, body: announcementSmsBody('Cedar Gym', nearLimit) }]);
  expect(await f.usage()).toEqual([expect.objectContaining({ sent: 1, refused: 0 })]);
  expect(await f.service.get(f.gymId, f.row.id)).toMatchObject({ smsSent: 1, smsFailed: 0 });
});
it('sends a text that still fits after a rename with the current name', async () => {
  const f = await renamedBeforeDelivery(draft.sms!.body);
  await f.drain();
  expect(f.sms.messages).toEqual([{ to: phone, body: announcementSmsBody(longerName, draft.sms!.body) }]);
});
it('fails a text that no longer fits without taking a daily slot when its job carries no checked name', async () => {
  const f = await renamedBeforeDelivery(nearLimit);
  // The payload an earlier release queued.
  await f.run(f.row.id);
  expect(f.sms.messages).toEqual([]);
  expect(await f.usage()).toEqual([]);
  expect(await f.service.get(f.gymId, f.row.id)).toMatchObject({ smsSent: 0, smsFailed: 1 });
});
